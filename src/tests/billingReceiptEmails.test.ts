import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  send: vi.fn(),
}));

vi.mock("../database/database.js", () => ({ pool: { query: mocks.query } }));
vi.mock("../services/emailService.js", () => ({ sendEmailService: mocks.send }));

import {
  formatBillingReceipt,
  processBillingReceiptEmails,
} from "../services/billingReceiptEmailService.js";

const receipt = {
  id: "f01c9565-34ab-41f3-a3a3-a6071019b9ac",
  source_id: "a6dc54b5-9f86-4f1b-9147-d9c6708a816c",
  kind: "INITIAL_CHECKOUT",
  recipient_email: "teste@exemplo.com",
  recipient_name: "Cliente Teste",
  restaurant_name: "Restaurante Teste",
  plan_name: "Plano Serviu",
  amount: "59.90",
  attempts: 1,
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.send.mockResolvedValue({ id: "resend_mock_1" });
  let claimed = false;
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql.includes("INSERT INTO public.billing_email_outbox")) {
      return { rowCount: 1, rows: [] };
    }
    if (sql.includes("WITH candidate AS")) {
      if (claimed) return { rows: [] };
      claimed = true;
      return { rows: [receipt] };
    }
    return { rowCount: 1, rows: [] };
  });
});

describe("Email financeiro do Serviu", () => {
  it("não trata uma mensalidade futura PENDING como pagamento", async () => {
    await processBillingReceiptEmails();
    const insertQueries = mocks.query.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .filter((sql: string) => sql.includes("INSERT INTO public.billing_email_outbox"));
    expect(insertQueries).toHaveLength(2);
    expect(insertQueries[0]).toContain("CHECKOUT_PAID");
    expect(insertQueries[0]).toContain("s.status = 'ACTIVE'");
    expect(insertQueries[1]).toContain("p.status = 'PAID'");
    expect(insertQueries[1]).toContain("p.paid_at IS NOT NULL");
  });

  it("registra de-duplicação por tipo e registro de origem", async () => {
    await processBillingReceiptEmails();
    const inserts = mocks.query.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .filter((sql: string) => sql.includes("INSERT INTO public.billing_email_outbox"));
    for (const sql of inserts) {
      expect(sql).toContain("ON CONFLICT (kind, source_id) DO NOTHING");
    }
  });

  it("envia um e-mail com chave de idempotência", async () => {
    const result = await processBillingReceiptEmails();
    expect(result).toEqual({ enqueued: 2, sent: 1, failed: 0 });
    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({
      to: "teste@exemplo.com",
      idempotencyKey: `serviu-billing/${receipt.kind}/${receipt.source_id}`,
    }));
    expect(mocks.query.mock.calls.some(([sql]) =>
      String(sql).includes("status = 'SENT'"),
    )).toBe(true);
  });

  it("mantém falhas para nova tentativa sem marcar como enviado", async () => {
    mocks.send.mockRejectedValueOnce(new Error("Resend indisponível"));
    const result = await processBillingReceiptEmails();
    expect(result.failed).toBe(1);
    expect(result.sent).toBe(0);
    expect(mocks.query.mock.calls.some(([sql]) =>
      String(sql).includes("status = 'FAILED'"),
    )).toBe(true);
  });

  it("formata comprovantes diferentes para contratação e mensalidade", () => {
    expect(formatBillingReceipt(receipt).subject).toContain("Contratação");
    expect(formatBillingReceipt({
      ...receipt, kind: "RECURRING_PAYMENT",
    }).subject).toContain("Mensalidade");
  });
});
