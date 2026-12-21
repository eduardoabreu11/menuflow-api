import { pool } from "../database/database.js";

import {
  enforceAsaasSubscriptionAccess,
} from "../services/asaas/asaasSubscriptionAccessEnforcementService.js";

/* =====================================================
   CONFIGURAÇÕES
===================================================== */

const INTERVAL_MS = 5 * 60 * 1000;
const BATCH_SIZE = 10;
const once = process.argv.includes("--once");

// Explicit, fail-closed Sandbox-only scope for the periodic pilot.
const pilotArgs = process.argv.filter((arg) => arg.startsWith("--sandbox-pilot"));
const pilotArg = pilotArgs[0];
if (pilotArgs.length > 1 || (pilotArg !== undefined &&
    !/^--sandbox-pilot-subscription=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(pilotArg))) {
  throw new Error("Escopo do piloto invalido");
}
const pilotSubscriptionId = pilotArg?.split("=")[1]?.toLowerCase() ?? null;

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

      AND ($3::uuid IS NULL OR (
        s.id = $3::uuid AND s.billing_pause_state = 'RUNNING'
      ))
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
      pilotSubscriptionId,
    ],
  );

  return result.rows;
}

/* =====================================================
   EXECUTAR VERIFICAÇÃO FINANCEIRA
===================================================== */

async function runBillingAccessCheck(): Promise<WorkerResult | null> {
  /* =====================================================
     EVITAR EXECUÇÕES SOBREPOSTAS
  ===================================================== */

  if (running) {
    console.log(
      "[ASAAS BILLING] Verificação anterior ainda em andamento",
    );

    return null;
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
      lastSubscriptionId !== null &&
      !once
    ) {
      lastSubscriptionId = null;

      candidates =
        await findSubscriptionCandidates(null);
    }

    if (candidates.length === 0) {
      console.log(
        "[ASAAS BILLING] Nenhuma assinatura elegível",
      );

      return summary;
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
      if (pilotSubscriptionId !== null && subscription.id !== pilotSubscriptionId) {
        throw new Error("Candidato fora do escopo do piloto");
      }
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
            paymentId: access.paymentId,
            dueDate: access.dueDate,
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
    summary.errors++;
    console.error(
      "[ASAAS BILLING] Erro geral:",
      error,
    );
  } finally {
    running = false;
  }
  return summary;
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

async function startBillingAccessWorker(): Promise<void> {
  if (pilotSubscriptionId !== null) {
    if (once || !workerEnabled ||
        process.env.ASAAS_ENV !== "sandbox" ||
        process.env.DB_NAME !== "serviu_dev" ||
        !["localhost", "127.0.0.1", "::1"].includes(process.env.DB_HOST ?? "") ||
        (process.env.ASAAS_BASE_URL || "https://api-sandbox.asaas.com/v3").replace(/\/+$/, "") !== "https://api-sandbox.asaas.com/v3") {
      throw new Error("Piloto exige worker periodico Sandbox e serviu_dev local");
    }
    const context = await pool.query<{ db: string; host: string; schema_name: string }>(
      "SELECT current_database() db,host(inet_server_addr()) host,current_schema() schema_name",
    );
    const row = context.rows[0];
    if (!row || row.db !== "serviu_dev" || !["127.0.0.1", "::1"].includes(row.host) ||
        row.schema_name !== "public") {
      throw new Error("Banco efetivo do piloto nao autorizado");
    }
    console.log("[ASAAS BILLING] Escopo Sandbox:", pilotSubscriptionId);
  }
  if (!workerEnabled && !once) {
    console.log("[ASAAS BILLING] Worker desativado");
    return;
  }

  if (once) {
    try {
      if (
        process.env.ASAAS_ENV !== "sandbox" ||
        process.env.DB_NAME !== "serviu_dev" ||
        !["localhost", "127.0.0.1", "::1"].includes(process.env.DB_HOST ?? "")
      ) {
        throw new Error("--once so permite Sandbox com banco serviu_dev local");
      }
      if (
        process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT === "true" ||
        process.argv.includes("--apply")
      ) {
        throw new Error("--once exige simulacao; bloqueios e --apply proibidos");
      }

      console.log("[ASAAS BILLING] --once: simulacao local, sem alteracoes");
      let checked = 0;
      let errors = 0;
      let batches = 0;
      let result: WorkerResult | null;
      do {
        result = await runBillingAccessCheck();
        if (!result) throw new Error("Execucao concorrente detectada");
        checked += result.examined;
        errors += result.errors;
        batches++;
        if (batches > 1000) throw new Error("Limite de lotes atingido");
      } while (result.examined === BATCH_SIZE && result.errors === 0);
      console.log("[ASAAS BILLING] --once finalizado:", {
        examined: checked,
        errors,
        batches,
        applied: false,
      });
      if (errors > 0) process.exitCode = 1;
    } finally {
      await pool.end();
    }
    return;
  }

  const asaasEnv = process.env.ASAAS_ENV;

if (asaasEnv !== "sandbox" && asaasEnv !== "production") {
  throw new Error("Ambiente Asaas invalido para worker financeiro");
}

if (
  asaasEnv === "production" &&
  process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT === "true"
) {
  throw new Error(
    "Aplicacao financeira em Production ainda nao autorizada",
  );
}
  console.log(`[ASAAS BILLING] Worker iniciado em ${process.env.ASAAS_ENV}`);
  console.log(
    "[ASAAS BILLING] Enforcement:",
    process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT === "true"
      ? "ATIVO"
      : "SIMULACAO",
  );
  await runBillingAccessCheck();
  setInterval(() => {
    void runBillingAccessCheck();
  }, INTERVAL_MS);
}

await startBillingAccessWorker();