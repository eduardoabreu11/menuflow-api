import { asaasConfig, ensureAsaasConfigured } from "../../config/asaas.js";

import { findPlanById } from "../../repositories/planRepository.js";

import {
  reserveAsaasCheckoutSession,
  markAsaasCheckoutCreated,
  markAsaasCheckoutFailed,
} from "../../repositories/asaasCheckoutRepository.js";

import { AppError } from "../../utils/AppError.js";

import { asaasRequest, AsaasRejectedRequestError } from "./asaasClient.js";

/* =========================================================
   TIPOS
========================================================= */

type CreateCheckoutInput = {
  ownerUserId: string;
  restaurantId: string;
  planId: string;
};

type AsaasCheckoutResponse = {
  id: string;
};

const CHECKOUT_EXPIRATION_MINUTES = 60;

/* =========================================================
   URL DO CHECKOUT ASAAS
========================================================= */

function getCheckoutUrl(asaasCheckoutId: string) {
  const id = encodeURIComponent(asaasCheckoutId);

  if (asaasConfig.environment === "sandbox") {
    return `https://sandbox.asaas.com/checkoutSession/show/${id}`;
  }

  return `https://asaas.com/checkoutSession/show?id=${id}`;
}

/* =========================================================
   URL PUBLICA DE RETORNO DO ASAAS
========================================================= */

function getFrontendBaseUrl() {
  const configuredUrl = process.env.ASAAS_CHECKOUT_CALLBACK_BASE_URL?.trim();

  if (!configuredUrl) {
    throw new AppError(
      "Configure ASAAS_CHECKOUT_CALLBACK_BASE_URL no .env",
      500,
    );
  }

  let url: URL;

  try {
    url = new URL(configuredUrl);
  } catch {
    throw new AppError("ASAAS_CHECKOUT_CALLBACK_BASE_URL invalida", 500);
  }

  const hostname = url.hostname.toLowerCase();

  if (
    url.protocol !== "https:" ||
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "0.0.0.0" ||
    url.username ||
    url.password
  ) {
    throw new AppError(
      "A URL de retorno do Asaas deve ser publica e HTTPS",
      500,
    );
  }

  return url.origin;
}

/* =========================================================
   GERAR URL DE RETORNO
========================================================= */

function createCallbackUrl(
  baseUrl: string,
  status: "success" | "cancel" | "expired",
  sessionId: string,
) {
  const url = new URL("/", baseUrl);

  url.searchParams.set("checkout", status);
  url.searchParams.set("session", sessionId);

  return url.toString();
}

/* =========================================================
   DATA DA PRIMEIRA COBRANCA
========================================================= */

/**
 * Regra temporaria de sandbox:
 * primeira cobranca no dia seguinte,
 * as 12h no horario de Brasilia.
 *
 * Revisar a data da primeira cobranca
 * antes de liberar o checkout em producao.
 */

function getFirstBillingDate(): string {
  const today = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

  const [year, month, day] = today.split("-").map(Number) as [
    number,
    number,
    number,
  ];

  const targetMonth = new Date(Date.UTC(year, month, 1));

  const lastDayOfMonth = new Date(
    Date.UTC(targetMonth.getUTCFullYear(), targetMonth.getUTCMonth() + 1, 0),
  ).getUTCDate();

  const billingDay = Math.min(day, lastDayOfMonth);

  const nextDate = [
    targetMonth.getUTCFullYear(),
    String(targetMonth.getUTCMonth() + 1).padStart(2, "0"),
    String(billingDay).padStart(2, "0"),
  ].join("-");

  return `${nextDate} 12:00:00`;
}

/* =========================================================
   VALIDAR PRECO DO PLANO
========================================================= */

function getValidMonthlyPrice(value: unknown) {
  const price = Number(value);

  if (!Number.isFinite(price) || price <= 0) {
    throw new AppError("O plano nao possui um preco mensal valido", 400);
  }

  const rounded = Number(price.toFixed(2));

  if (rounded <= 0) {
    throw new AppError("O valor do plano deve ser maior que zero", 400);
  }

  return rounded;
}

/* =========================================================
   VALIDAR AMBIENTE ASAAS
========================================================= */

function ensureCheckoutEnvironment() {
  const config = ensureAsaasConfigured();

  const expected =
    config.environment === "production"
      ? "https://api.asaas.com/v3"
      : config.environment === "sandbox"
        ? "https://api-sandbox.asaas.com/v3"
        : null;

  if (!expected || config.baseUrl.replace(/\/+$/, "") !== expected) {
    throw new AppError(
      "Configuracao do ambiente Asaas incompativel",
      503,
    );
  }
}
/* =========================================================
   CRIAR CHECKOUT DE ASSINATURA MENSAL
========================================================= */

export async function createAsaasSubscriptionCheckoutService(
  data: CreateCheckoutInput,
) {
  // Exige correspondencia entre ambiente e URL do Asaas.
  ensureCheckoutEnvironment();

  // Usa https://serviu.com.br conforme o .env.
  const frontendBaseUrl = getFrontendBaseUrl();

  /* =====================================================
     BUSCAR PLANO
  ===================================================== */

  const plan = await findPlanById(data.planId);

  if (!plan) {
    throw new AppError("Plano nao encontrado", 404);
  }

  if (plan.is_active !== true) {
    throw new AppError("Este plano nao esta disponivel", 400);
  }

  // Preco sempre consultado no banco.
  const amount = getValidMonthlyPrice(plan.monthly_price);

  /* =====================================================
     RESERVAR CHECKOUT LOCAL
  ===================================================== */

  const reserved = await reserveAsaasCheckoutSession({
    ownerUserId: data.ownerUserId,
    restaurantId: data.restaurantId,
    planId: data.planId,
    amount,
  });

  const session = reserved.session;

  /* =====================================================
     REUTILIZAR CHECKOUT EXISTENTE
  ===================================================== */

  if (reserved.reused) {
    if (!session.asaas_checkout_id) {
      throw new AppError("Checkout anterior sem identificacao do Asaas", 409);
    }

    return {
      message: "Checkout existente recuperado",
      session_id: session.id,
      checkout_id: session.asaas_checkout_id,
      checkout_url: getCheckoutUrl(session.asaas_checkout_id),
      status: session.status,
      plan_name: plan.name,
      amount,
      reused: true,
    };
  }

  /* =====================================================
     MONTAR PAYLOAD ASAAS
  ===================================================== */

  // Os dados do pagador serao coletados no Asaas.
  // Nao utilizamos CPF/CNPJ padrao.

  const payload = {
    billingTypes: ["CREDIT_CARD"],
    chargeTypes: ["RECURRENT"],

    minutesToExpire: CHECKOUT_EXPIRATION_MINUTES,

    externalReference: session.id,

    callback: {
      successUrl: createCallbackUrl(frontendBaseUrl, "success", session.id),

      cancelUrl: createCallbackUrl(frontendBaseUrl, "cancel", session.id),

      expiredUrl: createCallbackUrl(frontendBaseUrl, "expired", session.id),
    },

    items: [
      {
        name: `Plano ${plan.name}`,
        description: "Assinatura mensal do Serviu",
        quantity: 1,
        value: amount,
      },
    ],

    subscription: {
      cycle: "MONTHLY",
      nextDueDate: getFirstBillingDate(),
    },
  };

  /* =====================================================
     CRIAR CHECKOUT NO ASAAS
  ===================================================== */

  let gatewayCheckout: AsaasCheckoutResponse;

  try {
    gatewayCheckout = await asaasRequest<AsaasCheckoutResponse>("/checkouts", {
      method: "POST",
      body: payload,
    });
  } catch (error) {
    /*
      Marcamos FAILED apenas quando o cliente
      Asaas identifica uma rejeicao explicita.

      Erros incertos permanecem CREATING para
      conciliacao posterior.
    */

    if (error instanceof AsaasRejectedRequestError) {
      try {
        await markAsaasCheckoutFailed(session.id);
      } catch (databaseError) {
        console.error("Erro ao registrar falha do checkout:", databaseError);
      }
    }

    throw error;
  }

  /* =====================================================
     VALIDAR RESPOSTA DO ASAAS
  ===================================================== */

  if (
    typeof gatewayCheckout?.id !== "string" ||
    gatewayCheckout.id.trim() === ""
  ) {
    throw new AppError("Asaas nao retornou o identificador do checkout", 502);
  }

  const checkoutId = gatewayCheckout.id;

  /* =====================================================
     SALVAR CHECKOUT NO BANCO
  ===================================================== */

  const updatedSession = await markAsaasCheckoutCreated(session.id, checkoutId);

  if (!updatedSession) {
    throw new AppError(
      "Checkout criado, mas nao foi possivel concluir o registro local. E necessaria conciliacao antes de tentar novamente.",
      500,
    );
  }

  /* =====================================================
     RETORNAR LINK AO FRONTEND
  ===================================================== */

  return {
    message: "Checkout criado com sucesso",
    session_id: session.id,
    checkout_id: checkoutId,
    checkout_url: getCheckoutUrl(checkoutId),
    status: updatedSession.status,
    plan_name: plan.name,
    amount,
    reused: false,
  };
}
