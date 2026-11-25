import { strict as assert } from "node:assert";
import dotenv from "dotenv";

dotenv.config();

// Isolamento ANTES dos imports da API.
process.env.DB_NAME = "serviu_access_test";
process.env.ASAAS_ENV = "sandbox";
process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT = "true";
process.env.ASAAS_BILLING_ACCESS_WORKER_ENABLED = "false";
process.env.ASAAS_API_KEY = "MOCK_LOCAL_NO_NETWORK";

const LOCK_NAMESPACE = 617301;
const OWNER_EMAIL = "eduardoabreu69@gmail.com";

type SubscriptionRow = {
  id: string;
  owner_user_id: string;
  asaas_subscription_id: string;
  asaas_customer_id: string;
  monthly_price: number;
  status: string;
  updated_at: Date;
};

type RestaurantRow = {
  id: string;
  name: string;
  status: string;
  admin_blocked_at: Date | null;
  billing_blocked_at: Date | null;
  updated_at: Date;
};

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

async function main() {
  const { pool } = await import("../database/database.js");
  const { enforceAsaasSubscriptionAccess } = await import(
    "../services/asaas/asaasSubscriptionAccessEnforcementService.js"
  );

  const originalFetch = globalThis.fetch;
  let savedSubscription: SubscriptionRow | null = null;
  let savedRestaurants: RestaurantRow[] = [];
  let touchedData = false;
  let mockStatus: "OVERDUE" | "CONFIRMED" = "OVERDUE";

  try {
    // Segurança: verificar no servidor, não somente na variável de ambiente.
    const current = await pool.query<{ db: string }>(
      "SELECT current_database() AS db",
    );
    assert.equal(
      current.rows[0]?.db,
      "serviu_access_test",
      "ABORTADO: banco conectado diferente de serviu_access_test",
    );

    const subResult = await pool.query<SubscriptionRow>(
      `SELECT s.id, s.owner_user_id, s.asaas_subscription_id,
              c.asaas_customer_id, s.monthly_price::float AS monthly_price,
              s.status, s.updated_at
         FROM subscriptions s
         JOIN users u ON u.id = s.owner_user_id
         JOIN asaas_checkout_sessions c
           ON c.subscription_id = s.id
          AND c.owner_user_id = s.owner_user_id
          AND c.asaas_subscription_id = s.asaas_subscription_id
          AND c.status = 'PAID'
        WHERE u.email = $1 AND s.status <> 'CANCELED'`,
      [OWNER_EMAIL],
    );
    assert.equal(subResult.rows.length, 1, "Esperada uma assinatura do proprietário");
    savedSubscription = subResult.rows[0]!;
    const sub = savedSubscription;
    assert.equal(sub.status, "ACTIVE", "Assinatura clonada deve começar ACTIVE");

    const restaurantResult = await pool.query<RestaurantRow>(
      `SELECT id, name, status, admin_blocked_at, billing_blocked_at, updated_at
         FROM restaurants WHERE owner_user_id = $1 ORDER BY id`,
      [sub.owner_user_id],
    );
    savedRestaurants = restaurantResult.rows;
    assert.equal(savedRestaurants.length, 2, "Esperados dois restaurantes no clone");
    assert.ok(
      savedRestaurants.every((r) =>
        r.status === "ACTIVE" &&
        r.admin_blocked_at === null &&
        r.billing_blocked_at === null
      ),
      "Os dois restaurantes precisam começar ativos e sem bloqueios",
    );

    const masterRestaurant = savedRestaurants.find((r) => r.name === "teste v1");
    assert.ok(masterRestaurant, "Restaurante teste v1 não encontrado");

    const subscriptionPath =
      `/v3/subscriptions/${encodeURIComponent(sub.asaas_subscription_id)}`;
    const dueDate = daysAgo(40);

    // Mock estrito: nenhuma chamada sai para a Internet.
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.hostname, "api-sandbox.asaas.com");
      assert.equal(init?.method ?? "GET", "GET");

      if (url.pathname === subscriptionPath) {
        return new Response(JSON.stringify({
          id: sub.asaas_subscription_id,
          customer: sub.asaas_customer_id,
          status: "ACTIVE",
          cycle: "MONTHLY",
          value: sub.monthly_price,
          nextDueDate: daysAgo(-30),
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      if (url.pathname === `${subscriptionPath}/payments`) {
        // Pequena espera apenas para favorecer sobreposição nas consultas concorrentes.
        await new Promise((resolve) => setTimeout(resolve, 70));
        return new Response(JSON.stringify({
          hasMore: false,
          data: [{
            id: "pay_test_concurrency_mock",
            subscription: sub.asaas_subscription_id,
            customer: sub.asaas_customer_id,
            value: sub.monthly_price,
            dueDate,
            status: mockStatus,
          }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      throw new Error(`HTTP inesperado no mock: ${url.pathname}`);
    };

    touchedData = true;
    await pool.query(
      `UPDATE restaurants
          SET status = 'BLOCKED', admin_blocked_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [masterRestaurant.id],
    );
    console.log("[1/5] Banco isolado confirmado; bloqueio MASTER simulado.");

    // TESTE A: lock já ocupado -> serviço precisa sair sem alterar nada.
    const lockClient = await pool.connect();
    try {
      await lockClient.query(
        "SELECT pg_advisory_lock($1::integer, hashtext($2::text))",
        [LOCK_NAMESPACE, sub.asaas_subscription_id],
      );
      const locked = await enforceAsaasSubscriptionAccess(sub.asaas_subscription_id);
      assert.equal(locked.decision, "REVIEW");
      assert.equal(locked.applied, false);
      const stillActive = await pool.query<{ status: string }>(
        "SELECT status FROM subscriptions WHERE id = $1", [sub.id],
      );
      assert.equal(stillActive.rows[0]?.status, "ACTIVE");
      const unmodified = await readRestaurants();
      assert.ok(unmodified.every((r) => r.billing_blocked_at === null));
      console.log("[2/5] Lock ocupado: REVIEW, sem alterações financeiras.");
    } finally {
      try {
        const unlock = await lockClient.query<{ released: boolean }>(
          "SELECT pg_advisory_unlock($1::integer, hashtext($2::text)) AS released",
          [LOCK_NAMESPACE, sub.asaas_subscription_id],
        );
        assert.equal(unlock.rows[0]?.released, true);
        lockClient.release();
      } catch (error) {
        lockClient.release(true);
        throw error;
      }
    }

    async function readRestaurants(): Promise<RestaurantRow[]> {
      const rows = await pool.query<RestaurantRow>(
        `SELECT id, name, status, admin_blocked_at, billing_blocked_at, updated_at
           FROM restaurants WHERE owner_user_id = $1 ORDER BY id`,
        [sub.owner_user_id],
      );
      return rows.rows;
    }

    async function subscriptionStatus(): Promise<string | undefined> {
      const result = await pool.query<{ status: string }>(
        "SELECT status FROM subscriptions WHERE id = $1", [sub.id],
      );
      return result.rows[0]?.status;
    }

    // TESTE B: quatro decisões OVERDUE simultâneas.
    mockStatus = "OVERDUE";
    const overdueRuns = await Promise.all(
      Array.from({ length: 4 }, () =>
        enforceAsaasSubscriptionAccess(sub.asaas_subscription_id)
      ),
    );
    assert.ok(overdueRuns.some((r) => r.decision === "OVERDUE" && r.applied));
    assert.ok(overdueRuns.every((r) =>
      r.decision === "OVERDUE" || r.decision === "REVIEW"
    ));
    assert.equal(await subscriptionStatus(), "OVERDUE");
    const blocked = await readRestaurants();
    assert.equal(blocked.length, 2);
    assert.ok(blocked.every((r) =>
      r.status === "BLOCKED" && r.billing_blocked_at !== null
    ));
    assert.ok(blocked.find((r) => r.id === masterRestaurant.id)?.admin_blocked_at);
    console.log("[3/5] Quatro reavaliações concorrentes: bloqueio consistente.");

    // TESTE C: repetir a decisão deve ser idempotente.
    const repeatOverdue = await enforceAsaasSubscriptionAccess(sub.asaas_subscription_id);
    assert.equal(repeatOverdue.decision, "OVERDUE");
    assert.equal(repeatOverdue.subscriptionChanged, false);
    assert.equal(repeatOverdue.restaurantChanged, false);

    // TESTE D: quatro decisões ACTIVE simultâneas.
    mockStatus = "CONFIRMED";
    const activeRuns = await Promise.all(
      Array.from({ length: 4 }, () =>
        enforceAsaasSubscriptionAccess(sub.asaas_subscription_id)
      ),
    );
    assert.ok(activeRuns.some((r) => r.decision === "ACTIVE" && r.applied));
    assert.ok(activeRuns.every((r) =>
      r.decision === "ACTIVE" || r.decision === "REVIEW"
    ));
    assert.equal(await subscriptionStatus(), "ACTIVE");
    const restored = await readRestaurants();
    assert.ok(restored.every((r) => r.billing_blocked_at === null));
    assert.equal(restored.find((r) => r.id === masterRestaurant.id)?.status, "BLOCKED");
    assert.ok(restored.find((r) => r.id === masterRestaurant.id)?.admin_blocked_at);
    assert.ok(restored.filter((r) => r.id !== masterRestaurant.id)
      .every((r) => r.status === "ACTIVE" && r.admin_blocked_at === null));
    console.log("[4/5] Quatro reavaliações concorrentes: desbloqueio e MASTER preservados.");

    const repeatActive = await enforceAsaasSubscriptionAccess(sub.asaas_subscription_id);
    assert.equal(repeatActive.decision, "ACTIVE");
    assert.equal(repeatActive.subscriptionChanged, false);
    assert.equal(repeatActive.restaurantChanged, false);
    console.log("[5/5] Reprocessamento idempotente em OVERDUE e ACTIVE.");
    console.log("TESTE DE CONCORRÊNCIA APROVADO (banco isolado, sem rede).");
  } finally {
    globalThis.fetch = originalFetch;

    if (touchedData && savedSubscription) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        for (const r of savedRestaurants) {
          await client.query(
            `UPDATE restaurants
                SET status = $2, admin_blocked_at = $3,
                    billing_blocked_at = $4, updated_at = $5
              WHERE id = $1`,
            [r.id, r.status, r.admin_blocked_at, r.billing_blocked_at, r.updated_at],
          );
        }
        await client.query(
          `UPDATE subscriptions SET status = $2, updated_at = $3 WHERE id = $1`,
          [savedSubscription.id, savedSubscription.status, savedSubscription.updated_at],
        );
        await client.query("COMMIT");
        console.log("Dados originais do banco de testes restaurados.");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        console.error("ERRO AO RESTAURAR O BANCO DE TESTES:", error);
        throw error;
      } finally {
        client.release();
      }
    }
  }
}

// database.ts ainda retém a conexão de verificação sem release();
// encerra-se somente este processo de teste, após concluir a restauração.
main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("TESTE FALHOU:", error);
    process.exit(1);
  });
