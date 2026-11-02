
import { pool } from "../../database/database.js";

import {
  reconcileAsaasSubscriptionAccess,
  type AccessResult,
} from "./asaasSubscriptionAccessService.js";

type LocalAccessRow = {
  subscription_id: string;
  subscription_status: string;
  restaurant_id: string;
  restaurant_status: string;
  admin_blocked_at: Date | null;
  billing_blocked_at: Date | null;
};

export type EnforcementResult = AccessResult & {
  subscriptionChanged: boolean;
  restaurantChanged: boolean;
};

function buildResult(
  evaluation: AccessResult,
  overrides: Partial<EnforcementResult> = {},
): EnforcementResult {
  return {
    ...evaluation,
    applied: false,
    subscriptionChanged: false,
    restaurantChanged: false,
    ...overrides,
  };
}

function requiresReview(
  evaluation: AccessResult,
  reason: string,
): EnforcementResult {
  return buildResult(evaluation, {
    decision: "REVIEW",
    reason,
  });
}

function hasConsistentRestaurantState(
  restaurant: LocalAccessRow,
): boolean {
  const hasAdminBlock =
    restaurant.admin_blocked_at !== null;

  const hasBillingBlock =
    restaurant.billing_blocked_at !== null;

  if (
    restaurant.restaurant_status !== "ACTIVE" &&
    restaurant.restaurant_status !== "BLOCKED"
  ) {
    return false;
  }

  if (restaurant.restaurant_status === "ACTIVE") {
    return !hasAdminBlock && !hasBillingBlock;
  }

  return hasAdminBlock || hasBillingBlock;
}

/* =====================================================
   CONTROLE DE ACESSO POR ASSINATURA ASAAS

   - Somente Sandbox
   - Desativado por padrão
   - Preserva bloqueios administrativos
   - Preserva assinaturas canceladas
   - Usa transação e bloqueio de linhas
   - Reavalia a situação antes de aplicar
===================================================== */

export async function enforceAsaasSubscriptionAccess(
  asaasSubscriptionId: string,
): Promise<EnforcementResult> {
  if (process.env.ASAAS_ENV !== "sandbox") {
    throw new Error(
      "Controle automático permitido somente no Sandbox",
    );
  }

  /* =================================================
     1. AVALIAR A SITUAÇÃO FINANCEIRA
  ================================================= */

  const evaluation =
    await reconcileAsaasSubscriptionAccess(
      asaasSubscriptionId,
    );

  const defaultResult = buildResult(evaluation);

  // Não alterar nada em situações incertas
  // ou durante o prazo de tolerância.
  if (
    evaluation.decision !== "ACTIVE" &&
    evaluation.decision !== "OVERDUE"
  ) {
    return defaultResult;
  }

  /* =================================================
     2. PROTEGER CONTRA EXECUÇÃO NÃO AUTORIZADA
  ================================================= */

  if (
    process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT !==
    "true"
  ) {
    return {
      ...defaultResult,
      reason:
        `${evaluation.reason} - aplicação desativada`,
    };
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    /* ===============================================
       3. TRAVAR ASSINATURA E RESTAURANTE
    =============================================== */

    const result = await client.query<LocalAccessRow>(
      `
      SELECT
        s.id AS subscription_id,
        s.status AS subscription_status,
        s.restaurant_id,

        r.status AS restaurant_status,
        r.admin_blocked_at,
        r.billing_blocked_at

      FROM subscriptions s

      INNER JOIN restaurants r
        ON r.id = s.restaurant_id
       AND r.owner_user_id = s.owner_user_id

      INNER JOIN asaas_checkout_sessions c
        ON c.subscription_id = s.id
       AND c.restaurant_id = s.restaurant_id
       AND c.owner_user_id = s.owner_user_id
       AND c.asaas_subscription_id =
           s.asaas_subscription_id

      WHERE s.asaas_subscription_id = $1
        AND c.status = 'PAID'
        AND c.asaas_customer_id IS NOT NULL

      FOR UPDATE OF s, r, c
      `,
      [asaasSubscriptionId],
    );

    if (result.rows.length !== 1) {
      await client.query("ROLLBACK");

      return requiresReview(
        evaluation,
        "Vínculo local ausente ou ambíguo",
      );
    }

    const local = result.rows[0]!;

    /* ===============================================
       4. VALIDAR O ESTADO LOCAL
    =============================================== */

    if (
      local.subscription_status !== "ACTIVE" &&
      local.subscription_status !== "OVERDUE"
    ) {
      await client.query("ROLLBACK");

      return requiresReview(
        evaluation,
        "Status da assinatura não permite alteração automática",
      );
    }

    if (!hasConsistentRestaurantState(local)) {
      await client.query("ROLLBACK");

      return requiresReview(
        evaluation,
        "Estado de bloqueio do restaurante inconsistente",
      );
    }

    /* ===============================================
       5. REAVALIAR A SITUAÇÃO FINANCEIRA

       Evita aplicar automaticamente uma decisão
       que mudou entre a primeira avaliação
       e a obtenção dos bloqueios locais.
    =============================================== */

    const freshEvaluation =
      await reconcileAsaasSubscriptionAccess(
        asaasSubscriptionId,
      );

    const decisionChanged =
      freshEvaluation.decision !== evaluation.decision;

    const paymentChanged =
      freshEvaluation.paymentId !== evaluation.paymentId ||
      freshEvaluation.dueDate !== evaluation.dueDate;

    if (
      decisionChanged ||
      paymentChanged ||
      (
        freshEvaluation.decision !== "ACTIVE" &&
        freshEvaluation.decision !== "OVERDUE"
      )
    ) {
      await client.query("ROLLBACK");

      return requiresReview(
        freshEvaluation,
        "Situação financeira mudou durante a avaliação; nova verificação necessária",
      );
    }

    let subscriptionChanged = false;
    let restaurantChanged = false;

    /* ===============================================
       6. BLOQUEIO FINANCEIRO
    =============================================== */

    if (freshEvaluation.decision === "OVERDUE") {
      const subscriptionUpdate =
        await client.query(
          `
          UPDATE subscriptions
          SET
            status = 'OVERDUE',
            updated_at = NOW()

          WHERE id = $1
            AND status = 'ACTIVE'
          `,
          [local.subscription_id],
        );

      subscriptionChanged =
        (subscriptionUpdate.rowCount ?? 0) > 0;

      // Marca o bloqueio financeiro mesmo se
      // o MASTER já bloqueou o restaurante.
      //
      // Não altera admin_blocked_at.
      const restaurantUpdate =
        await client.query(
          `
          UPDATE restaurants
          SET
            status = 'BLOCKED',

            billing_blocked_at = COALESCE(
              billing_blocked_at,
              NOW()
            ),

            updated_at = NOW()

          WHERE id = $1
            AND status IN ('ACTIVE', 'BLOCKED')
            AND billing_blocked_at IS NULL
          `,
          [local.restaurant_id],
        );

      restaurantChanged =
        (restaurantUpdate.rowCount ?? 0) > 0;
    }

    /* ===============================================
       7. DESBLOQUEIO FINANCEIRO
    =============================================== */

    if (freshEvaluation.decision === "ACTIVE") {
      const subscriptionUpdate =
        await client.query(
          `
          UPDATE subscriptions
          SET
            status = 'ACTIVE',
            updated_at = NOW()

          WHERE id = $1
            AND status = 'OVERDUE'
          `,
          [local.subscription_id],
        );

      subscriptionChanged =
        (subscriptionUpdate.rowCount ?? 0) > 0;

      // Remove somente o motivo financeiro.
      //
      // Se o MASTER tiver bloqueado,
      // o restaurante permanece BLOCKED.
      const restaurantUpdate =
        await client.query(
          `
          UPDATE restaurants
          SET
            billing_blocked_at = NULL,

            status = CASE
              WHEN admin_blocked_at IS NOT NULL
                THEN 'BLOCKED'
              ELSE 'ACTIVE'
            END,

            updated_at = NOW()

          WHERE id = $1
            AND status = 'BLOCKED'
            AND billing_blocked_at IS NOT NULL
          `,
          [local.restaurant_id],
        );

      restaurantChanged =
        (restaurantUpdate.rowCount ?? 0) > 0;
    }

    /* ===============================================
       8. CONFIRMAR TRANSAÇÃO
    =============================================== */

    await client.query("COMMIT");

    return buildResult(freshEvaluation, {
      applied: true,
      subscriptionChanged,
      restaurantChanged,
      reason:
        subscriptionChanged || restaurantChanged
          ? "Decisão financeira aplicada com sucesso"
          : "O banco já estava no estado esperado",
    });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
