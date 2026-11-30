import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  reconcileStoredAsaasPayments: vi.fn(async (_id: string) => {}),
  reconcileAsaasPaymentById: vi.fn(async (_id: string) => ({ linked: true })),
}));

vi.mock("../services/asaas/asaasCheckoutReconciliationService.js", () => ({
  reconcileStoredAsaasPayments: mocks.reconcileStoredAsaasPayments,
  reconcileAsaasPaymentById: mocks.reconcileAsaasPaymentById,
}));

import { scheduleAsaasCheckoutFastReconciliation } from "../services/asaas/asaasCheckoutFastReconciliationService.js";

describe("Ativacao antecipada do checkout Asaas", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("ASAAS_ENV", "sandbox");
    vi.stubEnv("ASAAS_CHECKOUT_FAST_RECONCILIATION_ENABLED", "true");
    vi.stubEnv("ASAAS_BASE_URL", "https://api-sandbox.asaas.com/v3");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("desligada por padrao, nao consulta o gateway", async () => {
    vi.stubEnv("ASAAS_CHECKOUT_FAST_RECONCILIATION_ENABLED", "false");
    expect(
      scheduleAsaasCheckoutFastReconciliation({
        type: "CHECKOUT_PAID",
        checkoutId: "checkout_1",
      }),
    ).toBe(false);
    await Promise.resolve();
    expect(mocks.reconcileStoredAsaasPayments).not.toHaveBeenCalled();
  });

  it("recusa ambiente nao Sandbox", async () => {
    vi.stubEnv("ASAAS_ENV", "production");
    expect(
      scheduleAsaasCheckoutFastReconciliation({
        type: "PAYMENT_CREATED",
        checkoutId: "checkout_1",
        paymentId: "pay_teste1",
      }),
    ).toBe(false);
    await Promise.resolve();
    expect(mocks.reconcileAsaasPaymentById).not.toHaveBeenCalled();
  });

  it("bloqueia URL de producao mesmo com ASAAS_ENV=sandbox", async () => {
    vi.stubEnv("ASAAS_BASE_URL", "https://api.asaas.com/v3");
    expect(
      scheduleAsaasCheckoutFastReconciliation({
        type: "CHECKOUT_PAID",
        checkoutId: "checkout_1",
      }),
    ).toBe(false);
    await Promise.resolve();
    expect(mocks.reconcileStoredAsaasPayments).not.toHaveBeenCalled();
  });

  it("CHECKOUT_PAID tenta conciliar pagamentos ja persistidos", async () => {
    expect(
      scheduleAsaasCheckoutFastReconciliation({
        type: "CHECKOUT_PAID",
        checkoutId: "checkout_1",
      }),
    ).toBe(true);
    await Promise.resolve();
    expect(mocks.reconcileStoredAsaasPayments).toHaveBeenCalledWith("checkout_1");
  });

  it("PAYMENT_CREATED tenta conciliar mesmo se chegou depois do checkout", async () => {
    expect(
      scheduleAsaasCheckoutFastReconciliation({
        type: "PAYMENT_CREATED",
        checkoutId: "checkout_2",
        paymentId: "pay_teste2",
      }),
    ).toBe(true);
    await Promise.resolve();
    expect(mocks.reconcileAsaasPaymentById).toHaveBeenCalledWith("pay_teste2");
  });

  it("recusa pagamento ou checkout malformado", async () => {
    expect(
      scheduleAsaasCheckoutFastReconciliation({
        type: "PAYMENT_CREATED",
        checkoutId: "checkout_2",
        paymentId: "invalido",
      }),
    ).toBe(false);
    expect(
      scheduleAsaasCheckoutFastReconciliation({
        type: "CHECKOUT_PAID",
        checkoutId: "",
      }),
    ).toBe(false);
    await Promise.resolve();
    expect(mocks.reconcileStoredAsaasPayments).not.toHaveBeenCalled();
    expect(mocks.reconcileAsaasPaymentById).not.toHaveBeenCalled();
  });
});
