/**
 * Serviu — integração real PostgreSQL (somente no serviu_dev LOCAL).
 *
 * Proteções:
 * - Desativado por padrão: RUN_SERVIU_PG_INTEGRATION=1 para executar.
 * - Recusa qualquer DB_NAME que não seja serviu_dev e host não local.
 * - Cria um schema exclusivo aleatório e remove somente esse schema.
 * - Não chama API Asaas. Nenhuma tabela public é alterada.
 *
 * Execução:
 * $env:RUN_SERVIU_PG_INTEGRATION = '1'
 * npx vitest run src/tests/asaasCheckoutPostgres.integration.test.ts
 * Remove-Item Env:RUN_SERVIU_PG_INTEGRATION
 */
import dotenv from "dotenv";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

dotenv.config();

// Não importar os serviços em nível de módulo: precisamos preparar o pool
// de teste ANTES de carregá-los e garantir isolamento completo do schema.
const runtime = vi.hoisted(() => ({
  pool: null as Pool | null,
}));

vi.mock("../database/database.js", () => ({
  get pool() {
    if (!runtime.pool) throw new Error("Pool de integração não inicializado");
    return runtime.pool;
  },
}));

// Nenhuma conciliação de pagamento real neste teste de checkout.
vi.mock("../services/asaas/asaasCheckoutReconciliationService.js", () => ({
  reconcileStoredAsaasPayments: vi.fn(),
}));

type CheckoutRepository = typeof import("../repositories/asaasCheckoutRepository.js");
type CheckoutWebhook = typeof import("../services/asaas/asaasCheckoutWebhookService.js");
type CheckoutInbox = typeof import("../services/asaas/asaasCheckoutWebhookInboxRecoveryService.js");

const enabled = process.env.RUN_SERVIU_PG_INTEGRATION === "1";
const OWNER = "11111111-1111-4111-8111-111111111111";
const RESTAURANT = "22222222-2222-4222-8222-222222222222";
const PLAN = "33333333-3333-4333-8333-333333333333";
const OWNER2 = "44444444-4444-4444-8444-444444444444";
const RESTAURANT2 = "55555555-5555-4555-8555-555555555555";
const TOKEN = "serviu_token_teste_pg_isolado";

const data = {
  ownerUserId: OWNER,
  restaurantId: RESTAURANT,
  planId: PLAN,
  amount: 49.9,
};

const schema = `serviu_it_${process.pid}_${randomBytes(6).toString("hex")}`;
let adminPool: Pool | null = null;
let createdSchema = false;
let repo: CheckoutRepository;
let webhook: CheckoutWebhook;
let inbox: CheckoutInbox;

function checkoutEvent(eventId: string, name: "CHECKOUT_CREATED" | "CHECKOUT_PAID", checkoutId: string, reference: string) {
  return {
    id: eventId,
    event: name,
    checkout: {
      id: checkoutId,
      externalReference: reference,
      ...(name === "CHECKOUT_PAID" ? { customer: "cus_integracao" } : {}),
    },
  };
}

describe.skipIf(!enabled)("Asaas checkout — transações PostgreSQL reais em schema isolado", () => {
  beforeAll(async () => {
    // Guardas têm de ocorrer ANTES da primeira conexão e de qualquer DDL.
    const db = process.env.DB_NAME;
    const host = (process.env.DB_HOST ?? "").toLowerCase();
    if (db !== "serviu_dev" || !["localhost", "127.0.0.1", "::1"].includes(host)) {
      throw new Error(
        `Integração bloqueada: DB_NAME precisa ser serviu_dev e DB_HOST local (recebido DB_NAME=${db}, DB_HOST=${host}).`,
      );
    }
    if (process.env.ASAAS_ENV === "production") {
      throw new Error("Integração bloqueada com ASAAS_ENV=production");
    }

    const config = {
      host,
      port: Number(process.env.DB_PORT ?? 5432),
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: db,
      max: 8,
    };

    adminPool = new Pool(config);
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    createdSchema = true;

    // O schema existe APENAS para o teste, sem FK para as tabelas reais.
    await adminPool.query(`
      CREATE TABLE "${schema}".users (id uuid PRIMARY KEY);
      CREATE TABLE "${schema}".restaurants (
        id uuid PRIMARY KEY,
        owner_user_id uuid NOT NULL
      );
      CREATE TABLE "${schema}".subscriptions (
        id uuid PRIMARY KEY,
        owner_user_id uuid NOT NULL,
        status varchar(20) NOT NULL
      );
      CREATE TABLE "${schema}".asaas_checkout_sessions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        owner_user_id uuid NOT NULL,
        restaurant_id uuid NOT NULL,
        plan_id uuid NOT NULL,
        subscription_id uuid,
        amount numeric(12,2) NOT NULL CHECK (amount > 0),
        asaas_checkout_id varchar(150) UNIQUE,
        checkout_url TEXT,
        asaas_subscription_id varchar(150),
        asaas_customer_id varchar(150),
        status varchar(20) NOT NULL DEFAULT 'CREATING'
          CHECK (status IN ('CREATING','PENDING','PAID','CANCELED','EXPIRED','FAILED')),
        expires_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE "${schema}".asaas_webhook_events (
        event_id varchar(200) PRIMARY KEY,
        event_name varchar(100) NOT NULL,
        payload jsonb NOT NULL,
        processed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );
    `);

    runtime.pool = new Pool({
      ...config,
      options: `-c search_path=${schema},public`,
    });

    // Validar isolamento antes de carregar serviços.
    const safety = await runtime.pool.query<{ current_schema: string }>(
      "SELECT current_schema()",
    );
    if (safety.rows[0]?.current_schema !== schema) {
      throw new Error("search_path inesperado; integração abortada para evitar uso do schema public");
    }

    vi.stubEnv("ASAAS_ENV", "sandbox");
    vi.stubEnv("ASAAS_WEBHOOK_RECOVERY_ENABLED", "true");
    vi.stubEnv("ASAAS_WEBHOOK_TOKEN", TOKEN);

    repo = await import("../repositories/asaasCheckoutRepository.js");
    webhook = await import("../services/asaas/asaasCheckoutWebhookService.js");
    inbox = await import("../services/asaas/asaasCheckoutWebhookInboxRecoveryService.js");
  }, 15000);

  beforeEach(async () => {
    if (!runtime.pool) throw new Error("Pool nao inicializado");
    await runtime.pool.query(`
      TRUNCATE TABLE
        asaas_webhook_events,
        asaas_checkout_sessions,
        subscriptions,
        restaurants,
        users;
      INSERT INTO users (id) VALUES ('${OWNER}'), ('${OWNER2}');
      INSERT INTO restaurants (id, owner_user_id)
        VALUES ('${RESTAURANT}', '${OWNER}'), ('${RESTAURANT2}', '${OWNER2}');
    `);
  });

  afterAll(async () => {
    try {
      await runtime.pool?.end();
      runtime.pool = null;
      // Remove SOMENTE o schema recém-criado por ESTA execução.
      if (createdSchema && adminPool) {
        await adminPool.query(`DROP SCHEMA "${schema}" CASCADE`);
      }
    } finally {
      await adminPool?.end();
      vi.unstubAllEnvs();
    }
  }, 15000);

  it("duas reservas concorrentes do mesmo dono criam somente uma sessão", async () => {
    const outcomes = await Promise.allSettled([
      repo.reserveAsaasCheckoutSession(data),
      repo.reserveAsaasCheckoutSession(data),
    ]);
    expect(outcomes.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((x) => x.status === "rejected")).toHaveLength(1);
    const rows = await runtime.pool!.query("SELECT count(*)::int AS total FROM asaas_checkout_sessions");
    expect(rows.rows[0]?.total).toBe(1);
  });

  it("webhook CHECKOUT_CREATED recupera CREATING antes da resposta HTTP", async () => {
    const created = await repo.reserveAsaasCheckoutSession(data);
    const event = checkoutEvent("evt_it_created", "CHECKOUT_CREATED", "chk_it_created", created.session.id);
    const outcome = await webhook.processAsaasCheckoutWebhookService(event, TOKEN);
    expect(outcome.session_id).toBe(created.session.id);
    expect(outcome.status).toBe("PENDING");
    const retry = await repo.markAsaasCheckoutCreated(created.session.id, "chk_it_created");
    expect(retry?.status).toBe("PENDING");
    expect(retry?.asaas_checkout_id).toBe("chk_it_created");
  });

  it("persiste o link oficial do Asaas e mantém o mesmo link em reprocessamento", async () => {
    const created = await repo.reserveAsaasCheckoutSession(data);
    const link = "https://www.asaas.com/000/checkoutSession/show/chk_it_link";
    const saved = await repo.markAsaasCheckoutCreated(created.session.id, "chk_it_link", link);
    expect(saved?.checkout_url).toBe(link);
    const retried = await repo.markAsaasCheckoutCreated(created.session.id, "chk_it_link");
    expect(retried?.checkout_url).toBe(link);
  });

  it("webhook CHECKOUT_PAID chega antes da resposta HTTP e mantém PAID", async () => {
    const created = await repo.reserveAsaasCheckoutSession(data);
    const event = checkoutEvent("evt_it_paid", "CHECKOUT_PAID", "chk_it_paid", created.session.id);
    const outcome = await webhook.processAsaasCheckoutWebhookService(event, TOKEN);
    expect(outcome.status).toBe("PAID");
    const retry = await repo.markAsaasCheckoutCreated(created.session.id, "chk_it_paid");
    expect(retry?.status).toBe("PAID");
    const processed = await runtime.pool!.query(
      "SELECT processed_at FROM asaas_webhook_events WHERE event_id='evt_it_paid'",
    );
    expect(processed.rows[0]?.processed_at).not.toBeNull();
  });

  it("webhook repetido é idempotente por event_id", async () => {
    const created = await repo.reserveAsaasCheckoutSession(data);
    const event = checkoutEvent("evt_it_repeat", "CHECKOUT_CREATED", "chk_it_repeat", created.session.id);
    await webhook.processAsaasCheckoutWebhookService(event, TOKEN);
    const again = await webhook.processAsaasCheckoutWebhookService(event, TOKEN);
    expect(again.duplicate).toBe(true);
    const rows = await runtime.pool!.query(
      "SELECT count(*)::int AS total FROM asaas_webhook_events WHERE event_id='evt_it_repeat'",
    );
    expect(rows.rows[0]?.total).toBe(1);
  });

  it("webhook com externalReference divergente não altera o checkout", async () => {
    const created = await repo.reserveAsaasCheckoutSession(data);
    await repo.markAsaasCheckoutCreated(created.session.id, "chk_it_mismatch");
    const event = checkoutEvent("evt_it_mismatch", "CHECKOUT_PAID", "chk_it_mismatch", OWNER2);
    await expect(webhook.processAsaasCheckoutWebhookService(event, TOKEN)).rejects.toMatchObject({ statusCode: 409 });
    const rows = await runtime.pool!.query("SELECT status FROM asaas_checkout_sessions WHERE id=$1", [created.session.id]);
    expect(rows.rows[0]?.status).toBe("PENDING");
  });

  it("CHECKOUT_CREATED atrasado não reverte PAID para PENDING", async () => {
    const created = await repo.reserveAsaasCheckoutSession(data);
    await webhook.processAsaasCheckoutWebhookService(
      checkoutEvent("evt_it_paid_first", "CHECKOUT_PAID", "chk_it_late_created", created.session.id), TOKEN,
    );
    await webhook.processAsaasCheckoutWebhookService(
      checkoutEvent("evt_it_created_last", "CHECKOUT_CREATED", "chk_it_late_created", created.session.id), TOKEN,
    );
    const rows = await runtime.pool!.query("SELECT status FROM asaas_checkout_sessions WHERE id=$1", [created.session.id]);
    expect(rows.rows[0]?.status).toBe("PAID");
  });

  it("PENDING expirado só localmente continua impedindo outra reserva", async () => {
    const created = await repo.reserveAsaasCheckoutSession(data);
    await repo.markAsaasCheckoutCreated(created.session.id, "chk_it_expired_local");
    await runtime.pool!.query("UPDATE asaas_checkout_sessions SET expires_at=now()-interval '1 day' WHERE id=$1", [created.session.id]);
    await expect(repo.reserveAsaasCheckoutSession(data)).rejects.toMatchObject({ statusCode: 409 });
    const rows = await runtime.pool!.query("SELECT count(*)::int AS total FROM asaas_checkout_sessions");
    expect(rows.rows[0]?.total).toBe(1);
  });

  it("CREATING expirado sem identificação não dispara nova reserva", async () => {
    const created = await repo.reserveAsaasCheckoutSession(data);
    await runtime.pool!.query("UPDATE asaas_checkout_sessions SET expires_at=now()-interval '1 day' WHERE id=$1", [created.session.id]);
    await expect(repo.reserveAsaasCheckoutSession(data)).rejects.toMatchObject({ statusCode: 409 });
  });

  it("constraint UNIQUE impede o mesmo Asaas ID em sessões diferentes", async () => {
    const first = await repo.reserveAsaasCheckoutSession(data);
    const second = await repo.reserveAsaasCheckoutSession({
      ...data,
      ownerUserId: OWNER2,
      restaurantId: RESTAURANT2,
    });
    await repo.markAsaasCheckoutCreated(first.session.id, "chk_it_unique");
    await expect(repo.markAsaasCheckoutCreated(second.session.id, "chk_it_unique"))
      .rejects.toMatchObject({ code: "23505" });
  });

  it("webhook e resposta HTTP concorrentes preservam o vínculo e status", async () => {
    const created = await repo.reserveAsaasCheckoutSession(data);
    const event = checkoutEvent("evt_it_race", "CHECKOUT_CREATED", "chk_it_race", created.session.id);
    const [fromWebhook, fromHttp] = await Promise.allSettled([
      webhook.processAsaasCheckoutWebhookService(event, TOKEN),
      repo.markAsaasCheckoutCreated(created.session.id, "chk_it_race"),
    ]);
    expect(fromWebhook.status).toBe("fulfilled");
    expect(fromHttp.status).toBe("fulfilled");
    const rows = await runtime.pool!.query("SELECT status, asaas_checkout_id FROM asaas_checkout_sessions WHERE id=$1", [created.session.id]);
    expect(rows.rows[0]).toMatchObject({ status: "PENDING", asaas_checkout_id: "chk_it_race" });
  });

  it("reprocessa evento CHECKOUT_CREATED antigo persistido na inbox", async () => {
    const created = await repo.reserveAsaasCheckoutSession(data);
    const event = checkoutEvent("evt_it_inbox", "CHECKOUT_CREATED", "chk_it_inbox", created.session.id);
    await runtime.pool!.query(
      "INSERT INTO asaas_webhook_events(event_id,event_name,payload) VALUES ($1,$2,$3::jsonb)",
      [event.id, event.event, JSON.stringify(event)],
    );
    const recovered = await inbox.recoverPendingAsaasCheckoutWebhooks();
    expect(recovered).toMatchObject({ processed: 1, errors: 0 });
    const rows = await runtime.pool!.query("SELECT status,asaas_checkout_id FROM asaas_checkout_sessions WHERE id=$1", [created.session.id]);
    expect(rows.rows[0]).toMatchObject({ status: "PENDING", asaas_checkout_id: "chk_it_inbox" });
  });
});
