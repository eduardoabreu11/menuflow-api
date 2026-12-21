import { assertProductionPixDatabase } from "./asaasPixProductionPilotProof.js";
import { pixMutationAllowed,productionPixPilotOwner,pixRuntimeDefaultOwner } from "./asaasPixProductionPilotPolicy.js";
import { pool } from "../../database/database.js";
import { asaasRequest } from "./asaasClient.js";
import { applyAsaasPixMonthlyRenewal } from "./asaasPixMonthlyRenewalService.js";

const BATCH_SIZE = 10;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cursors=new Map<string,string|null>();
let running = false;

type Candidate = {
  id: string; owner_user_id: string; subscription_id: string;
  gateway_payment_id: string; asaas_customer_id: string | null;
  amount: string; due_date: string; next_billing_date: string;
  can_activate: boolean;
};
type Remote = {
  id: string; customer: string; externalReference?: string | null;
  billingType: string; subscription?: string | null; checkoutSession?: string | null;
  value: number; dueDate: string; status: string; deleted?:boolean; installment?:string|null;
};
export type PixRenewalRecoveryResult = {
  examined: number; applied: number; alreadyApplied: number;
  deferred: number; review: number; errors: number;
};
function cents(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const s = String(value);
  if (!/^\d+(?:\.\d{1,2})?$/.test(s)) return null;
  const [whole, fraction = ""] = s.split(".");
  const n = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// Durable work is the PAID row without its transactional marker, not the webhook inbox.
// Never creates a charge, modifies remote data or unlocks a restaurant.
export async function recoverPaidAsaasPixMonthlyRenewals(ownerId?: string): Promise<PixRenewalRecoveryResult> {
  const result: PixRenewalRecoveryResult = {
    examined: 0, applied: 0, alreadyApplied: 0, deferred: 0, review: 0, errors: 0,
  };
  if (!pixMutationAllowed(ownerId) ||
      process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED !== "true" ||
      process.env.ASAAS_PIX_MONTHLY_RENEWAL_ENABLED !== "true" ||
      process.env.ASAAS_PIX_MONTHLY_RECOVERY_ENABLED !== "true" || running) return result;
  if (ownerId !== undefined && !UUID.test(ownerId)) return result;
  const productionOwner=productionPixPilotOwner();
  if(productionOwner){ownerId=ownerId??pixRuntimeDefaultOwner();if(!ownerId)return result;}
  if (!productionOwner && !["localhost", "127.0.0.1", "::1"].includes(process.env.DB_HOST ?? "")) {
    throw new Error("PIX recovery requires local PostgreSQL");
  }
  const cursorKey=ownerId??'';
  const cursor=cursors.get(cursorKey)??null;
  running = true;
  try {
    if(productionOwner)await assertProductionPixDatabase(ownerId);
    else {
    const db = await pool.query<{ name: string; addr: string }>(
      "SELECT current_database() AS name, host(inet_server_addr()) AS addr",
    );
    const d = db.rows[0];
    if (!d || !["serviu_dev", "serviu_access_test"].includes(d.name) ||
        !["127.0.0.1", "::1"].includes(d.addr)) {
      throw new Error("PIX recovery refused outside local test/dev database");
    }
    }
    const candidates = await pool.query<Candidate>(`
      SELECT p.id, p.owner_user_id, p.subscription_id, p.gateway_payment_id,
             u.asaas_customer_id, p.amount::text, p.due_date::text,
             s.next_billing_date::text,
             ((s.next_billing_date + INTERVAL '1 month')::date + 3 >= CURRENT_DATE) AS can_activate
        FROM payments p
        JOIN subscriptions s ON s.id = p.subscription_id AND s.owner_user_id = p.owner_user_id
        JOIN users u ON u.id = p.owner_user_id AND u.role = 'RESTAURANT_OWNER'
       WHERE p.status = 'PAID' AND p.paid_at IS NOT NULL
         AND p.gateway_provider = 'ASAAS'
         AND p.gateway_response ->> 'origin' = 'SERVIU_PIX_MONTHLY_V1'
         AND p.gateway_response ->> 'stage' = 'LINKED'
         AND NULLIF(p.gateway_response ->> 'pixRenewalAppliedAt', '') IS NULL
         AND s.asaas_subscription_id IS NULL
         AND s.status IN ('PENDING', 'ACTIVE', 'OVERDUE')
         AND ($1::uuid IS NULL OR p.id > $1::uuid)
         AND ($3::uuid IS NULL OR p.owner_user_id=$3::uuid)
       ORDER BY p.id ASC LIMIT $2
    `, [cursor, BATCH_SIZE, ownerId ?? null]);
    // Rotate even past REVIEW/errors so a bad row cannot starve others.
    // The cursor is only an optimization; restart is safe because the marker is durable.
    cursors.set(cursorKey,candidates.rows.length === BATCH_SIZE ? candidates.rows[candidates.rows.length - 1]!.id : null);
    result.examined = candidates.rows.length;
    for (const p of candidates.rows) {
      try {
        if (!UUID.test(p.id) || !/^pay_[A-Za-z0-9_]+$/.test(p.gateway_payment_id ?? "") ||
            !p.asaas_customer_id || cents(p.amount) === null ||
            p.due_date !== p.next_billing_date || !p.can_activate) {
          result.review++;
          console.warn("[PIX RENEWAL RECOVERY] Local binding or period requires review:", p.id);
          continue;
        }
        const remote = await asaasRequest<Remote>(`/payments/${encodeURIComponent(p.gateway_payment_id)}`, { method: "GET" });
        if (!remote || remote.id !== p.gateway_payment_id || remote.customer !== p.asaas_customer_id ||
            remote.externalReference !== p.id || remote.billingType !== "PIX" ||
            remote.subscription || remote.checkoutSession || remote.installment || remote.deleted===true || remote.dueDate !== p.due_date ||
            cents(remote.value) !== cents(p.amount)) {
          result.review++;
          console.warn("[PIX RENEWAL RECOVERY] Remote binding mismatch:", p.id);
          continue;
        }
        if (!["CONFIRMED", "RECEIVED"].includes(remote.status)) {
          // Includes REFUNDED, CHARGEBACK, partial refunds and unknown states.
          result.review++;
          console.warn("[PIX RENEWAL RECOVERY] Remote payment not eligible:", p.id);
          continue;
        }
        const renewal = await applyAsaasPixMonthlyRenewal(p.id, {
          ownerId: p.owner_user_id, subscriptionId: p.subscription_id,
          gatewayPaymentId: p.gateway_payment_id, customerId: p.asaas_customer_id,
          amount: p.amount, dueDate: p.due_date,
        });
        switch (renewal.decision) {
          case "APPLIED": result.applied++; break;
          case "ALREADY_APPLIED": result.alreadyApplied++; break;
          case "DEFERRED": result.deferred++; break;
          case "REVIEW": result.review++; break;
        }
        if (renewal.decision === "REVIEW" || renewal.decision === "DEFERRED") {
          console.warn("[PIX RENEWAL RECOVERY]", p.id, renewal.decision, renewal.reason);
        }
      } catch {
        result.errors++;
        console.error("[PIX RENEWAL RECOVERY] Retryable failure:", p.id);
      }
    }
    return result;
  } finally { running = false; }
}
