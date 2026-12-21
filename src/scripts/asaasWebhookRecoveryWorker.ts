import { runAsaasPixRuntimeOnce } from '../services/asaas/asaasPixMonthlyRuntimeService.js';
import { recoverAsaasPixMonthlyPaymentByPolling } from '../services/asaas/asaasPixMonthlyPaymentPollingService.js';
import { generateAsaasPixMonthlyDue } from "../services/asaas/asaasPixMonthlyGenerationService.js";
import { recoverAsaasPixMonthlyAccess } from "../services/asaas/asaasPixMonthlyAccessService.js";
import { Pool } from "pg";
import { recoverPaidAsaasPixMonthlyRenewals } from "../services/asaas/asaasPixMonthlyRenewalRecoveryService.js";
import { pool } from "../database/database.js";
import {
  recoverPendingAsaasWebhooks,
} from "../services/asaas/asaasWebhookRecoveryService.js";
import {
  reviewAsaasAccessAfterPayment,
} from "../services/asaas/asaasPaymentAccessReviewService.js";

/**
 * Recuperacao financeira no Asaas Sandbox.
 *
 * - Mantem a recuperacao dos eventos de webhook ainda pendentes.
 * - Reavalia uma reativacao cujo webhook JA foi processado, usando
 *   a mensalidade local PAID que originou a suspensao.
 * - Nao modifica o estado por conta propria: reutiliza a revisao
 *   e o orquestrador existentes, com todas as suas travas internas.
 * - Retry extra SOMENTE com flags explicitas e UMA assinatura autorizada.
 * - Nunca executa essa rotina de retry no banco de producao.
 */
const INTERVAL_MS = 5 * 60 * 1000;
const once = process.argv.includes("--once");
const RETRY_ENABLED =
  process.env.ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED === "true" &&
  process.env.ASAAS_BILLING_ACCESS_RETRY_ENABLED === "true";

let running = false;

type RetryCandidate = {
  local_payment_id: string;
  billing_pause_state: string;
};

async function retryPaidAccessIfAuthorized(): Promise<void> {
  if (!RETRY_ENABLED) return;

  const allowedId = process.env.ASAAS_BILLING_PAUSE_ALLOWED_SUBSCRIPTION_ID;
  if (!allowedId || !/^sub_[A-Za-z0-9]+$/.test(allowedId)) {
    throw new Error(
      "[ASAAS RECOVERY] Retry exige uma assinatura Sandbox explicitamente autorizada",
    );
  }

  if (!["localhost", "127.0.0.1", "::1"].includes(process.env.DB_HOST ?? "")) {
    throw new Error("[ASAAS RECOVERY] Retry exige PostgreSQL local");
  }

  const database = await pool.query<{ database_name: string }>(
    "SELECT current_database() AS database_name",
  );
  const databaseName = database.rows[0]?.database_name;
  if (databaseName !== "serviu_access_test" && databaseName !== "serviu_dev") {
    throw new Error("[ASAAS RECOVERY] Retry recusado fora dos bancos de teste");
  }
  if (
    databaseName === "serviu_dev" &&
    process.env.ASAAS_BILLING_PAUSE_ALLOW_DEV_DB !== "true"
  ) {
    throw new Error("[ASAAS RECOVERY] Retry no serviu_dev nao autorizado");
  }

  // Bancos de teste podem conter assinaturas clonadas de serviu_dev.
  // Nunca modificar no Sandbox uma assinatura que ainda seja usada no dev.
  if (databaseName === "serviu_access_test") {
    const dev = new Pool({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: "serviu_dev",
      max: 1,
      connectionTimeoutMillis: 5000,
    });
    try {
      const shared = await dev.query<{ used: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM subscriptions WHERE asaas_subscription_id = $1
         ) AS used`,
        [allowedId],
      );
      if (shared.rows[0]?.used !== false) {
        throw new Error("[ASAAS RECOVERY] Assinatura compartilhada com serviu_dev: recusado");
      }
    } finally {
      await dev.end();
    }
  }

  // Na fase PAUSED, a unica cobranca que pode autorizar o retorno e
  // a que foi registrada como causadora da suspensao.
  // RESUME_PENDING tambem pode ser reconciliado depois de um timeout.
  const candidates = await pool.query<RetryCandidate>(
    `
      SELECT p.id AS local_payment_id, s.billing_pause_state
      FROM subscriptions s
      JOIN payments p
        ON p.subscription_id = s.id
       AND p.owner_user_id = s.owner_user_id
       AND p.gateway_provider = 'ASAAS'
       AND p.gateway_payment_id = s.billing_pause_payment_id
       AND p.status = 'PAID'
      WHERE s.asaas_subscription_id = $1
        AND s.status = 'OVERDUE'
        AND s.billing_pause_state IN ('PAUSED', 'RESUME_PENDING')
      LIMIT 2
    `,
    [allowedId],
  );

  if (candidates.rows.length > 1) {
    throw new Error("[ASAAS RECOVERY] Vinculo de pagamento ambiguo; revisar");
  }
  const candidate = candidates.rows[0];
  if (!candidate) return;

  console.log("[ASAAS RECOVERY] Reavaliando acesso pago:", {
    state: candidate.billing_pause_state,
    subscriptionId: allowedId,
  });
  await reviewAsaasAccessAfterPayment(candidate.local_payment_id);
}

async function runRecovery(): Promise<void> {
  if (running) return;
  running = true;
  try {
    // Uma falha de webhook nao deve impedir uma tentativa independente
    // de reconciliar o acesso de um pagamento ja processado.
    try {
      const result = await recoverPendingAsaasWebhooks();
      console.log("[ASAAS RECOVERY] Resultado:", result);
    } catch (error) {
      console.error("[ASAAS RECOVERY] Falha nos webhooks pendentes:", error);
    }
    try {
      await retryPaidAccessIfAuthorized();
    } catch (error) {
      console.error("[ASAAS RECOVERY] Falha ao reavaliar acesso pago:", error);
    }
    // When the new runtime is explicitly enabled, the same cross-process lock
    // covers this worker and the normal API cron. Never fall back on a refusal.
    if (process.env.ASAAS_PIX_MONTHLY_RUNTIME_ENABLED === 'true') {
      try { console.log('[PIX RUNTIME]',await runAsaasPixRuntimeOnce()); }
      catch { console.warn('[PIX RUNTIME] Falha inconclusiva'); }
      return;
    }
    // Legacy manual Sandbox mode; do not run alongside the new runtime.
    // Sandbox pilot: reconcile independently when no webhook was delivered.
    try {
      if (process.env.ASAAS_PIX_MONTHLY_POLLING_ENABLED === 'true') {
        console.log('[PIX POLLING]', await recoverAsaasPixMonthlyPaymentByPolling());
      }
    } catch (error) {
      console.error('[PIX POLLING] Falha na rotina:', error);
    }
    // Independent of webhook processing: recover even after a process restart.
    try {
      if (process.env.ASAAS_PIX_MONTHLY_RECOVERY_ENABLED === "true") {
        const pix = await recoverPaidAsaasPixMonthlyRenewals();
        console.log("[PIX RENEWAL RECOVERY] Resultado:", pix);
      }
    } catch (error) {
      console.error("[PIX RENEWAL RECOVERY] Falha na rotina:", error);
    }
    try {
      if (process.env.ASAAS_PIX_MONTHLY_ACCESS_ENABLED === "true") {
        console.log("[PIX ACCESS] Resultado:", await recoverAsaasPixMonthlyAccess());
      }
    } catch (error) {
      console.error("[PIX ACCESS] Falha na rotina:", error);
    }
    try {
      if (process.env.ASAAS_PIX_MONTHLY_GENERATION_ENABLED === "true") {
        console.log("[PIX GENERATION] Resultado:", await generateAsaasPixMonthlyDue());
      }
    } catch (error) {
      console.error("[PIX GENERATION] Falha na rotina:", error);
    }
  } finally {
    running = false;
  }
}

if (process.env.ASAAS_ENV !== "sandbox") {
  throw new Error("Worker de recuperacao permitido somente no Sandbox");
}

console.log("[ASAAS RECOVERY] Worker iniciado no Sandbox");
await runRecovery();

if (once) {
  await pool.end();
} else {
  setInterval(() => {
    void runRecovery();
  }, INTERVAL_MS);
}
