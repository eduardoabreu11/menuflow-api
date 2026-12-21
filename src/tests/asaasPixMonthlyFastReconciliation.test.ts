import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({
  owner: vi.fn(), query: vi.fn(), reconcile: vi.fn(),
}));
vi.mock("../database/database.js", () => ({ pool: { query: m.query } }));
vi.mock("../services/asaas/asaasPixProductionPilotPolicy.js", () => ({ productionPixPilotOwner: m.owner }));
vi.mock("../services/asaas/asaasPaymentMethodLegacyIsolation.js", () => ({ legacyPaymentAllowed: () => "TRUE" }));
vi.mock("../services/asaas/asaasPixMonthlyPaymentPollingService.js", () => ({ reconcileAsaasPixMonthlyPaymentByPolling: m.reconcile }));
import { scheduleAsaasPixMonthlyFastReconciliation as schedule } from "../services/asaas/asaasPixMonthlyFastReconciliationService.js";
const owner = "873529b5-849c-4ad0-80a1-633498934250";
const local = "03e52c12-8947-4728-af41-9934013c3494";
const receipt = { eventId: "evt_test", eventName: "PAYMENT_RECEIVED", paymentId: "pay_test", subscriptionId: null };
describe("PIX fast — durable inbox, immediate background reconciliation", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    m.owner.mockReturnValue(owner);
    m.query.mockResolvedValue({ rows: [{ id: local }] });
    m.reconcile.mockResolvedValue({ decision: "ACTIVE" });
  });
  afterEach(async () => { await vi.runAllTimersAsync(); vi.useRealTimers(); });
  it("returns before querying and invokes the full PIX flow once", async () => {
    schedule(receipt);
    schedule(receipt);
    expect(m.query).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(m.query).toHaveBeenCalledTimes(1);
    expect(m.query.mock.calls[0]![1]).toEqual([receipt.eventId, receipt.eventName, receipt.paymentId, owner]);
    expect(m.reconcile).toHaveBeenCalledExactlyOnceWith(owner, local);
  });
  it("does not process card subscriptions, creation or disabled pilot", async () => {
    schedule({ ...receipt, subscriptionId: "sub_test" });
    schedule({ ...receipt, eventName: "PAYMENT_CREATED" });
    m.owner.mockReturnValue(null);
    schedule(receipt);
    await vi.runAllTimersAsync();
    expect(m.query).not.toHaveBeenCalled();
    expect(m.reconcile).not.toHaveBeenCalled();
  });
  it.each([ { rows: [] }, { rows: [{ id: local }, { id: "other" }] } ])("refuses absent or ambiguous binding", async ({ rows }) => {
    m.query.mockResolvedValue({ rows });
    schedule(receipt);
    await vi.runAllTimersAsync();
    expect(m.reconcile).not.toHaveBeenCalled();
  });
  it("rechecks pilot after scheduling", async () => {
    schedule(receipt);
    m.owner.mockReturnValue(null);
    await vi.runAllTimersAsync();
    expect(m.query).not.toHaveBeenCalled();
  });
  it("releases the in-process guard on failure for later events", async () => {
    m.reconcile.mockRejectedValueOnce(new Error("mock failure"));
    schedule(receipt);
    await vi.runAllTimersAsync();
    schedule({ ...receipt, eventName: "PAYMENT_CONFIRMED" });
    await vi.runAllTimersAsync();
    expect(m.reconcile).toHaveBeenCalledTimes(2);
  });
});
