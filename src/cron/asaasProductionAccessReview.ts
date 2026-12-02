import { pool } from "../database/database.js";
import { getAsaasAccessBaseUrl } from "../services/asaas/asaasAccessEnvironment.js";
import { reconcileAsaasSubscriptionAccess } from "../services/asaas/asaasSubscriptionAccessService.js";
import { enforceAsaasSubscriptionAccess } from "../services/asaas/asaasSubscriptionAccessEnforcementService.js";

const INTERVAL_MS = 60 * 60 * 1000;
const PAGE_SIZE = 50;
let started = false;
let running = false;

type Candidate = { asaas_subscription_id: string };
type ReviewSummary = {
  examined: number;
  active: number;
  overdue: number;
  review: number;
  applied: number;
  errors: number;
};

function checkContext(): void {
  if (process.env.ASAAS_ENV !== "production") {
    throw new Error("Rotina exclusiva de Asaas Production");
  }
  getAsaasAccessBaseUrl();
  if (process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT === "true") {
    throw new Error("Enforcement legado nao autorizado em Production");
  }
}

/**
 * Varredura com cursor estavel; dados sao consultados, nunca alterados,
 * salvo quando a flag independente para cada decisao estiver habilitada.
 * Sem chamadas POST/PUT/DELETE para o Asaas.
 */
export async function runAsaasProductionAccessReview(): Promise<ReviewSummary> {
  checkContext();
  const summary: ReviewSummary = {
    examined: 0, active: 0, overdue: 0, review: 0, applied: 0, errors: 0,
  };
  let after: string | null = null;
  for (;;) {
    const page: import("pg").QueryResult<Candidate> = await pool.query<Candidate>(
      `SELECT s.asaas_subscription_id
         FROM subscriptions s
        WHERE s.asaas_subscription_id IS NOT NULL
          AND s.status IN ('ACTIVE', 'OVERDUE')
          AND s.billing_pause_state = 'RUNNING'
          AND s.asaas_subscription_id > COALESCE($1::text, '')
          AND EXISTS (
             SELECT 1 FROM asaas_checkout_sessions c
              WHERE c.subscription_id = s.id
                AND c.owner_user_id = s.owner_user_id
                AND c.status = 'PAID'
                AND c.asaas_subscription_id = s.asaas_subscription_id
          )
        ORDER BY s.asaas_subscription_id
        LIMIT $2`,
      [after, PAGE_SIZE],
    );
    if (page.rows.length === 0) break;
    for (const row of page.rows as Candidate[]) {
      after = row.asaas_subscription_id;
      summary.examined++;
      try {
        const result = await reconcileAsaasSubscriptionAccess(row.asaas_subscription_id);
        if (result.decision === "ACTIVE") summary.active++;
        else if (result.decision === "OVERDUE") summary.overdue++;
        else summary.review++;

        const mayWrite = result.decision === "OVERDUE"
          ? process.env.ASAAS_PRODUCTION_OVERDUE_ENFORCEMENT_ENABLED === "true"
          : result.decision === "ACTIVE" &&
            process.env.ASAAS_PRODUCTION_PAYMENT_REACTIVATION_ENABLED === "true";
        if (mayWrite) {
          const applied = await enforceAsaasSubscriptionAccess(row.asaas_subscription_id);
          if (applied.applied && (applied.subscriptionChanged || applied.restaurantChanged)) {
            summary.applied++;
          }
        }
      } catch (error) {
        summary.errors++;
        console.error("[ASAAS ACCESS REVIEW] Falha ao avaliar assinatura:", {
          id: row.asaas_subscription_id,
          error: error instanceof Error ? error.message : "erro desconhecido",
        });
      }
    }
    if (page.rows.length < PAGE_SIZE) break;
  }
  return summary;
}

async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const summary = await runAsaasProductionAccessReview();
    console.log("[ASAAS ACCESS REVIEW]", summary);
  } catch (error) {
    console.error("[ASAAS ACCESS REVIEW] Falha na rotina:", error);
  } finally {
    running = false;
  }
}

export function startAsaasProductionAccessReview(): void {
  if (started || process.env.ASAAS_PRODUCTION_ACCESS_CRON_ENABLED !== "true") return;
  checkContext();
  started = true;
  void tick();
  const interval = setInterval(() => void tick(), INTERVAL_MS);
  interval.unref();
  console.log("[ASAAS ACCESS REVIEW] Monitoramento Production iniciado.");
}
