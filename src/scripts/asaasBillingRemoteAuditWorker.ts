/**
 * Serviu - auditoria financeira remota, somente leitura.
 *
 * - NAO importa enforceAsaasSubscriptionAccess.
 * - Consulta Asaas Sandbox exclusivamente com GET.
 * - Usa somente SELECT no PostgreSQL (inclusive no servico de conciliacao).
 * - Forca transacoes read-only pelo protocolo PostgreSQL, antes de importar pool.
 * - Falha se a sessao nao confirmar read-only.
 * - Nunca habilita bloqueio, pausa, cron continuo ou envio de cobrancas.
 *
 * Execucao futura em Cron Job (nao configurar ainda):
 *   node dist/scripts/asaasBillingRemoteAuditWorker.js
 */
import { assertRemoteSandboxAuditAllowed } from "../services/asaas/asaasBillingRemoteAuditGuards.js";

const BATCH_SIZE = 10;
const MAX_SUBSCRIPTIONS = 5000;

type Candidate = { id: string; asaas_subscription_id: string };
type Decision = "ACTIVE" | "OVERDUE" | "UNCHANGED" | "REVIEW";

async function main(): Promise<void> {
  // Guardas ANTES do import do banco (que abre conexao automaticamente).
  assertRemoteSandboxAuditAllowed(process.env, process.argv.slice(2));

  // Todas as novas sessoes abertas pelo pg recebem esta configuracao.
  // A checagem SHOW abaixo falha fechada se o servidor nao a aceitar.
  process.env.PGOPTIONS = "-c default_transaction_read_only=on";

  const { pool } = await import("../database/database.js");
  try {
    const checks = await pool.query<{
      banco: string;
      readonly: string;
    }>(
      "SELECT current_database() AS banco, current_setting('default_transaction_read_only') AS readonly",
    );
    if (
      checks.rows.length !== 1 ||
      checks.rows[0]?.banco !== "serviu_ovi3" ||
      checks.rows[0]?.readonly !== "on"
    ) {
      throw new Error("Conexao remota nao esta no banco esperado em modo read-only");
    }

    // O reconciliador escolhido apenas consulta Asaas (GET) e banco (SELECT).
    // Nao importar o servico de enforcement (ele contem UPDATEs).
    const { reconcileAsaasSubscriptionAccess } = await import(
      "../services/asaas/asaasSubscriptionAccessService.js"
    );

    let cursor: string | null = null;
    const summary: Record<Decision, number> & { examined: number; errors: number } = {
      ACTIVE: 0,
      OVERDUE: 0,
      UNCHANGED: 0,
      REVIEW: 0,
      examined: 0,
      errors: 0,
    };

    while (true) {
      const result: { rows: Candidate[] } = await pool.query<Candidate>(
        `
        SELECT s.id, s.asaas_subscription_id
        FROM subscriptions s
        WHERE s.asaas_subscription_id IS NOT NULL
          AND s.status IN ('ACTIVE', 'OVERDUE')
          AND EXISTS (
            SELECT 1 FROM users u WHERE u.id = s.owner_user_id
          )
          AND EXISTS (
            SELECT 1
            FROM asaas_checkout_sessions c
            JOIN restaurants r
              ON r.id = c.restaurant_id
             AND r.owner_user_id = s.owner_user_id
            WHERE c.subscription_id = s.id
              AND c.owner_user_id = s.owner_user_id
              AND c.asaas_subscription_id = s.asaas_subscription_id
              AND c.status = 'PAID'
              AND c.asaas_customer_id IS NOT NULL
              AND c.asaas_checkout_id IS NOT NULL
          )
          AND ($1::uuid IS NULL OR s.id > $1::uuid)
        ORDER BY s.id ASC
        LIMIT $2
        `,
        [cursor, BATCH_SIZE],
      );

      if (result.rows.length === 0) break;
      for (const item of result.rows) {
        cursor = item.id;
        summary.examined++;
        if (summary.examined > MAX_SUBSCRIPTIONS) {
          throw new Error("Limite de auditoria atingido: verificacao manual necessaria");
        }
        try {
          const access = await reconcileAsaasSubscriptionAccess(item.asaas_subscription_id);
          if (access.applied !== false) {
            throw new Error("Reconciliador retornou aplicado=true; auditoria interrompida");
          }
          summary[access.decision]++;
          console.log("[ASAAS AUDIT READONLY]", {
            subscriptionId: item.id,
            decision: access.decision,
            applied: false,
            reason: access.reason,
          });
        } catch (err) {
          summary.errors++;
          console.error("[ASAAS AUDIT READONLY] Falha na avaliacao", {
            subscriptionId: item.id,
            error: err instanceof Error ? err.message : "erro desconhecido",
          });
        }
      }
      if (result.rows.length < BATCH_SIZE) break;
    }

    console.log("[ASAAS AUDIT READONLY] Resumo:", { ...summary, applied: false });
    if (summary.errors > 0) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

try {
  await main();
} catch (err) {
  process.exitCode = 1;
  console.error(
    "[ASAAS AUDIT READONLY] Execucao abortada:",
    err instanceof Error ? err.message : "erro desconhecido",
  );
}
