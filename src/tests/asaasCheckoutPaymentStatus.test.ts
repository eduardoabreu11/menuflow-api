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
  release: vi.fn(),
  query: vi.fn(),
}));

vi.mock("../database/database.js", () => ({
  pool: { connect: mocks.connect },
}));

import {
  reconcileAsaasPaymentById,
} from "../services/asaas/asaasCheckoutReconciliationService.js";

const paymentId = "pay_teste_status";
const checkoutId = "checkout_teste_123";
const localCheckoutId = "61de2549-414b-48e3-9081-b8816ae2c3af";
const subscriptionId = "sub_teste_123";
const customerId = "cus_teste_123";

function mockAsaas(paymentStatus: string) {
  const fetchMock = vi.fn(async (url: string) => {
    const isPayment = String(url).includes("/payments/");
    return {
      ok: true,
      status: 200,
      json: async () => isPayment
        ? {
          id: paymentId,
          checkoutSession: checkoutId,
          subscription: subscriptionId,
          customer: customerId,
          status: paymentStatus,
          value: 49.9,
        }
        : {
          id: subscriptionId,
          customer: customerId,
          status: "ACTIVE",
          cycle: "MONTHLY",
          value: 49.9,
          nextDueDate: "2026-12-30",
        },
    };
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function mockDatabase(hasAuthenticatedPaidEvent: boolean) {
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("FROM asaas_checkout_sessions c") && sql.includes("FOR UPDATE OF c")) {
      return { rows: [{
        id: localCheckoutId,
        restaurant_id: "1e7f5873-462e-4d65-89ae-841d56fa0e48",
        owner_user_id: "9f301079-45d0-4b6c-ab5d-6123fe6598d9",
        status: "PAID",
        amount: 49.9,
        subscription_id: null,
        asaas_subscription_id: null,
        asaas_customer_id: customerId,
        plan_name: "Plano teste",
        plan_price: 49.9,
        plan_active: true,
      }], rowCount: 1 };
    }
    if (sql.includes("event_name = 'CHECKOUT_PAID'")) {
      return { rows: hasAuthenticatedPaidEvent ? [{ "?column?": 1 }] : [],
        rowCount: hasAuthenticatedPaidEvent ? 1 : 0 };
    }
    if (sql.includes("FROM subscriptions")) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("INSERT INTO subscriptions")) {
      return { rows: [{ id: "87cf066f-a537-4721-9b76-11fa95189bc4" }], rowCount: 1 };
    }
    if (sql.includes("UPDATE asaas_checkout_sessions")) {
      return { rows: [], rowCount: 1 };
    }
    throw new Error("SQL inesperado no mock: " + sql);
  });
  mocks.connect.mockResolvedValue({ query: mocks.query, release: mocks.release });
}

describe("Seguranca da ativacao inicial Asaas", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("ASAAS_ENV", "sandbox");
    vi.stubEnv("ASAAS_API_KEY", "chave_simulada");
    vi.stubEnv("ASAAS_BASE_URL", "https://api-sandbox.asaas.com/v3");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each(["OVERDUE", "DELETED"])(
    "nao concilia cobranca com status %s",
    async (status) => {
      const fetchMock = mockAsaas(status);
      const resultado = await reconcileAsaasPaymentById(paymentId);
      expect(resultado.linked).toBe(false);
      expect(resultado.reason).toBe("Status de cobrança não elegível");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(mocks.connect).not.toHaveBeenCalled();
    },
  );

  it("aceita PENDING futuro somente com CHECKOUT_PAID autenticado e assinatura ACTIVE", async () => {
    const fetchMock = mockAsaas("PENDING");
    mockDatabase(true);
    const resultado = await reconcileAsaasPaymentById(paymentId);
    expect(resultado.linked).toBe(true);
    expect(resultado.created).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO subscriptions"))).toBe(true);
    expect(mocks.query).toHaveBeenCalledWith("COMMIT");
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it("recusa PENDING sem CHECKOUT_PAID autenticado", async () => {
    const fetchMock = mockAsaas("PENDING");
    mockDatabase(false);
    const resultado = await reconcileAsaasPaymentById(paymentId);
    expect(resultado.linked).toBe(false);
    expect(resultado.reason).toBe("CHECKOUT_PAID ainda não confirmado");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO subscriptions"))).toBe(false);
    expect(mocks.query).toHaveBeenCalledWith("COMMIT");
  });
});
