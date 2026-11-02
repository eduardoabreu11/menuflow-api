
import { pool } from "../../database/database.js";

import {
  reconcileAsaasSubscriptionAccess,
  type AccessResult,
} from "./asaasSubscriptionAccessService.js";

/* =====================================================
   TIPOS
===================================================== */

type LocalAccessRow = {
  subscription_id: string;
  subscription_status: string;
  restaurant_id: string;
  restaurant_status: string;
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

/* =====================================================
   CONFIGURAÇÃO

   Identificador reservado para os locks de
   reavaliação financeira do Serviu.

   O hash identifica a assinatura dentro
   desse namespace.
===================================================== */

const ACCESS_LOCK_NAMESPACE = 617301;

/* =====================================================
   FUNÇÕES AUXILIARES
===================================================== */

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

/* =====================================================
   CONTROLE DE ACESSO POR ASSINATURA ASAAS

   REGRAS:

   - Somente Sandbox
   - Desativado por padrão
   - Não altera assinaturas canceladas
   - Preserva bloqueios administrativos
   - Não bloqueia durante prazo de tolerância
   - Não altera o banco em situações incertas
   - Não consulta o Asaas dentro de transações
   - Serializa execuções do próprio enforcement
     para a mesma assinatura

   IMPORTANTE:

   O advisory lock coordena execuções deste
   serviço. Ele não torna atômicas as mudanças
   externas que acontecem no Asaas.

   A reavaliação periódica continua necessária.
===================================================== */

export async function enforceAsaasSubscriptionAccess(
  asaasSubscriptionId: string,
): Promise<EnforcementResult> {
  /* =====================================================
     1. VALIDAR AMBIENTE
  ===================================================== */

  if (process.env.ASAAS_ENV !== "sandbox") {
    throw new Error(
      "Controle automático permitido somente no Sandbox",
    );
  }

  /* =====================================================
     2. PRIMEIRA AVALIAÇÃO ASAAS

     Também permite realizar o DRY RUN quando
     o enforcement está desativado.

     Nenhuma transação é aberta aqui.
  ===================================================== */

  const evaluation =
    await reconcileAsaasSubscriptionAccess(
      asaasSubscriptionId,
    );

  const defaultResult = buildResult(evaluation);

  if (!isApplicableDecision(evaluation)) {
    return defaultResult;
  }

  /* =====================================================
     3. VERIFICAR FLAG DE SEGURANÇA
  ===================================================== */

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

  /* =====================================================
     4. RESERVAR CONEXÃO POSTGRESQL

     Advisory lock de sessão:

     - Não bloqueia linhas das tabelas.
     - Impede duas execuções deste serviço
       de aplicar decisões simultaneamente
       à mesma assinatura.
     - É liberado no bloco finally.

     Não usamos o advisory lock como substituto
     das validações e do FOR UPDATE.
  ===================================================== */

  const client = await pool.connect();

  let advisoryLockAcquired = false;
  let transactionOpen = false;
  let destroyConnection = false;

  try {
    /* =================================================
       5. TENTAR O ADVISORY LOCK

       Não aguarda indefinidamente.

       Se outra reavaliação estiver acontecendo,
       esta execução retorna REVIEW.
    ================================================= */

    const advisoryLock =
      await client.query<AdvisoryLockRow>(
        `
        SELECT pg_try_advisory_lock(
          $1::integer,
          hashtext($2::text)
        ) AS acquired
        `,
        [
          ACCESS_LOCK_NAMESPACE,
          asaasSubscriptionId,
        ],
      );

    if (!advisoryLock.rows[0]?.acquired) {
      return requiresReview(
        evaluation,
        "Outra reavaliação financeira está em andamento",
      );
    }

    advisoryLockAcquired = true;

    /* =================================================
       6. REAVALIAR NO ASAAS

       A nova avaliação acontece depois de
       obter o advisory lock.

       Ainda NÃO existe transação PostgreSQL
       nem bloqueio de linhas neste momento.
    ================================================= */

    const freshEvaluation =
      await reconcileAsaasSubscriptionAccess(
        asaasSubscriptionId,
      );

    if (!isApplicableDecision(freshEvaluation)) {
      return buildResult(freshEvaluation);
    }

    if (
      !evaluationsMatch(
        evaluation,
        freshEvaluation,
      )
    ) {
      return requiresReview(
        freshEvaluation,
        "Situação financeira mudou durante a avaliação; nova verificação necessária",
      );
    }

    /* =================================================
       7. INICIAR TRANSAÇÃO CURTA

       A partir daqui não fazemos consultas
       externas ao Asaas.
    ================================================= */

    await client.query("BEGIN");
    transactionOpen = true;

    // Evita aguardar indefinidamente por linhas
    // que estejam ocupadas por outras transações.
    await client.query(
      "SET LOCAL lock_timeout = '5s'",
    );

    /* =================================================
       8. TRAVAR ASSINATURA, RESTAURANTE E CHECKOUT
    ================================================= */

    const result =
      await client.query<LocalAccessRow>(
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
      transactionOpen = false;

      return requiresReview(
        freshEvaluation,
        "Vínculo local ausente ou ambíguo",
      );
    }

    const local = result.rows[0]!;

    /* =================================================
       9. VALIDAR ASSINATURA LOCAL

       Não reativar assinaturas canceladas
       ou em estados não reconhecidos.
    ================================================= */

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

    /* =================================================
       10. VALIDAR BLOQUEIOS DO RESTAURANTE
    ================================================= */

    if (!hasConsistentRestaurantState(local)) {
      await client.query("ROLLBACK");
      transactionOpen = false;

      return requiresReview(
        freshEvaluation,
        "Estado de bloqueio do restaurante inconsistente",
      );
    }

    let subscriptionChanged = false;
    let restaurantChanged = false;

    /* =================================================
       11. APLICAR BLOQUEIO FINANCEIRO
    ================================================= */

    if (freshEvaluation.decision === "OVERDUE") {
      /* =============================================
         11.1. ASSINATURA
      ============================================= */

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

      /* =============================================
         11.2. RESTAURANTE

         Não altera admin_blocked_at.

         Mesmo que o MASTER já tenha bloqueado,
         registra também o motivo financeiro.
      ============================================= */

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

            AND status IN (
              'ACTIVE',
              'BLOCKED'
            )

            AND billing_blocked_at IS NULL
          `,
          [local.restaurant_id],
        );

      restaurantChanged =
        (restaurantUpdate.rowCount ?? 0) > 0;
    }

    /* =================================================
       12. APLICAR DESBLOQUEIO FINANCEIRO
    ================================================= */

    if (freshEvaluation.decision === "ACTIVE") {
      /* =============================================
         12.1. ASSINATURA
      ============================================= */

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

      /* =============================================
         12.2. RESTAURANTE

         Remove SOMENTE o bloqueio financeiro.

         Se existir bloqueio MASTER:
           status = BLOCKED

         Caso contrário:
           status = ACTIVE
      ============================================= */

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

    /* =================================================
       13. CONFIRMAR TRANSAÇÃO
    ================================================= */

    await client.query("COMMIT");
    transactionOpen = false;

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
    /* =================================================
       14. DESFAZER TRANSAÇÃO EM CASO DE FALHA
    ================================================= */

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
    /* =================================================
       15. LIBERAR ADVISORY LOCK

       Advisory locks de sessão NÃO são liberados
       automaticamente no COMMIT ou ROLLBACK.

       Por isso é essencial liberá-los antes
       de devolver a conexão ao pool.

       Se houver falha, a conexão é descartada.
    ================================================= */

    if (
      advisoryLockAcquired &&
      !destroyConnection
    ) {
      try {
        const unlock =
          await client.query<{ released: boolean }>(
            `
            SELECT pg_advisory_unlock(
              $1::integer,
              hashtext($2::text)
            ) AS released
            `,
            [
              ACCESS_LOCK_NAMESPACE,
              asaasSubscriptionId,
            ],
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
