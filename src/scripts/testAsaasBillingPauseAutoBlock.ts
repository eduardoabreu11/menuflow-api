import { strict as assert } from "node:assert";
import dotenv from "dotenv";

dotenv.config();

// Segurança absoluta para este teste: nunca escrever no banco principal.
if (!["localhost", "127.0.0.1", "::1"].includes(process.env.DB_HOST ?? "")) {
  throw new Error("Teste exige DB_HOST local");
}
if (process.env.ASAAS_ENV !== "sandbox") {
  throw new Error("Teste exige ASAAS_ENV=sandbox");
}
process.env.DB_NAME = "serviu_access_test";
process.env.ASAAS_ENV = "sandbox";
process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT = "false";
process.env.ASAAS_BILLING_ACCESS_WORKER_ENABLED = "false";
process.env.ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED = "true";
process.env.ASAAS_API_KEY = "MOCK_LOCAL_SEM_REDE";

const MOCK_PAYMENT = "pay_autoblocktest654";
const OWNER_EMAIL = "eduardoabreu69@gmail.com";

function todayBrazil(): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const part = (kind: string) => parts.find(x => x.type === kind)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}
function daysAgo(days: number): string {
  const today = `${todayBrazil()}T00:00:00.000Z`;
  const ts = Date.parse(today) - days * 86_400_000;
  return new Date(ts).toISOString().slice(0, 10);
}

type SavedSubscription = {
  id: string;
  owner_user_id: string;
  asaas_subscription_id: string;
  asaas_customer_id: string;
  monthly_price: number;
  status: string;
  updated_at: Date;
  next_billing_date: Date | string | null;
  billing_pause_state: string;
  billing_paused_at: Date | null;
  billing_pause_payment_id: string | null;
  billing_resumed_at: Date | null;
  billing_last_resume_payment_id: string | null;
  billing_restart_due_date: Date | string | null;
  billing_pause_error: string | null;
};
type SavedRestaurant = {
  id: string;
  name: string;
  status: string;
  admin_blocked_at: Date | null;
  billing_blocked_at: Date | null;
  updated_at: Date;
};

autoRun().catch(error => {
  console.error("TESTE FALHOU:", error);
  process.exitCode = 1;
});

async function autoRun(): Promise<void> {
  const { pool } = await import("../database/database.js");
  const { executeAsaasBillingPauseTransition } = await import(
    "../services/asaas/asaasBillingPauseTransitionService.js"
  );
  const originalFetch = globalThis.fetch;
  let saved: SavedSubscription | undefined;
  let restaurants: SavedRestaurant[] = [];
  let modified = false;

  try {
    const db = await pool.query<{ db: string }>("SELECT current_database() AS db");
    assert.equal(db.rows[0]?.db, "serviu_access_test", "Banco incorreto");
    const subResult = await pool.query<SavedSubscription>(`
      SELECT s.id, s.owner_user_id, s.asaas_subscription_id,
        c.asaas_customer_id, s.monthly_price::float AS monthly_price,
        s.status, s.updated_at, s.next_billing_date,
        s.billing_pause_state, s.billing_paused_at,
        s.billing_pause_payment_id, s.billing_resumed_at,
        s.billing_last_resume_payment_id, s.billing_restart_due_date,
        s.billing_pause_error
      FROM subscriptions s
      JOIN users u ON u.id = s.owner_user_id
      JOIN asaas_checkout_sessions c ON c.subscription_id = s.id
        AND c.owner_user_id = s.owner_user_id
        AND c.asaas_subscription_id = s.asaas_subscription_id
        AND c.status = 'PAID'
      WHERE u.email = $1 AND s.status <> 'CANCELED'
    `, [OWNER_EMAIL]);
    assert.equal(subResult.rows.length, 1, "Esperada uma assinatura no clone");
    saved = subResult.rows[0]!;
    const s = saved;
    assert.equal(s.status, "ACTIVE");
    assert.equal(s.billing_pause_state, "RUNNING");
    const restResult = await pool.query<SavedRestaurant>(`
      SELECT id, name, status, admin_blocked_at, billing_blocked_at, updated_at
      FROM restaurants WHERE owner_user_id = $1 ORDER BY id
    `, [s.owner_user_id]);
    restaurants = restResult.rows;
    assert.equal(restaurants.length, 2);
    assert.ok(restaurants.every(r => r.status === "ACTIVE" &&
      r.admin_blocked_at === null && r.billing_blocked_at === null));
    assert.ok(restaurants.some(r => r.name === "teste v1"));

    const previousEvents = await pool.query<{ n: number }>(`
      SELECT COUNT(*)::integer AS n FROM asaas_billing_pause_events
      WHERE subscription_id = $1 AND asaas_payment_id = $2
    `, [s.id, MOCK_PAYMENT]);
    assert.equal(previousEvents.rows[0]?.n, 0, "Evento de teste ja existe");

    let remoteStatus: "ACTIVE" | "INACTIVE" = "ACTIVE";
    let remoteNextDate = daysAgo(-20);
    let fakePaymentStatus: "OVERDUE" | "RECEIVED" = "OVERDUE";
    let timeoutAfterPause = true;
    let putCalls = 0;
    const subscriptionPath = `/v3/subscriptions/${encodeURIComponent(s.asaas_subscription_id)}`;
    const paymentDate = daysAgo(45);

    // TODAS as chamadas HTTP sao interceptadas; nenhum request sai para a rede.
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.hostname, "api-sandbox.asaas.com");
      const method = init?.method ?? "GET";
      const json = (value: unknown) => new Response(JSON.stringify(value), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
      if (url.pathname === subscriptionPath && method === "GET") {
        return json({ id: s.asaas_subscription_id, customer: s.asaas_customer_id,
          cycle: "MONTHLY", status: remoteStatus, value: s.monthly_price,
          nextDueDate: remoteNextDate });
      }
      if (url.pathname === `${subscriptionPath}/payments` && method === "GET") {
        return json({ hasMore: false, data: [{ id: MOCK_PAYMENT,
          subscription: s.asaas_subscription_id, customer: s.asaas_customer_id,
          status: fakePaymentStatus, value: s.monthly_price, dueDate: paymentDate }] });
      }
      if (url.pathname === `/v3/payments/${MOCK_PAYMENT}` && method === "GET") {
        return json({ id: MOCK_PAYMENT, subscription: s.asaas_subscription_id,
          customer: s.asaas_customer_id, status: fakePaymentStatus,
          value: s.monthly_price });
      }
      if (url.pathname === subscriptionPath && method === "PUT") {
        putCalls++;
        const body = JSON.parse(String(init?.body)) as {
          status: string;
          nextDueDate?: string;
          updatePendingPayments?: boolean;
        };
        assert.equal(body.updatePendingPayments, false);
        if (body.status !== "ACTIVE" && body.status !== "INACTIVE") {
          throw new Error("Status inesperado no PUT simulado");
        }
        remoteStatus = body.status;
        if (body.status === "ACTIVE") {
          assert.ok(body.nextDueDate);
          remoteNextDate = body.nextDueDate!;
        }
        if (body.status === "INACTIVE" && timeoutAfterPause) {
          timeoutAfterPause = false;
          throw new Error("Timeout simulado APOS sucesso no Asaas");
        }
        return json({ id: s.asaas_subscription_id, status: remoteStatus });
      }
      throw new Error(`Chamada HTTP inesperada: ${method} ${url.pathname}`);
    };

    console.log("[1/6] Banco isolado e Asaas 100% mockados.");
    modified = true;
    // A assinatura ainda esta ACTIVE e sem bloqueio financeiro.
    // O MASTER bloqueia apenas teste v1; o orquestrador deve
    // preparar OVERDUE e bloquear financeiramente ambos sozinho.
    await pool.query(`
      UPDATE restaurants SET status = 'BLOCKED', admin_blocked_at = NOW(),
        updated_at = NOW() WHERE owner_user_id = $1 AND name = 'teste v1'
    `, [s.owner_user_id]);

    const first = await executeAsaasBillingPauseTransition(s.asaas_subscription_id);
    assert.equal(first.action, "REVIEW");
    assert.equal(first.pending, true);
    assert.equal(putCalls, 1);
    assert.equal(remoteStatus, "INACTIVE");
    const pendingRow = await pool.query<{ billing_pause_state: string }>(
      "SELECT billing_pause_state FROM subscriptions WHERE id = $1", [s.id]);
    assert.equal(pendingRow.rows[0]?.billing_pause_state, "PAUSE_PENDING");
    const autoStatus = await pool.query<{ status: string }>(
      "SELECT status FROM subscriptions WHERE id = $1", [s.id],
    );
    assert.equal(autoStatus.rows[0]?.status, "OVERDUE");
    const autoBlocked = await pool.query<{ name: string; status: string; billing_blocked_at: Date | null; admin_blocked_at: Date | null }>(`
      SELECT name, status, billing_blocked_at, admin_blocked_at
        FROM restaurants WHERE owner_user_id = $1 ORDER BY name
    `, [s.owner_user_id]);
    assert.equal(autoBlocked.rows.length, 2);
    assert.ok(autoBlocked.rows.every(r => r.status === "BLOCKED" && r.billing_blocked_at !== null));
    assert.ok(autoBlocked.rows.find(r => r.name === "teste v1")?.admin_blocked_at);
    console.log("[2/6] Bloqueio local automatico + timeout deixaram PAUSE_PENDING sem repetir PUT.");

    const recovered = await executeAsaasBillingPauseTransition(s.asaas_subscription_id);
    assert.equal(recovered.action, "PAUSE");
    assert.equal(recovered.applied, true);
    assert.equal(putCalls, 1, "Recuperacao NAO pode enviar PUT de novo");
    const paused = await pool.query<{ billing_pause_state: string }>(
      "SELECT billing_pause_state FROM subscriptions WHERE id = $1", [s.id]);
    assert.equal(paused.rows[0]?.billing_pause_state, "PAUSED");
    console.log("[3/6] Recuperacao confirmou INACTIVE no Asaas e finalizou PAUSED.");

    const repeatPause = await executeAsaasBillingPauseTransition(s.asaas_subscription_id);
    assert.equal(repeatPause.action, "NONE");
    assert.equal(putCalls, 1);
    console.log("[4/6] Reprocessamento nao duplicou suspensao.");

    fakePaymentStatus = "RECEIVED";
    const resumed = await executeAsaasBillingPauseTransition(s.asaas_subscription_id);
    assert.equal(resumed.action, "RESUME");
    assert.equal(resumed.applied, true);
    assert.equal(putCalls, 2);
    assert.equal(remoteStatus, "ACTIVE");
    const subAfter = await pool.query<{ status: string; billing_pause_state: string }>(
      "SELECT status, billing_pause_state FROM subscriptions WHERE id = $1", [s.id]);
    assert.equal(subAfter.rows[0]?.status, "ACTIVE");
    assert.equal(subAfter.rows[0]?.billing_pause_state, "RUNNING");
    const restAfter = await pool.query<SavedRestaurant>(`
      SELECT id, name, status, admin_blocked_at, billing_blocked_at, updated_at
      FROM restaurants WHERE owner_user_id = $1 ORDER BY id
    `, [s.owner_user_id]);
    assert.ok(restAfter.rows.every(r => r.billing_blocked_at === null));
    assert.equal(restAfter.rows.find(r => r.name === "teste v1")?.status, "BLOCKED");
    assert.ok(restAfter.rows.find(r => r.name === "teste v1")?.admin_blocked_at);
    assert.equal(restAfter.rows.find(r => r.name === "eduu")?.status, "ACTIVE");
    console.log(`[5/6] RESUME liberou financeiro; MASTER preservado; proximo vencimento ${remoteNextDate}.`);

    const repeatResume = await executeAsaasBillingPauseTransition(s.asaas_subscription_id);
    assert.equal(repeatResume.action, "NONE");
    assert.equal(putCalls, 2);
    const audits = await pool.query<{ operation: string; status: string }>(`
      SELECT operation, status FROM asaas_billing_pause_events
      WHERE subscription_id = $1 AND asaas_payment_id = $2 ORDER BY id
    `, [s.id, MOCK_PAYMENT]);
    assert.deepEqual(audits.rows.map(x => x.operation), ["PAUSE", "RESUME"]);
    assert.ok(audits.rows.every(x => x.status === "APPLIED"));
    console.log("[6/6] Auditoria, idempotencia e eventos duplicados validados.");
    console.log("TESTE ETAPA 4 APROVADO: banco isolado e rede totalmente simulada.");
  } finally {
    globalThis.fetch = originalFetch;
    if (modified && saved) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query(`
          DELETE FROM asaas_billing_pause_events
          WHERE subscription_id = $1 AND asaas_payment_id = $2
        `, [saved.id, MOCK_PAYMENT]);
        for (const r of restaurants) {
          await c.query(`
            UPDATE restaurants SET status = $2, admin_blocked_at = $3,
              billing_blocked_at = $4, updated_at = $5 WHERE id = $1
          `, [r.id, r.status, r.admin_blocked_at, r.billing_blocked_at, r.updated_at]);
        }
        await c.query(`
          UPDATE subscriptions SET status = $2, updated_at = $3,
            next_billing_date = $4, billing_pause_state = $5,
            billing_paused_at = $6, billing_pause_payment_id = $7,
            billing_resumed_at = $8, billing_last_resume_payment_id = $9,
            billing_restart_due_date = $10, billing_pause_error = $11
          WHERE id = $1
        `, [saved.id, saved.status, saved.updated_at, saved.next_billing_date,
          saved.billing_pause_state, saved.billing_paused_at,
          saved.billing_pause_payment_id, saved.billing_resumed_at,
          saved.billing_last_resume_payment_id, saved.billing_restart_due_date,
          saved.billing_pause_error]);
        await c.query("COMMIT");
        console.log("Estado original do banco de testes restaurado.");
      } catch (error) {
        await c.query("ROLLBACK");
        console.error("ATENCAO: nao consegui restaurar o banco isolado:", error);
        process.exitCode = 1;
      } finally {
        c.release();
      }
    }
    // database.ts mantem uma conexao de checagem aberta; encerrar explicitamente.
    // Usar process.exit apenas apos executar a restauracao.
    setImmediate(() => process.exit(process.exitCode ?? 0));
  }
}
