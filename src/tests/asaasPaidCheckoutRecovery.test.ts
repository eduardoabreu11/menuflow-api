import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  list: vi.fn(),
  reconcile: vi.fn(),
  sync: vi.fn(),
  review: vi.fn(),
}));

vi.mock("../database/database.js", () => ({
  pool: { query: mocks.query },
}));

vi.mock(
  "../services/asaas/asaasCheckoutPaymentDiscoveryService.js",
  () => ({
    listAsaasCheckoutPaymentIds: mocks.list,
  }),
);

vi.mock(
  "../services/asaas/asaasCheckoutReconciliationService.js",
  () => ({
    reconcileAsaasPaymentById: mocks.reconcile,
  }),
);

vi.mock(
  "../services/asaas/asaasRecurringPaymentService.js",
  () => ({
    syncAsaasRecurringPayment: mocks.sync,
  }),
);

vi.mock(
  "../services/asaas/asaasPaymentAccessReviewService.js",
  () => ({
    reviewAsaasAccessAfterPayment: mocks.review,
  }),
);

import {
  recoverPaidAsaasCheckouts,
} from "../services/asaas/asaasPaidCheckoutRecoveryService.js";

const candidate = {
  id: "checkout-local-teste",
  asaas_checkout_id: "checkout_asaas_teste",
};

describe("Recuperacao de checkout pago Asaas", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("ASAAS_ENV", "sandbox");

    mocks.query.mockResolvedValue({
      rows: [candidate],
    });

    mocks.list.mockResolvedValue(["pay_teste_1"]);
    mocks.reconcile.mockResolvedValue({
      linked: true,
    });
    mocks.sync.mockResolvedValue({
      processed: true,
      status: "PAID",
      paymentId: "pagamento-local-1",
    });
    mocks.review.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("nao faz consultas externas sem candidatos", async () => {
    mocks.query.mockResolvedValueOnce({ rows: [] });

    const result = await recoverPaidAsaasCheckouts();

    expect(result.examined).toBe(0);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("mantem pendente quando nao encontra cobranca", async () => {
    mocks.list.mockResolvedValueOnce([]);

    const result = await recoverPaidAsaasCheckouts();

    expect(result.deferred).toBe(1);
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });

  it("recusa escolher entre duas cobrancas", async () => {
    mocks.list.mockResolvedValueOnce([
      "pay_teste_1",
      "pay_teste_2",
    ]);

    const result = await recoverPaidAsaasCheckouts();

    expect(result.deferred).toBe(1);
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });

  it("mantem pendente quando a conciliacao falha", async () => {
    mocks.reconcile.mockResolvedValueOnce({
      linked: false,
      reason: "Checkout nao elegivel",
    });

    const result = await recoverPaidAsaasCheckouts();

    expect(result.deferred).toBe(1);
    expect(mocks.sync).not.toHaveBeenCalled();
  });

  it("recupera cobranca valida e reavalia acesso pago", async () => {
    const result = await recoverPaidAsaasCheckouts();

    expect(result.recovered).toBe(1);
    expect(mocks.list).toHaveBeenCalledWith(
      candidate.asaas_checkout_id,
    );
    expect(mocks.reconcile).toHaveBeenCalledWith(
      "pay_teste_1",
    );
    expect(mocks.sync).toHaveBeenCalledWith(
      "pay_teste_1",
    );
    expect(mocks.review).toHaveBeenCalledWith(
      "pagamento-local-1",
    );
  });

  it("nao reavalia acesso se a sincronizacao falha", async () => {
    mocks.sync.mockResolvedValueOnce({
      processed: false,
    });

    const result = await recoverPaidAsaasCheckouts();

    expect(result.deferred).toBe(1);
    expect(mocks.review).not.toHaveBeenCalled();
  });

  it("registra erro sem interromper a recuperacao", async () => {
    mocks.list.mockRejectedValueOnce(
      new Error("Asaas indisponivel"),
    );

    const result = await recoverPaidAsaasCheckouts();

    expect(result.errors).toBe(1);
    expect(result.recovered).toBe(0);
  });

  it("recupera checkout em Production com URL correta", async () => {
    vi.stubEnv("ASAAS_ENV", "production");
    vi.stubEnv("ASAAS_BASE_URL", "https://api.asaas.com/v3");

    const result = await recoverPaidAsaasCheckouts();

    expect(result.recovered).toBe(1);
    expect(result.errors).toBe(0);
    expect(mocks.reconcile).toHaveBeenCalled();
    expect(mocks.sync).toHaveBeenCalled();
  });

  it("recusa Production apontando para Sandbox", async () => {
    vi.stubEnv("ASAAS_ENV", "production");
    vi.stubEnv("ASAAS_BASE_URL", "https://api-sandbox.asaas.com/v3");

    await expect(
      recoverPaidAsaasCheckouts(),
    ).rejects.toThrow(/ASAAS_BASE_URL incompat.vel/);

    expect(mocks.query).not.toHaveBeenCalled();
  });
});