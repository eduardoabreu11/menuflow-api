import { classifyAsaasDeletion } from "./asaasDeletedPaymentPolicy.js";
import { getAsaasAccessBaseUrl } from "./asaasAccessEnvironment.js";

import { pool } from "../../database/database.js";

/* =====================================================
   TIPOS ASAAS
===================================================== */

export type AsaasSubscription = {
  id: string;
  customer: string;
  status: string;
  cycle: string;
  value: number;
  nextDueDate?: string | null;
};

export type AsaasPayment = {
  id: string;
  subscription: string;
  customer: string;
  status: string;
  value: number;
  dueDate: string;
  checkoutSession?: string | null;
  deleted?: boolean;
  paymentDate?: string | null;
  clientPaymentDate?: string | null;
  confirmedDate?: string | null;
};

type PaymentPage = {
  data: AsaasPayment[];
  hasMore?: boolean;
};

/* =====================================================
   ASSINATURA LOCAL

   A assinatura pertence ao proprietário.

   restaurant_id não é necessário para avaliar
   a situação financeira.
===================================================== */

type LocalSubscription = {
  id: string;
  owner_user_id: string;
  status: string;
  monthly_price: number;
  asaas_checkout_id: string;
};

export type AccessDecision =
  | "ACTIVE"
  | "OVERDUE"
  | "UNCHANGED"
  | "REVIEW";

export type AccessResult = {
  decision: AccessDecision;
  applied: boolean;
  reason: string;
  paymentId?: string;
  dueDate?: string;
};

/* =====================================================
   CONFIGURAÇÕES
===================================================== */



const PAID_STATUSES = new Set([
  "CONFIRMED",
  "RECEIVED",
  "RECEIVED_IN_CASH",
]);

const UNPAID_STATUSES = new Set([
  "PENDING",
  "OVERDUE",
]);

/* =====================================================
   FUNÇÕES AUXILIARES
===================================================== */

function sameMoney(
  a: number,
  b: number,
): boolean {
  return (
    Number.isFinite(a) &&
    Number.isFinite(b) &&
    Math.round(a * 100) === Math.round(b * 100)
  );
}

function isDate(
  value: unknown,
): value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value)
  ) {
    return false;
  }

  const parsed = new Date(
    `${value}T00:00:00Z`,
  );

  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) ===
      value
  );
}

/* =====================================================
   DATA ATUAL NO BRASIL
===================================================== */

function todayInBrazil(): string {
  const formatter =
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Fortaleza",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });

  const parts = formatter.formatToParts(
    new Date(),
  );

  const year = parts.find(
    (part) => part.type === "year",
  )?.value;

  const month = parts.find(
    (part) => part.type === "month",
  )?.value;

  const day = parts.find(
    (part) => part.type === "day",
  )?.value;

  return `${year}-${month}-${day}`;
}

/* =====================================================
   ADICIONAR DIAS
===================================================== */

function addDays(
  date: string,
  days: number,
): string {
  const timestamp =
    Date.parse(`${date}T00:00:00Z`) +
    days * 86400000;

  return new Date(timestamp)
    .toISOString()
    .slice(0, 10);
}

/* =====================================================
   PRAZO DE TOLERÂNCIA
===================================================== */

function getGraceDays(): number {
  const value = Number(
    process.env.ASAAS_ACCESS_GRACE_DAYS ??
      "3",
  );

  if (
    !Number.isInteger(value) ||
    value < 0 ||
    value > 30
  ) {
    throw new Error(
      "ASAAS_ACCESS_GRACE_DAYS deve estar entre 0 e 30",
    );
  }

  return value;
}

/* =====================================================
   CONSULTAR API ASAAS

   Somente Sandbox nesta etapa.
===================================================== */

async function asaasGet<T>(
  path: string,
): Promise<T> {
  if (
    !["sandbox", "production"].includes(process.env.ASAAS_ENV ?? "")
  ) {
    throw new Error(
      "Consulta de acesso permitida somente no Sandbox",
    );
  }

  const apiKey =
    process.env.ASAAS_API_KEY;

  if (!apiKey) {
    throw new Error(
      "ASAAS_API_KEY não configurada",
    );
  }

  const response = await fetch(
    `${getAsaasAccessBaseUrl()}${path}`,
    {
      method: "GET",
      headers: {
        access_token: apiKey,
        Accept: "application/json",
        "User-Agent": "Serviu API",
      },
      signal: AbortSignal.timeout(15000),
    },
  );

  if (!response.ok) {
    throw new Error(
      `Falha na API Asaas: HTTP ${response.status}`,
    );
  }

  return (await response.json()) as T;
}

/* =====================================================
   LISTAR COBRANÇAS DA ASSINATURA

   Consulta todas as páginas disponíveis
   dentro do limite de segurança.

   Máximo de 1000 pagamentos por avaliação.
===================================================== */

async function listSubscriptionPayments(
  subscriptionId: string,
): Promise<AsaasPayment[]> {
  const payments: AsaasPayment[] = [];

  for (
    let page = 0;
    page < 10;
    page++
  ) {
    const offset = page * 100;

    const path =
      `/subscriptions/${encodeURIComponent(
        subscriptionId,
      )}` +
      `/payments?limit=100&offset=${offset}`;

    const response =
      await asaasGet<PaymentPage>(path);

    if (!Array.isArray(response.data)) {
      throw new Error(
        "Lista de cobranças inválida no Asaas",
      );
    }

    payments.push(...response.data);

    if (
      response.hasMore === false ||
      (
        response.hasMore === undefined &&
        response.data.length < 100
      )
    ) {
      return payments;
    }
  }

  throw new Error(
    "Histórico de cobranças muito grande. Revisão necessária.",
  );
}

/* =====================================================
   AVALIAÇÃO FINANCEIRA PURA

   Não consulta banco.
   Não consulta Asaas.
   Não bloqueia restaurantes.

   Mantém as regras já existentes:
   - Assinatura mensal ativa;
   - Validação de valores e vínculos;
   - Todos os vencimentos considerados;
   - Prazo de tolerância;
   - Estados desconhecidos exigem revisão.
===================================================== */

export function evaluateAsaasPaymentHistory(
  subscription: AsaasSubscription,
  payments: AsaasPayment[],
  today: string,
  graceDays: number,
): AccessResult {
  /* =================================================
     1. VALIDAR DATA E TOLERÂNCIA
  ================================================= */

  if (!isDate(today)) {
    throw new Error(
      "Data de referência inválida",
    );
  }

  if (
    !Number.isInteger(graceDays) ||
    graceDays < 0 ||
    graceDays > 30
  ) {
    throw new Error(
      "Tolerância inválida",
    );
  }

  /* =================================================
     2. VALIDAR ASSINATURA ASAAS
  ================================================= */

  if (
    subscription.status !== "ACTIVE" ||
    subscription.cycle !== "MONTHLY"
  ) {
    return {
      decision: "REVIEW",
      applied: false,
      reason:
        "Assinatura Asaas exige revisão",
    };
  }

  /* =================================================
     3. VERIFICAR HISTÓRICO
  ================================================= */

  if (payments.length === 0) {
    return {
      decision: "UNCHANGED",
      applied: false,
      reason:
        "Assinatura sem cobranças para avaliar",
    };
  }

  const paymentIds =
    new Set<string>();

  const dueDates =
    new Set<string>();

  for (const payment of payments) {
    if (
      !payment.id ||
      paymentIds.has(payment.id) ||
      !isDate(payment.dueDate) ||
      payment.subscription !==
        subscription.id ||
      payment.customer !==
        subscription.customer ||
      !sameMoney(
        payment.value,
        subscription.value,
      )
    ) {
      return {
        decision: "REVIEW",
        applied: false,
        reason:
          "Histórico possui cobrança inconsistente",
      };
    }

    paymentIds.add(payment.id);
    const deletion=classifyAsaasDeletion(payment);
    if (deletion==='REVIEW') return {decision:'REVIEW',applied:false,
      reason:'Exclusao da cobranca contraditoria',paymentId:payment.id,dueDate:payment.dueDate};
    if (deletion==='DELETED_UNPAID') continue;

    if (dueDates.has(payment.dueDate)) {
      return {
        decision: "REVIEW",
        applied: false,
        reason:
          "Cobranças duplicadas no mesmo vencimento",
      };
    }

    dueDates.add(payment.dueDate);
  }

  /* =================================================
     4. IDENTIFICAR COBRANÇAS VENCIDAS
  ================================================= */

  const duePayments = payments
    .filter(
      (payment) =>
        classifyAsaasDeletion(payment) === "LIVE" && payment.dueDate <= today,
    )
    .sort(
      (a, b) =>
        a.dueDate.localeCompare(
          b.dueDate,
        ),
    );

  if (duePayments.length === 0) {
    return {
      decision: "UNCHANGED",
      applied: false,
      reason:
        "Nenhuma cobrança com vencimento alcançado",
    };
  }

  /* =================================================
     5. IDENTIFICAR STATUS QUE EXIGEM REVISÃO

     Estornos, chargebacks e outros estados
     desconhecidos não devem liberar acesso.
  ================================================= */

  for (const payment of duePayments) {
    if (
      !PAID_STATUSES.has(payment.status) &&
      !UNPAID_STATUSES.has(payment.status)
    ) {
      return {
        decision: "REVIEW",
        applied: false,
        reason:
          `Cobrança ${payment.id} com status ${payment.status} exige revisão`,
        paymentId: payment.id,
        dueDate: payment.dueDate,
      };
    }
  }

  /* =================================================
     6. VERIFICAR INADIMPLÊNCIA

     Considera todas as mensalidades vencidas.
  ================================================= */

  for (const payment of duePayments) {
    if (
      !UNPAID_STATUSES.has(
        payment.status,
      )
    ) {
      continue;
    }

    const graceDeadline = addDays(
      payment.dueDate,
      graceDays,
    );

    if (today > graceDeadline) {
      return {
        decision: "OVERDUE",
        applied: false,
        reason:
          "Existe mensalidade antiga não paga além da tolerância",
        paymentId: payment.id,
        dueDate: payment.dueDate,
      };
    }
  }

  /* =================================================
     7. COBRANÇA DENTRO DA TOLERÂNCIA
  ================================================= */

  const unpaidWithinGrace =
    duePayments.find(
      (payment) =>
        UNPAID_STATUSES.has(
          payment.status,
        ),
    );

  if (unpaidWithinGrace) {
    return {
      decision: "UNCHANGED",
      applied: false,
      reason:
        "Existe mensalidade pendente dentro da tolerância",
      paymentId: unpaidWithinGrace.id,
      dueDate:
        unpaidWithinGrace.dueDate,
    };
  }

  /* =================================================
     8. TODAS AS MENSALIDADES VENCIDAS PAGAS
  ================================================= */

  const latest =
    duePayments[
      duePayments.length - 1
    ]!;

  return {
    decision: "ACTIVE",
    applied: false,
    reason:
      "Todas as mensalidades vencidas estão pagas",
    paymentId: latest.id,
    dueDate: latest.dueDate,
  };
}

/* =====================================================
   RECONCILIAR ACESSO DA ASSINATURA

   REGRA NOVA:

   A assinatura pertence ao owner_user_id.

   O restaurante do checkout continua servindo
   para validar a origem da contratação, mas
   NÃO é usado como proprietário da assinatura.

   Não exige s.restaurant_id.

   Não bloqueia nem desbloqueia restaurantes.
===================================================== */

export async function reconcileAsaasSubscriptionAccess(
  subscriptionId: string,
): Promise<AccessResult> {
  /* =================================================
     1. VALIDAR ID
  ================================================= */

  if (
    !/^sub_[A-Za-z0-9]+$/.test(
      subscriptionId,
    )
  ) {
    throw new Error(
      "ID de assinatura Asaas inválido",
    );
  }

  if (
    !["sandbox", "production"].includes(process.env.ASAAS_ENV ?? "")
  ) {
    throw new Error(
      "Controle de acesso permitido somente no Sandbox",
    );
  }

  /* =================================================
     2. CONSULTAR ASSINATURA NO ASAAS
  ================================================= */

  const subscription =
    await asaasGet<AsaasSubscription>(
      `/subscriptions/${encodeURIComponent(
        subscriptionId,
      )}`,
    );

  if (
    subscription.id !== subscriptionId
  ) {
    throw new Error(
      "ID da assinatura divergente",
    );
  }

  /* =================================================
     3. CONSULTAR COBRANÇAS RECORRENTES
  ================================================= */

  const payments =
    await listSubscriptionPayments(
      subscriptionId,
    );

  /* =================================================
     4. LOCALIZAR ASSINATURA PELO PROPRIETÁRIO

     Não utilizamos:
       s.restaurant_id = r.id

     O vínculo principal é:
       s.owner_user_id = c.owner_user_id

     O restaurante do checkout é apenas
     uma referência da contratação inicial.
  ================================================= */

  const localResult =
    await pool.query<LocalSubscription>(
      `
      SELECT
        s.id,
        s.owner_user_id,
        s.status,
        s.monthly_price::float
          AS monthly_price,
        c.asaas_checkout_id

      FROM subscriptions s

      INNER JOIN asaas_checkout_sessions c
        ON c.subscription_id = s.id
       AND c.owner_user_id =
           s.owner_user_id
       AND c.asaas_subscription_id =
           s.asaas_subscription_id

      INNER JOIN restaurants checkout_r
        ON checkout_r.id = c.restaurant_id
       AND checkout_r.owner_user_id =
           s.owner_user_id

      WHERE s.asaas_subscription_id = $1
        AND c.asaas_customer_id = $2
        AND c.status = 'PAID'
      `,
      [
        subscriptionId,
        subscription.customer,
      ],
    );

  /* =================================================
     5. VALIDAR VÍNCULO LOCAL

     Exige exatamente uma assinatura
     associada ao checkout pago.
  ================================================= */

  if (localResult.rows.length !== 1) {
    return {
      decision: "REVIEW",
      applied: false,
      reason:
        "Vínculo local da assinatura exige revisão",
    };
  }

  const local =
    localResult.rows[0]!;

  /* =================================================
     6. VALIDAR STATUS E VALOR

     Assinaturas canceladas ou em estados
     inesperados não são reativadas aqui.
  ================================================= */

  if (
    (
      local.status !== "ACTIVE" &&
      local.status !== "OVERDUE"
    ) ||
    !sameMoney(
      local.monthly_price,
      subscription.value,
    )
  ) {
    return {
      decision: "REVIEW",
      applied: false,
      reason:
        "Assinatura local incompatível ou cancelada",
    };
  }

  /* =================================================
     7. CONFERIR VÍNCULO DAS COBRANÇAS

     Se o Asaas informar checkoutSession,
     precisa coincidir com o checkout pago.

     As cobranças recorrentes posteriores
     podem não trazer checkoutSession.
  ================================================= */

  for (const payment of payments) {
    if (
      payment.checkoutSession &&
      payment.checkoutSession !==
        local.asaas_checkout_id
    ) {
      return {
        decision: "REVIEW",
        applied: false,
        reason:
          "Cobrança vinculada a outro checkout",
      };
    }
  }

  /* =================================================
     8. AVALIAR HISTÓRICO FINANCEIRO

     Mantém:
     - Tolerância de três dias;
     - Cobranças pagas;
     - Cobranças vencidas;
     - Situações que exigem revisão.
  ================================================= */

  const decision =
    evaluateAsaasPaymentHistory(
      subscription,
      payments,
      todayInBrazil(),
      getGraceDays(),
    );

  /* =================================================
     9. RETORNAR DECISÃO

     Nenhuma atualização no banco acontece
     nesta função.
  ================================================= */

  return {
    ...decision,
    applied: false,
    reason:
      `${decision.reason} (simulação, sem alterações)`,
  };
}
