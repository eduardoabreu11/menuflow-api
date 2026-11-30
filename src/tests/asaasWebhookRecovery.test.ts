import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Isolado: nenhuma conexao real com banco ou com o Asaas.
const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  reconcile: vi.fn(),
  syncRecurring: vi.fn(),
  syncManual: vi.fn(),
  reviewAccess: vi.fn(),
}));

vi.mock("../database/database.js", () => ({
  pool: { query: mocks.query },
}));

vi.mock("../services/asaas/asaasCheckoutReconciliationService.js", () => ({
  reconcileAsaasPaymentById: mocks.reconcile,
}));

vi.mock("../services/asaas/asaasRecurringPaymentService.js", () => ({
  syncAsaasRecurringPayment: mocks.syncRecurring,
}));

vi.mock("../services/asaas/asaasManualChargeSyncService.js", () => ({
  syncAdminAsaasManualChargeById: mocks.syncManual,
}));

vi.mock("../services/asaas/asaasPaymentAccessReviewService.js", () => ({
  reviewAsaasAccessAfterPayment: mocks.reviewAccess,
}));

import { recoverPendingAsaasWebhooks } from "../services/asaas/asaasWebhookRecoveryService.js";

type PendingEvent = {
  event_id: string;
  event_name: string;
  payment_id: string;
  asaas_subscription_id: string | null;
  checkout_id: string | null;
  external_reference: string | null;
};

const pending: PendingEvent = {
  event_id: "evt_unit_recuperacao_1",
  event_name: "PAYMENT_CONFIRMED",
  payment_id: "pay_unit_recuperacao_1",
  asaas_subscription_id: "sub_unit_recuperacao_1",
  checkout_id: "checkout_unit_recuperacao_1",
  external_reference: null,
};

function simulateQueries(options: {
  pendingEvents?: PendingEvent[];
  localLink?: boolean;
  subscriptionAlreadyLinked?: boolean;
} = {}) {
  const {
    pendingEvents = [pending],
    localLink = true,
    subscriptionAlreadyLinked = false,
  } = options;

  mocks.query.mockImplementation(async (sql: string) => {
    const statement = String(sql);

    if (statement.includes("FROM asaas_webhook_events e")) {
      // Verifica que o worker consulta apenas eventos ainda pendentes
      // e exige algum vinculo local, sem confiar cegamente no payload.
      expect(statement).toContain("e.processed_at IS NULL");
      expect(statement).toContain("c.status = 'PAID'");
      expect(statement).toContain("EXISTS");
      return { rows: pendingEvents, rowCount: pendingEvents.length };
    }

    if (statement.includes("FROM admin_manual_charges")) {
      return { rows: [], rowCount: 0 };
    }

    if (statement.includes("AS linked")) {
      return { rows: [{ linked: localLink }], rowCount: 1 };
    }

    if (
      statement.includes("SELECT 1") &&
      statement.includes("FROM subscriptions")
    ) {
      return { rows: subscriptionAlreadyLinked ? [{}] : [], rowCount: subscriptionAlreadyLinked ? 1 : 0 };
    }

    throw new Error(`Consulta SQL nao esperada no teste: ${statement.slice(0, 150)}`);
  });
}

describe("Recuperacao financeira Asaas - orquestracao", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("ASAAS_ENV", "sandbox");
    mocks.reconcile.mockResolvedValue({ linked: true });
    mocks.syncRecurring.mockResolvedValue({
      handled: true,
      processed: true,
      duplicate: false,
      status: "PAID",
      paymentId: "payment_local_unitario",
    });
    mocks.reviewAccess.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("nao concilia quando nao existe PAYMENT_ registrado (lacuna atual)", async () => {
    simulateQueries({ pendingEvents: [] });

    const result = await recoverPendingAsaasWebhooks();

    expect(result).toEqual({ examined: 0, processed: 0, deferred: 0, errors: 0 });
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.syncRecurring).not.toHaveBeenCalled();
    // Este teste documenta uma LIMITACAO, nao aprova o fluxo completo:
    // CHECKOUT_PAID sem PAYMENT_ persistido nao ativa assinatura por este worker.
  });

  it("concilia pagamento pendente apos CHECKOUT_PAID e reavalia acesso pago", async () => {
    simulateQueries({ subscriptionAlreadyLinked: false });

    const result = await recoverPendingAsaasWebhooks();

    expect(mocks.reconcile).toHaveBeenCalledOnce();
    expect(mocks.reconcile).toHaveBeenCalledWith(pending.payment_id);
    expect(mocks.syncRecurring).toHaveBeenCalledWith(pending.payment_id, pending.event_id);
    expect(mocks.reviewAccess).toHaveBeenCalledWith("payment_local_unitario");
    expect(result).toEqual({ examined: 1, processed: 1, deferred: 0, errors: 0 });
  });

  it("nao reconcilia novamente assinatura ja associada ao Asaas", async () => {
    simulateQueries({ subscriptionAlreadyLinked: true });
    mocks.syncRecurring.mockResolvedValue({
      handled: true,
      processed: true,
      duplicate: false,
      status: "OVERDUE",
      paymentId: "payment_local_unitario",
    });

    const result = await recoverPendingAsaasWebhooks();

    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.syncRecurring).toHaveBeenCalledOnce();
    expect(mocks.reviewAccess).not.toHaveBeenCalled();
    expect(result.processed).toBe(1);
  });

  it("mantem evento pendente se o vinculo desaparecer antes da conciliacao", async () => {
    simulateQueries({ localLink: false });

    const result = await recoverPendingAsaasWebhooks();

    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.syncRecurring).not.toHaveBeenCalled();
    expect(result).toEqual({ examined: 1, processed: 0, deferred: 1, errors: 0 });
  });

  it("registra erro de conciliacao e nao sincroniza cobranca", async () => {
    simulateQueries();
    mocks.reconcile.mockRejectedValueOnce(new Error("API Asaas indisponivel"));

    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const result = await recoverPendingAsaasWebhooks();
      expect(result).toEqual({ examined: 1, processed: 0, deferred: 0, errors: 1 });
      expect(mocks.syncRecurring).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});
