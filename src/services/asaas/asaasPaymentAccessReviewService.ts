import { pool } from "../../database/database.js";

import {
  enforceAsaasSubscriptionAccess,
} from "./asaasSubscriptionAccessEnforcementService.js";

import {
  executeAsaasBillingPauseTransition,
} from "./asaasBillingPauseTransitionService.js";

/**
 * Ponto unico chamado pelo webhook e pela recuperacao apos pagamento.
 *
 * RUNNING: reavalia o acesso antigo (se o enforcement estiver habilitado).
 * PAUSED ou *_PENDING: tenta conciliar/reativar a suspensao (quando
 * habilitado explicitamente). O orquestrador possui travas e so permite
 * escrita no banco isolado serviu_access_test no Asaas Sandbox.
 *
 * Nenhuma alteracao da data de vencimento ocorre aqui: ela pertence
 * exclusivamente ao orquestrador de suspensao/reativacao.
 */

type LinkedPayment = {
  asaas_subscription_id: string;
  billing_pause_state: string;
};

export async function reviewAsaasAccessAfterPayment(
  localPaymentId: string,
): Promise<void> {
  const productionReactivation =
    process.env.ASAAS_ENV === "production" &&
    process.env.ASAAS_PRODUCTION_PAYMENT_REACTIVATION_ENABLED === "true" &&
    process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT !== "true";

  if (process.env.ASAAS_ENV !== "sandbox" && !productionReactivation) return;

  const canEnforce =
    process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT === "true" || productionReactivation;
  const canTransition =
    process.env.ASAAS_ENV === "sandbox" && process.env.ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED === "true";

  if (!canEnforce && !canTransition) return;

  const linked = await pool.query<LinkedPayment>(
    `
      SELECT
        s.asaas_subscription_id,
        s.billing_pause_state
      FROM payments p
      JOIN subscriptions s
        ON s.id = p.subscription_id
       AND s.owner_user_id = p.owner_user_id
      WHERE p.id = $1
        AND p.gateway_provider = 'ASAAS'
        AND p.status = 'PAID'
        AND s.status IN ('ACTIVE', 'OVERDUE')
        AND s.asaas_subscription_id IS NOT NULL
    `,
    [localPaymentId],
  );

  if (linked.rows.length !== 1) {
    console.warn(
      "[ASAAS BILLING] Pagamento sem assinatura unica elegivel:",
      localPaymentId,
    );
    return;
  }

  const { asaas_subscription_id: subscriptionId, billing_pause_state: state } =
    linked.rows[0]!;

  if (state === "RUNNING") {
    if (!canEnforce) return;

    const access = await enforceAsaasSubscriptionAccess(subscriptionId);
    console.log("[ASAAS BILLING] Reavaliacao apos pagamento:", {
      paymentId: localPaymentId,
      subscriptionId,
      decision: access.decision,
      applied: access.applied,
      subscriptionChanged: access.subscriptionChanged,
      restaurantChanged: access.restaurantChanged,
      reason: access.reason,
    });
    return;
  }

  if (
    state === "PAUSED" ||
    state === "PAUSE_PENDING" ||
    state === "RESUME_PENDING"
  ) {
    if (!canTransition) {
      console.log("[ASAAS BILLING] Suspensao aguardando conciliacao:", {
        paymentId: localPaymentId,
        subscriptionId,
        state,
      });
      return;
    }

    // Flag verdadeira so autoriza o orquestrador no banco isolado;
    // a verificacao interna recusa qualquer outro banco.
    const transition = await executeAsaasBillingPauseTransition(subscriptionId);
    console.log("[ASAAS BILLING] Transicao apos pagamento:", {
      paymentId: localPaymentId,
      subscriptionId,
      action: transition.action,
      applied: transition.applied,
      pending: transition.pending,
      reason: transition.reason,
    });
    return;
  }

  console.warn("[ASAAS BILLING] Estado da assinatura exige revisao:", {
    paymentId: localPaymentId,
    subscriptionId,
    state,
  });
}
