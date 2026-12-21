import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Only mocks. No real database, HTTP or gateway configuration.
const mocks = vi.hoisted(() => ({
  query: vi.fn(), connect: vi.fn(), reserve: vi.fn(), gateway: vi.fn(),
}));
vi.mock("../database/database.js", () => ({ pool: { query: mocks.query, connect: mocks.connect } }));
vi.mock("../services/asaas/asaasPixMonthlyReservationService.js", () => ({ reservePixMonthlyPayment: mocks.reserve }));
vi.mock("../services/asaas/asaasPixMonthlyGatewayService.js", () => ({ createAsaasPixMonthlyCharge: mocks.gateway }));

import { createReservedAsaasPixMonthlyPayment } from "../services/asaas/asaasPixMonthlyCreationService.js";

const OWNER = "11111111-1111-4111-8111-111111111111";
const SUB = "22222222-2222-4222-8222-222222222222";
const PAYMENT = "33333333-3333-4333-8333-333333333333";
const PLAN = "44444444-4444-4444-8444-444444444444";
const CUSTOMER = "cus_mock_123";
const REMOTE = "pay_mock_123";
const ORIGIN = "SERVIU_PIX_MONTHLY_V1";
const DUE = "2027-01-12";
const input = { ownerUserId: OWNER, subscriptionId: SUB, dueDate: DUE };
const charge = { id: REMOTE, customer: CUSTOMER, externalReference: PAYMENT,
  billingType: "PIX", value: 59.9, dueDate: DUE, status: "PENDING",
  invoiceUrl: "https://sandbox.asaas.com/i/mock" };

type Metadata = { origin: string; stage: string; initialPlanId: string; customerCreationRequestedAt: string; [key: string]: unknown };
type Row = { id: string; owner_user_id: string; subscription_id: string; amount: string; due_date: string;
  status: string; gateway_provider: string; gateway_payment_id: string | null; gateway_response: Metadata };
let committed: Row;
let staged: Row | null;
let events: string[];
const release = vi.fn();
const oldEnv = process.env.ASAAS_ENV;
const oldFlag = process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED;
const merge = "COALESCE(gateway_response, '{}'::jsonb) ||";

beforeEach(() => {
  vi.resetAllMocks();
  process.env.ASAAS_ENV = "sandbox";
  process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED = "true";
  committed = { id: PAYMENT, owner_user_id: OWNER, subscription_id: SUB, amount: "59.90", due_date: DUE,
    status: "PENDING", gateway_provider: "ASAAS", gateway_payment_id: null,
    gateway_response: { origin: ORIGIN, stage: "RESERVED", initialPlanId: PLAN,
      customerCreationRequestedAt: "2026-12-16T12:00:00Z" } };
  staged = null;
  events = [];
  mocks.query.mockImplementation(async (sql: string, params: unknown[]) => {
    expect(sql).toContain("SELECT asaas_customer_id");
    expect(params).toEqual([OWNER]);
    return { rowCount: 1, rows: [{ asaas_customer_id: CUSTOMER }] };
  });
  mocks.reserve.mockImplementation(async (data: unknown) => {
    expect(data).toEqual(input);
    return { id: PAYMENT, ownerUserId: OWNER, subscriptionId: SUB, restaurantId: null,
      amount: 59.9, dueDate: DUE, status: committed.status,
      gatewayPaymentId: committed.gateway_payment_id, reused: true };
  });
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();
    if (normalized === "BEGIN") {
      expect(staged).toBeNull();
      staged = structuredClone(committed);
      return { rowCount: null, rows: [] };
    }
    if (normalized === "COMMIT") {
      if (!staged) throw new Error("COMMIT without transaction");
      committed = staged;
      staged = null;
      events.push(`COMMIT:${committed.gateway_response.stage}`);
      return { rowCount: null, rows: [] };
    }
    if (normalized === "ROLLBACK") {
      staged = null;
      events.push("ROLLBACK");
      return { rowCount: null, rows: [] };
    }
    if (!staged) throw new Error("SQL outside transaction");
    if (normalized.startsWith("SELECT id, owner_user_id, subscription_id") && normalized.includes("FROM payments") && normalized.endsWith("FOR UPDATE")) {
      expect(params).toEqual([PAYMENT, OWNER, SUB]);
      return { rowCount: 1, rows: [structuredClone(staged)] };
    }
    if (normalized.startsWith(`UPDATE payments SET gateway_response = ${merge} $2::jsonb`)) {
      expect(params[0]).toBe(PAYMENT);
      expect(staged.gateway_response.stage).toBe("RESERVED");
      const delta = JSON.parse(String(params[1]));
      expect(delta).toMatchObject({ origin: ORIGIN, stage: "REQUESTED", requestedAt: expect.any(String) });
      staged.gateway_response = { ...staged.gateway_response, ...delta };
      events.push("WRITE:REQUESTED");
      return { rowCount: 1, rows: [] };
    }
    if (normalized.startsWith("UPDATE payments SET gateway_payment_id = $2,") && normalized.includes(`gateway_response = ${merge} $5::jsonb`)) {
      expect(params.slice(0, 4)).toEqual([PAYMENT, REMOTE, charge.invoiceUrl, charge.status]);
      expect(normalized).toContain("AND gateway_payment_id IS NULL");
      expect(staged.gateway_response.stage).toBe("REQUESTED");
      expect(staged.gateway_payment_id).toBeNull();
      const delta = JSON.parse(String(params[4]));
      expect(delta).toMatchObject({ origin: ORIGIN, stage: "LINKED", asaasPaymentId: REMOTE, customerId: CUSTOMER });
      staged.gateway_response = { ...staged.gateway_response, ...delta };
      staged.gateway_payment_id = String(params[1]);
      events.push("WRITE:LINKED");
      return { rowCount: 1, rows: [{ id: PAYMENT }] };
    }
    throw new Error(`Unexpected SQL in creation mock: ${normalized}`);
  });
  mocks.connect.mockResolvedValue({ query, release });
});

afterEach(() => {
  if (oldEnv === undefined) delete process.env.ASAAS_ENV; else process.env.ASAAS_ENV = oldEnv;
  if (oldFlag === undefined) delete process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED; else process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED = oldFlag;
});

function assertClaimBeforePost(data: unknown) {
  expect(staged).toBeNull();
  expect(committed.gateway_response).toMatchObject({ origin: ORIGIN, stage: "REQUESTED", initialPlanId: PLAN,
    customerCreationRequestedAt: "2026-12-16T12:00:00Z" });
  expect(events).toEqual(["WRITE:REQUESTED", "COMMIT:REQUESTED"]);
  expect(data).toMatchObject({ asaasCustomerId: CUSTOMER, localPaymentId: PAYMENT, amount: 59.9, dueDate: DUE });
  events.push("POST");
}

describe("PIX mensal: trava antes do POST e sem retry automatico", () => {
  it("grava REQUESTED antes do POST e vincula uma cobranca valida", async () => {
    mocks.gateway.mockImplementation(async (data: unknown) => { assertClaimBeforePost(data); return charge; });
    await expect(createReservedAsaasPixMonthlyPayment(input)).resolves.toEqual({ localPaymentId: PAYMENT,
      asaasPaymentId: REMOTE, invoiceUrl: charge.invoiceUrl, status: "PENDING" });
    expect(events).toEqual(["WRITE:REQUESTED", "COMMIT:REQUESTED", "POST", "WRITE:LINKED", "COMMIT:LINKED"]);
    expect(committed.gateway_response).toMatchObject({ stage: "LINKED", initialPlanId: PLAN, requestedAt: expect.any(String),
      customerCreationRequestedAt: "2026-12-16T12:00:00Z" });
    expect(committed.gateway_payment_id).toBe(REMOTE);
    expect(committed.status).toBe("PENDING");
    expect(mocks.gateway).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(2);
  });
  it("nao repete POST apos timeout: reserva permanece REQUESTED", async () => {
    mocks.gateway.mockImplementation(async (data: unknown) => { assertClaimBeforePost(data); throw new Error("timeout simulado"); });
    await expect(createReservedAsaasPixMonthlyPayment(input)).rejects.toThrow("timeout simulado");
    expect(committed.gateway_response.stage).toBe("REQUESTED");
    expect(committed.gateway_payment_id).toBeNull();
    await expect(createReservedAsaasPixMonthlyPayment(input)).rejects.toThrow(/conciliar/i);
    expect(events).toEqual(["WRITE:REQUESTED", "COMMIT:REQUESTED", "POST", "ROLLBACK"]);
    expect(committed.gateway_response.stage).toBe("REQUESTED");
    expect(mocks.gateway).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(2);
  });
  it("bloqueia criacao quando flag Sandbox esta desligada", async () => {
    process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED = "false";
    await expect(createReservedAsaasPixMonthlyPayment(input)).rejects.toThrow(/Sandbox/i);
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.reserve).not.toHaveBeenCalled();
    expect(mocks.gateway).not.toHaveBeenCalled();
  });
});
