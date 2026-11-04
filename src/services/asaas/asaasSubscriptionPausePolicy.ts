/**
 * Politica pura: nenhuma chamada HTTP, acesso SQL ou escrita no Asaas.
 * Futuro orquestrador devera verificar ID do cliente, assinatura, valores
 * e idempotencia ANTES de aplicar a decisao na rede e no PostgreSQL.
 */
export type BillingPauseState =
  | "RUNNING"
  | "PAUSE_PENDING"
  | "PAUSED"
  | "RESUME_PENDING"
  | "REVIEW_REQUIRED";

export type BillingPauseAction =
  | "NONE"
  | "PAUSE"
  | "RESUME"
  | "REVIEW";

export type BillingPausePayment = {
  id: string;
  dueDate: string;
  status: string;
};

export type BillingPauseInput = {
  gatewayStatus: string;
  localState: BillingPauseState;
  payments: BillingPausePayment[];
  today: string;
  graceDays: number;
  pausePaymentId?: string | null;
};

export type BillingPauseDecision = {
  action: BillingPauseAction;
  reason: string;
  paymentId?: string;
  nextDueDate?: string;
};

const PAID = new Set(["CONFIRMED", "RECEIVED", "RECEIVED_IN_CASH"]);
const UNPAID = new Set(["PENDING", "OVERDUE"]);

function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value;
}

function addDays(value: string, days: number): string {
  const result = new Date(`${value}T00:00:00.000Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}

/** Um mes de calendario, ajustando p.ex. 31/01 para 28/02. */
export function addCalendarMonth(value: string): string {
  if (!isDate(value)) throw new Error("Data invalida");
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7)); // 1..12
  const day = Number(value.slice(8, 10));
  const targetYear = month === 12 ? year + 1 : year;
  const targetMonth = month === 12 ? 1 : month + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  return `${targetYear}-${String(targetMonth).padStart(2, "0")}-${String(Math.min(day, lastDay)).padStart(2, "0")}`;
}

/**
 * Politica acordada:
 * - 3 dias completos de tolerancia (se configurado graceDays=3).
 * - Ao suspender, a UNICA fatura vencida continua disponivel para pagamento.
 * - Sem novos ciclos enquanto o Asaas estiver INACTIVE.
 * - Quando essa fatura for paga e nenhuma outra estiver aberta, um novo mes
 *   comeca na data da REATIVACAO (today), sem cobranca adicional imediata.
 * - Pendencias multiplas / cobrancas futuras ja emitidas => revisao manual;
 *   nao apagar nem quitar automaticamente.
 * - Sem mudancas de rede ou banco aqui.
 */
export function decideBillingPause(input: BillingPauseInput): BillingPauseDecision {
  const { gatewayStatus, localState, payments, today, graceDays, pausePaymentId } = input;
  const review = (reason: string): BillingPauseDecision => ({ action: "REVIEW", reason });
  const none = (reason: string): BillingPauseDecision => ({ action: "NONE", reason });

  if (!isDate(today) || !Number.isInteger(graceDays) || graceDays < 0 || graceDays > 30) {
    return review("Data ou prazo de tolerancia invalidos");
  }
  if (!Array.isArray(payments) || payments.length === 0) {
    return review("Sem historico financeiro confiavel");
  }
  if (gatewayStatus !== "ACTIVE" && gatewayStatus !== "INACTIVE") {
    return review("Status da assinatura Asaas nao suportado");
  }

  const ids = new Set<string>();
  for (const p of payments) {
    if (!p.id || ids.has(p.id) || !isDate(p.dueDate) ||
      (!PAID.has(p.status) && !UNPAID.has(p.status))) {
      return review("Historico duplicado, invalido ou com status que exige revisao");
    }
    ids.add(p.id);
  }

  const open = payments.filter(p => UNPAID.has(p.status));
  const overdueBeyondGrace = open.filter(p => today > addDays(p.dueDate, graceDays));

  if (localState === "RUNNING") {
    if (gatewayStatus !== "ACTIVE") {
      return review("Banco indica ativo, mas a recorrencia esta inativa no Asaas");
    }
    if (overdueBeyondGrace.length === 0) {
      return none("Sem mensalidade fora da tolerancia");
    }
    // Uma fatura aberta; outras pendencias, inclusive futuras, impedem
    // automatizacao ate resolvermos o que o Asaas ja gerou.
    if (open.length !== 1) {
      return review("Multiplas cobrancas em aberto: revisar antes de suspender");
    }
    return {
      action: "PAUSE",
      reason: "Uma mensalidade ultrapassou a tolerancia",
      paymentId: open[0]!.id,
    };
  }

  if (localState === "PAUSED") {
    if (gatewayStatus !== "INACTIVE") {
      return review("Banco indica suspenso, mas o Asaas nao esta inativo");
    }
    if (!pausePaymentId) return review("Falta identificar a fatura que causou a suspensao");
    const trigger = payments.find(p => p.id === pausePaymentId);
    if (!trigger) return review("Fatura da suspensao nao encontrada no Asaas");
    if (UNPAID.has(trigger.status)) return none("Aguardando pagamento da fatura de reativacao");
    if (!PAID.has(trigger.status)) return review("Pagamento exige revisao");
    if (open.length !== 0) {
      return review("Existem outras cobrancas abertas; nao reativar automaticamente");
    }
    return {
      action: "RESUME",
      reason: "Fatura da suspensao paga; novo ciclo a partir da reativacao",
      paymentId: trigger.id,
      nextDueDate: addCalendarMonth(today),
    };
  }

  if (localState === "PAUSE_PENDING" || localState === "RESUME_PENDING") {
    return review("Operacao pendente: reconciliar resultado no Asaas antes de repetir");
  }

  return review("Assinatura marcada para revisao manual");
}
