import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("../database/database.js", () => ({
  pool: {
    connect: vi.fn(),
  },
}));

import { pool } from "../database/database.js";

import {
  reconcileAsaasPaymentById,
} from "../services/asaas/asaasCheckoutReconciliationService.js";

describe("Seguranca da ativacao inicial Asaas", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    vi.stubEnv("ASAAS_ENV", "sandbox");
    vi.stubEnv("ASAAS_API_KEY", "chave_simulada");
    vi.stubEnv(
      "ASAAS_BASE_URL",
      "https://api-sandbox.asaas.com/v3",
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each(["PENDING", "OVERDUE"])(
    "nao concilia cobranca com status %s",
    async (status) => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          id: "pay_teste_status",
          checkoutSession: "checkout_teste_123",
          subscription: "sub_teste_123",
          customer: "cus_teste_123",
          status,
          value: 49.9,
        }),
      });

      vi.stubGlobal("fetch", fetchMock);

      const resultado = await reconcileAsaasPaymentById(
        "pay_teste_status",
      );

      expect(resultado.linked).toBe(false);
      expect(resultado.reason).toBe(
        "Status de cobrança não elegível",
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(pool.connect).not.toHaveBeenCalled();
    },
  );
});