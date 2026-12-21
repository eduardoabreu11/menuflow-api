import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  connect: vi.fn(),
}));

vi.mock("../database/database.js", () => ({
  pool: { query: mocks.query, connect: mocks.connect },
}));

import { applyAsaasPixMonthlyRenewal } from "../services/asaas/asaasPixMonthlyRenewalService.js";

const PAYMENT_ID = "e13946a0-7758-474b-97e3-ae6cc0eff811";
const OWNER_ID = "65df9127-b7e1-47bf-b2cf-c6d81f469e67";
const SUBSCRIPTION_ID = "918a0e90-5e9d-44c3-b06c-f80be1b5f555";

const initial = { id: PAYMENT_ID, owner_user_id: OWNER_ID, subscription_id: SUBSCRIPTION_ID };
const subscription = {
  id: SUBSCRIPTION_ID,
  status: "PENDING",
  next_billing_date: "2026-12-12",
  next_period_date: "2027-01-12",
  asaas_subscription_id: null,
  can_activate: true,
};
const paidPayment = {
  ...initial,
  status: "PAID",
  due_date: "2026-12-12",
  paid_at: new Date("2026-12-12T15:00:00Z"),
  gateway_provider: "ASAAS",
  gateway_payment_id: "pay_test_123",
  gateway_response: { origin: "SERVIU_PIX_MONTHLY_V1", stage: "LINKED" },
};

type FixtureOptions = {
  subscription?: Record<string, unknown>;
  payment?: Record<string, unknown>;
  failUpdate?: boolean;
};

function mockTransaction(options: FixtureOptions = {}) {
  const statements: string[] = [];
  const client = {
    query: vi.fn(async (sql: string, _params?: unknown[]) => {
      statements.push(sql);
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: null };
      if (sql.includes("FROM users WHERE")) return { rows: [{ id: OWNER_ID }], rowCount: 1 };
      if (sql.includes("FROM subscriptions") && sql.includes("FOR UPDATE")) {
        return { rows: [{ ...subscription, ...options.subscription }], rowCount: 1 };
      }
      if (sql.includes("FROM payments WHERE") && sql.includes("FOR UPDATE")) {
        return { rows: [{ ...paidPayment, ...options.payment }], rowCount: 1 };
      }
      if (sql.includes("UPDATE subscriptions")) {
        if (options.failUpdate) throw new Error("Falha simulada ao gravar assinatura");
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("UPDATE payments")) return { rows: [], rowCount: 1 };
      throw new Error(`SQL inesperado no teste: ${sql}`);
    }),
    release: vi.fn(),
  };
  mocks.query.mockResolvedValue({ rows: [initial], rowCount: 1 });
  mocks.connect.mockResolvedValue(client);
  return { client, statements };
}

const previousEnv = {
  ASAAS_ENV: process.env.ASAAS_ENV,
  ASAAS_PIX_MONTHLY_CREATION_ENABLED: process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED,
  ASAAS_PIX_MONTHLY_RENEWAL_ENABLED: process.env.ASAAS_PIX_MONTHLY_RENEWAL_ENABLED,
};

beforeEach(() => {
  vi.resetAllMocks();
  process.env.ASAAS_ENV = "sandbox";
  process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED = "true";
  process.env.ASAAS_PIX_MONTHLY_RENEWAL_ENABLED = "true";
});

afterEach(() => {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("Serviu PIX mensal - renovacao transacional", () => {
  it("recusa Production antes de consultar o banco", async () => {
    process.env.ASAAS_ENV = "production";
    const result = await applyAsaasPixMonthlyRenewal(PAYMENT_ID);
    expect(result.decision).toBe("DEFERRED");
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("recusa quando a flag de renovacao esta desligada", async () => {
    process.env.ASAAS_PIX_MONTHLY_RENEWAL_ENABLED = "false";
    const result = await applyAsaasPixMonthlyRenewal(PAYMENT_ID);
    expect(result.decision).toBe("DEFERRED");
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("recusa um identificador invalido antes de consultar o banco", async () => {
    const result = await applyAsaasPixMonthlyRenewal("id-invalido");
    expect(result.decision).toBe("REVIEW");
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("aplica uma competencia paga e persiste marcador na mesma transacao", async () => {
    const { client, statements } = mockTransaction();
    const result = await applyAsaasPixMonthlyRenewal(PAYMENT_ID);
    expect(result).toEqual({ decision: "APPLIED", paymentId: PAYMENT_ID, nextBillingDate: "2027-01-12" });
    expect(statements).toEqual(expect.arrayContaining(["BEGIN", "COMMIT"]));
    expect(statements).not.toContain("ROLLBACK");
    const updateSub = client.query.mock.calls.find(([sql]) => sql.includes("UPDATE subscriptions"));
    const updatePayment = client.query.mock.calls.find(([sql]) => sql.includes("UPDATE payments"));
    expect(updateSub?.[1]).toEqual([SUBSCRIPTION_ID, "2027-01-12"]);
    expect(updatePayment?.[0]).toContain("pixRenewalAppliedAt");
    expect(statements.indexOf("COMMIT")).toBeGreaterThan(statements.findIndex((s) => s.includes("UPDATE payments")));
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("nao renova novamente quando o marcador ja existe", async () => {
    const { statements } = mockTransaction({ payment: {
      gateway_response: { origin: "SERVIU_PIX_MONTHLY_V1", stage: "LINKED", pixRenewalAppliedAt: "2026-12-12T18:00:00Z" },
    } });
    const result = await applyAsaasPixMonthlyRenewal(PAYMENT_ID);
    expect(result.decision).toBe("ALREADY_APPLIED");
    expect(statements).toContain("COMMIT");
    expect(statements.some((s) => s.includes("UPDATE subscriptions"))).toBe(false);
  });

  it("nao renova pagamento ainda pendente", async () => {
    const { statements } = mockTransaction({ payment: { status: "PENDING", paid_at: null } });
    const result = await applyAsaasPixMonthlyRenewal(PAYMENT_ID);
    expect(result.decision).toBe("DEFERRED");
    expect(statements).toContain("ROLLBACK");
    expect(statements.some((s) => s.includes("UPDATE subscriptions"))).toBe(false);
  });

  it("recusa pagamento cuja competencia difere do vencimento", async () => {
    const { statements } = mockTransaction({ payment: { due_date: "2026-11-12" } });
    const result = await applyAsaasPixMonthlyRenewal(PAYMENT_ID);
    expect(result.decision).toBe("REVIEW");
    expect(statements).toContain("ROLLBACK");
    expect(statements.some((s) => s.includes("UPDATE subscriptions"))).toBe(false);
  });

  it("recusa competencia muito antiga sem ativacao automatica", async () => {
    const { statements } = mockTransaction({ subscription: { can_activate: false } });
    const result = await applyAsaasPixMonthlyRenewal(PAYMENT_ID);
    expect(result.decision).toBe("REVIEW");
    expect(statements).toContain("ROLLBACK");
    expect(statements.some((s) => s.includes("UPDATE subscriptions"))).toBe(false);
  });

  it("faz rollback e libera cliente se falhar a gravacao", async () => {
    const { client, statements } = mockTransaction({ failUpdate: true });
    await expect(applyAsaasPixMonthlyRenewal(PAYMENT_ID)).rejects.toThrow("Falha simulada");
    expect(statements).toContain("ROLLBACK");
    expect(statements).not.toContain("COMMIT");
    expect(client.release).toHaveBeenCalledOnce();
  });
});
