import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  query: vi.fn(),
  evaluate: vi.fn(),
  enforce: vi.fn(),
}));

vi.mock("../database/database.js", () => ({ pool: { query: m.query } }));
vi.mock("../services/asaas/asaasSubscriptionAccessService.js", () => ({
  reconcileAsaasSubscriptionAccess: m.evaluate,
}));
vi.mock("../services/asaas/asaasSubscriptionAccessEnforcementService.js", () => ({
  enforceAsaasSubscriptionAccess: m.enforce,
}));

import { runAsaasProductionAccessReview } from "../cron/asaasProductionAccessReview.js";

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("ASAAS_ENV", "production");
  vi.stubEnv("ASAAS_BASE_URL", "https://api.asaas.com/v3");
  vi.stubEnv("ASAAS_BILLING_ACCESS_ENFORCEMENT", "false");
  vi.stubEnv("ASAAS_PRODUCTION_OVERDUE_ENFORCEMENT_ENABLED", "false");
  vi.stubEnv("ASAAS_PRODUCTION_PAYMENT_REACTIVATION_ENABLED", "false");
  m.query.mockResolvedValue({ rows: [{ asaas_subscription_id: "sub_test1" }] });
  m.evaluate.mockResolvedValue({ decision: "OVERDUE", applied: false });
  m.enforce.mockResolvedValue({ decision: "OVERDUE", applied: true, subscriptionChanged: true, restaurantChanged: true });
});
afterEach(() => vi.unstubAllEnvs());

describe("Cron financeiro Production: somente leitura por padrao", () => {
  it("faz avaliacao mas nao bloqueia sem flag", async () => {
    const result = await runAsaasProductionAccessReview();
    expect(result).toMatchObject({ examined: 1, overdue: 1, applied: 0, errors: 0 });
    expect(m.enforce).not.toHaveBeenCalled();
  });

  it("permite aplicar atraso apenas com flag especifica", async () => {
    vi.stubEnv("ASAAS_PRODUCTION_OVERDUE_ENFORCEMENT_ENABLED", "true");
    const result = await runAsaasProductionAccessReview();
    expect(result.applied).toBe(1);
    expect(m.enforce).toHaveBeenCalledWith("sub_test1");
  });

  it("nao executa quando URL aponta para Sandbox", async () => {
    vi.stubEnv("ASAAS_BASE_URL", "https://api-sandbox.asaas.com/v3");
    await expect(runAsaasProductionAccessReview()).rejects.toThrow(/incompatível/);
    expect(m.query).not.toHaveBeenCalled();
  });

  it("rejeita flag legado de escrita em Production", async () => {
    vi.stubEnv("ASAAS_BILLING_ACCESS_ENFORCEMENT", "true");
    await expect(runAsaasProductionAccessReview()).rejects.toThrow(/legado/);
    expect(m.query).not.toHaveBeenCalled();
  });

  it("nao executa no Sandbox", async () => {
    vi.stubEnv("ASAAS_ENV", "sandbox");
    await expect(runAsaasProductionAccessReview()).rejects.toThrow(/Production/);
  });

  it("erros individuais nao interrompem a varredura", async () => {
    m.query.mockResolvedValue({ rows: [
      { asaas_subscription_id: "sub_a" }, { asaas_subscription_id: "sub_b" },
    ] });
    m.evaluate.mockRejectedValueOnce(new Error("temporario"))
      .mockResolvedValueOnce({ decision: "ACTIVE", applied: false });
    const result = await runAsaasProductionAccessReview();
    expect(result).toMatchObject({ examined: 2, active: 1, errors: 1, applied: 0 });
    expect(m.enforce).not.toHaveBeenCalled();
  });
});
