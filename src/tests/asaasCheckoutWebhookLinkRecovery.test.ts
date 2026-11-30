import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  reconcile: vi.fn(),
}));

vi.mock("../database/database.js", () => ({
  pool: { connect: mocks.connect },
}));

vi.mock("../config/asaas.js", () => ({
  asaasConfig: {
    webhookToken: "token_teste",
    environment: "sandbox",
  },
  ensureAsaasWebhookConfigured: vi.fn(),
}));

vi.mock(
  "../services/asaas/asaasCheckoutReconciliationService.js",
  () => ({
    reconcileStoredAsaasPayments: mocks.reconcile,
  }),
);

import {
  processAsaasCheckoutWebhookService,
} from "../services/asaas/asaasCheckoutWebhookService.js";

const sessionId = "61de2549-414b-48e3-9081-b8816ae2c3af";

describe("Recuperacao do vinculo checkout Asaas", () => {
  let queries: string[];
  let client: {
    query: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("ASAAS_ENV", "sandbox");
    vi.stubEnv("ASAAS_WEBHOOK_RECOVERY_ENABLED", "true");

    queries = [];

    client = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql);

        if (sql.includes("SELECT processed_at")) {
          return { rows: [{ processed_at: null }] };
        }

        if (
          sql.includes("FROM asaas_checkout_sessions") &&
          sql.includes("WHERE asaas_checkout_id = $1")
        ) {
          return { rows: [] };
        }

        if (
          /UPDATE asaas_checkout_sessions\s+SET\s+asaas_checkout_id\s*=\s*\$2/.test(sql)
        ) {
          return {
            rows: [{
              id: sessionId,
              status: "CREATING",
              asaas_customer_id: null,
            }],
          };
        }

        if (
          sql.includes("UPDATE asaas_checkout_sessions") &&
          sql.includes("status = CASE")
        ) {
          return {
            rows: [{
              status: "PENDING",
              asaas_customer_id: null,
            }],
          };
        }

        return { rows: [], rowCount: 1 };
      }),
      release: vi.fn(),
    };

    mocks.connect.mockResolvedValue(client);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("recupera CHECKOUT_CREATED pelo externalReference", async () => {
    await processAsaasCheckoutWebhookService(
      {
        id: "evt_checkout_created_teste",
        event: "CHECKOUT_CREATED",
        checkout: {
          id: "chk_teste_123",
          externalReference: sessionId,
        },
      },
      "token_teste",
    );

    const recoverySql = queries.find((sql) =>
      sql.includes("NOT EXISTS") &&
      sql.includes("asaas_checkout_id = $2"),
    );

    expect(recoverySql).toBeDefined();
    expect(recoverySql).toContain("status = 'CREATING'");
    expect(recoverySql).toContain("asaas_checkout_id IS NULL");
    expect(
      client.query.mock.calls.some(
        (call) =>
          call[1]?.[0] === sessionId &&
          call[1]?.[1] === "chk_teste_123",
      ),
    ).toBe(true);
    expect(queries).toContain("COMMIT");
    expect(client.release).toHaveBeenCalled();
  });

  it("nao vincula referencia externa invalida", async () => {
    await processAsaasCheckoutWebhookService(
      {
        id: "evt_checkout_invalid_teste",
        event: "CHECKOUT_CREATED",
        checkout: {
          id: "chk_teste_456",
          externalReference: "referencia-invalida",
        },
      },
      "token_teste",
    );

    expect(
      queries.some((sql) =>
        sql.includes("NOT EXISTS") &&
        sql.includes("asaas_checkout_id = $2"),
      ),
    ).toBe(false);

    expect(queries).toContain("COMMIT");
  });

  it("nao cria novo checkout durante a recuperacao", async () => {
    await processAsaasCheckoutWebhookService(
      {
        id: "evt_checkout_sem_post",
        event: "CHECKOUT_CREATED",
        checkout: {
          id: "chk_teste_789",
          externalReference: sessionId,
        },
      },
      "token_teste",
    );

    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(
      queries.some((sql) =>
        /INSERT\s+INTO\s+asaas_checkout_sessions/i.test(sql),
      ),
    ).toBe(false);
  });

  it("recupera CHECKOUT_PAID quando a notificacao chega antes do POST", async () => {
    const oldQuery = client.query.getMockImplementation();
    client.query.mockImplementation((sql: string, params?: unknown[]) => {
      if (
        sql.includes("UPDATE asaas_checkout_sessions") &&
        sql.includes("status = CASE")
      ) {
        return Promise.resolve({
          rows: [{ status: "PAID", asaas_customer_id: "cus_teste" }],
        });
      }
      return oldQuery?.(sql, params);
    });

    const result = await processAsaasCheckoutWebhookService(
      {
        id: "evt_paid_antes_post",
        event: "CHECKOUT_PAID",
        checkout: {
          id: "chk_teste_paid",
          customer: "cus_teste",
          externalReference: sessionId,
        },
      },
      "token_teste",
    );

    expect(result.session_id).toBe(sessionId);
    expect(result.status).toBe("PAID");
    expect(result.pending_reconciliation).toBe(true);
    expect(queries).toContain("COMMIT");
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });

  it("rejeita CHECKOUT_CREATED com referencia divergente em ID ja associado", async () => {
    const original = client.query.getMockImplementation();
    client.query.mockImplementation((sql: string, params?: unknown[]) => {
      if (
        sql.includes("FROM asaas_checkout_sessions") &&
        sql.includes("WHERE asaas_checkout_id = $1")
      ) {
        return Promise.resolve({
          rows: [{
            id: sessionId,
            status: "PENDING",
            asaas_customer_id: null,
          }],
        });
      }
      return original?.(sql, params);
    });

    await expect(processAsaasCheckoutWebhookService(
      {
        id: "evt_reference_divergente",
        event: "CHECKOUT_CREATED",
        checkout: {
          id: "chk_teste_123",
          externalReference: "114d7dd8-f5da-4d1f-b998-5b425c1dd441",
        },
      },
      "token_teste",
    )).rejects.toMatchObject({ statusCode: 409 });

    expect(queries).toContain("ROLLBACK");
    expect(queries).not.toContain("COMMIT");
    expect(queries.some((sql) => sql.includes("status = CASE"))).toBe(false);
  });

});