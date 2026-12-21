import { pool } from "../../database/database.js";
import { productionPixPilotOwner } from "./asaasPixProductionPilotPolicy.js";
import { legacyPaymentAllowed } from "./asaasPaymentMethodLegacyIsolation.js";
import { reconcileAsaasPixMonthlyPaymentByPolling } from "./asaasPixMonthlyPaymentPollingService.js";

type Receipt = { eventId: string; eventName: string; paymentId: string; subscriptionId: string | null };

// Only one background operation per process. All skipped/failed work stays
// recoverable through the existing durable inbox and PIX runtime.
let busy = false;
export function scheduleAsaasPixMonthlyFastReconciliation(receipt: Receipt): void {
  const owner = productionPixPilotOwner();
  if (!owner || busy || receipt.subscriptionId ||
      !["PAYMENT_CONFIRMED", "PAYMENT_RECEIVED"].includes(receipt.eventName) ||
      !receipt.eventId || receipt.eventId.length > 200 ||
      !/^pay_[A-Za-z0-9_]+$/.test(receipt.paymentId)) return;
  busy = true;
  const { eventId, eventName, paymentId } = receipt;
  setImmediate(async () => {
    try {
      if (productionPixPilotOwner() !== owner) return;
      const found = await pool.query<{ id: string }>(`
        SELECT p.id FROM asaas_webhook_events e
        JOIN payments p ON p.gateway_payment_id = e.payload->'payment'->>'id'
        JOIN subscriptions s ON s.id = p.subscription_id AND s.owner_user_id = p.owner_user_id
        WHERE e.event_id=$1 AND e.event_name=$2
          AND e.payload->'payment'->>'id'=$3
          AND p.owner_user_id=$4::uuid AND p.gateway_provider='ASAAS'
          AND p.gateway_response->>'origin'='SERVIU_PIX_MONTHLY_V1'
          AND p.gateway_response->>'stage'='LINKED'
          AND s.asaas_subscription_id IS NULL
          AND COALESCE(e.payload->'payment'->>'subscription','')=''
          AND COALESCE(e.payload->'payment'->>'checkoutSession','')=''
          AND (${legacyPaymentAllowed("e")})
        LIMIT 2
      `, [eventId, eventName, paymentId, owner]);
      if (found.rows.length !== 1 || productionPixPilotOwner() !== owner) return;
      // Reuse the exact local binding, remote GET, transaction/owner locks,
      // renewal marker and financial-only access guard. Never create a charge.
      const result = await reconcileAsaasPixMonthlyPaymentByPolling(owner, found.rows[0]!.id);
      console.log("[PIX FAST]", { decision: result.decision, paymentId });
      // Do NOT mark the webhook here: normal inbox recovery owns that step.
    } catch {
      console.warn("[PIX FAST] Falha inconclusiva; recovery preservado.");
    } finally {
      busy = false;
    }
  });
}
