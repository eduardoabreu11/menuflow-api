import { beforeEach, describe, expect, it, vi } from "vitest";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../services/asaas/asaasClient.js", () => ({ asaasRequest: request }));
vi.mock("../config/asaas.js", () => ({
  ensureAsaasConfigured: () => ({ environment: "sandbox", baseUrl: "https://api-sandbox.asaas.com/v3" }),
}));
import { discoverAsaasPixMonthlyPayment } from "../services/asaas/asaasPixMonthlyDiscoveryService.js";

const input = {
  localPaymentId: "11111111-1111-4111-8111-111111111111",
  asaasCustomerId: "cus_123",
  amount: 5,
  dueDate: "2027-01-12",
};
const payment = {
  id: "pay_123", customer: "cus_123", billingType: "PIX", value: 5,
  dueDate: "2027-01-12", status: "PENDING", externalReference: input.localPaymentId,
};

describe("Descoberta PIX mensal (somente leitura)", () => {
  beforeEach(() => {
    vi.stubEnv("ASAAS_ENV", "sandbox");
    request.mockReset();
  });
  it("localiza exatamente uma cobranca correspondente", async () => {
    request.mockResolvedValue({ data: [payment], hasMore: false });
    const result = await discoverAsaasPixMonthlyPayment(input);
    expect(result.decision).toBe("ONE");
    if (result.decision === "ONE") expect(result.payment.id).toBe("pay_123");
    expect(request).toHaveBeenCalledWith(expect.stringContaining("externalReference="), { method: "GET" });
  });
  it("nao considera NONE como autorizacao para criar", async () => {
    request.mockResolvedValue({ data: [], hasMore: false });
    expect((await discoverAsaasPixMonthlyPayment(input)).decision).toBe("NONE");
  });
  it("manda duplicidade para revisao", async () => {
    request.mockResolvedValue({ data: [payment, { ...payment, id: "pay_456" }], hasMore: false });
    expect((await discoverAsaasPixMonthlyPayment(input)).decision).toBe("REVIEW");
  });
  it("manda cobranca divergente para revisao", async () => {
    request.mockResolvedValue({ data: [{ ...payment, customer: "cus_other" }], hasMore: false });
    expect((await discoverAsaasPixMonthlyPayment(input)).decision).toBe("REVIEW");
  });
  it("recusa Production", async () => {
    vi.stubEnv("ASAAS_ENV", "production");
    await expect(discoverAsaasPixMonthlyPayment(input)).rejects.toThrow(/Sandbox/);
    expect(request).not.toHaveBeenCalled();
  });
});
