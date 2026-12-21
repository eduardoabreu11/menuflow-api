import type { Request, Response } from "express";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

// Testes unitarios: nenhuma conexao com PostgreSQL ou chamada ao Asaas.
const mocks = vi.hoisted(() => ({
  recordPayment: vi.fn(),
  changeOwner: vi.fn(),
  changeReceipt: vi.fn(),
  markPaymentProcessed: vi.fn(),
  processCheckout: vi.fn(),
  recordSubscription: vi.fn(),
  reconcilePayment: vi.fn(),
  syncRecurring: vi.fn(),
  syncManualCharge: vi.fn(),
  reviewAccess: vi.fn(),
  poolQuery: vi.fn(),
}));

vi.mock("../services/asaas/asaasPaymentMethodAutomation.js",()=>({
  configuredPaymentMethodWebhookOwner:mocks.changeOwner,
  recordPaymentMethodWebhook:mocks.changeReceipt,
}));

vi.mock("../database/database.js", () => ({
  pool: { query: mocks.poolQuery },
}));

vi.mock("../config/asaas.js", () => ({
  asaasConfig: { webhookToken: "token-unitario" },
  ensureAsaasWebhookConfigured: () => undefined,
}));

vi.mock("../services/asaas/asaasPaymentWebhookInboxService.js", () => ({
  recordAsaasPaymentWebhookInboxService: mocks.recordPayment,
  markAsaasPaymentWebhookProcessed: mocks.markPaymentProcessed,
}));

vi.mock("../services/asaas/asaasCheckoutWebhookService.js", () => ({
  processAsaasCheckoutWebhookService: mocks.processCheckout,
}));

vi.mock("../services/asaas/asaasSubscriptionWebhookService.js", () => ({
  recordAsaasSubscriptionCreatedWebhookService: mocks.recordSubscription,
}));

vi.mock("../services/asaas/asaasCheckoutReconciliationService.js", () => ({
  reconcileAsaasPaymentById: mocks.reconcilePayment,
}));

vi.mock("../services/asaas/asaasRecurringPaymentService.js", () => ({
  syncAsaasRecurringPayment: mocks.syncRecurring,
}));

vi.mock("../services/asaas/asaasManualChargeSyncService.js", () => ({
  syncAdminAsaasManualChargeById: mocks.syncManualCharge,
}));

vi.mock("../services/asaas/asaasPaymentAccessReviewService.js", () => ({
  reviewAsaasAccessAfterPayment: mocks.reviewAccess,
}));

import { handleAsaasWebhook } from "../controllers/asaasWebhookController.js";

function requestForPayment(token = "token-unitario"): Request {
  return {
    header: (name: string) =>
      name === "asaas-access-token" ? token : undefined,
    body: {
      id: "evt_teste_1",
      event: "PAYMENT_OVERDUE",
      payment: {
        id: "pay_teste_1",
        subscription: "sub_teste_1",
      },
    },
  } as unknown as Request;
}

function responseMock() {
  const status = vi.fn();
  const json = vi.fn();
  const res = { status, json } as unknown as Response;
  status.mockReturnValue(res);
  json.mockReturnValue(res);
  return { res, status, json };
}

describe("Webhook financeiro Asaas - fluxo assincrono", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("ASAAS_ENV", "sandbox");
    vi.stubEnv("ASAAS_WEBHOOK_RECOVERY_ENABLED", "true");

    mocks.recordPayment.mockResolvedValue({
      eventId: "evt_teste_1",
      eventName: "PAYMENT_OVERDUE",
      paymentId: "pay_teste_1",
      subscriptionId: "sub_teste_1",
      alreadyProcessed: false,
      duplicate: false,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("encaminha recibo de troca autenticado sem executar fluxo financeiro generico",async()=>{
    mocks.changeOwner.mockReturnValue("owner-piloto");
    mocks.changeReceipt.mockResolvedValue({received:true,payment_method_change:true,pending_reconciliation:true});
    const {res,status,json}=responseMock();
    await handleAsaasWebhook(requestForPayment(),res);
    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({payment_method_change:true}));
    expect(mocks.recordPayment).not.toHaveBeenCalled();
    expect(mocks.reconcilePayment).not.toHaveBeenCalled();
    expect(mocks.syncRecurring).not.toHaveBeenCalled();
  });
  it("checkout de troca nao passa pelo handler de contratacao inicial",async()=>{
    mocks.changeOwner.mockReturnValue("owner-piloto");
    mocks.changeReceipt.mockResolvedValue({received:true,payment_method_change:true,pending_reconciliation:true});
    const req=requestForPayment();
    req.body={id:"evt_checkout",event:"CHECKOUT_PAID",checkout:{id:"checkout_piloto",externalReference:"local"}};
    const {res,status}=responseMock();
    await handleAsaasWebhook(req,res);
    expect(status).toHaveBeenCalledWith(200);expect(mocks.processCheckout).not.toHaveBeenCalled();
  });
  it("nao encaminha recibo de troca sem token valido",async()=>{
    mocks.changeOwner.mockReturnValue("owner-piloto");
    await expect(handleAsaasWebhook(requestForPayment("invalido"),responseMock().res)).rejects.toThrow();
    expect(mocks.changeReceipt).not.toHaveBeenCalled();
    expect(mocks.recordPayment).not.toHaveBeenCalled();
  });
  it("evento nao pertencente ao piloto segue o handler existente",async()=>{
    mocks.changeOwner.mockReturnValue("owner-piloto");
    mocks.changeReceipt.mockResolvedValue(null);
    const {res}=responseMock();
    await handleAsaasWebhook(requestForPayment(),res);
    expect(mocks.recordPayment).toHaveBeenCalledTimes(1);
  });

  it("responde 200 depois do registro sem chamar conciliacao ou API Asaas", async () => {
    const req = requestForPayment();
    const { res, status, json } = responseMock();

    await handleAsaasWebhook(req, res);

    expect(mocks.recordPayment).toHaveBeenCalledOnce();
    expect(mocks.recordPayment).toHaveBeenCalledWith(req.body, "token-unitario");
    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        received: true,
        event: "PAYMENT_OVERDUE",
        processed: false,
        pending_reconciliation: true,
      }),
    );
    expect(mocks.poolQuery).not.toHaveBeenCalled();
    expect(mocks.reconcilePayment).not.toHaveBeenCalled();
    expect(mocks.syncRecurring).not.toHaveBeenCalled();
    expect(mocks.syncManualCharge).not.toHaveBeenCalled();
  });

  it("responde ao evento ja processado sem processar novamente", async () => {
    mocks.recordPayment.mockResolvedValueOnce({
      eventId: "evt_teste_1",
      eventName: "PAYMENT_OVERDUE",
      paymentId: "pay_teste_1",
      subscriptionId: "sub_teste_1",
      alreadyProcessed: true,
      duplicate: true,
    });
    const { res, status, json } = responseMock();

    await handleAsaasWebhook(requestForPayment(), res);

    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ received: true, duplicate: true }),
    );
    expect(mocks.reconcilePayment).not.toHaveBeenCalled();
    expect(mocks.syncRecurring).not.toHaveBeenCalled();
  });

  it("confirma resposta rapida de PAYMENT externo em production", async () => {
    vi.stubEnv("ASAAS_ENV", "production");
    vi.stubEnv("ASAAS_BASE_URL", "https://api.asaas.com/v3");
    mocks.recordPayment.mockResolvedValueOnce({
      eventId: "evt_externo_teste",
      eventName: "PAYMENT_CREATED",
      paymentId: "pay_externo_teste",
      subscriptionId: null,
      alreadyProcessed: false,
      duplicate: false,
    });

    const req = requestForPayment();
    req.body.id = "evt_externo_teste";
    req.body.event = "PAYMENT_CREATED";
    req.body.payment = { id: "pay_externo_teste", checkoutSession: null };
    const { res, status, json } = responseMock();

    await handleAsaasWebhook(req, res);

    expect(mocks.recordPayment).toHaveBeenCalledOnce();
    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({
      received: true,
      processed: false,
      pending_reconciliation: true,
    }));
    expect(mocks.reconcilePayment).not.toHaveBeenCalled();
    expect(mocks.syncRecurring).not.toHaveBeenCalled();
    expect(mocks.syncManualCharge).not.toHaveBeenCalled();
  });
  it("mantem a conciliacao tradicional quando a flag esta desativada", async () => {
    vi.stubEnv("ASAAS_WEBHOOK_RECOVERY_ENABLED", "false");
    mocks.reconcilePayment.mockResolvedValue({ linked: true });
    mocks.syncRecurring.mockResolvedValue({
      handled: true,
      processed: true,
      status: "OVERDUE",
      paymentId: "pagamento-local-teste",
    });
    const { res, status } = responseMock();

    await handleAsaasWebhook(requestForPayment(), res);

    expect(mocks.reconcilePayment).toHaveBeenCalledWith("pay_teste_1");
    expect(mocks.syncRecurring).toHaveBeenCalledWith(
      "pay_teste_1",
      "evt_teste_1",
    );
    expect(status).toHaveBeenCalledWith(200);
  });

  it("recusa um token de webhook incorreto antes de registrar evento", async () => {
    const { res } = responseMock();

    await expect(
      handleAsaasWebhook(requestForPayment("errado"), res),
    ).rejects.toThrow();
    expect(mocks.recordPayment).not.toHaveBeenCalled();
  });
});
