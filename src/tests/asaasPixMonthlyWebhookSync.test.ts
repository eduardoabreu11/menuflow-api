import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Apenas mocks: nao acessa PostgreSQL, Asaas ou Production.
const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  connect: vi.fn(),
  request: vi.fn(),
}));

vi.mock("../database/database.js", () => ({
  pool: { query: mocks.query, connect: mocks.connect },
}));
vi.mock("../services/asaas/asaasClient.js", () => ({
  asaasRequest: mocks.request,
}));

import { syncAsaasPixMonthlyWebhook } from "../services/asaas/asaasPixMonthlyWebhookSyncService.js";

const LOCAL = "11111111-1111-4111-8111-111111111111";
const OWNER = "22222222-2222-4222-8222-222222222222";
const SUB = "33333333-3333-4333-8333-333333333333";
const PAYMENT = "pay_pix_mock_123";
const EVENT = "evt_pix_mock_123";

function localRow(status = "PENDING") {
  return {
    id: LOCAL, owner_user_id: OWNER, subscription_id: SUB,
    amount: "59.90", due_date: "2027-01-12", status,
    gateway_provider: "ASAAS", gateway_payment_id: PAYMENT,
    gateway_response: { origin: "SERVIU_PIX_MONTHLY_V1", stage: "LINKED" },
    asaas_subscription_id: null, asaas_customer_id: "cus_pix_mock_123",
  };
}

function remotePayment(overrides: Record<string, unknown> = {}) {
  return {
    id: PAYMENT, customer: "cus_pix_mock_123", externalReference: LOCAL,
    billingType: "PIX", subscription: null, checkoutSession: null,
    value: 59.9, dueDate: "2027-01-12", status: "CONFIRMED",
    invoiceUrl: "https://sandbox.asaas.com/i/teste",
    paymentDate: "2027-01-12T11:00:00Z",
    ...overrides,
  };
}

function configureTransaction(options: { status?: string; processed?: boolean; changedAmount?: boolean; failUpdate?: boolean; switchPhase?: string } = {}) {
  const locked = { ...localRow(options.status ?? "PENDING"), amount: options.changedAmount ? "60.00" : "59.90" };
  if(options.switchPhase)Object.assign(locked.gateway_response,{pixSwitchIntentId:SUB,pixSwitchPhase:options.switchPhase});
  const query = vi.fn(async (sql: string) => {
    if (sql.startsWith("SELECT id FROM users")) return { rowCount: 1, rows: [{ id: OWNER }] };
    if (sql.startsWith("SELECT id FROM subscriptions")) return { rowCount: 1, rows: [{ id: SUB }] };
    if (sql.includes("FOR UPDATE OF p")) return { rowCount: 1, rows: [locked] };
    if (sql.includes("SELECT processed_at FROM asaas_webhook_events")) {
      return { rowCount: 1, rows: [{ processed_at: options.processed ? new Date() : null }] };
    }
    if (sql.includes("UPDATE payments")) {
      if (options.failUpdate) throw new Error("simulated db error");
      return { rowCount: 1, rows: [] };
    }
    return { rowCount: 1, rows: [] };
  });
  const release = vi.fn();
  mocks.connect.mockResolvedValue({ query, release });
  return { query, release };
}

const originalEnvironment = process.env.ASAAS_ENV;
const originalFlag = process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ASAAS_ENV = "sandbox";
  process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED = "true";
  mocks.request.mockResolvedValue(remotePayment());
  mocks.query.mockResolvedValue({ rowCount: 1, rows: [localRow()] });
});

afterEach(() => {
  if (originalEnvironment === undefined) delete process.env.ASAAS_ENV;
  else process.env.ASAAS_ENV = originalEnvironment;
  if (originalFlag === undefined) delete process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED;
  else process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED = originalFlag;
});

describe("PIX mensal: sincronizacao financeira via webhook", () => {
  it("confirma pagamento remoto e processa inbox na mesma transacao", async () => {
    const { query, release } = configureTransaction();
    await expect(syncAsaasPixMonthlyWebhook(EVENT, PAYMENT)).resolves.toEqual({
      decision: "PROCESSED", paymentId: LOCAL, status: "PAID",
    });
    expect(mocks.request).toHaveBeenCalledWith(`/payments/${PAYMENT}`, { method: "GET" });
    const sql = query.mock.calls.map(([statement]) => String(statement));
    expect(sql).toContain("BEGIN");
    expect(sql.some(s => s.includes("UPDATE payments"))).toBe(true);
    expect(sql.some(s => s.includes("UPDATE asaas_webhook_events"))).toBe(true);
    expect(sql).toContain("COMMIT");
    expect(release).toHaveBeenCalledOnce();
  });

  it("nao grava outra vez quando evento ja foi processado", async () => {
    const { query } = configureTransaction({ processed: true });
    await expect(syncAsaasPixMonthlyWebhook(EVENT, PAYMENT)).resolves.toEqual({
      decision: "ALREADY_PROCESSED", paymentId: LOCAL,
    });
    expect(query.mock.calls.some(([s]) => String(s).includes("UPDATE payments"))).toBe(false);
  });

  it("divergencia de valor remoto resulta em REVIEW sem abrir transacao", async () => {
    mocks.request.mockResolvedValue(remotePayment({ value: 60 }));
    const result = await syncAsaasPixMonthlyWebhook(EVENT, PAYMENT);
    expect(result.decision).toBe("REVIEW");
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("nao rebaixa pagamento PAID para OVERDUE", async () => {
    mocks.request.mockResolvedValue(remotePayment({ status: "OVERDUE" }));
    mocks.query.mockResolvedValue({ rowCount: 1, rows: [localRow("PAID")] });
    const { query } = configureTransaction({ status: "PAID" });
    const result = await syncAsaasPixMonthlyWebhook(EVENT, PAYMENT);
    expect(result.decision).toBe("REVIEW");
    expect(query.mock.calls.some(([s]) => String(s).includes("UPDATE payments"))).toBe(false);
    expect(query).toHaveBeenCalledWith("ROLLBACK");
  });

  it("falha de escrita faz rollback e deixa evento para recuperacao", async () => {
    const { query, release } = configureTransaction({ failUpdate: true });
    await expect(syncAsaasPixMonthlyWebhook(EVENT, PAYMENT)).rejects.toThrow("simulated db error");
    expect(query).toHaveBeenCalledWith("ROLLBACK");
    expect(query).not.toHaveBeenCalledWith("COMMIT");
    expect(release).toHaveBeenCalledOnce();
  });

  it("webhook nao altera fatura reservada para trocar PIX por cartao", async () => {
    const {query}=configureTransaction({switchPhase:"DELETE_REQUESTED"});
    await expect(syncAsaasPixMonthlyWebhook(EVENT,PAYMENT)).resolves.toMatchObject({decision:"REVIEW"});
    expect(query.mock.calls.some(([q])=>String(q).includes("UPDATE payments"))).toBe(false);
  });
  it("evento de remocao atrasado nao cancela PIX restaurado",async()=>{
    mocks.request.mockResolvedValue(remotePayment({status:"PENDING",deleted:true,paymentDate:null}));
    const row=localRow();Object.assign(row.gateway_response,{pixSwitchIntentId:SUB,pixSwitchPhase:"RESTORED"});
    mocks.query.mockResolvedValue({rowCount:1,rows:[row]});
    const {query}=configureTransaction({switchPhase:"RESTORED"});
    await expect(syncAsaasPixMonthlyWebhook(EVENT,PAYMENT)).resolves.toMatchObject({decision:"REVIEW"});
    expect(query.mock.calls.some(([q])=>String(q).includes("UPDATE payments"))).toBe(false);
  });
  it("confirmacao financeira do mesmo PIX restaurado volta ao fluxo normal",async()=>{
    const row=localRow();Object.assign(row.gateway_response,{pixSwitchIntentId:SUB,pixSwitchPhase:"RESTORED"});
    mocks.query.mockResolvedValue({rowCount:1,rows:[row]});
    configureTransaction({switchPhase:"RESTORED"});
    await expect(syncAsaasPixMonthlyWebhook(EVENT,PAYMENT)).resolves.toMatchObject({decision:"PROCESSED",status:"PAID"});
  });
  it("protege Production e nao consulta o Asaas", async () => {
    process.env.ASAAS_ENV = "production";
    await expect(syncAsaasPixMonthlyWebhook(EVENT, PAYMENT)).resolves.toMatchObject({ decision: "DEFERRED" });
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("status de estorno exige REVIEW, sem escrita", async () => {
    mocks.request.mockResolvedValue(remotePayment({ status: "REFUNDED" }));
    const result = await syncAsaasPixMonthlyWebhook(EVENT, PAYMENT);
    expect(result.decision).toBe("REVIEW");
    expect(mocks.connect).not.toHaveBeenCalled();
  });
});
