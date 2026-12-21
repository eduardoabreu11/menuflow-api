import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  connect: vi.fn(),
  discovery: vi.fn(),
}));

vi.mock("../database/database.js", () => ({ pool: { query: mocks.query, connect: mocks.connect } }));
vi.mock("../services/asaas/asaasPixMonthlyDiscoveryService.js", () => ({
  discoverAsaasPixMonthlyPayment: mocks.discovery,
}));

import { reconcileAsaasPixMonthlyPayment } from "../services/asaas/asaasPixMonthlyReconciliationService.js";

const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SUB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const LOCAL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PAYMENT = "pay_mock_123";

function row(stage: "REQUESTED" | "LINKED" = "REQUESTED", gatewayPaymentId: string | null = null) {
  return {
    id: LOCAL, owner_user_id: OWNER, subscription_id: SUB,
    amount: "59.90", due_date: "2027-01-12", status: "PENDING",
    gateway_provider: "ASAAS", gateway_payment_id: gatewayPaymentId,
    gateway_response: { origin: "SERVIU_PIX_MONTHLY_V1", stage },
    asaas_customer_id: "cus_mock_123", asaas_subscription_id: null,
  };
}

function payment() {
  return {
    id: PAYMENT, customer: "cus_mock_123", billingType: "PIX",
    externalReference: LOCAL, dueDate: "2027-01-12",
    value: 59.9, status: "PENDING", invoiceUrl: "https://sandbox.asaas.com/i/mock",
  };
}

function configureTransaction(lockedRow = row()) {
  const clientQuery = vi.fn(async (sql: string) => {
    if (sql.startsWith("SELECT id FROM users")) return { rowCount: 1, rows: [{ id: OWNER }] };
    if (sql.includes("FOR UPDATE OF p, s")) return { rowCount: 1, rows: [lockedRow] };
    if (sql.includes("UPDATE payments")) return { rowCount: 1, rows: [{ id: LOCAL }] };
    return { rowCount: 0, rows: [] };
  });
  const release = vi.fn();
  mocks.connect.mockResolvedValue({ query: clientQuery, release });
  return { clientQuery, release };
}

const input = { ownerUserId: OWNER, localPaymentId: LOCAL };

describe("Conciliação PIX mensal: segurança sem POST", () => {
  const originalEnv = process.env.ASAAS_ENV;
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ASAAS_ENV = "sandbox";
    mocks.query.mockResolvedValue({ rows: [row()], rowCount: 1 });
  });
  afterEach(() => {
    if (originalEnv === undefined) delete process.env.ASAAS_ENV;
    else process.env.ASAAS_ENV = originalEnv;
  });

  it("vincula cobrança única compatível dentro de transação", async () => {
    mocks.discovery.mockResolvedValue({ decision: "ONE", payment: payment() });
    const { clientQuery, release } = configureTransaction();
    await expect(reconcileAsaasPixMonthlyPayment(input)).resolves.toEqual({
      decision: "LINKED", localPaymentId: LOCAL, asaasPaymentId: PAYMENT,
    });
    expect(clientQuery).toHaveBeenCalledWith("BEGIN");
    expect(clientQuery).toHaveBeenCalledWith("COMMIT");
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes("UPDATE payments"))).toBe(true);
    expect(release).toHaveBeenCalledOnce();
  });

  it("NONE não altera banco nem solicita nova cobrança", async () => {
    mocks.discovery.mockResolvedValue({ decision: "NONE" });
    const result = await reconcileAsaasPixMonthlyPayment(input);
    expect(result.decision).toBe("NONE");
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("REVIEW não altera banco", async () => {
    mocks.discovery.mockResolvedValue({ decision: "REVIEW", reason: "duas cobranças" });
    const result = await reconcileAsaasPixMonthlyPayment(input);
    expect(result).toEqual({ decision: "REVIEW", localPaymentId: LOCAL, reason: "duas cobranças" });
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("reconhece vínculo idempotente com o mesmo ID", async () => {
    mocks.query.mockResolvedValue({ rows: [row("LINKED", PAYMENT)], rowCount: 1 });
    mocks.discovery.mockResolvedValue({ decision: "ONE", payment: payment() });
    const { clientQuery } = configureTransaction(row("LINKED", PAYMENT));
    await expect(reconcileAsaasPixMonthlyPayment(input)).resolves.toEqual({
      decision: "ALREADY_LINKED", localPaymentId: LOCAL, asaasPaymentId: PAYMENT,
    });
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes("UPDATE payments"))).toBe(false);
  });

  it("rejeita alteração de valor antes da escrita e faz rollback", async () => {
    mocks.discovery.mockResolvedValue({ decision: "ONE", payment: payment() });
    const changed = { ...row(), amount: "60.00" };
    const { clientQuery, release } = configureTransaction(changed);
    await expect(reconcileAsaasPixMonthlyPayment(input)).rejects.toThrow("Reserva PIX alterada");
    expect(clientQuery).toHaveBeenCalledWith("ROLLBACK");
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes("UPDATE payments"))).toBe(false);
    expect(release).toHaveBeenCalledOnce();
  });

  it("bloqueia uso fora do Sandbox", async () => {
    process.env.ASAAS_ENV = "production";
    await expect(reconcileAsaasPixMonthlyPayment(input)).rejects.toThrow("Sandbox");
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.discovery).not.toHaveBeenCalled();
  });
});
