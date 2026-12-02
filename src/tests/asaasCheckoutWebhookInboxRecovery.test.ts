import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  process: vi.fn(),
}));

vi.mock("../database/database.js", () => ({
  pool: { query: mocks.query },
}));

vi.mock("../config/asaas.js", () => ({
  asaasConfig: { webhookToken: "token_teste" },
  ensureAsaasWebhookConfigured: vi.fn(),
}));

vi.mock("../services/asaas/asaasCheckoutWebhookService.js", () => ({
  processAsaasCheckoutWebhookService: mocks.process,
}));

import {
  recoverPendingAsaasCheckoutWebhooks,
} from "../services/asaas/asaasCheckoutWebhookInboxRecoveryService.js";

const sessionId = "61de2549-414b-48e3-9081-b8816ae2c3af";

function pending(eventId: string) {
  return {
    event_id: eventId,
    event_name: "CHECKOUT_CREATED",
    payload: {
      id: eventId,
      event: "CHECKOUT_CREATED",
      checkout: { id: "chk_teste_001", externalReference: sessionId },
    },
  };
}

describe("Recuperacao da inbox CHECKOUT_", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("ASAAS_ENV", "sandbox");
    vi.stubEnv("ASAAS_WEBHOOK_RECOVERY_ENABLED", "true");
    mocks.query.mockResolvedValue({ rows: [pending("evt_01")] });
    mocks.process.mockResolvedValue({ session_id: sessionId });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("reprocessa evento antigo usando o fluxo autenticado, sem POST externo", async () => {
    const result = await recoverPendingAsaasCheckoutWebhooks();
    expect(result).toEqual({ examined: 1, processed: 1, deferred: 0, errors: 0 });
    expect(mocks.process).toHaveBeenCalledWith(
      pending("evt_01").payload,
      "token_teste",
    );
    const sql = String(mocks.query.mock.calls[0]?.[0]);
    expect(sql).toContain("e.processed_at IS NULL");
    expect(sql).toContain("'CHECKOUT_CREATED', 'CHECKOUT_PAID'");
    expect(sql).toContain("c.status = 'CREATING'");
    expect(sql).toContain("c.asaas_checkout_id IS NULL");
    expect(sql).toContain("LIMIT 20");
  });

  it("nao tenta quando nao ha eventos conhecidos", async () => {
    mocks.query.mockResolvedValueOnce({ rows: [] });
    const result = await recoverPendingAsaasCheckoutWebhooks();
    expect(result.examined).toBe(0);
    expect(mocks.process).not.toHaveBeenCalled();
  });

  it("nao processa payload divergente da linha armazenada", async () => {
    mocks.query.mockResolvedValueOnce({
      rows: [{ ...pending("evt_01"), event_id: "evt_diferente" }],
    });
    const result = await recoverPendingAsaasCheckoutWebhooks();
    expect(result.deferred).toBe(1);
    expect(mocks.process).not.toHaveBeenCalled();
  });

  it("mantem evento pendente quando o vinculo ainda nao foi resolvido", async () => {
    mocks.process.mockResolvedValueOnce({ session_id: null });
    const result = await recoverPendingAsaasCheckoutWebhooks();
    expect(result.deferred).toBe(1);
    expect(result.processed).toBe(0);
  });

  it("isola falha de evento e continua os seguintes", async () => {
    mocks.query.mockResolvedValueOnce({ rows: [pending("evt_01"), pending("evt_02")] });
    mocks.process.mockRejectedValueOnce(new Error("falha simulada"));
    const result = await recoverPendingAsaasCheckoutWebhooks();
    expect(result.errors).toBe(1);
    expect(result.processed).toBe(1);
    expect(mocks.process).toHaveBeenCalledTimes(2);
  });

  it("nao executa quando a flag esta desativada", async () => {
    vi.stubEnv("ASAAS_WEBHOOK_RECOVERY_ENABLED", "false");
    await expect(recoverPendingAsaasCheckoutWebhooks()).rejects.toThrow();
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("recupera webhook em Production com URL correta", async () => {
    vi.stubEnv("ASAAS_ENV", "production");
    vi.stubEnv("ASAAS_BASE_URL", "https://api.asaas.com/v3");

    const result = await recoverPendingAsaasCheckoutWebhooks();

    expect(result.examined).toBe(1);
    expect(result.processed).toBe(1);
    expect(result.errors).toBe(0);
    expect(mocks.query).toHaveBeenCalled();
  });

  it("recusa Production com URL de Sandbox", async () => {
    vi.stubEnv("ASAAS_ENV", "production");
    vi.stubEnv("ASAAS_BASE_URL", "https://api-sandbox.asaas.com/v3");

    await expect(
      recoverPendingAsaasCheckoutWebhooks(),
    ).rejects.toThrow();

    expect(mocks.query).not.toHaveBeenCalled();
  });
});
