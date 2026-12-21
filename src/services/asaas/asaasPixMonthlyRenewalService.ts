import {noActiveMethodChangeLocked} from './asaasPaymentMethodLegacyIsolation.js';
import { assertProductionPixDatabase } from "./asaasPixProductionPilotProof.js";
import { pixMutationAllowed,productionPixPilotOwner } from "./asaasPixProductionPilotPolicy.js";
import { pool } from "../../database/database.js";

/**
 * Aplica UMA competencia PIX ja confirmada ao periodo da assinatura.
 * V1: somente Sandbox, invocacao explicita, sem desbloquear restaurantes.
 * O sincronizador do webhook e responsavel por verificar o pagamento no Asaas.
 */
const ORIGIN = "SERVIU_PIX_MONTHLY_V1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type InitialPayment = {
  id: string;
  owner_user_id: string;
  subscription_id: string;
};

type LockedPayment = {
  id: string;
  owner_user_id: string;
  subscription_id: string;
  status: string;
  due_date: string;
  paid_at: Date | null;
  gateway_provider: string;
  gateway_payment_id: string | null;
  gateway_response: {
    origin?: string;
    stage?: string;
    pixRenewalAppliedAt?: string;
  } | null;
};

type LockedSubscription = {
  id: string;
  status: string;
  next_billing_date: string;
  asaas_subscription_id: string | null;
  next_period_date: string;
  can_activate: boolean;
};

export type PixMonthlyRenewalResult =
  | { decision: "APPLIED" | "ALREADY_APPLIED"; paymentId: string; nextBillingDate?: string }
  | { decision: "DEFERRED" | "REVIEW"; reason: string };

export type PixMonthlyRenewalExpectedBinding = {
  ownerId: string; subscriptionId: string; gatewayPaymentId: string;
  customerId: string; amount: string; dueDate: string;
};

export async function applyAsaasPixMonthlyRenewal(
  localPaymentId: string,
  expected?: PixMonthlyRenewalExpectedBinding,
): Promise<PixMonthlyRenewalResult> {
  if (
    !pixMutationAllowed(expected?.ownerId) ||
    process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED !== "true" ||
    process.env.ASAAS_PIX_MONTHLY_RENEWAL_ENABLED !== "true"
  ) {
    return { decision: "DEFERRED", reason: "Renovacao PIX nao autorizada neste ambiente" };
  }

  if (!UUID.test(localPaymentId)) {
    return { decision: "REVIEW", reason: "Identificador de pagamento invalido" };
  }

  if(process.env.ASAAS_ENV==="production" && (!expected || expected.ownerId!==productionPixPilotOwner())) return {decision:"DEFERRED",reason:"Prova remota do piloto obrigatoria"};
  await assertProductionPixDatabase(expected?.ownerId);

  // Descoberta anterior a transacao, exclusivamente para obter a ordem de locks.
  const initial = await pool.query<InitialPayment>(
    `SELECT id, owner_user_id, subscription_id FROM payments WHERE id = $1`,
    [localPaymentId],
  );
  if (initial.rows.length !== 1) {
    return { decision: "REVIEW", reason: "Pagamento local nao encontrado" };
  }
  const identity = initial.rows[0]!;
  if(!pixMutationAllowed(identity.owner_user_id))return {decision:"DEFERRED",reason:"Owner fora do piloto"};
  const client = await pool.connect();
  let finished = false;
  try {
    await client.query("BEGIN");

    // Mesma ordem usada pelos servicos financeiros: owner -> assinatura -> pagamento.
    const owner = await client.query(
      `SELECT id FROM users WHERE id = $1 AND role = 'RESTAURANT_OWNER' FOR UPDATE`,
      [identity.owner_user_id],
    );
    if (owner.rowCount !== 1) {
      await client.query("ROLLBACK"); finished = true;
      return { decision: "REVIEW", reason: "Proprietario nao encontrado" };
    }

    if(!await noActiveMethodChangeLocked(client,identity.owner_user_id)){await client.query("ROLLBACK");finished=true;return {decision:"DEFERRED",reason:"Troca em conciliacao"};}
    const subscriptions = await client.query<LockedSubscription>(
      `SELECT id, status, next_billing_date::text,
              asaas_subscription_id,
              (next_billing_date + INTERVAL '1 month')::date::text AS next_period_date,
              ((next_billing_date + INTERVAL '1 month')::date + 3 >= CURRENT_DATE) AS can_activate
         FROM subscriptions
        WHERE id = $1 AND owner_user_id = $2
        FOR UPDATE`,
      [identity.subscription_id, identity.owner_user_id],
    );
    const s = subscriptions.rows[0];
    if (subscriptions.rows.length !== 1 || !s || s.asaas_subscription_id !== null ||
        !["PENDING", "ACTIVE", "OVERDUE"].includes(s.status)) {
      await client.query("ROLLBACK"); finished = true;
      return { decision: "REVIEW", reason: "Assinatura PIX inelegivel" };
    }

    const payments = await client.query<LockedPayment>(
      `SELECT id, owner_user_id, subscription_id, status,
              due_date::text, paid_at, gateway_provider,
              gateway_payment_id, gateway_response
         FROM payments WHERE id = $1 FOR UPDATE`,
      [localPaymentId],
    );
    const p = payments.rows[0];
    if (payments.rows.length !== 1 || !p ||
        p.owner_user_id !== identity.owner_user_id ||
        p.subscription_id !== identity.subscription_id ||
        p.gateway_provider !== "ASAAS" ||
        p.gateway_response?.origin !== ORIGIN ||
        p.gateway_response.stage !== "LINKED" ||
        !p.gateway_payment_id) {
      await client.query("ROLLBACK"); finished = true;
      return { decision: "REVIEW", reason: "Vinculo financeiro PIX invalido" };
    }

    // Recheck the remote-verified identity under the existing owner/subscription/payment locks.
    // Explicit legacy/test invocations without a snapshot keep their original contract.
    if (expected) {
      const same = await client.query(`
        SELECT 1 FROM payments p JOIN users u ON u.id = p.owner_user_id
        WHERE p.id = $1 AND p.owner_user_id = $2 AND p.subscription_id = $3
          AND p.gateway_payment_id = $4 AND u.asaas_customer_id = $5
          AND p.amount = $6::numeric AND p.due_date = $7::date
      `, [p.id, expected.ownerId, expected.subscriptionId, expected.gatewayPaymentId,
        expected.customerId, expected.amount, expected.dueDate]);
      if (same.rowCount !== 1) {
        await client.query("ROLLBACK"); finished = true;
        return { decision: "REVIEW", reason: "Vinculo PIX mudou apos confirmacao remota" };
      }
    }

    // Marcador persistido na mesma transacao da alteracao da assinatura.
    if (p.gateway_response.pixRenewalAppliedAt) {
      await client.query("COMMIT"); finished = true;
      return { decision: "ALREADY_APPLIED", paymentId: p.id };
    }

    if (p.status !== "PAID" || !p.paid_at) {
      await client.query("ROLLBACK"); finished = true;
      return { decision: "DEFERRED", reason: "PIX ainda nao confirmado como pago" };
    }
    if (p.due_date !== s.next_billing_date) {
      await client.query("ROLLBACK"); finished = true;
      return { decision: "REVIEW", reason: "Competencia PIX diferente do vencimento da assinatura" };
    }
    if (!s.can_activate) {
      await client.query("ROLLBACK"); finished = true;
      return { decision: "REVIEW", reason: "Competencia antiga; exige revisao antes de reativar" };
    }

    await client.query(
      `UPDATE subscriptions
          SET status = 'ACTIVE',
              next_billing_date = $2::date,
              updated_at = NOW()
        WHERE id = $1`,
      [s.id, s.next_period_date],
    );
    await client.query(
      `UPDATE payments
          SET gateway_response = jsonb_set(
                COALESCE(gateway_response, '{}'::jsonb),
                '{pixRenewalAppliedAt}', to_jsonb(NOW()::text), true
              ),
              updated_at = NOW()
        WHERE id = $1`,
      [p.id],
    );
    await client.query("COMMIT"); finished = true;
    return { decision: "APPLIED", paymentId: p.id, nextBillingDate: s.next_period_date };
  } catch (error) {
    if (!finished) await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
