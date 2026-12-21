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
  poolQuery: vi.fn(),
}));

vi.mock("../database/database.js", () => ({
  pool: { connect: mocks.connect, query: mocks.poolQuery },
}));

import {
  reconcileAsaasPaymentById,
  reconcileStoredAsaasPayments,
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

const ownerId = "9f301079-45d0-4b6c-ab5d-6123fe6598d9";
function mockDatabase(hasAuthenticatedPaidEvent: boolean, proof = {
  owner: true, activeGuard: true, paymentGuard: true,
}) {
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("SET LOCAL lock_timeout")) return {rows: [], rowCount: 0};
    if (sql.includes("FOR UPDATE OF u")) {
      expect(sql).toContain("a.checkout_session_id=c.id");
      return { rows: proof.owner ? [{id:ownerId}] : [], rowCount: proof.owner ? 1 : 0 };
    }
    if (sql.includes("AS allowed")) {
      const allowed = sql.includes("SERVIU_CARD_METHOD_CHANGE_V1") ? proof.paymentGuard : proof.activeGuard;
      return {rows:[{allowed}],rowCount:1};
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

  it("Production: checkout comum preservado com guarda de owner antes do checkout", async () => {
    vi.stubEnv("ASAAS_ENV","production");
    vi.stubEnv("ASAAS_BASE_URL","https://api.asaas.com/v3");
    mockAsaas("PENDING");
    mockDatabase(true);
    expect((await reconcileAsaasPaymentById(paymentId)).linked).toBe(true);
    const sql = mocks.query.mock.calls.map(([q]) => String(q));
    const owner = sql.findIndex(q => q.includes("FOR UPDATE OF u"));
    const checkout = sql.findIndex(q => q.includes("FOR UPDATE OF c"));
    const proof = sql.findIndex(q => q.includes("AS allowed"));
    const write = sql.findIndex(q => q.includes("INSERT INTO subscriptions"));
    expect(owner).toBeGreaterThan(-1);
    expect(checkout).toBeGreaterThan(owner);
    expect(proof).toBeGreaterThan(checkout);
    expect(write).toBeGreaterThan(proof);
  });
  it.each([
    {owner:false, activeGuard:true, paymentGuard:true},
    {owner:true, activeGuard:false, paymentGuard:true},
    {owner:true, activeGuard:true, paymentGuard:false},
  ])("Production: recusa disputa ou vínculo da troca mesmo com fast habilitado %j", async (proof) => {
    vi.stubEnv("ASAAS_ENV","production");
    vi.stubEnv("ASAAS_BASE_URL","https://api.asaas.com/v3");
    vi.stubEnv("ASAAS_CHECKOUT_FAST_RECONCILIATION_ENABLED","true");
    mockAsaas("CONFIRMED");
    mockDatabase(true,proof);
    expect((await reconcileAsaasPaymentById(paymentId)).linked).toBe(false);
    expect(mocks.query.mock.calls.some(([q]) => /INSERT INTO subscriptions|UPDATE asaas_checkout_sessions/.test(String(q)))).toBe(false);
  });
  it("Production: lista da inbox exclui checkout e pagamento da troca antes do gateway", async () => {
    vi.stubEnv("ASAAS_ENV","production");
    vi.stubEnv("ASAAS_BASE_URL","https://api.asaas.com/v3");
    const fetchMock = mockAsaas("CONFIRMED");
    mocks.poolQuery.mockResolvedValue({rows:[]});
    await reconcileStoredAsaasPayments(checkoutId);
    expect(mocks.poolQuery).toHaveBeenCalledTimes(1);
    const [sql,params] = mocks.poolQuery.mock.calls[0]!;
    expect(sql).toContain("a.checkout_session_id=c.id");
    expect(sql).toContain("SERVIU_CARD_METHOD_CHANGE_V1");
    expect(params).toEqual([checkoutId]);
    expect(fetchMock).not.toHaveBeenCalled();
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
