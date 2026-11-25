/**
 * Política pura de suspensão do Serviu.
 * Não acessa banco, não chama Asaas e não cancela cobranças.
 *
 * Cobranças PENDING com vencimento futuro NÃO caracterizam inadimplência.
 * Se houver atraso além da tolerância e outras cobranças abertas,
 * retornar REVIEW: primeiro é necessário conciliar as futuras, pois
 * alterar a assinatura para INACTIVE não cancela as cobranças existentes.
 */
export type BillingPauseState =
  | "RUNNING"
  | "PAUSE_PENDING"
  | "PAUSED"
  | "RESUME_PENDING"
  | "REVIEW_REQUIRED";

export type BillingPauseAction = "NONE" | "PAUSE" | "RESUME" | "REVIEW";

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
  /** Apenas diagnóstico; estes IDs NUNCA autorizam exclusão automática. */
  futurePendingPaymentIds?: string[];
};

const PAID = new Set(["CONFIRMED", "RECEIVED", "RECEIVED_IN_CASH"]);
const UNPAID = new Set(["PENDING", "OVERDUE"]);
// Se o gateway listar faturas excluídas, preservá-las no histórico sem
// tratá-las como dívida. O motivo da exclusão deverá ser auditado à parte.
const REMOVED = new Set(["DELETED"]);

function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function addDays(value: string, days: number): string {
  const result = new Date(`${value}T00:00:00.000Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}

/** Um mês de calendário; 31/01 vira 28/02 ou 29/02 em ano bissexto. */
export function addCalendarMonth(value: string): string {
  if (!isDate(value)) throw new Error("Data invalida");
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const targetYear = month === 12 ? year + 1 : year;
  const targetMonth = month === 12 ? 1 : month + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  return `${targetYear}-${String(targetMonth).padStart(2, "0")}-${String(Math.min(day, lastDay)).padStart(2, "0")}`;
}

export function decideBillingPause(input: BillingPauseInput): BillingPauseDecision {
  const { gatewayStatus, localState, payments, today, graceDays, pausePaymentId } = input;
  const review = (reason: string, futurePendingPaymentIds: string[] = []): BillingPauseDecision => ({
    action: "REVIEW", reason, futurePendingPaymentIds,
  });
  const none = (reason: string, futurePendingPaymentIds: string[] = []): BillingPauseDecision => ({
    action: "NONE", reason, futurePendingPaymentIds,
  });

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
  const dueDates = new Set<string>();
  for (const p of payments) {
    if (!p.id || ids.has(p.id) || !isDate(p.dueDate) || dueDates.has(p.dueDate) ||
        (!PAID.has(p.status) && !UNPAID.has(p.status) && !REMOVED.has(p.status))) {
      return review("Historico duplicado, invalido ou com status que exige revisao");
    }
    ids.add(p.id);
    dueDates.add(p.dueDate);
  }

  const open = payments.filter(p => UNPAID.has(p.status));
  const future = open.filter(p => p.dueDate > today)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const futureIds = future.map(p => p.id);
  const overdueBeyondGrace = open.filter(p => today > addDays(p.dueDate, graceDays));

  if (localState === "RUNNING") {
    if (gatewayStatus !== "ACTIVE") {
      return review("Banco indica ativo, mas a recorrencia esta inativa no Asaas", futureIds);
    }
    // Faturas futuras não são atraso. A geração antecipada de carnê,
    // por si só, NÃO deve bloquear o serviço ou suspender a assinatura.
    if (overdueBeyondGrace.length === 0) {
      return none(future.length > 0
        ? `Sem atraso alem da tolerancia; ${future.length} cobranca(s) futura(s) em aberto (nao cancelar enquanto RUNNING)`
        : "Sem mensalidade fora da tolerancia", futureIds);
    }

    // A suspensão exige identificar uma única fatura que será usada
    // posteriormente para reativar. Outras cobranças devem ser
    // conciliadas antes, com auditoria, sem apagar nenhuma automaticamente.
    if (overdueBeyondGrace.length > 1) {
      return review("Varias mensalidades ultrapassaram a tolerancia; conciliacao manual obrigatoria", futureIds);
    }
    // Uma unica fatura antiga pode provocar a suspensao, mesmo que o
    // Asaas ja tenha emitido cobrancas de meses futuros. A operacao
    // registra essas futuras antes do PUT e so conclui PAUSED depois
    // da conciliacao individual e auditada das faturas.
    const cause = overdueBeyondGrace[0]!;
    const otherOpen = open.filter(p => p.id !== cause.id);
    if (otherOpen.some(p => p.dueDate <= today)) {
      return review("Outra mensalidade ja venceu; revisao antes da suspensao", futureIds);
    }
    return {
      action: "PAUSE",
      reason: futureIds.length
        ? `Mensalidade atrasada; ${futureIds.length} futura(s) exigem conciliacao auditada`
        : "Uma mensalidade ultrapassou a tolerancia",
      paymentId: cause.id,
      futurePendingPaymentIds: futureIds,
    };
  }

  if (localState === "PAUSED") {
    if (gatewayStatus !== "INACTIVE") {
      return review("Banco indica suspenso, mas o Asaas nao esta inativo", futureIds);
    }
    if (!pausePaymentId) return review("Falta identificar a fatura que causou a suspensao", futureIds);
    const trigger = payments.find(p => p.id === pausePaymentId);
    if (!trigger) return review("Fatura da suspensao nao encontrada no Asaas", futureIds);
    if (REMOVED.has(trigger.status)) return review("Fatura responsavel pela suspensao foi removida; revisar", futureIds);

    const otherOpen = open.filter(p => p.id !== trigger.id);
    // Uma assinatura INACTIVE continua podendo ter cobranças antigas
    // abertas. Elas impedem retomar um ciclo novo sem reconciliação.
    if (otherOpen.length > 0) {
      return review(
        `${otherOpen.length} cobranca(s) adicional(is) em aberto durante a suspensao. ` +
        "Conciliar antes de reativar, sem alterar faturas pagas",
        futureIds,
      );
    }
    if (UNPAID.has(trigger.status)) {
      return none("Aguardando pagamento da fatura de reativacao", futureIds);
    }
    if (!PAID.has(trigger.status)) return review("Pagamento exige revisao", futureIds);
    return {
      action: "RESUME",
      reason: "Fatura da suspensao paga; novo ciclo a partir da reativacao",
      paymentId: trigger.id,
      nextDueDate: addCalendarMonth(today),
      futurePendingPaymentIds: [],
    };
  }

  if (localState === "PAUSE_PENDING" || localState === "RESUME_PENDING") {
    return review("Operacao pendente: reconciliar resultado no Asaas antes de repetir", futureIds);
  }
  return review("Assinatura marcada para revisao manual", futureIds);
}
