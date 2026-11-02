import { pool } from "../../database/database.js";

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
};

type PaymentPage = {
  data: AsaasPayment[];
  hasMore?: boolean;
};

type LocalSubscription = {
  id: string;
  status: string;
  restaurant_id: string;
  restaurant_status: string;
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

const BASE_URL = "https://api-sandbox.asaas.com/v3";

const PAID_STATUSES = new Set([
  "CONFIRMED",
  "RECEIVED",
  "RECEIVED_IN_CASH",
]);

const UNPAID_STATUSES = new Set([
  "PENDING",
  "OVERDUE",
]);

function sameMoney(a: number, b: number): boolean {
  return (
    Number.isFinite(a) &&
    Number.isFinite(b) &&
    Math.round(a * 100) === Math.round(b * 100)
  );
}

function isDate(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value)
  ) {
    return false;
  }

  const parsed = new Date(`${value}T00:00:00Z`);

  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

function todayInBrazil(): string {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Fortaleza",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  const parts = formatter.formatToParts(new Date());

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

function addDays(date: string, days: number): string {
  const timestamp =
    Date.parse(`${date}T00:00:00Z`) +
    days * 86400000;

  return new Date(timestamp).toISOString().slice(0, 10);
}

function getGraceDays(): number {
  const value = Number(
    process.env.ASAAS_ACCESS_GRACE_DAYS ?? "3",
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

async function asaasGet<T>(path: string): Promise<T> {
  if (process.env.ASAAS_ENV !== "sandbox") {
    throw new Error(
      "Consulta de acesso permitida somente no Sandbox",
    );
  }

  const apiKey = process.env.ASAAS_API_KEY;

  if (!apiKey) {
    throw new Error("ASAAS_API_KEY não configurada");
  }

  const response = await fetch(`${BASE_URL}${path}`, {
    method: "GET",
    headers: {
      access_token: apiKey,
      Accept: "application/json",
      "User-Agent": "Serviu API",
    },
    signal: AbortSignal.timeout(15000),
  });

  if (!response.ok) {
    throw new Error(
      `Falha na API Asaas: HTTP ${response.status}`,
    );
  }

  return (await response.json()) as T;
}

async function listSubscriptionPayments(
  subscriptionId: string,
): Promise<AsaasPayment[]> {
  const payments: AsaasPayment[] = [];

  for (let page = 0; page < 10; page++) {
    const offset = page * 100;

    const path =
      `/subscriptions/${encodeURIComponent(subscriptionId)}` +
      `/payments?limit=100&offset=${offset}`;

    const response = await asaasGet<PaymentPage>(path);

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

/**
 * Regra pura de decisão financeira.
 *
 * Pode ser testada com dados fictícios,
 * sem acessar o banco e sem chamar a API.
 */
export function evaluateAsaasPaymentHistory(
  subscription: AsaasSubscription,
  payments: AsaasPayment[],
  today: string,
  graceDays: number,
): AccessResult {
  if (!isDate(today)) {
    throw new Error("Data de referência inválida");
  }

  if (
    !Number.isInteger(graceDays) ||
    graceDays < 0 ||
    graceDays > 30
  ) {
    throw new Error("Tolerância inválida");
  }

  if (
    subscription.status !== "ACTIVE" ||
    subscription.cycle !== "MONTHLY"
  ) {
    return {
      decision: "REVIEW",
      applied: false,
      reason: "Assinatura Asaas exige revisão",
    };
  }

  if (payments.length === 0) {
    return {
      decision: "UNCHANGED",
      applied: false,
      reason: "Assinatura sem cobranças para avaliar",
    };
  }

  const paymentIds = new Set<string>();
  const dueDates = new Set<string>();

  for (const payment of payments) {
    if (
      !payment.id ||
      paymentIds.has(payment.id) ||
      !isDate(payment.dueDate) ||
      payment.subscription !== subscription.id ||
      payment.customer !== subscription.customer ||
      !sameMoney(payment.value, subscription.value)
    ) {
      return {
        decision: "REVIEW",
        applied: false,
        reason: "Histórico possui cobrança inconsistente",
      };
    }

    paymentIds.add(payment.id);

    if (dueDates.has(payment.dueDate)) {
      return {
        decision: "REVIEW",
        applied: false,
        reason: "Cobranças duplicadas no mesmo vencimento",
      };
    }

    dueDates.add(payment.dueDate);
  }

  const duePayments = payments
    .filter((payment) => payment.dueDate <= today)
    .sort((a, b) =>
      a.dueDate.localeCompare(b.dueDate),
    );

  if (duePayments.length === 0) {
    return {
      decision: "UNCHANGED",
      applied: false,
      reason: "Nenhuma cobrança com vencimento alcançado",
    };
  }

  // Primeiro identificar estornos, chargebacks
  // ou estados financeiros ainda não suportados.
  for (const payment of duePayments) {
    if (
      !PAID_STATUSES.has(payment.status) &&
      !UNPAID_STATUSES.has(payment.status)
    ) {
      return {
        decision: "REVIEW",
        applied: false,
        reason: `Cobrança ${payment.id} com status ${payment.status} exige revisão`,
        paymentId: payment.id,
        dueDate: payment.dueDate,
      };
    }
  }

  // Verificar TODAS as mensalidades vencidas,
  // não somente a mais recente.
  for (const payment of duePayments) {
    if (!UNPAID_STATUSES.has(payment.status)) {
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

  const unpaidWithinGrace = duePayments.find(
    (payment) => UNPAID_STATUSES.has(payment.status),
  );

  if (unpaidWithinGrace) {
    return {
      decision: "UNCHANGED",
      applied: false,
      reason:
        "Existe mensalidade pendente dentro da tolerância",
      paymentId: unpaidWithinGrace.id,
      dueDate: unpaidWithinGrace.dueDate,
    };
  }

  const latest = duePayments[duePayments.length - 1]!;

  return {
    decision: "ACTIVE",
    applied: false,
    reason: "Todas as mensalidades vencidas estão pagas",
    paymentId: latest.id,
    dueDate: latest.dueDate,
  };
}

/**
 * Consulta o Asaas e o banco local.
 *
 * Nesta etapa funciona SOMENTE em simulação.
 * Não bloqueia, não desbloqueia e não atualiza
 * o status das assinaturas.
 */
export async function reconcileAsaasSubscriptionAccess(
  subscriptionId: string,
): Promise<AccessResult> {
  if (!/^sub_[A-Za-z0-9]+$/.test(subscriptionId)) {
    throw new Error("ID de assinatura Asaas inválido");
  }

  if (process.env.ASAAS_ENV !== "sandbox") {
    throw new Error(
      "Controle de acesso permitido somente no Sandbox",
    );
  }


  const subscription = await asaasGet<AsaasSubscription>(
    `/subscriptions/${encodeURIComponent(subscriptionId)}`,
  );

  if (subscription.id !== subscriptionId) {
    throw new Error("ID da assinatura divergente");
  }

  const payments = await listSubscriptionPayments(
    subscriptionId,
  );

  const localResult = await pool.query<LocalSubscription>(
    `
    SELECT
      s.id,
      s.status,
      s.restaurant_id,
      s.monthly_price::float AS monthly_price,
      r.status AS restaurant_status,
      c.asaas_checkout_id
    FROM subscriptions s

    JOIN restaurants r
      ON r.id = s.restaurant_id
     AND r.owner_user_id = s.owner_user_id

    JOIN asaas_checkout_sessions c
      ON c.subscription_id = s.id
     AND c.asaas_subscription_id = s.asaas_subscription_id
     AND c.restaurant_id = s.restaurant_id
     AND c.owner_user_id = s.owner_user_id

    WHERE s.asaas_subscription_id = $1
      AND c.asaas_customer_id = $2
      AND c.status = 'PAID'
    `,
    [subscriptionId, subscription.customer],
  );

  if (localResult.rows.length !== 1) {
    return {
      decision: "REVIEW",
      applied: false,
      reason: "Vínculo local da assinatura exige revisão",
    };
  }

  const local = localResult.rows[0]!;

  if (
    local.status === "CANCELED" ||
    !sameMoney(local.monthly_price, subscription.value)
  ) {
    return {
      decision: "REVIEW",
      applied: false,
      reason: "Assinatura local incompatível ou cancelada",
    };
  }

  for (const payment of payments) {
    if (
      payment.checkoutSession &&
      payment.checkoutSession !== local.asaas_checkout_id
    ) {
      return {
        decision: "REVIEW",
        applied: false,
        reason: "Cobrança vinculada a outro checkout",
      };
    }
  }

  const decision = evaluateAsaasPaymentHistory(
    subscription,
    payments,
    todayInBrazil(),
    getGraceDays(),
  );

  return {
    ...decision,
    applied: false,
    reason: `${decision.reason} (simulação, sem alterações)`,
  };
}