import type { PoolClient } from "pg";
import { getAsaasBillingBaseUrl } from "./asaasBillingGatewayConfig.js";

/**
 * Cancela SOMENTE cobrancas pre-geradas que foram registradas ao iniciar
 * PAUSE_PENDING. Exige assinatura INACTIVE no Asaas e guarda trilha de auditoria.
 * Nunca toca em cobrancas pagas nem na fatura que causou a suspensao.
 *
 * Uma requisicao DELETE com resultado incerto nunca e repetida automaticamente:
 * a proxima execucao consulta GET e, se continuar PENDING, exige revisao.
 */

type CleanupRow = {
  id: string;
  asaas_payment_id: string;
  original_due_date: Date | string | null;
  state: "PLANNED" | "DELETE_REQUESTED" | "APPLIED" | "REVIEW";
};
type GatewayPayment = {
  id: string;
  subscription?: string | null;
  customer: string;
  value: number;
  dueDate: string;
  status: string;
  deleted?: boolean;
};
type Page = { data: GatewayPayment[]; hasMore?: boolean };
export type CleanupOutcome = { done: boolean; reason: string; removed: number };

const ID = /^pay_[A-Za-z0-9]+$/;
const PAID = new Set(["CONFIRMED", "RECEIVED", "RECEIVED_IN_CASH"]);

// Asaas pode preservar status=PENDING e indicar exclusao via deleted=true.
function isDeleted(p: GatewayPayment): boolean {
  return p.deleted === true || p.status === "DELETED";
}

function equalMoney(a: number, b: number): boolean {
  return Number.isFinite(a) && Number.isFinite(b) && Math.round(a * 100) === Math.round(b * 100);
}
function validDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  return new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
}
function asDay(v: Date | string | null): string | null {
  if (!v) return null;
  return (v instanceof Date ? v.toISOString() : v).slice(0, 10);
}
async function gateway<T>(method: "GET" | "DELETE", path: string): Promise<T> {
  if (process.env.ASAAS_ENV !== "sandbox") throw new Error("Somente Sandbox");
  const key = process.env.ASAAS_API_KEY;
  if (!key) throw new Error("Chave Asaas ausente");
  const response = await fetch(`${getAsaasBillingBaseUrl()}${path}`, {
    method,
    headers: { access_token: key, Accept: "application/json", "User-Agent": "Serviu API" },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Asaas ${method}: HTTP ${response.status}`);
  return await response.json() as T;
}
async function payment(id: string): Promise<GatewayPayment> {
  if (!ID.test(id)) throw new Error("ID da cobranca invalido");
  return gateway<GatewayPayment>("GET", `/payments/${encodeURIComponent(id)}`);
}
async function listPayments(subscriptionId: string): Promise<GatewayPayment[]> {
  const found: GatewayPayment[] = [];
  for (let offset = 0; offset < 1000; offset += 100) {
    const page = await gateway<Page>("GET", `/subscriptions/${encodeURIComponent(subscriptionId)}/payments?limit=100&offset=${offset}`);
    if (!Array.isArray(page.data)) throw new Error("Lista Asaas invalida");
    found.push(...page.data);
    if (page.hasMore === false || (page.hasMore === undefined && page.data.length < 100)) return found;
  }
  throw new Error("Limite de cobrancas atingido; revisao manual");
}

async function record(client: PoolClient, id: string, state: CleanupRow["state"], gatewayStatus: string, message: string | null = null): Promise<void> {
  await client.query(`UPDATE asaas_future_invoice_cleanup
    SET state = $2, gateway_status = $3, error_message = $4, updated_at = NOW()
    WHERE id = $1`, [id, state, gatewayStatus, message]);
}

/**
 * Chamado somente DEPOIS que o Asaas confirmou INACTIVE e com o advisory
 * lock da assinatura mantido pelo orquestrador.
 */
export async function reconcileFutureInvoicesAfterPause(
  client: PoolClient,
  context: {
    localSubscriptionId: string;
    pauseEventId: string;
    asaasSubscriptionId: string;
    asaasCustomerId: string;
    expectedAmount: number;
    triggerPaymentId: string;
  },
): Promise<CleanupOutcome> {
  if (process.env.ASAAS_ENV !== "sandbox" ||
      process.env.ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED !== "true") {
    throw new Error("Conciliacao exige Sandbox e autorizacao explicita");
  }
  const rows = await client.query<CleanupRow>(`
    SELECT id, asaas_payment_id, original_due_date, state
    FROM asaas_future_invoice_cleanup
    WHERE subscription_id = $1 AND pause_event_id = $2
    ORDER BY id`, [context.localSubscriptionId, context.pauseEventId]);

  // Detecta faturas novas nao incluidas no plano original. Nunca as apaga.
  const all = await listPayments(context.asaasSubscriptionId);
  const planned = new Set(rows.rows.map(r => r.asaas_payment_id));
  const unexpected = all.filter(p =>
    p.id !== context.triggerPaymentId &&
    !isDeleted(p) && (p.status === "PENDING" || p.status === "OVERDUE") &&
    !planned.has(p.id)
  );
  if (unexpected.length > 0) {
    return { done: false, reason: `${unexpected.length} fatura(s) aberta(s) fora do plano de conciliacao`, removed: 0 };
  }
  // Nenhuma futura registrada e nenhuma outra aberta no Asaas:
  // a operacao antiga (com somente a fatura atrasada) continua valida.
  if (rows.rows.length === 0) {
    return { done: true, reason: "Nenhuma fatura futura para conciliar", removed: 0 };
  }

  const trigger = await payment(context.triggerPaymentId);
  if (trigger.id !== context.triggerPaymentId ||
      trigger.subscription !== context.asaasSubscriptionId ||
      trigger.customer !== context.asaasCustomerId ||
      !equalMoney(trigger.value, context.expectedAmount) ||
      !validDate(trigger.dueDate) ||
      isDeleted(trigger)) {
    return { done: false, reason: "Fatura responsavel pela suspensao inconsistente", removed: 0 };
  }

  // Nao inicia exclusoes se alguma outra fatura ja estiver paga ou invalida.
  for (const row of rows.rows) {
    if (row.state === "REVIEW") {
      const reviewed = await payment(row.asaas_payment_id);
      // Recuperacao segura: a propria API confirma que o DELETE anterior ja ocorreu.
      // Os demais vinculos/valores/datas continuam validados abaixo.
      if (!isDeleted(reviewed)) {
      return { done: false, reason: `Fatura ${row.asaas_payment_id} exige revisao`, removed: 0 };
      }
    }
    const p = await payment(row.asaas_payment_id);
    if (p.id !== row.asaas_payment_id ||
        p.subscription !== context.asaasSubscriptionId ||
        p.customer !== context.asaasCustomerId ||
        !equalMoney(p.value, context.expectedAmount) ||
        !validDate(p.dueDate) || p.dueDate <= trigger.dueDate ||
        (asDay(row.original_due_date) !== null && asDay(row.original_due_date) !== p.dueDate)) {
      await record(client, row.id, "REVIEW", p.status, "Cobranca incompatível com o plano");
      return { done: false, reason: `Fatura ${row.asaas_payment_id} inconsistente`, removed: 0 };
    }
    if (row.state === "APPLIED" && !isDeleted(p)) {
      await record(client, row.id, "REVIEW", p.status, "Fatura antes removida voltou a ficar ativa");
      return { done: false, reason: `Fatura ${p.id} foi restaurada no Asaas`, removed: 0 };
    }
    if (PAID.has(p.status) || (!isDeleted(p) && !["PENDING", "OVERDUE"].includes(p.status))) {
      await record(client, row.id, "REVIEW", p.status, "Estado nao cancelavel");
      return { done: false, reason: `Fatura ${p.id} nao pode ser removida automaticamente`, removed: 0 };
    }
    if (row.state === "DELETE_REQUESTED" && !isDeleted(p)) {
      await record(client, row.id, "REVIEW", p.status, "DELETE anterior incerto; nao repetir");
      return { done: false, reason: `DELETE de ${p.id} nao confirmado; revisao manual`, removed: 0 };
    }
  }

  let removed = 0;
  for (const row of rows.rows) {
    if (row.state === "APPLIED") continue;
    const p = await payment(row.asaas_payment_id);
    if (isDeleted(p)) {
      await record(client, row.id, "APPLIED", "DELETED");
      continue;
    }
    if (p.status !== "PENDING" && p.status !== "OVERDUE") {
      await record(client, row.id, "REVIEW", p.status, "Estado mudou antes do DELETE");
      return { done: false, reason: `Fatura ${p.id} mudou de estado`, removed };
    }
    const reserved = await client.query(`UPDATE asaas_future_invoice_cleanup
      SET state = 'DELETE_REQUESTED', original_due_date = $2::date,
          gateway_status = $3, updated_at = NOW() WHERE id = $1 AND state = 'PLANNED'`,
      [row.id, p.dueDate, p.status]);
    if (reserved.rowCount !== 1) {
      return { done: false, reason: `Concorrencia ao reservar exclusao de ${p.id}`, removed };
    }
    // Sem transacao aberta durante HTTP. Se houver timeout, o estado
    // DELETE_REQUESTED protege contra uma segunda exclusao automatica.
    try {
      await gateway<unknown>("DELETE", `/payments/${encodeURIComponent(p.id)}`);
    } catch (error) {
      return { done: false, reason: `DELETE inconclusivo para ${p.id}: ${String(error)}`, removed };
    }
    let confirmed: GatewayPayment;
    try {
      confirmed = await payment(p.id);
    } catch (error) {
      return { done: false, reason: `GET apos DELETE inconclusivo para ${p.id}: ${String(error)}`, removed };
    }
    if (!isDeleted(confirmed)) {
      await record(client, row.id, "REVIEW", confirmed.status, "Remocao nao confirmada");
      return { done: false, reason: `Asaas nao confirmou remocao de ${p.id}`, removed };
    }
    await record(client, row.id, "APPLIED", "DELETED");
    removed++;
  }
  return { done: true, reason: "Cobrancas pre-geradas conciliadas", removed };
}
