import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const mocks = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  config: {
    apiKey: "chave_simulada",
    baseUrl: "https://api-sandbox.asaas.com/v3",
    environment: "sandbox",
    webhookToken: "",
  },
}));

vi.mock("../config/asaas.js", () => ({
  asaasConfig: mocks.config,
  ensureAsaasConfigured: () => mocks.config,
}));

import {
  asaasRequest,
  AsaasRejectedRequestError,
} from "../services/asaas/asaasClient.js";

describe("Cliente HTTP Asaas - timeout e seguranca", () => {
  beforeEach(() => {
    mocks.fetchMock.mockReset();
    vi.stubGlobal("fetch", mocks.fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("configura timeout de 15 segundos", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");

    mocks.fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: "pay_teste" }), {
        status: 200,
      }),
    );

    const resultado = await asaasRequest<{ id: string }>(
      "/payments/pay_teste",
    );

    expect(resultado.id).toBe("pay_teste");
    expect(timeoutSpy).toHaveBeenCalledWith(15000);
    expect(mocks.fetchMock).toHaveBeenCalledTimes(1);

    const options = mocks.fetchMock.mock.calls[0][1];
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it("trata timeout como falha de conexao", async () => {
    mocks.fetchMock.mockRejectedValueOnce(
      new DOMException("Tempo esgotado", "TimeoutError"),
    );

    await expect(
      asaasRequest("/payments/pay_teste"),
    ).rejects.toThrow("Não foi possível conectar ao Asaas");

    expect(mocks.fetchMock).toHaveBeenCalledTimes(1);
  });

  it("nao repete criacao de checkout apos timeout", async () => {
    mocks.fetchMock.mockRejectedValueOnce(
      new DOMException("Tempo esgotado", "TimeoutError"),
    );

    await expect(
      asaasRequest("/checkouts", {
        method: "POST",
        body: { teste: true },
      }),
    ).rejects.toThrow("Não foi possível conectar ao Asaas");

    expect(mocks.fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 408, 429])(
    "nao trata HTTP %i como rejeicao definitiva",
    async (status) => {
      mocks.fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            errors: [{ description: "Falha de comunicacao" }],
          }),
          { status },
        ),
      );

      let receivedError: unknown;

      try {
        await asaasRequest("/checkouts", {
          method: "POST",
          body: { teste: true },
        });
      } catch (error) {
        receivedError = error;
      }

      expect(receivedError).toBeDefined();
      expect(receivedError).not.toBeInstanceOf(
        AsaasRejectedRequestError,
      );
      expect(receivedError).toHaveProperty("statusCode", 502);
      expect(mocks.fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([400, 422])(
    "classifica HTTP %i como rejeicao explicita",
    async (status) => {
      mocks.fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            errors: [{ description: "Solicitacao invalida" }],
          }),
          { status },
        ),
      );

      await expect(
        asaasRequest("/checkouts", {
          method: "POST",
          body: { teste: true },
        }),
      ).rejects.toBeInstanceOf(AsaasRejectedRequestError);

      expect(mocks.fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("trata HTTP 503 como falha do gateway", async () => {
    mocks.fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          errors: [{ description: "Asaas indisponivel" }],
        }),
        { status: 503 },
      ),
    );

    await expect(
      asaasRequest("/payments/pay_teste"),
    ).rejects.toThrow("Asaas indisponivel");

    expect(mocks.fetchMock).toHaveBeenCalledTimes(1);
  });
});