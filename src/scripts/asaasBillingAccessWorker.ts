import { pool } from "../database/database.js";

import {
  enforceAsaasSubscriptionAccess,
} from "../services/asaas/asaasSubscriptionAccessEnforcementService.js";

/* =====================================================
   CONFIGURAÇÕES
===================================================== */

const INTERVAL_MS = 5 * 60 * 1000;
const BATCH_SIZE = 10;

type SubscriptionCandidate = {
  id: string;
  asaas_subscription_id: string;
};

type WorkerResult = {
  examined: number;
  active: number;
  overdue: number;
  review: number;
  unchanged: number;
  errors: number;
};

let running = false;
let lastSubscriptionId: string | null = null;

/* =====================================================
   BUSCAR ASSINATURAS ELEGÍVEIS

   - Somente assinaturas ACTIVE ou OVERDUE
   - Exige vínculo com checkout PAID
   - Não considera assinaturas canceladas
   - Processa lotes pequenos
   - Usa cursor para percorrer as assinaturas
===================================================== */

async function findSubscriptionCandidates(
  afterId: string | null,
): Promise<SubscriptionCandidate[]> {
  const result = await pool.query<SubscriptionCandidate>(
    `
    SELECT
      s.id,
      s.asaas_subscription_id

    FROM subscriptions s

    WHERE s.asaas_subscription_id IS NOT NULL

      AND s.status IN (
        'ACTIVE',
        'OVERDUE'
      )

      -- Seleciona a assinatura por proprietário, mesmo que
      -- s.restaurant_id seja NULL ou o dono tenha vários restaurantes.
      AND EXISTS (
        SELECT 1
        FROM users u
        WHERE u.id = s.owner_user_id
      )

      AND EXISTS (
        SELECT 1
        FROM asaas_checkout_sessions c
        INNER JOIN restaurants checkout_r
          ON checkout_r.id = c.restaurant_id
         AND checkout_r.owner_user_id = s.owner_user_id
        WHERE c.subscription_id = s.id
          AND c.owner_user_id = s.owner_user_id
          AND c.asaas_subscription_id = s.asaas_subscription_id
          AND c.status = 'PAID'
          AND c.asaas_customer_id IS NOT NULL
          AND c.asaas_checkout_id IS NOT NULL
      )

      AND (
        $1::uuid IS NULL
        OR s.id > $1::uuid
      )

    ORDER BY s.id ASC

    LIMIT $2
    `,
    [
      afterId,
      BATCH_SIZE,
    ],
  );

  return result.rows;
}

/* =====================================================
   EXECUTAR VERIFICAÇÃO FINANCEIRA
===================================================== */

async function runBillingAccessCheck(): Promise<void> {
  /* =====================================================
     EVITAR EXECUÇÕES SOBREPOSTAS
  ===================================================== */

  if (running) {
    console.log(
      "[ASAAS BILLING] Verificação anterior ainda em andamento",
    );

    return;
  }

  running = true;

  const summary: WorkerResult = {
    examined: 0,
    active: 0,
    overdue: 0,
    review: 0,
    unchanged: 0,
    errors: 0,
  };

  try {
    /* =================================================
       1. BUSCAR PRÓXIMO LOTE
    ================================================= */

    let candidates =
      await findSubscriptionCandidates(
        lastSubscriptionId,
      );

    /* =================================================
       2. REINICIAR PERCURSO QUANDO CHEGAR AO FIM
    ================================================= */

    if (
      candidates.length === 0 &&
      lastSubscriptionId !== null
    ) {
      lastSubscriptionId = null;

      candidates =
        await findSubscriptionCandidates(null);
    }

    if (candidates.length === 0) {
      console.log(
        "[ASAAS BILLING] Nenhuma assinatura elegível",
      );

      return;
    }

    /* =================================================
       3. REAVALIAR CADA ASSINATURA

       O serviço de enforcement:
       - Consulta o Asaas;
       - Avalia o prazo de tolerância;
       - Preserva bloqueios MASTER;
       - Respeita a flag de segurança.
    ================================================= */

    for (const subscription of candidates) {
      lastSubscriptionId = subscription.id;

      summary.examined++;

      try {
        const access =
          await enforceAsaasSubscriptionAccess(
            subscription.asaas_subscription_id,
          );

        switch (access.decision) {
          case "ACTIVE":
            summary.active++;
            break;

          case "OVERDUE":
            summary.overdue++;
            break;

          case "REVIEW":
            summary.review++;
            break;

          default:
            summary.unchanged++;
            break;
        }

        console.log(
          "[ASAAS BILLING] Assinatura verificada:",
          {
            subscriptionId: subscription.id,
            decision: access.decision,
            applied: access.applied,
            subscriptionChanged:
              access.subscriptionChanged,
            restaurantChanged:
              access.restaurantChanged,
            reason: access.reason,
          },
        );
      } catch (error) {
        summary.errors++;

        console.error(
          "[ASAAS BILLING] Falha na assinatura:",
          {
            subscriptionId: subscription.id,
            error,
          },
        );
      }
    }

    /* =================================================
       4. EXIBIR RESULTADO
    ================================================= */

    console.log(
      "[ASAAS BILLING] Resumo:",
      summary,
    );
  } catch (error) {
    console.error(
      "[ASAAS BILLING] Erro geral:",
      error,
    );
  } finally {
    running = false;
  }
}

/* =====================================================
   INICIAR WORKER

   Requer ativação explícita:
   ASAAS_BILLING_ACCESS_WORKER_ENABLED=true

   Isso NÃO ativa o bloqueio financeiro.

   O bloqueio continua controlado por:
   ASAAS_BILLING_ACCESS_ENFORCEMENT
===================================================== */

const workerEnabled =
  process.env.ASAAS_BILLING_ACCESS_WORKER_ENABLED ===
  "true";

if (!workerEnabled) {
  console.log(
    "[ASAAS BILLING] Worker desativado",
  );
} else {
  if (process.env.ASAAS_ENV !== "sandbox") {
    throw new Error(
      "Worker financeiro permitido somente no Sandbox",
    );
  }

  console.log(
    "[ASAAS BILLING] Worker iniciado no Sandbox",
  );

  console.log(
    "[ASAAS BILLING] Enforcement:",
    process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT ===
      "true"
      ? "ATIVO"
      : "SIMULAÇÃO",
  );

  // Primeira verificação ao iniciar.
  await runBillingAccessCheck();

  // Próximas verificações a cada 5 minutos.
  setInterval(() => {
    void runBillingAccessCheck();
  }, INTERVAL_MS);
}
