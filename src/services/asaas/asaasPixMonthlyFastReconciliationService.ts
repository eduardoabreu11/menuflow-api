import { pool } from "../../database/database.js";
import { productionPixPilotOwners } from "./asaasPixProductionPilotPolicy.js";
import { legacyPaymentAllowed } from "./asaasPaymentMethodLegacyIsolation.js";
import { reconcileAsaasPixMonthlyPaymentByPolling } from "./asaasPixMonthlyPaymentPollingService.js";

type Receipt = { eventId: string; eventName: string; paymentId: string; subscriptionId: string | null };

// Total in-flight slots are bounded by the number of configured owners (maximum four). All skipped/failed work stays
// recoverable through the existing durable inbox and PIX runtime.
const busy = new Set<string>();
export function scheduleAsaasPixMonthlyFastReconciliation(receipt: Receipt): void {
  const owners = productionPixPilotOwners();
  if (!owners.length || busy.size >= owners.length || busy.has(receipt.paymentId) || receipt.subscriptionId ||
      !["PAYMENT_CONFIRMED", "PAYMENT_RECEIVED"].includes(receipt.eventName) ||
      !receipt.eventId || receipt.eventId.length > 200 ||
      !/^pay_[A-Za-z0-9_]+$/.test(receipt.paymentId)) return;
  busy.add(receipt.paymentId);
  const { eventId, eventName, paymentId } = receipt;
  setImmediate(async () => {
    try {
      if (!owners.every(id=>productionPixPilotOwners().includes(id))) return;
      const found = await pool.query<{ id: string; owner_user_id:string }>(`
        SELECT p.id,p.owner_user_id FROM asaas_webhook_events e
        JOIN payments p ON p.gateway_payment_id = e.payload->'payment'->>'id'
        JOIN subscriptions s ON s.id = p.subscription_id AND s.owner_user_id = p.owner_user_id
        WHERE e.event_id=$1 AND e.event_name=$2
          AND e.payload->'payment'->>'id'=$3
          AND p.owner_user_id=ANY($4::uuid[]) AND p.gateway_provider='ASAAS'
          AND p.gateway_response->>'origin'='SERVIU_PIX_MONTHLY_V1'
          AND p.gateway_response->>'stage'='LINKED'
          AND s.asaas_subscription_id IS NULL
          AND COALESCE(e.payload->'payment'->>'subscription','')=''
          AND COALESCE(e.payload->'payment'->>'checkoutSession','')=''
          AND (${legacyPaymentAllowed("e")})
        LIMIT 2
      `, [eventId, eventName, paymentId, owners]);
      const owner=found.rows[0]?.owner_user_id;
      if (found.rows.length !== 1 || !owner || !owners.includes(owner) || !productionPixPilotOwners().includes(owner)) return;
      // Reuse the exact local binding, remote GET, transaction/owner locks,
      // renewal marker and financial-only access guard. Never create a charge.
      const result = await reconcileAsaasPixMonthlyPaymentByPolling(owner, found.rows[0]!.id);
      console.log("[PIX FAST]", { decision: result.decision, paymentId });
      // Do NOT mark the webhook here: normal inbox recovery owns that step.
    } catch {
      console.warn("[PIX FAST] Falha inconclusiva; recovery preservado.");
    } finally {
      busy.delete(paymentId);
    }
  });
}
