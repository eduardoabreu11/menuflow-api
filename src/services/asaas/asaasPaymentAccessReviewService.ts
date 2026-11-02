
import { pool } from "../../database/database.js";

import {
  enforceAsaasSubscriptionAccess,
} from "./asaasSubscriptionAccessEnforcementService.js";

type LinkedPayment = {
  asaas_subscription_id: string;
};

/* =====================================================
   REAVALIAR ACESSO APÓS PAGAMENTO RECORRENTE

   - Somente Sandbox
   - Respeita a flag de segurança
   - Consulta a assinatura associada ao pagamento
   - Não confia apenas no status do webhook
   - Preserva o bloqueio administrativo
===================================================== */

export async function reviewAsaasAccessAfterPayment(
  localPaymentId: string,
): Promise<void> {
  /* =====================================================
     1. VERIFICAR AMBIENTE
  ===================================================== */

  if (
    process.env.ASAAS_ENV !== "sandbox" ||
    process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT !==
      "true"
  ) {
    return;
  }

  /* =====================================================
     2. IDENTIFICAR ASSINATURA
  ===================================================== */

  const result = await pool.query<LinkedPayment>(
    `
    SELECT
      s.asaas_subscription_id

    FROM payments p

    INNER JOIN subscriptions s
      ON s.id = p.subscription_id
     AND s.owner_user_id = p.owner_user_id
     AND s.restaurant_id = p.restaurant_id

    INNER JOIN restaurants r
      ON r.id = s.restaurant_id
     AND r.owner_user_id = s.owner_user_id

    WHERE p.id = $1
      AND p.gateway_provider = 'ASAAS'
      AND p.status = 'PAID'
      AND s.asaas_subscription_id IS NOT NULL

    LIMIT 1
    `,
    [localPaymentId],
  );

  const subscriptionId =
    result.rows[0]?.asaas_subscription_id;

  if (!subscriptionId) {
    console.warn(
      "[ASAAS ACCESS] Pagamento sem assinatura válida:",
      localPaymentId,
    );

    return;
  }

  /* =====================================================
     3. REAVALIAR SITUAÇÃO FINANCEIRA

     O enforcement consulta a situação atual
     da assinatura no Asaas.

     Não considera um webhook isolado
     suficiente para desbloquear.
  ===================================================== */

  const access =
    await enforceAsaasSubscriptionAccess(
      subscriptionId,
    );

  console.log(
    "[ASAAS ACCESS] Reavaliação:",
    {
      paymentId: localPaymentId,
      subscriptionId,
      decision: access.decision,
      applied: access.applied,
      subscriptionChanged:
        access.subscriptionChanged,
      restaurantChanged:
        access.restaurantChanged,
      reason: access.reason,
    },
  );
}
