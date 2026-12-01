import { pool } from "../../database/database.js";
import { getAsaasBillingBaseUrl } from "./asaasBillingGatewayConfig.js";
import {
  decideBillingPause,
  type BillingPauseDecision,
  type BillingPauseState,
} from "./asaasSubscriptionPausePolicy.js";

/**
 * Etapa 3: prévia SOMENTE LEITURA do ciclo de suspensão.
 * Nunca executa PUT no Asaas, UPDATE/INSERT no banco ou libera acesso.
 */

type GatewaySubscription = {
  id: string;
  customer: string;
  status: string;
  cycle: string;
  value: number;
  nextDueDate?: string | null;
};

type GatewayPayment = {
  id: string;
  subscription?: string | null;
  customer: string;
  status: string;
  value: number;
  dueDate: string;
  checkoutSession?: string | null;
};

type PaymentsPage = {
  data: GatewayPayment[];
  hasMore?: boolean;
};

type LocalRow = {
  id: string;
  owner_user_id: string;
  subscription_status: string;
  billing_pause_state: BillingPauseState;
  billing_pause_payment_id: string | null;
  monthly_price: number;
  asaas_customer_id: string;
  asaas_checkout_id: string;
};

export type PausePreview = BillingPauseDecision & {
  asaasSubscriptionId: string;
  localSubscriptionId?: string;
  localState?: BillingPauseState;
  gatewayStatus?: string;
  paymentCount?: number;
  applied: false;
};

const ID_PATTERN = /^sub_[A-Za-z0-9]+$/;
const PAYMENT_ID_PATTERN = /^pay_[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*$/;

function review(
  asaasSubscriptionId: string,
  reason: string,
): PausePreview {
  return {
    asaasSubscriptionId,
    action: "REVIEW",
    reason,
    applied: false,
  };
}

function sameMoney(a: number, b: number): boolean {
  return Number.isFinite(a) && Number.isFinite(b) &&
    Math.round(a * 100) === Math.round(b * 100);
}

function isDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value;
}

function todayBrazil(): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());

  const get = (type: string): string =>
    parts.find(part => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function getGraceDays(): number {
  const n = Number(process.env.ASAAS_ACCESS_GRACE_DAYS ?? "3");
  if (!Number.isInteger(n) || n < 0 || n > 30) {
    throw new Error("ASAAS_ACCESS_GRACE_DAYS deve estar entre 0 e 30");
  }
  return n;
}

async function asaasGet<T>(path: string): Promise<T> {
  if (process.env.ASAAS_ENV !== "sandbox") {
    throw new Error("Prévia permitida somente no Asaas Sandbox");
  }
  const apiKey = process.env.ASAAS_API_KEY;
  if (!apiKey) throw new Error("ASAAS_API_KEY não configurada");

  const response = await fetch(`${getAsaasBillingBaseUrl()}${path}`, {
    method: "GET",
    headers: {
      access_token: apiKey,
      Accept: "application/json",
      "User-Agent": "Serviu API",
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw new Error(`Asaas GET falhou (HTTP ${response.status})`);
  }
  return (await response.json()) as T;
}

async function listPayments(subscriptionId: string): Promise<GatewayPayment[]> {
  const all: GatewayPayment[] = [];
  for (let offset = 0; offset < 1000; offset += 100) {
    const path = `/subscriptions/${encodeURIComponent(subscriptionId)}/payments?limit=100&offset=${offset}`;
    const page = await asaasGet<PaymentsPage>(path);
    if (!Array.isArray(page.data)) {
      throw new Error("Lista de cobranças inválida no Asaas");
    }
    all.push(...page.data);
    if (page.hasMore === false ||
        (page.hasMore === undefined && page.data.length < 100)) {
      return all;
    }
  }
  throw new Error("Mais de 1000 cobranças: revisão manual necessária");
}

export async function previewAsaasBillingPause(
  asaasSubscriptionId: string,
  options?: { testToday?: string },
): Promise<PausePreview> {
  if (!ID_PATTERN.test(asaasSubscriptionId)) {
    throw new Error("ID de assinatura Asaas inválido");
  }
  if (process.env.ASAAS_ENV !== "sandbox") {
    throw new Error("Prévia permitida somente no Asaas Sandbox");
  }

  const localResult = await pool.query<LocalRow>(`
    SELECT
      s.id,
      s.owner_user_id,
      s.status AS subscription_status,
      s.billing_pause_state,
      s.billing_pause_payment_id,
      s.monthly_price::float AS monthly_price,
      c.asaas_customer_id,
      c.asaas_checkout_id
    FROM subscriptions s
    INNER JOIN asaas_checkout_sessions c
      ON c.subscription_id = s.id
     AND c.owner_user_id = s.owner_user_id
     AND c.asaas_subscription_id = s.asaas_subscription_id
    INNER JOIN restaurants checkout_r
      ON checkout_r.id = c.restaurant_id
     AND checkout_r.owner_user_id = s.owner_user_id
    WHERE s.asaas_subscription_id = $1
      AND s.status IN ('ACTIVE', 'OVERDUE')
      AND c.status = 'PAID'
      AND c.asaas_customer_id IS NOT NULL
      AND c.asaas_checkout_id IS NOT NULL
  `, [asaasSubscriptionId]);

  if (localResult.rows.length !== 1) {
    return review(asaasSubscriptionId, "Assinatura/checkout local ausente ou ambíguo");
  }

  const local = localResult.rows[0]!;
  const gateway = await asaasGet<GatewaySubscription>(
    `/subscriptions/${encodeURIComponent(asaasSubscriptionId)}`,
  );

  if (gateway.id !== asaasSubscriptionId ||
      gateway.customer !== local.asaas_customer_id ||
      gateway.cycle !== "MONTHLY" ||
      !sameMoney(gateway.value, local.monthly_price)) {
    return review(asaasSubscriptionId, "Dados locais não conferem com a assinatura Asaas");
  }

  const payments = await listPayments(asaasSubscriptionId);
  const seen = new Set<string>();

  for (const payment of payments) {
    if (!PAYMENT_ID_PATTERN.test(payment.id) || seen.has(payment.id) ||
        payment.subscription !== gateway.id ||
        payment.customer !== gateway.customer ||
        !sameMoney(payment.value, gateway.value) ||
        !isDate(payment.dueDate) ||
        (payment.checkoutSession !== null &&
         payment.checkoutSession !== undefined &&
         payment.checkoutSession !== local.asaas_checkout_id)) {
      return review(asaasSubscriptionId, "Cobrança Asaas inconsistente/duplicada");
    }
    seen.add(payment.id);
  }

  const decision = decideBillingPause({
    gatewayStatus: gateway.status,
    localState: local.billing_pause_state,
    payments: payments.map(p => ({
      id: p.id,
      dueDate: p.dueDate,
      status: p.status,
    })),
    today: options?.testToday && isDate(options.testToday) ? options.testToday : todayBrazil(),
    graceDays: getGraceDays(),
    pausePaymentId: local.billing_pause_payment_id,
  });

  // Caso antigo: a prévia nunca deve sugerir reativação quando
  // a situação financeira local não for OVERDUE.
  if (decision.action === "RESUME" && local.subscription_status !== "OVERDUE") {
    return review(asaasSubscriptionId, "Reativação exige assinatura local OVERDUE");
  }

  return {
    ...decision,
    asaasSubscriptionId,
    localSubscriptionId: local.id,
    localState: local.billing_pause_state,
    gatewayStatus: gateway.status,
    paymentCount: payments.length,
    applied: false,
  };
}
