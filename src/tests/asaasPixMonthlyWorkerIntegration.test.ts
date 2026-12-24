import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  pixSync: vi.fn(),
  recurringSync: vi.fn(),
  reconcile: vi.fn(),
  manualSync: vi.fn(),
  review: vi.fn(),
}));

vi.mock("../database/database.js", () => ({ pool: { query: mocks.query } }));
vi.mock("../services/asaas/asaasAccessEnvironment.js", () => ({
  getAsaasAccessBaseUrl: vi.fn(() => "https://sandbox.asaas.com/api/v3"),
}));
vi.mock("../services/asaas/asaasPixMonthlyWebhookSyncService.js", () => ({
  syncAsaasPixMonthlyWebhook: mocks.pixSync,
}));
vi.mock("../services/asaas/asaasCheckoutReconciliationService.js", () => ({
  reconcileAsaasPaymentById: mocks.reconcile,
}));
vi.mock("../services/asaas/asaasRecurringPaymentService.js", () => ({
  syncAsaasRecurringPayment: mocks.recurringSync,
}));
vi.mock("../services/asaas/asaasManualChargeSyncService.js", () => ({
  syncAdminAsaasManualChargeById: mocks.manualSync,
}));
vi.mock("../services/asaas/asaasPaymentAccessReviewService.js", () => ({
  reviewAsaasAccessAfterPayment: mocks.review,
}));

import { recoverPendingAsaasWebhooks } from "../services/asaas/asaasWebhookRecoveryService.js";

const EVENT = {
  event_id: "evt_pix_worker_test",
  event_name: "PAYMENT_CONFIRMED",
  payment_id: "pay_pix_worker_test",
  asaas_subscription_id: null,
  checkout_id: null,
  external_reference: "11111111-1111-4111-8111-111111111111",
};
const oldEnv = process.env.ASAAS_ENV;
const oldFlag = process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED;

function setupPixCandidate() {
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql.includes("FROM asaas_webhook_events e")) {
      // Confere que o filtro de selecao contem o novo PIX.
      expect(sql).toContain("SERVIU_PIX_MONTHLY_V1");
      expect(sql).toContain("OR EXISTS");
      return { rowCount: 1, rows: [EVENT] };
    }
    if (sql.includes("FROM admin_manual_charges")) return { rowCount: 0, rows: [] };
    if (sql.includes("FROM payments p") && sql.includes("SERVIU_PIX_MONTHLY_V1")) {
      return { rowCount: 1, rows: [{ id: EVENT.external_reference }] };
    }
    throw new Error(`SQL inesperado no teste PIX: ${sql.slice(0, 150)}`);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ASAAS_ENV = "sandbox";
  process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED = "true";
  setupPixCandidate();
});

afterEach(() => {
  if (oldEnv === undefined) delete process.env.ASAAS_ENV;
  else process.env.ASAAS_ENV = oldEnv;
  if (oldFlag === undefined) delete process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED;
  else process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED = oldFlag;
});

describe("Recuperacao Asaas - integracao PIX mensal no worker", () => {
  it("seleciona PIX e chama sincronizacao sem acessar o fluxo recorrente", async () => {
    mocks.pixSync.mockResolvedValue({ decision: "PROCESSED", paymentId: EVENT.external_reference, status: "PAID" });
    const result = await recoverPendingAsaasWebhooks();
    expect(result).toEqual({ examined: 1, processed: 1, deferred: 0, errors: 0 });
    expect(mocks.pixSync).toHaveBeenCalledExactlyOnceWith(EVENT.event_id, EVENT.payment_id);
    expect(mocks.recurringSync).not.toHaveBeenCalled();
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.review).not.toHaveBeenCalled();
    expect(mocks.manualSync).not.toHaveBeenCalled();
  });

  it("mantem evento pendente quando PIX exige revisao", async () => {
    mocks.pixSync.mockResolvedValue({ decision: "REVIEW", reason: "Valor divergente" });
    const result = await recoverPendingAsaasWebhooks();
    expect(result).toEqual({ examined: 1, processed: 0, deferred: 1, errors: 0 });
    expect(mocks.recurringSync).not.toHaveBeenCalled();
    expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes("UPDATE asaas_webhook_events"))).toBe(false);
  });

  it("nao invoca sincronizador PIX em Production", async () => {
    process.env.ASAAS_ENV = "production";
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM asaas_webhook_events e")) return { rowCount: 0, rows: [] };
      throw new Error("Worker tentou processar um evento inesperado em Production");
    });
    const result = await recoverPendingAsaasWebhooks();
    expect(result).toEqual({ examined: 0, processed: 0, deferred: 0, errors: 0 });
    expect(mocks.pixSync).not.toHaveBeenCalled();
  });
  it.each([false,true])("Production opt-in preserva roteamento legado (general=%s)", async (general) => {
    const owner="3387f58e-9973-4cf4-9a2b-5847aa183a51";
    const second="d61a8a9a-9071-4502-b46a-438b9bdfa518";
    const env={ASAAS_PIX_PRODUCTION_GENERAL_ENABLED:String(general),ASAAS_PIX_PRODUCTION_ADDITIONAL_OWNER_IDS:second,ASAAS_ENV:"production",ASAAS_BASE_URL:"https://api.asaas.com/v3",DB_NAME:"serviu_ovi3",DB_HOST:"dpg-mock-a",
      FRONTEND_URL:"https://serviu.com.br",ASAAS_PIX_PRODUCTION_PILOT_OWNER_ID:owner,ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID:owner,
      ASAAS_PIX_PRODUCTION_PILOT_ENABLED:"true",ASAAS_WEBHOOK_RECOVERY_ENABLED:"true",
      ASAAS_PAYMENT_METHOD_CHANGE_ENABLED:"false",ASAAS_PAYMENT_METHOD_PANEL_ENABLED:"false",ASAAS_PAYMENT_METHOD_AUTOMATION_ENABLED:"false",
      ...Object.fromEntries(["CREATION","ONBOARDING","POLLING","RENEWAL","RECOVERY","ACCESS","GENERATION","RUNTIME"].map(k=>["ASAAS_PIX_MONTHLY_"+k+"_ENABLED","true"]))};
    try {
      for(const [k,v] of Object.entries(env))vi.stubEnv(k,v);
      mocks.pixSync.mockResolvedValue({decision:"PROCESSED",paymentId:EVENT.external_reference,status:"PAID"});
      const result=await recoverPendingAsaasWebhooks();
      expect(result.processed).toBe(1);
      expect(mocks.query.mock.calls[0]?.[1]).toEqual([true,general?null:[owner,second]]);
      const candidate=mocks.query.mock.calls.find(([sql])=>String(sql).includes("p.owner_user_id=ANY($3::uuid[])"));
      expect(candidate?.[0]).toContain("p.gateway_response->>'stage'='LINKED'");
      expect(candidate?.[1]).toEqual([EVENT.payment_id,EVENT.external_reference,general?null:[owner,second]]);
      expect(mocks.recurringSync).not.toHaveBeenCalled();
      expect(mocks.reconcile).not.toHaveBeenCalled();
    }finally{vi.unstubAllEnvs();}
  });
});
