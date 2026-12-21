import {noActiveMethodChangeLocked} from './asaasPaymentMethodLegacyIsolation.js';
import { assertProductionPixBinding } from "./asaasPixProductionPilotProof.js";
import { pixMutationAllowed } from "./asaasPixProductionPilotPolicy.js";
import { pool } from "../../database/database.js";
import { asaasRequest } from "./asaasClient.js";

/**
 * Sincroniza cobranças PIX mensais avulsas do Serviu usando o evento já
 * autenticado e armazenado em asaas_webhook_events.
 *
 * V1: Sandbox somente; não gera cobranças, não altera assinaturas ou restaurantes.
 * Não concede acesso: a política de acesso PIX será integrada separadamente.
 *
 * Invoque a partir do worker de recuperação ANTES de tentar tratar um evento
 * sem subscription como cobrança recorrente. Não acione em Production.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAYMENT_ID = /^pay_[A-Za-z0-9_]+$/;
const ORIGIN = "SERVIU_PIX_MONTHLY_V1";

type RemotePayment = {
  id: string;
  customer: string;
  externalReference?: string | null;
  billingType: string;
  subscription?: string | null;
  checkoutSession?: string | null;
  value: number;
  dueDate: string;
  status: string;
  deleted?: boolean;
  invoiceUrl?: string | null;
  paymentDate?: string | null;
  clientPaymentDate?: string | null;
  confirmedDate?: string | null;
};

type LocalRow = {
  id: string;
  owner_user_id: string;
  subscription_id: string;
  amount: string;
  due_date: string;
  status: string;
  gateway_provider: string;
  gateway_payment_id: string | null;
  gateway_response: { origin?: string; stage?: string; pixSwitchPhase?: string; pixSwitchIntentId?: string } | null;
  asaas_subscription_id: string | null;
  asaas_customer_id: string | null;
};

type State = "PAID" | "PENDING" | "OVERDUE" | "CANCELED";
export type PixWebhookSyncResult =
  | { decision: "PROCESSED" | "ALREADY_PROCESSED"; paymentId: string; status?: State }
  | { decision: "DEFERRED" | "REVIEW"; reason: string };

function cents(value: string | number): number | null {
  const str = String(value);
  if (!/^\d+(?:\.\d{1,2})?$/.test(str)) return null;
  const [whole, fraction = ""] = str.split(".");
  const result = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(result) ? result : null;
}

function stateFor(status: string): State | null {
  switch (status) {
    case "CONFIRMED":
    case "RECEIVED":
    case "RECEIVED_IN_CASH": return "PAID";
    case "PENDING": return "PENDING";
    case "OVERDUE": return "OVERDUE";
    case "DELETED": return "CANCELED";
    // REFUNDED, CHARGEBACK, PARTIALLY_REFUNDED e estados desconhecidos:
    // nunca alterar automaticamente o acesso nem fazer downgrade de PAID.
    default: return null;
  }
}

const LOOKUP = `
  SELECT p.id, p.owner_user_id, p.subscription_id, p.amount::text,
         p.due_date::text, p.status, p.gateway_provider, p.gateway_payment_id,
         p.gateway_response, s.asaas_subscription_id, u.asaas_customer_id
    FROM payments p
    JOIN subscriptions s ON s.id = p.subscription_id
      AND s.owner_user_id = p.owner_user_id
    JOIN users u ON u.id = p.owner_user_id
      AND u.role = 'RESTAURANT_OWNER'
   WHERE (p.id = $1::uuid OR p.gateway_payment_id = $2)
     AND p.gateway_provider = 'ASAAS'
`;

/** Retorna DEFERRED para eventos sem vínculo, preservando-os na inbox. */
export async function syncAsaasPixMonthlyWebhook(
  eventId: string,
  asaasPaymentId: string,
): Promise<PixWebhookSyncResult> {
  if (!pixMutationAllowed() ||
      process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED !== "true") {
    return { decision: "DEFERRED", reason: "PIX mensal não habilitado no Sandbox" };
  }
  if (!eventId || eventId.length > 200 || !PAYMENT_ID.test(asaasPaymentId)) {
    return { decision: "REVIEW", reason: "Evento ou cobrança Asaas inválida" };
  }

  if(process.env.ASAAS_ENV==="production"){
    try{await assertProductionPixBinding({remoteId:asaasPaymentId,mode:"linked"});}catch{return {decision:"DEFERRED",reason:"Vinculo Production ausente"};}
  }
  // Nunca confiar no status enviado pelo webhook: consultar o gateway.
  const remote = await asaasRequest<RemotePayment>(
    `/payments/${encodeURIComponent(asaasPaymentId)}`,
    { method: "GET" },
  );
  if (remote?.id !== asaasPaymentId || !UUID.test(remote.externalReference ?? "") ||
      remote.billingType !== "PIX" || remote.subscription || remote.checkoutSession) {
    return { decision: "DEFERRED", reason: "Pagamento não corresponde a PIX mensal avulso" };
  }
  // Asaas can report a removed charge with its original unpaid status.
  // Never treat a deleted payment with payment evidence as an unpaid cancellation.
  const deleted = remote.deleted === true || remote.status === "DELETED";
  if (deleted && (!["PENDING", "OVERDUE", "DELETED"].includes(remote.status) ||
      remote.paymentDate || remote.clientPaymentDate || remote.confirmedDate)) {
    return { decision: "REVIEW", reason: "Cobrança removida com estado financeiro divergente" };
  }
  const nextState = deleted ? "CANCELED" : stateFor(remote.status);
  if(process.env.ASAAS_ENV==="production" && remote.status==="RECEIVED_IN_CASH")return {decision:"REVIEW",reason:"Baixa manual exige revisao"};
  if (!nextState) {
    return { decision: "REVIEW", reason: `Status Asaas ${remote.status} exige revisão` };
  }
  const localId = remote.externalReference!;
  const found = await pool.query<LocalRow>(LOOKUP, [localId, remote.id]);
  if (found.rows.length !== 1) {
    return { decision: "DEFERRED", reason: "Reserva PIX ausente ou ambígua" };
  }
  const snapshot = found.rows[0]!;
  if(!pixMutationAllowed(snapshot.owner_user_id))return {decision:"DEFERRED",reason:"Owner fora do piloto"};
  if (snapshot.gateway_response?.origin !== ORIGIN ||
      snapshot.gateway_response.stage !== "LINKED" ||
      snapshot.gateway_payment_id !== remote.id ||
      snapshot.asaas_subscription_id !== null ||
      snapshot.asaas_customer_id !== remote.customer ||
      snapshot.due_date !== remote.dueDate ||
      cents(snapshot.amount) === null ||
      cents(snapshot.amount) !== cents(remote.value)) {
    return { decision: "REVIEW", reason: "Vínculo ou valor PIX divergente" };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Mesma ordem de locks dos demais serviços financeiros: owner -> assinatura -> pagamento.
    const owner = await client.query(
      "SELECT id FROM users WHERE id = $1 AND role = 'RESTAURANT_OWNER' FOR UPDATE",
      [snapshot.owner_user_id],
    );
    if (owner.rowCount !== 1) {
      await client.query("ROLLBACK");
      return { decision: "REVIEW", reason: "Proprietário não localizado" };
    }
    if(!await noActiveMethodChangeLocked(client,snapshot.owner_user_id)){await client.query("ROLLBACK");return {decision:"DEFERRED",reason:"Troca em conciliacao"};}
    const subscription = await client.query(
      "SELECT id FROM subscriptions WHERE id = $1 AND owner_user_id = $2 AND asaas_subscription_id IS NULL FOR UPDATE",
      [snapshot.subscription_id, snapshot.owner_user_id],
    );
    if (subscription.rowCount !== 1) {
      await client.query("ROLLBACK");
      return { decision: "REVIEW", reason: "Assinatura PIX mudou" };
    }
    const lock = await client.query<LocalRow>(`${LOOKUP} FOR UPDATE OF p`, [localId, remote.id]);
    const row = lock.rows[0];
    if (lock.rows.length !== 1 || !row ||
        row.id !== snapshot.id || row.owner_user_id !== snapshot.owner_user_id ||
        row.subscription_id !== snapshot.subscription_id ||
        row.gateway_payment_id !== remote.id ||
        row.gateway_response?.origin !== ORIGIN || row.gateway_response.stage !== "LINKED" ||
        row.asaas_customer_id !== remote.customer ||
        row.asaas_subscription_id !== null ||
        row.due_date !== remote.dueDate || cents(row.amount) !== cents(remote.value)) {
      await client.query("ROLLBACK");
      return { decision: "REVIEW", reason: "Vínculo PIX alterado durante sincronização" };
    }

    // The method-switch executor owns this invoice while removal/restoration
    // is unresolved. In particular, a delayed PAYMENT_DELETED cannot cancel
    // the restored PIX. Re-read under the row lock before writing.
    if ((row.gateway_response?.pixSwitchIntentId &&
         (row.gateway_response.pixSwitchPhase !== "RESTORED" || deleted)) ||
        row.gateway_response?.pixSwitchIntentId !== snapshot.gateway_response?.pixSwitchIntentId ||
        row.gateway_response?.pixSwitchPhase !== snapshot.gateway_response?.pixSwitchPhase) {
      await client.query("ROLLBACK");
      return { decision: "REVIEW", reason: "Substituição de fatura PIX em conciliação" };
    }

    const inbox = await client.query<{ processed_at: Date | null }>(
      "SELECT processed_at FROM asaas_webhook_events WHERE event_id = $1 FOR UPDATE",
      [eventId],
    );
    if (inbox.rowCount !== 1) {
      await client.query("ROLLBACK");
      return { decision: "REVIEW", reason: "Evento ausente da inbox" };
    }
    if (inbox.rows[0]!.processed_at) {
      await client.query("COMMIT");
      return { decision: "ALREADY_PROCESSED", paymentId: row.id };
    }
    if ((row.status === "PAID" && nextState !== "PAID") ||
        (row.status === "CANCELED" && nextState !== "CANCELED")) {
      await client.query("ROLLBACK");
      return { decision: "REVIEW", reason: "Transição financeira sensível" };
    }

    const paidAt = nextState === "PAID"
      ? (remote.paymentDate ?? remote.clientPaymentDate ?? remote.confirmedDate ?? null)
      : null;
    await client.query(`
      UPDATE payments
         SET status = $2,
             paid_at = CASE WHEN $6::boolean
               THEN COALESCE(paid_at, $3::timestamptz, NOW()) ELSE NULL END,
             gateway_status = $4,
             gateway_invoice_url = COALESCE($5, gateway_invoice_url),
             gateway_updated_at = NOW(), updated_at = NOW()
       WHERE id = $1
    `, [row.id, nextState, paidAt, deleted ? 'DELETED' : remote.status, remote.invoiceUrl ?? null, nextState === "PAID"]);
    await client.query(
      "UPDATE asaas_webhook_events SET processed_at = NOW() WHERE event_id = $1 AND processed_at IS NULL",
      [eventId],
    );
    await client.query("COMMIT");
    return { decision: "PROCESSED", paymentId: row.id, status: nextState };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

