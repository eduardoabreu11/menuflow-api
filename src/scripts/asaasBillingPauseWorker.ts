import { Pool } from "pg";
import { pool } from "../database/database.js";
import {
  previewAsaasBillingPause,
} from "../services/asaas/asaasBillingPausePreviewService.js";
import {
  executeAsaasBillingPauseTransition,
} from "../services/asaas/asaasBillingPauseTransitionService.js";

/**
 * Worker independente da suspensao de assinaturas.
 *
 * Por padrao: SOMENTE LEITURA, inclusive no --once.
 * Para executar transicoes exige SIMULTANEAMENTE:
 *   --apply
 *   ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED=true
 *   ASAAS_ENV=sandbox
 *   PostgreSQL local e banco serviu_access_test OU serviu_dev autorizado
 *   ASAAS_BILLING_PAUSE_ALLOWED_SUBSCRIPTION_ID=sub_... (uma assinatura)
 *   ASAAS_BILLING_PAUSE_ALLOW_DEV_DB=true para o serviu_dev
 *
 * Nada disso e ativado por padrao.
 */

const INTERVAL_MS = 5 * 60 * 1000;
const BATCH_SIZE = 10;
const once = process.argv.includes("--once");
const applyArg = process.argv.includes("--apply");
const dateArgs = process.argv.filter(arg => arg.startsWith("--test-date="));
if (dateArgs.length > 1) throw new Error("Use apenas um --test-date");
const simulatedDate = dateArgs[0]?.slice("--test-date=".length);
if (simulatedDate && (applyArg || !once)) {
  throw new Error("--test-date exige --once e proibe --apply");
}
if (simulatedDate) {
  const date = new Date(`${simulatedDate}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(simulatedDate) ||
      Number.isNaN(date.getTime()) ||
      date.toISOString().slice(0, 10) !== simulatedDate) {
    throw new Error("--test-date exige data valida YYYY-MM-DD");
  }
}
const enabled = process.env.ASAAS_BILLING_PAUSE_WORKER_ENABLED === "true";
const apply =
  applyArg && process.env.ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED === "true";
const allowedSubscriptionId = process.env.ASAAS_BILLING_PAUSE_ALLOWED_SUBSCRIPTION_ID;
let connectedDatabase: string | null = null;

let running = false;
let lastId: string | null = null;
let errors = 0;

type Candidate = {
  id: string;
  asaas_subscription_id: string;
  billing_pause_state: string;
};

async function ensureSafeEnvironment(): Promise<void> {
  if (process.env.ASAAS_ENV !== "sandbox") {
    throw new Error("Worker so pode rodar no Asaas Sandbox");
  }
  if (applyArg && !apply) {
    throw new Error(
      "--apply exige ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED=true",
    );
  }
  if (apply) {
    if (!["localhost", "127.0.0.1", "::1"].includes(process.env.DB_HOST ?? "")) {
      throw new Error("Escritas exigem PostgreSQL local");
    }
    const db = await pool.query<{ name: string }>(
      "SELECT current_database() AS name",
    );
    connectedDatabase = db.rows[0]?.name ?? null;
    if (connectedDatabase === "serviu_dev" &&
        process.env.ASAAS_BILLING_PAUSE_ALLOW_DEV_DB !== "true") {
      throw new Error("Escritas em serviu_dev exigem ASAAS_BILLING_PAUSE_ALLOW_DEV_DB=true");
    }
    if (connectedDatabase !== "serviu_access_test" && connectedDatabase !== "serviu_dev") {
      throw new Error("Escritas proibidas neste banco");
    }
    if (!allowedSubscriptionId || !/^sub_[A-Za-z0-9]+$/.test(allowedSubscriptionId)) {
      throw new Error("--apply exige ASAAS_BILLING_PAUSE_ALLOWED_SUBSCRIPTION_ID");
    }
  }
}

async function assertNotSharedWithDevelopment(subscriptionId: string): Promise<void> {
  // O serviu_access_test foi CLONADO do serviu_dev e pode apontar para
  // a MESMA assinatura remota. Nunca aplicar em IDs presentes no dev.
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
    const found = await dev.query<{ used: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM subscriptions WHERE asaas_subscription_id = $1
      ) AS used
    `, [subscriptionId]);
    if (found.rows[0]?.used !== false) {
      throw new Error("RECUSADO: assinatura tambem pertence ao serviu_dev; use assinatura descartavel exclusiva");
    }
  } finally {
    await dev.end();
  }
}

async function loadCandidates(afterId: string | null): Promise<Candidate[]> {
  const records = await pool.query<Candidate>(
    `
      SELECT s.id, s.asaas_subscription_id, s.billing_pause_state
        FROM subscriptions s
       WHERE s.asaas_subscription_id IS NOT NULL
         AND s.status IN ('ACTIVE', 'OVERDUE')
         AND s.billing_pause_state IN (
           'RUNNING', 'PAUSE_PENDING', 'PAUSED', 'RESUME_PENDING'
         )
         AND EXISTS (
           SELECT 1 FROM asaas_checkout_sessions c
           JOIN restaurants cr
             ON cr.id = c.restaurant_id
            AND cr.owner_user_id = s.owner_user_id
           WHERE c.subscription_id = s.id
             AND c.owner_user_id = s.owner_user_id
             AND c.asaas_subscription_id = s.asaas_subscription_id
             AND c.status = 'PAID'
         )
         AND ($1::uuid IS NULL OR s.id > $1::uuid)
       ORDER BY s.id ASC
       LIMIT $2
    `,
    [afterId, BATCH_SIZE],
  );
  return records.rows;
}

async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    let candidates = await loadCandidates(lastId);
    if (!candidates.length && lastId) {
      lastId = null;
      candidates = await loadCandidates(null);
    }
    if (!candidates.length) {
      console.log("[ASAAS PAUSE] Nenhuma assinatura elegivel");
      return;
    }

    for (const c of candidates) {
      lastId = c.id;
      try {
        if (apply) {
          if (c.asaas_subscription_id !== allowedSubscriptionId) {
            console.log("[ASAAS PAUSE] Ignorando assinatura fora da lista de teste", { subscriptionId: c.id });
            continue;
          }
          if (connectedDatabase === "serviu_access_test") {
            await assertNotSharedWithDevelopment(c.asaas_subscription_id);
          }
          const executed = await executeAsaasBillingPauseTransition(
            c.asaas_subscription_id,
          );
          console.log("[ASAAS PAUSE] Transicao:", {
            subscriptionId: c.id,
            action: executed.action,
            applied: executed.applied,
            pending: executed.pending,
            reason: executed.reason,
          });
        } else {
          // Uma operacao *_PENDING nunca deve ser descrita como decisao
          // normal da politica: exige reconciliacao remota pelo orquestrador.
          // O worker sem --apply nao executa reconciliacao com escritas.
          if (
            c.billing_pause_state === "PAUSE_PENDING" ||
            c.billing_pause_state === "RESUME_PENDING"
          ) {
            console.warn("[ASAAS PAUSE] Operacao pendente:", {
              subscriptionId: c.id,
              asaasSubscriptionId: c.asaas_subscription_id,
              state: c.billing_pause_state,
              reason:
                "Requer conciliacao do estado remoto antes de finalizar. " +
                "Modo somente leitura: nenhuma transicao executada.",
              applied: false,
            });
            continue;
          }

          const preview = await previewAsaasBillingPause(
            c.asaas_subscription_id,
            simulatedDate ? { testToday: simulatedDate } : undefined,
          );
          console.log("[ASAAS PAUSE] Somente leitura:", {
            subscriptionId: c.id,
            state: c.billing_pause_state,
            action: preview.action,
            reason: preview.reason,
            futurePendingPaymentIds: preview.futurePendingPaymentIds ?? [],
            applied: false,
          });
        }
      } catch (error) {
        errors++;
        console.error("[ASAAS PAUSE] Erro ao verificar assinatura:", {
          subscriptionId: c.id,
          error,
        });
      }
    }
  } finally {
    running = false;
  }
}

async function start(): Promise<void> {
  if (!once && !enabled) {
    console.log("[ASAAS PAUSE] Worker desativado");
    return;
  }
  await ensureSafeEnvironment();
  console.log("[ASAAS PAUSE] Modo:", apply ? "TESTE COM ESCRITAS" : "SOMENTE LEITURA");
  await tick();
  if (!once) {
    setInterval(() => {
      void tick().catch(error => console.error("[ASAAS PAUSE] Erro geral:", error));
    }, INTERVAL_MS);
  }
}

start().then(() => {
  if (once) process.exit(errors > 0 ? 1 : 0); // Banco de dados legado mantem um PoolClient aberto.
}).catch(error => {
  console.error("[ASAAS PAUSE] Falha:", error);
  process.exit(1);
});
