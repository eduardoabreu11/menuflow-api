import {noActiveMethodChangeLocked} from './asaasPaymentMethodLegacyIsolation.js';
import { pool } from "../../database/database.js";

import {
  reconcileAsaasSubscriptionAccess,
  type AccessResult,
} from "./asaasSubscriptionAccessService.js";

type OwnerRow = {
  owner_user_id: string;
};

type LocalSubscriptionRow = {
  subscription_id: string;
  owner_user_id: string;
  subscription_status: string;
};

type RestaurantAccessRow = {
  id: string;
  status: string;
  admin_blocked_at: Date | null;
  billing_blocked_at: Date | null;
};

type AdvisoryLockRow = {
  acquired: boolean;
};

export type EnforcementResult = AccessResult & {
  subscriptionChanged: boolean;
  restaurantChanged: boolean;
};

// Namespace reservado para reavaliações financeiras do Serviu.
const ACCESS_LOCK_NAMESPACE = 617301;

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

function isApplicableDecision(
  evaluation: AccessResult,
): boolean {
  return (
    evaluation.decision === "ACTIVE" ||
    evaluation.decision === "OVERDUE"
  );
}

function hasConsistentRestaurantState(
  restaurant: RestaurantAccessRow,
): boolean {
  // Soft-deleted restaurants are not operating and may retain old markers.
  // Both UPDATE statements below deliberately exclude INACTIVE.
  if (restaurant.status === "INACTIVE") return true;

  const hasAdminBlock = restaurant.admin_blocked_at !== null;
  const hasBillingBlock = restaurant.billing_blocked_at !== null;

  if (restaurant.status === "ACTIVE") {
    return !hasAdminBlock && !hasBillingBlock;
  }

  if (restaurant.status === "BLOCKED") {
    return hasAdminBlock || hasBillingBlock;
  }

  return false;
}

function evaluationsMatch(
  previous: AccessResult,
  current: AccessResult,
): boolean {
  return (
    previous.decision === current.decision &&
    previous.paymentId === current.paymentId &&
    previous.dueDate === current.dueDate
  );
}

/**
 * Aplica a decisão financeira à ASSINATURA DO PROPRIETÁRIO.
 *
 * Uma assinatura controla todos os restaurantes do owner_user_id.
 * O bloqueio do MASTER (admin_blocked_at) nunca é removido aqui.
 *
 * Segurança:
 * - Sandbox preservado; Production exige flags distintas para bloqueio e reativação.
 * - Duas avaliações Asaas, nenhuma dentro de transação SQL.
 * - Advisory lock serializa avaliações desta assinatura.
 * - FOR UPDATE em users serializa com createRestaurant, que
 *   também precisa travar a linha do proprietário primeiro.
 * - Transação única: assinatura + TODOS os restaurantes do dono.
 * - Se algum restaurante estiver inconsistente, ROLLBACK.
 *
 * O lock não impede mudanças externas no Asaas; reavaliações
 * periódicas e testes de concorrência continuam necessários.
 */
export async function enforceAsaasSubscriptionAccess(
  asaasSubscriptionId: string,
): Promise<EnforcementResult> {
  const asaasEnv = process.env.ASAAS_ENV;

if (asaasEnv !== "sandbox" && asaasEnv !== "production") {
  throw new Error("Ambiente Asaas invalido para controle financeiro");
}

if (
  asaasEnv === "production" &&
  process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT === "true"
) {
  throw new Error(
    "Aplicacao financeira em Production ainda nao autorizada",
  );
}

  const productionOverdue =
    asaasEnv === "production" &&
    process.env.ASAAS_PRODUCTION_OVERDUE_ENFORCEMENT_ENABLED === "true" &&
    process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT !== "true";
  const productionReactivation =
    asaasEnv === "production" &&
    process.env.ASAAS_PRODUCTION_PAYMENT_REACTIVATION_ENABLED === "true" &&
    process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT !== "true";

  // Avaliacao remota somente GET; nenhuma escrita antes da segunda checagem.
  const evaluation = await reconcileAsaasSubscriptionAccess(
    asaasSubscriptionId,
  );

  const defaultResult = buildResult(evaluation);

  if (!isApplicableDecision(evaluation)) return defaultResult;

  // Production: permissoes independentes de bloqueio e reativacao.
  // Sandbox: comportamento anterior mantido.
  const canApply = asaasEnv === "production"
    ? (evaluation.decision === "OVERDUE" ? productionOverdue : productionReactivation)
    : process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT === "true";

  if (!canApply) {
    return {
      ...defaultResult,
      reason: `${evaluation.reason} - aplicação desativada`,
    };
  }

  const client = await pool.connect();
  let advisoryLockAcquired = false;
  let transactionOpen = false;
  let destroyConnection = false;

  try {
    const advisoryLock = await client.query<AdvisoryLockRow>(
      `
      SELECT pg_try_advisory_lock(
        $1::integer,
        hashtext($2::text)
      ) AS acquired
      `,
      [ACCESS_LOCK_NAMESPACE, asaasSubscriptionId],
    );

    if (!advisoryLock.rows[0]?.acquired) {
      return requiresReview(
        evaluation,
        "Outra reavaliação financeira está em andamento",
      );
    }

    advisoryLockAcquired = true;

    // Segunda avaliação, depois de obter o lock e antes do BEGIN.
    const freshEvaluation = await reconcileAsaasSubscriptionAccess(
      asaasSubscriptionId,
    );

    if (!isApplicableDecision(freshEvaluation)) {
      return buildResult(freshEvaluation);
    }

    if (!evaluationsMatch(evaluation, freshEvaluation)) {
      return requiresReview(
        freshEvaluation,
        "Situação financeira mudou durante a avaliação; nova verificação necessária",
      );
    }

    await client.query("BEGIN");
    transactionOpen = true;
    await client.query("SET LOCAL lock_timeout = '5s'");

    // Primeiro, trava o proprietário: mesma ordem de locks
    // usada pelo cadastro de restaurantes (users -> demais tabelas).
    const ownerResult = await client.query<OwnerRow>(
      `
      SELECT u.id AS owner_user_id
      FROM subscriptions s
      INNER JOIN users u
        ON u.id = s.owner_user_id
      WHERE s.asaas_subscription_id = $1
      FOR UPDATE OF u
      `,
      [asaasSubscriptionId],
    );

    if (ownerResult.rows.length !== 1) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return requiresReview(
        freshEvaluation,
        "Proprietário da assinatura ausente ou ambíguo",
      );
    }

    const ownerUserId = ownerResult.rows[0]!.owner_user_id;
    if(!await noActiveMethodChangeLocked(client,ownerUserId)){
      await client.query("ROLLBACK"); transactionOpen=false;
      return requiresReview(freshEvaluation,"Troca de metodo em conciliacao");
    }

    // Trava assinatura e checkout da contratação.
    // Não exige que s.restaurant_id exista ou coincida com c.restaurant_id.
    const localResult = await client.query<LocalSubscriptionRow>(
      `
      SELECT
        s.id AS subscription_id,
        s.owner_user_id,
        s.status AS subscription_status
      FROM subscriptions s
      INNER JOIN asaas_checkout_sessions c
        ON c.subscription_id = s.id
       AND c.owner_user_id = s.owner_user_id
       AND c.asaas_subscription_id = s.asaas_subscription_id
      INNER JOIN restaurants checkout_r
        ON checkout_r.id = c.restaurant_id
       AND checkout_r.owner_user_id = s.owner_user_id
      WHERE s.asaas_subscription_id = $1
        AND s.owner_user_id = $2
        AND c.status = 'PAID'
        AND c.asaas_customer_id IS NOT NULL
        AND c.asaas_checkout_id IS NOT NULL
      FOR UPDATE OF s, c
      `,
      [asaasSubscriptionId, ownerUserId],
    );

    if (localResult.rows.length !== 1) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return requiresReview(
        freshEvaluation,
        "Vínculo local da assinatura/checkout ausente ou ambíguo",
      );
    }

    const local = localResult.rows[0]!;

    if (
      local.subscription_status !== "ACTIVE" &&
      local.subscription_status !== "OVERDUE"
    ) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return requiresReview(
        freshEvaluation,
        "Status da assinatura não permite alteração automática",
      );
    }

    // Todos os restaurantes são travados e verificados ANTES de alterar
    // a assinatura. Se um estiver inconsistente, nada é aplicado.
    const restaurantsResult = await client.query<RestaurantAccessRow>(
      `
      SELECT
        id,
        status,
        admin_blocked_at,
        billing_blocked_at
      FROM restaurants
      WHERE owner_user_id = $1
      ORDER BY id
      FOR UPDATE
      `,
      [ownerUserId],
    );

    if (
      restaurantsResult.rows.some(
        (restaurant) => !hasConsistentRestaurantState(restaurant),
      )
    ) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return requiresReview(
        freshEvaluation,
        "Um ou mais restaurantes possuem estado de bloqueio inconsistente",
      );
    }

    let subscriptionChanged = false;
    let restaurantChanged = false;

    if (freshEvaluation.decision === "OVERDUE") {
      const subscriptionUpdate = await client.query(
        `
        UPDATE subscriptions
        SET status = 'OVERDUE', updated_at = NOW()
        WHERE id = $1
          AND owner_user_id = $2
          AND status = 'ACTIVE'
        `,
        [local.subscription_id, ownerUserId],
      );

      subscriptionChanged = (subscriptionUpdate.rowCount ?? 0) > 0;

      // Bloqueia os restaurantes operacionais do proprietário e preserva
      // admin_blocked_at, inclusive os já bloqueados pelo MASTER.
      const restaurantUpdate = await client.query(
        `
        UPDATE restaurants
        SET
          status = 'BLOCKED',
          billing_blocked_at = COALESCE(billing_blocked_at, NOW()),
          updated_at = NOW()
        WHERE owner_user_id = $1
          AND status IN ('ACTIVE', 'BLOCKED')
          AND billing_blocked_at IS NULL
        `,
        [ownerUserId],
      );

      restaurantChanged = (restaurantUpdate.rowCount ?? 0) > 0;
    }

    if (freshEvaluation.decision === "ACTIVE") {
      const subscriptionUpdate = await client.query(
        `
        UPDATE subscriptions
        SET status = 'ACTIVE', updated_at = NOW()
        WHERE id = $1
          AND owner_user_id = $2
          AND status = 'OVERDUE'
        `,
        [local.subscription_id, ownerUserId],
      );

      subscriptionChanged = (subscriptionUpdate.rowCount ?? 0) > 0;

      // Remove SOMENTE o bloqueio financeiro.
      // Um restaurante bloqueado pelo MASTER continua BLOCKED.
      const restaurantUpdate = await client.query(
        `
        UPDATE restaurants
        SET
          billing_blocked_at = NULL,
          status = CASE
            WHEN admin_blocked_at IS NOT NULL THEN 'BLOCKED'
            ELSE 'ACTIVE'
          END,
          updated_at = NOW()
        WHERE owner_user_id = $1
          AND status = 'BLOCKED'
          AND billing_blocked_at IS NOT NULL
        `,
        [ownerUserId],
      );

      restaurantChanged = (restaurantUpdate.rowCount ?? 0) > 0;
    }

    await client.query("COMMIT");
    transactionOpen = false;

    return buildResult(freshEvaluation, {
      applied: true,
      subscriptionChanged,
      restaurantChanged,
      reason:
        subscriptionChanged || restaurantChanged
          ? "Decisão financeira aplicada a todos os restaurantes do proprietário"
          : "Assinatura e restaurantes já estavam no estado esperado",
    });
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
        transactionOpen = false;
      } catch (rollbackError) {
        destroyConnection = true;
        console.error(
          "[ASAAS ACCESS] Falha no rollback:",
          rollbackError,
        );
      }
    }

    throw error;
  } finally {
    // Locks de sessão não são liberados por COMMIT/ROLLBACK.
    if (advisoryLockAcquired && !destroyConnection) {
      try {
        const unlock = await client.query<{ released: boolean }>(
          `
          SELECT pg_advisory_unlock(
            $1::integer,
            hashtext($2::text)
          ) AS released
          `,
          [ACCESS_LOCK_NAMESPACE, asaasSubscriptionId],
        );

        if (!unlock.rows[0]?.released) {
          destroyConnection = true;
        }
      } catch (unlockError) {
        destroyConnection = true;
        console.error(
          "[ASAAS ACCESS] Falha ao liberar advisory lock:",
          unlockError,
        );
      }
    }

    client.release(destroyConnection);
  }
}
