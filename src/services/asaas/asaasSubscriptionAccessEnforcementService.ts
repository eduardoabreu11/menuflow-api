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
  billing_blocked_at: Date | null;
};

export type EnforcementResult = AccessResult & {
  subscriptionChanged: boolean;
  restaurantChanged: boolean;
};

/**
 * Avalia e, quando explicitamente autorizado,
 * aplica a decisão financeira ao restaurante.
 *
 * Segurança:
 * - Somente Sandbox.
 * - Simulação por padrão.
 * - Nunca reativa assinatura cancelada.
 * - Nunca remove bloqueio administrativo.
 * - Modifica somente o restaurante vinculado.
 * - Usa transação e bloqueio de linhas.
 */
export async function enforceAsaasSubscriptionAccess(
  asaasSubscriptionId: string,
): Promise<EnforcementResult> {
  if (process.env.ASAAS_ENV !== "sandbox") {
    throw new Error(
      "Controle automático permitido somente no Sandbox",
    );
  }

  // A avaliação consulta o Asaas e verifica todas
  // as mensalidades vencidas antes de decidir.
  const evaluation =
    await reconcileAsaasSubscriptionAccess(
      asaasSubscriptionId,
    );

  const defaultResult = {
    ...evaluation,
    applied: false,
    subscriptionChanged: false,
    restaurantChanged: false,
  };

  // Decisões incertas não podem alterar acessos.
  if (
    evaluation.decision !== "ACTIVE" &&
    evaluation.decision !== "OVERDUE"
  ) {
    return defaultResult;
  }

  // Nenhuma operação financeira é aplicada
  // enquanto a variável estiver desligada.
  if (
    process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT !==
    "true"
  ) {
    return {
      ...defaultResult,
      reason: `${evaluation.reason} - aplicação desativada`,
    };
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // Trava exclusivamente a assinatura,
    // o restaurante e a sessão vinculados.
    const result = await client.query<LocalAccessRow>(
      `
      SELECT
        s.id AS subscription_id,
        s.status AS subscription_status,
        s.restaurant_id,
        r.status AS restaurant_status,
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

      return {
        ...defaultResult,
        decision: "REVIEW",
        reason:
          "Vínculo local ausente ou ambíguo",
      };
    }

    const local = result.rows[0]!;

    // Uma assinatura PENDING ou CANCELED
    // não pode ser reativada por esta rotina.
    if (
      !["ACTIVE", "OVERDUE"].includes(
        local.subscription_status,
      )
    ) {
      await client.query("ROLLBACK");

      return {
        ...defaultResult,
        decision: "REVIEW",
        reason:
          "Status da assinatura local não permite alteração automática",
      };
    }

    // Estado inconsistente: há marca de bloqueio
    // financeiro, mas restaurante não está bloqueado.
    if (
      local.billing_blocked_at !== null &&
      local.restaurant_status !== "BLOCKED"
    ) {
      await client.query("ROLLBACK");

      return {
        ...defaultResult,
        decision: "REVIEW",
        reason:
          "Estado de bloqueio financeiro inconsistente",
      };
    }

    let subscriptionChanged = false;
    let restaurantChanged = false;

    if (evaluation.decision === "OVERDUE") {
      // Marcar somente esta assinatura
      // como inadimplente.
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

      // Bloquear exclusivamente o restaurante
      // desta assinatura.
      //
      // Se já estiver bloqueado manualmente,
      // não sobrescrever o motivo.
      const restaurantUpdate =
        await client.query(
          `
          UPDATE restaurants
          SET
            status = 'BLOCKED',
            billing_blocked_at = NOW(),
            updated_at = NOW()
          WHERE id = $1
            AND status = 'ACTIVE'
            AND billing_blocked_at IS NULL
          `,
          [local.restaurant_id],
        );

      restaurantChanged =
        (restaurantUpdate.rowCount ?? 0) > 0;
    }

    if (evaluation.decision === "ACTIVE") {
      // A assinatura só volta a ACTIVE
      // se estava inadimplente.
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

      // Só desbloqueia um restaurante marcado
      // anteriormente pelo bloqueio financeiro.
      //
      // Bloqueios administrativos permanecem.
      const restaurantUpdate =
        await client.query(
          `
          UPDATE restaurants
          SET
            status = 'ACTIVE',
            billing_blocked_at = NULL,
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

    await client.query("COMMIT");

    return {
      ...evaluation,
      applied: true,
      subscriptionChanged,
      restaurantChanged,
      reason:
        subscriptionChanged || restaurantChanged
          ? "Decisão financeira aplicada com sucesso"
          : "O banco já estava no estado esperado",
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}