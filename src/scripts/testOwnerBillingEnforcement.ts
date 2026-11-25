import { strict as assert } from "node:assert";
import dotenv from "dotenv";

dotenv.config();

// Segurança: este teste não usa o banco principal nem faz chamadas reais ao Asaas.
process.env.DB_NAME = "serviu_access_test";
process.env.ASAAS_ENV = "sandbox";
process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT = "true";
process.env.ASAAS_BILLING_ACCESS_WORKER_ENABLED = "false";
process.env.ASAAS_API_KEY = "ASAAS_LOCAL_MOCK_NO_NETWORK";

type OwnerSubscription = {
  id: string;
  owner_user_id: string;
  asaas_subscription_id: string;
  monthly_price: number;
  status: string;
  updated_at: Date;
  asaas_customer_id: string;
};

type RestaurantState = {
  id: string;
  name: string;
  status: string;
  admin_blocked_at: Date | null;
  billing_blocked_at: Date | null;
  updated_at: Date;
};

function dateDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

async function main(): Promise<void> {
  const { pool } = await import("../database/database.js");
  const { enforceAsaasSubscriptionAccess } = await import(
    "../services/asaas/asaasSubscriptionAccessEnforcementService.js"
  );

  const originalFetch = globalThis.fetch;
  let originalSubscription: OwnerSubscription | null = null;
  let originalRestaurants: RestaurantState[] = [];
  let dataChanged = false;
  let simulatedStatus: "OVERDUE" | "CONFIRMED" = "OVERDUE";

  try {
    const database = await pool.query<{ name: string }>(
      "SELECT current_database() AS name",
    );
    assert.equal(database.rows[0]?.name, "serviu_access_test");

    const subscriptions = await pool.query<OwnerSubscription>(
      `
      SELECT
        s.id, s.owner_user_id, s.asaas_subscription_id,
        s.monthly_price::float AS monthly_price,
        s.status, s.updated_at, c.asaas_customer_id
      FROM subscriptions s
      INNER JOIN users u ON u.id = s.owner_user_id
      INNER JOIN asaas_checkout_sessions c
        ON c.subscription_id = s.id
       AND c.owner_user_id = s.owner_user_id
       AND c.asaas_subscription_id = s.asaas_subscription_id
       AND c.status = 'PAID'
      WHERE u.email = $1
        AND s.status <> 'CANCELED'
      `,
      ["eduardoabreu69@gmail.com"],
    );

    assert.equal(
      subscriptions.rows.length, 1,
      "Esperava exatamente uma assinatura de teste com checkout PAID",
    );
    originalSubscription = subscriptions.rows[0]!;
    assert.equal(originalSubscription.status, "ACTIVE");

    const restaurants = await pool.query<RestaurantState>(
      `
      SELECT id, name, status, admin_blocked_at, billing_blocked_at, updated_at
      FROM restaurants WHERE owner_user_id = $1 ORDER BY id
      `,
      [originalSubscription.owner_user_id],
    );
    originalRestaurants = restaurants.rows;
    assert.equal(originalRestaurants.length, 2, "Esperava dois restaurantes no clone");
    assert.ok(originalRestaurants.every((r) =>
      r.status === "ACTIVE" &&
      r.admin_blocked_at === null &&
      r.billing_blocked_at === null
    ), "Os restaurantes do clone precisam começar ativos e sem bloqueios");

    const masterRestaurant = originalRestaurants.find((r) => r.name === "teste v1");
    assert.ok(masterRestaurant, "Restaurante teste v1 não encontrado no clone");

    const sub = originalSubscription;
    const dueDate = dateDaysAgo(40);
    const expectedSubscriptionPath =
      `/v3/subscriptions/${encodeURIComponent(sub.asaas_subscription_id)}`;

    // Mock estrito: TODA chamada HTTP desconhecida falha; nada acessa o Asaas.
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.hostname, "api-sandbox.asaas.com");
      assert.ok(!init?.method || init.method === "GET");

      if (url.pathname === expectedSubscriptionPath) {
        return new Response(JSON.stringify({
          id: sub.asaas_subscription_id,
          customer: sub.asaas_customer_id,
          status: "ACTIVE",
          cycle: "MONTHLY",
          value: sub.monthly_price,
          nextDueDate: dateDaysAgo(-30),
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      if (url.pathname === `${expectedSubscriptionPath}/payments`) {
        return new Response(JSON.stringify({
          hasMore: false,
          data: [{
            id: "pay_local_test_mock",
            subscription: sub.asaas_subscription_id,
            customer: sub.asaas_customer_id,
            status: simulatedStatus,
            value: sub.monthly_price,
            dueDate,
          }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      throw new Error(`Tentativa inesperada de acesso HTTP: ${url.pathname}`);
    };

    console.log("[1/4] Banco isolado confirmado; respostas Asaas simuladas.");
    dataChanged = true;

    await pool.query(
      `UPDATE restaurants
       SET status = 'BLOCKED', admin_blocked_at = NOW(), updated_at = NOW()
       WHERE id = $1`,
      [masterRestaurant.id],
    );
    console.log("[2/4] Bloqueio MASTER simulado somente em teste v1.");

    const overdue = await enforceAsaasSubscriptionAccess(sub.asaas_subscription_id);
    assert.equal(overdue.decision, "OVERDUE");
    assert.equal(overdue.applied, true);
    const blocked = await pool.query<RestaurantState>(
      `SELECT id, name, status, admin_blocked_at, billing_blocked_at, updated_at
       FROM restaurants WHERE owner_user_id = $1 ORDER BY id`,
      [sub.owner_user_id],
    );
    assert.equal(blocked.rows.length, 2);
    assert.ok(blocked.rows.every((r) => r.status === "BLOCKED" && r.billing_blocked_at));
    assert.ok(blocked.rows.find((r) => r.id === masterRestaurant.id)?.admin_blocked_at);
    const overdueDb = await pool.query<{ status: string }>(
      "SELECT status FROM subscriptions WHERE id = $1", [sub.id],
    );
    assert.equal(overdueDb.rows[0]?.status, "OVERDUE");
    console.log("[3/4] OK: dois restaurantes bloqueados financeiramente.");

    simulatedStatus = "CONFIRMED";
    const active = await enforceAsaasSubscriptionAccess(sub.asaas_subscription_id);
    assert.equal(active.decision, "ACTIVE");
    assert.equal(active.applied, true);
    const restored = await pool.query<RestaurantState>(
      `SELECT id, name, status, admin_blocked_at, billing_blocked_at, updated_at
       FROM restaurants WHERE owner_user_id = $1 ORDER BY id`,
      [sub.owner_user_id],
    );
    assert.ok(restored.rows.every((r) => r.billing_blocked_at === null));
    assert.equal(restored.rows.find((r) => r.id === masterRestaurant.id)?.status, "BLOCKED");
    assert.ok(restored.rows.find((r) => r.id === masterRestaurant.id)?.admin_blocked_at);
    assert.ok(restored.rows.filter((r) => r.id !== masterRestaurant.id)
      .every((r) => r.status === "ACTIVE" && r.admin_blocked_at === null));
    const activeDb = await pool.query<{ status: string }>(
      "SELECT status FROM subscriptions WHERE id = $1", [sub.id],
    );
    assert.equal(activeDb.rows[0]?.status, "ACTIVE");
    console.log("[4/4] OK: dois desbloqueados financeiramente; MASTER preservado.");
    console.log("TESTE INTEGRADO APROVADO (somente banco isolado e mock local).");
  } finally {
    globalThis.fetch = originalFetch;
    // Repor o estado inicial mesmo quando um assert falhar.
    if (dataChanged && originalSubscription) {
      try {
        for (const restaurant of originalRestaurants) {
          await pool.query(
            `UPDATE restaurants
             SET status = $2, admin_blocked_at = $3,
                 billing_blocked_at = $4, updated_at = $5
             WHERE id = $1`,
            [
              restaurant.id, restaurant.status,
              restaurant.admin_blocked_at, restaurant.billing_blocked_at,
              restaurant.updated_at,
            ],
          );
        }
        await pool.query(
          "UPDATE subscriptions SET status = $2, updated_at = $3 WHERE id = $1",
          [originalSubscription.id, originalSubscription.status, originalSubscription.updated_at],
        );
        console.log("Estado original restaurado no banco de testes.");
      } catch (restoreError) {
        console.error("ATENÇÃO: falha na restauração do banco isolado:", restoreError);
        process.exitCode = 1;
      }
    }
    // O database.ts atual mantém uma conexão de verificação aberta.
    // O processo de teste será encerrado após concluir a restauração.
  }
}

main()
  .then(() => process.exit(process.exitCode === 1 ? 1 : 0))
  .catch((error) => {
    console.error("TESTE FALHOU:", error);
    process.exit(1);
  });
