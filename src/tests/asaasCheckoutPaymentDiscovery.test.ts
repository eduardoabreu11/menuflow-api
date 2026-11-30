import {
  beforeEach,
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const { requestMock } = vi.hoisted(() => ({
  requestMock: vi.fn(),
}));

vi.mock("../services/asaas/asaasClient.js", () => ({
  asaasRequest: requestMock,
}));

import {
  listAsaasCheckoutPaymentIds,
} from "../services/asaas/asaasCheckoutPaymentDiscoveryService.js";

const checkoutId = "checkout_teste_12345678";

describe("Descoberta de pagamentos Asaas", () => {
  beforeEach(() => {
    vi.stubEnv("ASAAS_ENV", "sandbox");
    requestMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("lista cobrancas do checkout", async () => {
    requestMock.mockResolvedValueOnce({
      data: [
        { id: "pay_teste_1", checkoutSession: checkoutId },
        { id: "pay_teste_2", checkoutSession: checkoutId },
      ],
      hasMore: false,
    });

    const ids = await listAsaasCheckoutPaymentIds(checkoutId);

    expect(ids).toEqual(["pay_teste_1", "pay_teste_2"]);
    expect(requestMock).toHaveBeenCalledWith(
      `/payments?checkoutSession=${checkoutId}&limit=100&offset=0`,
      { method: "GET" },
    );
  });

  it("percorre paginas e remove IDs duplicados", async () => {
    requestMock
      .mockResolvedValueOnce({
        data: [{ id: "pay_teste_1" }],
        hasMore: true,
      })
      .mockResolvedValueOnce({
        data: [
          { id: "pay_teste_1" },
          { id: "pay_teste_2" },
        ],
        hasMore: false,
      });

    const ids = await listAsaasCheckoutPaymentIds(checkoutId);

    expect(ids).toEqual(["pay_teste_1", "pay_teste_2"]);
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(requestMock.mock.calls[1][0]).toContain("offset=100");
  });

  it("recusa cobranca de outro checkout", async () => {
    requestMock.mockResolvedValueOnce({
      data: [
        {
          id: "pay_teste_1",
          checkoutSession: "checkout_outro_12345678",
        },
      ],
      hasMore: false,
    });

    await expect(
      listAsaasCheckoutPaymentIds(checkoutId),
    ).rejects.toThrow("Checkout divergente");
  });

  it("recusa resposta malformada", async () => {
    requestMock.mockResolvedValueOnce({
      data: null,
      hasMore: false,
    });

    await expect(
      listAsaasCheckoutPaymentIds(checkoutId),
    ).rejects.toThrow("Resposta de listagem Asaas invalida");
  });

  it("nao executa em producao", async () => {
    vi.stubEnv("ASAAS_ENV", "production");

    await expect(
      listAsaasCheckoutPaymentIds(checkoutId),
    ).rejects.toThrow("apenas no Sandbox");

    expect(requestMock).not.toHaveBeenCalled();
  });
});