import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Real PostgreSQL; only the application's pool is replaced with a dedicated pool.
// No application .env, no Asaas requests, no writes to public tables.
const db = vi.hoisted(() => ({ pool: undefined as import("pg").Pool | undefined }));
vi.mock("../database/database.js", () => ({
  pool: {
    query: (sql: string, values?: unknown[]) => db.pool!.query(sql, values),
    connect: () => db.pool!.connect(),
  },
}));
const remote = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../services/asaas/asaasClient.js", () => ({ asaasRequest: remote.request }));
import { recoverPaidAsaasPixMonthlyRenewals } from "../services/asaas/asaasPixMonthlyRenewalRecoveryService.js";

const enabled = process.env.RUN_SERVIU_PIX_PG_INTEGRATION === "1";
const schema = `pix_recovery_test_${randomUUID().replace(/-/g, "")}`;
const database = "serviu_access_test";
const flags = ["ASAAS_ENV", "ASAAS_PIX_MONTHLY_CREATION_ENABLED", "ASAAS_PIX_MONTHLY_RENEWAL_ENABLED", "ASAAS_PIX_MONTHLY_RECOVERY_ENABLED", "DB_HOST"] as const;
const savedEnv = flags.map((key) => [key, process.env[key]] as const);
let admin: Pool | undefined;
let schemaCreated = false;

function connectionOptions() {
  if (!process.env.PGPASSWORD) throw new Error("PGPASSWORD required in test process");
  return {
    host: "localhost", port: 5432, user: "postgres", database,
    password: process.env.PGPASSWORD, ssl: false,
    connectionTimeoutMillis: 5000, statement_timeout: 10000,
  };
}

async function assertLocal(pool: Pool, expectedSchema?: string) {
  const { rows } = await pool.query<{ db: string; addr: string; schema_name: string }>(
    "SELECT current_database() AS db, host(inet_server_addr()) AS addr, current_schema() AS schema_name",
  );
  const r = rows[0];
  if (!r || r.db !== database || !["127.0.0.1", "::1"].includes(r.addr) ||
      (expectedSchema !== undefined && r.schema_name !== expectedSchema)) {
    throw new Error("Unsafe PostgreSQL connection: isolated local database/schema required");
  }
}

function pool() {
  if (!db.pool) throw new Error("Test pool not initialized");
  return db.pool;
}

type FixtureOptions = { pending?: boolean; divergent?: boolean; old?: boolean; card?: boolean; rollback?: boolean };

async function seed(options: FixtureOptions = {}) {
  const owner = randomUUID(), subscription = randomUUID(), payment = randomUUID();
  const restaurant = randomUUID(), otherOwner = randomUUID(), otherRestaurant = randomUUID();
  const c = await pool().connect();
  try {
    await c.query("BEGIN");
    await c.query("INSERT INTO users(id, role, asaas_customer_id) VALUES ($1, 'RESTAURANT_OWNER', $3), ($2, 'RESTAURANT_OWNER', NULL)", [owner, otherOwner, `cus_${owner.replace(/-/g, "")}`]);
    const { rows } = await c.query<{ due: string; next: string }>(`
      INSERT INTO subscriptions(id, owner_user_id, status, next_billing_date, asaas_subscription_id)
      VALUES ($1, $2, 'PENDING', CURRENT_DATE - $3::integer, $4)
      RETURNING next_billing_date::text AS due,
        (next_billing_date + INTERVAL '1 month')::date::text AS next`,
      [subscription, owner, options.old ? 90 : 0, options.card ? `sub_${subscription}` : null]);
    const dates = rows[0]!;
    await c.query(`INSERT INTO payments(id, owner_user_id, subscription_id, amount, due_date, status,
      paid_at, gateway_provider, gateway_payment_id, gateway_response)
      VALUES ($1, $2, $3, 5.00, $4::date - $5::integer, $6::varchar,
        CASE WHEN $6::varchar = 'PAID' THEN NOW() ELSE NULL END,
        'ASAAS', $7, $8::jsonb)`, [payment, owner, subscription, dates.due,
      options.divergent ? 1 : 0, options.pending ? "PENDING" : "PAID",
      `${options.rollback ? "pay_pix_rollback_" : "pay_pix_test_"}${payment.replace(/-/g, "")}`,
      JSON.stringify({ origin: "SERVIU_PIX_MONTHLY_V1", stage: "LINKED", fixture: true })]);
    await c.query(`INSERT INTO restaurants(id, owner_user_id, status, billing_blocked_at, admin_blocked_at)
      VALUES ($1, $2, 'BLOCKED', NOW(), NOW()), ($3, $4, 'ACTIVE', NULL, NULL)`,
      [restaurant, owner, otherRestaurant, otherOwner]);
    await c.query("COMMIT");
    return { owner, payment, subscription, due: dates.due, next: dates.next, restaurant, otherRestaurant };
  } catch (err) { await c.query("ROLLBACK"); throw err; }
  finally { c.release(); }
}

async function snapshot(f: Awaited<ReturnType<typeof seed>>) {
  const { rows } = await pool().query(`SELECT s.status, s.next_billing_date::text AS due,
    p.status AS payment_status, p.gateway_response AS metadata,
    r.status AS restaurant_status, r.admin_blocked_at::text AS admin_block,
    r.billing_blocked_at::text AS billing_block, o.status AS other_status,
    o.admin_blocked_at::text AS other_admin_block, o.billing_blocked_at::text AS other_billing_block
    FROM subscriptions s JOIN payments p ON p.subscription_id = s.id
    JOIN restaurants r ON r.id = $3 JOIN restaurants o ON o.id = $4
    WHERE s.id = $1 AND p.id = $2`, [f.subscription, f.payment, f.restaurant, f.otherRestaurant]);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

// Explicit opt-in: regular test suite skips all PostgreSQL writes.
describe.skipIf(!enabled)("PIX recovery - real PostgreSQL, mocked Asaas GET", () => {
  beforeAll(async () => {
    admin = new Pool(connectionOptions());
    await assertLocal(admin);
    // Random generated identifier, no user input; never reuse an existing schema.
    await admin.query(`CREATE SCHEMA ${schema}`);
    schemaCreated = true;
    db.pool = new Pool({ ...connectionOptions(), max: 6, options: `-c search_path=${schema} -c timezone=America/Fortaleza` });
    await assertLocal(db.pool, schema);
    // Minimal fixture schema reproduces the columns touched by the service.
    // No copying of production data. Not a migration or a full schema replica.
    await pool().query(`
      CREATE TABLE users(id uuid PRIMARY KEY, role varchar NOT NULL, asaas_customer_id varchar);
      CREATE TABLE subscriptions(
        id uuid PRIMARY KEY, owner_user_id uuid NOT NULL REFERENCES users(id),
        status varchar NOT NULL, next_billing_date date NOT NULL,
        asaas_subscription_id varchar, updated_at timestamptz NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX subscriptions_one_owner ON subscriptions(owner_user_id) WHERE status <> 'CANCELED';
      CREATE TABLE payments(
        id uuid PRIMARY KEY, owner_user_id uuid NOT NULL REFERENCES users(id),
        subscription_id uuid NOT NULL REFERENCES subscriptions(id), amount numeric NOT NULL,
        due_date date NOT NULL, status varchar NOT NULL, paid_at timestamptz,
        gateway_provider varchar NOT NULL, gateway_payment_id varchar, gateway_response jsonb,
        updated_at timestamptz NOT NULL DEFAULT NOW(),
        CONSTRAINT pix_test_fail_marker CHECK (
          gateway_payment_id NOT LIKE 'pay_pix_rollback_%' OR NOT (gateway_response ? 'pixRenewalAppliedAt')
        )
      );
      CREATE UNIQUE INDEX payments_one_gateway ON payments(gateway_payment_id) WHERE gateway_payment_id IS NOT NULL;
      CREATE UNIQUE INDEX payments_one_month ON payments(subscription_id, EXTRACT(YEAR FROM due_date), EXTRACT(MONTH FROM due_date)) WHERE status <> 'CANCELED';
      CREATE TABLE restaurants(id uuid PRIMARY KEY, owner_user_id uuid NOT NULL REFERENCES users(id),
        status varchar NOT NULL, billing_blocked_at timestamptz, admin_blocked_at timestamptz);
    `);
    process.env.ASAAS_ENV = "sandbox";
    process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED = "true";
    process.env.ASAAS_PIX_MONTHLY_RENEWAL_ENABLED = "true";
    process.env.ASAAS_PIX_MONTHLY_RECOVERY_ENABLED = "true";
    process.env.DB_HOST = "localhost";
    console.log(`[PIX PG TEST] local database=${database}; isolated schema=${schema}`);
  }, 20000);

  afterAll(async () => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    try { if (db.pool) await db.pool.end(); }
    finally {
      try {
        if (schemaCreated && admin) {
          await assertLocal(admin);
          await admin.query(`DROP SCHEMA ${schema} CASCADE`);
          console.log(`[PIX PG TEST] isolated schema removed: ${schema}`);
        }
      } finally { if (admin) await admin.end(); }
    }
  }, 20000);

  beforeEach(async () => {
    // The connection has a unique isolated search_path; never touch public tables.
    await assertLocal(pool(), schema);
    await pool().query("TRUNCATE restaurants, payments, subscriptions, users");
    remote.request.mockReset();
    process.env.ASAAS_ENV = "sandbox";
    process.env.ASAAS_PIX_MONTHLY_RECOVERY_ENABLED = "true";
  });

  function reply(f: Awaited<ReturnType<typeof seed>>, overrides: Record<string, unknown> = {}) {
    return {
      id: `pay_pix_test_${f.payment.replace(/-/g, "")}`,
      customer: `cus_${f.owner.replace(/-/g, "")}`,
      externalReference: f.payment, billingType: "PIX", value: 5,
      dueDate: f.due, status: "RECEIVED", subscription: null, checkoutSession: null,
      ...overrides,
    };
  }

  it("recupera PAID sem inbox, preserva restaurantes e nao reaplica", async () => {
    const f = await seed(); const before = await snapshot(f);
    remote.request.mockResolvedValue(reply(f));
    expect(await recoverPaidAsaasPixMonthlyRenewals()).toMatchObject({ examined: 1, applied: 1, errors: 0 });
    const after = await snapshot(f);
    expect(after).toMatchObject({ status: "ACTIVE", due: f.next, payment_status: "PAID",
      metadata: { fixture: true, pixRenewalAppliedAt: expect.any(String) },
      restaurant_status: before.restaurant_status, admin_block: before.admin_block,
      billing_block: before.billing_block, other_status: before.other_status,
      other_admin_block: before.other_admin_block, other_billing_block: before.other_billing_block });
    expect(await recoverPaidAsaasPixMonthlyRenewals()).toMatchObject({ examined: 0, applied: 0 });
    expect(remote.request).toHaveBeenCalledTimes(1);
    expect(remote.request).toHaveBeenCalledWith(`/payments/${reply(f).id}`, { method: "GET" });
    expect(await snapshot(f)).toEqual(after);
  });

  it("nao renova PIX estornado ou parcialmente estornado", async () => {
    const f = await seed(); const before = await snapshot(f);
    for (const status of ["REFUNDED", "PARTIALLY_REFUNDED", "CHARGEBACK_REQUESTED", "OVERDUE", "RECEIVED_IN_CASH"]) {
      remote.request.mockResolvedValue(reply(f, { status }));
      expect(await recoverPaidAsaasPixMonthlyRenewals()).toMatchObject({ review: 1, applied: 0 });
    }
    expect(await snapshot(f)).toEqual(before);
  });

  it("recusa divergencia de identidade ou valor remoto", async () => {
    const f = await seed(); const before = await snapshot(f);
    for (const overrides of [{ value: 5.01 }, { customer: "cus_other" }, { externalReference: "other" },
      { subscription: "sub_card" }, { billingType: "CREDIT_CARD" }, { dueDate: "2000-01-01" }]) {
      remote.request.mockResolvedValue(reply(f, overrides));
      expect(await recoverPaidAsaasPixMonthlyRenewals()).toMatchObject({ review: 1, applied: 0 });
    }
    expect(await snapshot(f)).toEqual(before);
  });

  it("reconsulta apos timeout sem perder trabalho", async () => {
    const f = await seed(); const before = await snapshot(f);
    remote.request.mockRejectedValueOnce(new Error("timeout"));
    expect(await recoverPaidAsaasPixMonthlyRenewals()).toMatchObject({ errors: 1, applied: 0 });
    expect(await snapshot(f)).toEqual(before);
    remote.request.mockResolvedValue(reply(f));
    expect(await recoverPaidAsaasPixMonthlyRenewals()).toMatchObject({ applied: 1, errors: 0 });
  });

  it("revalida vinculo local sob lock quando valor muda durante GET", async () => {
    const f = await seed();
    remote.request.mockImplementationOnce(async () => {
      await pool().query("UPDATE payments SET amount = 6 WHERE id = $1", [f.payment]);
      return reply(f);
    });
    expect(await recoverPaidAsaasPixMonthlyRenewals()).toMatchObject({ review: 1, applied: 0 });
    expect(await snapshot(f)).toMatchObject({ status: "PENDING", due: f.due });
    expect((await snapshot(f)).metadata.pixRenewalAppliedAt).toBeUndefined();
  });

  it("ignora pendentes e cartao; sinaliza competencia antiga ou divergente", async () => {
    await seed({ pending: true }); await seed({ card: true });
    const old = await seed({ old: true }); const divergent = await seed({ divergent: true });
    expect(await recoverPaidAsaasPixMonthlyRenewals()).toMatchObject({ examined: 2, review: 2, applied: 0 });
    expect(remote.request).not.toHaveBeenCalled();
    expect((await snapshot(old)).status).toBe("PENDING");
    expect((await snapshot(divergent)).status).toBe("PENDING");
  });

  it("protege Production e flag desligada", async () => {
    const f = await seed(); const before = await snapshot(f);
    process.env.ASAAS_ENV = "production";
    expect(await recoverPaidAsaasPixMonthlyRenewals()).toMatchObject({ examined: 0 });
    process.env.ASAAS_ENV = "sandbox";
    process.env.ASAAS_PIX_MONTHLY_RECOVERY_ENABLED = "false";
    expect(await recoverPaidAsaasPixMonthlyRenewals()).toMatchObject({ examined: 0 });
    expect(remote.request).not.toHaveBeenCalled();
    expect(await snapshot(f)).toEqual(before);
  });

  it("lote limitado e cursor nao deixa candidatos com REVIEW travarem os demais", async () => {
    const fixtures = await Promise.all(Array.from({ length: 11 }, () => seed()));
    const sorted = fixtures.sort((a,b) => a.payment.localeCompare(b.payment));
    const last = sorted[10]!;
    remote.request.mockImplementation(async (path: string) => {
      const f = fixtures.find(x => path === `/payments/${reply(x).id}`)!;
      return reply(f, { status: f.payment === last.payment ? "RECEIVED" : "REFUNDED" });
    });
    expect(await recoverPaidAsaasPixMonthlyRenewals()).toMatchObject({ examined: 10, review: 10, applied: 0 });
    expect(await recoverPaidAsaasPixMonthlyRenewals()).toMatchObject({ examined: 1, applied: 1 });
    expect((await snapshot(last)).status).toBe("ACTIVE");
  });
});
