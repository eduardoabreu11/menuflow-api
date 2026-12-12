import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ query: vi.fn(), request: vi.fn(), list: vi.fn() }));
vi.mock("../database/database.js", () => ({ pool: { query: mocks.query } }));
vi.mock("../services/asaas/asaasClient.js", () => ({ asaasRequest: mocks.request }));
vi.mock("../services/asaas/asaasCheckoutPaymentDiscoveryService.js", () => ({ listAsaasCheckoutPaymentIds: mocks.list }));
import { cancelPendingOwnerCheckoutService } from "../services/asaas/asaasOwnerCheckoutCancellationService.js";
const owner = "14cdff22-7158-4354-bdad-2dbd606cdb67";
const checkout = "b9cdd559-90b1-4078-ba6f-1dde6ecce02a";
const session = { id: "18cdd9fb-49ed-4a50-bce8-545ac389a556", status: "PENDING", asaas_checkout_id: checkout };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql.includes("SELECT c.id")) return { rows: [session], rowCount: 1 };
    if (sql.includes("FROM subscriptions")) return { rows: [], rowCount: 0 };
    if (sql.includes("UPDATE asaas_checkout_sessions")) return { rows: [{id: session.id}], rowCount: 1 };
    if (sql.includes("FROM asaas_webhook_events")) return { rows: [], rowCount: 0 };
    return { rows: [], rowCount: 0 };
  });
  mocks.list.mockResolvedValue([]);
  mocks.request.mockResolvedValue({});
});
describe("Cancelamento seguro de checkout do proprietário", () => {
  it("cancela remotamente antes de registrar CANCELED no banco", async () => {
    const result = await cancelPendingOwnerCheckoutService(owner);
    expect(result.canceled).toBe(true);
    expect(mocks.list).toHaveBeenCalledWith(checkout);
    expect(mocks.request).toHaveBeenCalledWith(`/checkouts/${checkout}/cancel`, { method: "POST" });
    const calls = [...mocks.request.mock.invocationCallOrder, ...mocks.query.mock.invocationCallOrder];
    const remoteIndex = mocks.request.mock.invocationCallOrder[0];
    const updateIndex = mocks.query.mock.calls.findIndex((c: unknown[]) => String(c[0]).includes("UPDATE asaas_checkout_sessions"));
    expect(remoteIndex).toBeLessThan(mocks.query.mock.invocationCallOrder[updateIndex]);
    expect(calls.length).toBeGreaterThan(0);
    expect(mocks.query.mock.calls.some((c: unknown[]) => String(c[0]).includes("UPDATE asaas_checkout_sessions"))).toBe(true);
  });
  it("nao cancela se houver cobrancas no Asaas", async () => {
    mocks.list.mockResolvedValue(["pay_123456"]);
    await expect(cancelPendingOwnerCheckoutService(owner)).rejects.toThrow();
    expect(mocks.request).not.toHaveBeenCalled();
  });
  it("nao cancela se a consulta remota falhar", async () => {
    mocks.list.mockRejectedValue(new Error("Asaas indisponivel"));
    await expect(cancelPendingOwnerCheckoutService(owner)).rejects.toThrow("Asaas indisponivel");
    expect(mocks.request).not.toHaveBeenCalled();
  });
  it("nao grava estado se cancelamento remoto falhar", async () => {
    mocks.request.mockRejectedValue(new Error("timeout"));
    await expect(cancelPendingOwnerCheckoutService(owner)).rejects.toThrow("timeout");
    expect(mocks.query.mock.calls.some((c: unknown[]) => String(c[0]).includes("UPDATE asaas_checkout_sessions"))).toBe(false);
  });
  it("bloqueia quando existe evento financeiro vinculado", async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("SELECT c.id")) return { rows: [session], rowCount: 1 };
      if (sql.includes("FROM subscriptions")) return { rows: [], rowCount: 0 };
      if (sql.includes("FROM asaas_webhook_events")) return { rows: [{x: 1}], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    await expect(cancelPendingOwnerCheckoutService(owner)).rejects.toThrow();
    expect(mocks.request).not.toHaveBeenCalled();
  });
});
