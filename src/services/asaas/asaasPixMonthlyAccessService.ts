import {noActiveMethodChangeLocked} from './asaasPaymentMethodLegacyIsolation.js';
import { PIX_PROD_MUTATION_DB,productionPixPilotOwner,pixMutationAllowed,pixRuntimeDefaultOwner } from "./asaasPixProductionPilotPolicy.js";
import { pool } from '../../database/database.js';
import { asaasRequest } from './asaasClient.js';
import { PIX_PERIOD, PIX_NO_CARD, PIX_CURRENT, PIX_LOCAL_DATABASE, pixAccessEnabled } from './asaasPixMonthlyAccessPolicy.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Proof = { id: string; owner_user_id: string; status: string; due: string; current_period: boolean;
  payment_id: string; gateway_payment_id: string; customer: string | null; amount: string; payment_due: string;
  needs_unblock: boolean; bridge:boolean };
type Restaurant = { status: string; admin_blocked_at: Date | null; billing_blocked_at: Date | null };
type Remote = { id: string; customer: string; externalReference?: string; billingType: string;
  subscription?: string | null; checkoutSession?: string | null; value: number; dueDate: string; status: string; deleted?:boolean; installment?:string|null };
const SELECT_PROOF = `SELECT s.id, s.owner_user_id, s.status, s.next_billing_date::text AS due,
  (${PIX_CURRENT}) AS current_period, p.id AS payment_id, p.gateway_payment_id,
  u.asaas_customer_id AS customer, (p.gateway_response->'cardToPix'->>'stage'='APPLIED') IS TRUE AS bridge, p.amount::text, p.due_date::text AS payment_due,
  EXISTS (SELECT 1 FROM restaurants r WHERE r.owner_user_id=s.owner_user_id AND r.billing_blocked_at IS NOT NULL) AS needs_unblock
  FROM subscriptions s JOIN payments p ON ${PIX_PERIOD}
  JOIN users u ON u.id=s.owner_user_id AND u.role='RESTAURANT_OWNER'
  WHERE s.id=$1 AND s.status IN ('ACTIVE','OVERDUE') AND ${PIX_NO_CARD}`;
export type PixAccessResult = { decision: 'ACTIVE' | 'OVERDUE' | 'REVIEW' | 'DEFERRED'; changed: boolean; reason?: string };
const review = (reason: string): PixAccessResult => ({decision:'REVIEW',changed:false,reason});
const deferred = (): PixAccessResult => ({decision:'DEFERRED',changed:false});
function cents(value: unknown): number | null {
  if ((typeof value !== 'string' && typeof value !== 'number') || !/^\d+(?:\.\d{1,2})?$/.test(String(value))) return null;
  const [a,b=''] = String(value).split('.');
  const n = Number(a)*100+Number(b.padEnd(2,'0'));
  return Number.isSafeInteger(n) && n>0 ? n : null;
}
function sameProof(a: Proof, b: Proof): boolean {
  return a.id===b.id && a.owner_user_id===b.owner_user_id && a.status===b.status && a.due===b.due &&
    a.current_period===b.current_period && a.bridge===b.bridge && a.payment_id===b.payment_id && a.gateway_payment_id===b.gateway_payment_id &&
    a.customer===b.customer && a.amount===b.amount && a.payment_due===b.payment_due;
}
export async function enforceAsaasPixMonthlyAccess(subscriptionId: string): Promise<PixAccessResult> {
  if (!pixAccessEnabled()) return deferred();
  if (!UUID.test(subscriptionId)) return review('Invalid subscription');
  const productionOwner=productionPixPilotOwner();
  const local = await pool.query<{ safe: boolean }>(`SELECT (${productionOwner?PIX_PROD_MUTATION_DB:PIX_LOCAL_DATABASE}) AS safe`);
  if (local.rows[0]?.safe !== true) throw new Error('PIX access requires local test/dev PostgreSQL');
  const initial = await pool.query<Proof>(SELECT_PROOF, [subscriptionId]);
  const p = initial.rows[0];
  if (initial.rows.length !== 1 || !p) return review('Missing or ambiguous applied PIX period');
  if(!pixMutationAllowed(p.owner_user_id))return deferred();
  // Only a renewed ACTIVE period may clear financial blocks. Never reactivate an OVERDUE period by date alone.
  if (p.current_period && p.status !== 'ACTIVE') return review('Current period is not ACTIVE');
  let remoteConfirmed = false;
  if (p.current_period && p.needs_unblock) {
    if(p.bridge) return review('Periodo pago em cartao migrado; bloqueio existente exige revisao');
    if (!p.customer || cents(p.amount) === null) return review('Invalid PIX binding');
    const remote = await asaasRequest<Remote>(`/payments/${encodeURIComponent(p.gateway_payment_id)}`, {method:'GET'});
    if (!remote || remote.id !== p.gateway_payment_id || remote.customer !== p.customer || remote.externalReference !== p.payment_id ||
        remote.billingType !== 'PIX' || remote.subscription || remote.checkoutSession || remote.deleted===true || remote.installment || remote.dueDate !== p.payment_due ||
        cents(remote.value) !== cents(p.amount) || !['CONFIRMED','RECEIVED'].includes(remote.status)) return review('Remote PIX not eligible');
    remoteConfirmed = true;
  }
  const client = await pool.connect();
  let open = false, destroy = false;
  try {
    await client.query('BEGIN'); open = true;
    await client.query("SET LOCAL lock_timeout = '5s'");
    const owner = await client.query("SELECT id FROM users WHERE id=$1 AND role='RESTAURANT_OWNER' FOR UPDATE", [p.owner_user_id]);
    const sub = await client.query('SELECT id FROM subscriptions WHERE id=$1 AND owner_user_id=$2 FOR UPDATE', [p.id,p.owner_user_id]);
    if (owner.rowCount !== 1 || sub.rowCount !== 1) { await client.query('ROLLBACK'); open=false; return review('Owner or subscription changed'); }
    if(!await noActiveMethodChangeLocked(client,p.owner_user_id)){await client.query("ROLLBACK");open=false;return deferred();}
    const locked = await client.query<Proof>(`${SELECT_PROOF} FOR UPDATE OF p`, [subscriptionId]);
    const fresh = locked.rows[0];
    if (locked.rows.length !== 1 || !fresh || !sameProof(p,fresh)) { await client.query('ROLLBACK'); open=false; return review('PIX period changed'); }
    const restaurants = await client.query<Restaurant>('SELECT status, admin_blocked_at, billing_blocked_at FROM restaurants WHERE owner_user_id=$1 ORDER BY id FOR UPDATE', [p.owner_user_id]);
    if (restaurants.rows.some(r => !((r.status==='ACTIVE' && !r.admin_blocked_at && !r.billing_blocked_at) ||
       (r.status==='BLOCKED' && (r.admin_blocked_at || r.billing_blocked_at)) ||
       (r.status==='INACTIVE' && !r.billing_blocked_at)))) {
      await client.query('ROLLBACK'); open=false; return review('Inconsistent restaurant state');
    }
    let changed = false;
    if (!fresh.current_period) {
      const a = await client.query("UPDATE subscriptions SET status='OVERDUE', updated_at=NOW() WHERE id=$1 AND owner_user_id=$2 AND status='ACTIVE'",[p.id,p.owner_user_id]);
      const b = await client.query("UPDATE restaurants SET status='BLOCKED', billing_blocked_at=NOW(), updated_at=NOW() WHERE owner_user_id=$1 AND status IN ('ACTIVE','BLOCKED') AND billing_blocked_at IS NULL",[p.owner_user_id]);
      changed = !!(a.rowCount || b.rowCount);
    } else if (restaurants.rows.some(r=>r.billing_blocked_at !== null)) {
      if (!remoteConfirmed) { await client.query('ROLLBACK'); open=false; return review('New financial block requires remote confirmation'); }
      const b = await client.query("UPDATE restaurants SET billing_blocked_at=NULL, status=CASE WHEN admin_blocked_at IS NULL THEN 'ACTIVE' ELSE 'BLOCKED' END, updated_at=NOW() WHERE owner_user_id=$1 AND status='BLOCKED' AND billing_blocked_at IS NOT NULL",[p.owner_user_id]);
      changed=!!b.rowCount;
    }
    await client.query('COMMIT'); open=false;
    return {decision:fresh.current_period?'ACTIVE':'OVERDUE',changed};
  } catch (error) {
    if(open) { try { await client.query('ROLLBACK'); } catch { destroy=true; } }
    throw error;
  } finally { client.release(destroy); }
}
const cursors=new Map<string,string|null>();
let running = false;
export async function recoverAsaasPixMonthlyAccess(ownerId?: string) {
  const result = {examined:0,changed:0,review:0,errors:0};
  if (!pixAccessEnabled() || running || (ownerId !== undefined && !UUID.test(ownerId))) return result;
  if(!pixMutationAllowed(ownerId))return result;
  const productionOwner=productionPixPilotOwner();
  if(productionOwner){ownerId=ownerId??pixRuntimeDefaultOwner();if(!ownerId)return result;}
  const cursorKey=ownerId??'';
  const cursor=cursors.get(cursorKey)??null;
  running=true;
  try {
    const safe=await pool.query<{safe:boolean}>(`SELECT (${productionOwner?PIX_PROD_MUTATION_DB:PIX_LOCAL_DATABASE}) AS safe`);
    if(safe.rows[0]?.safe!==true) throw new Error('PIX access requires local test/dev PostgreSQL');
    const rows=await pool.query<{id:string}>(`SELECT s.id FROM subscriptions s
      WHERE s.status IN ('ACTIVE','OVERDUE') AND ${PIX_NO_CARD}
        AND EXISTS (SELECT 1 FROM payments p WHERE ${PIX_PERIOD})
        AND (NOT (${PIX_CURRENT}) OR EXISTS (SELECT 1 FROM restaurants r
          WHERE r.owner_user_id=s.owner_user_id AND r.billing_blocked_at IS NOT NULL))
        AND ($1::uuid IS NULL OR s.id>$1::uuid)
        AND ($2::uuid IS NULL OR s.owner_user_id=$2::uuid)
      ORDER BY s.id LIMIT 10`,[cursor, ownerId ?? null]);
    cursors.set(cursorKey,rows.rows.length===10?rows.rows[9]!.id:null);
    for(const s of rows.rows) {
      result.examined++;
      try { const r=await enforceAsaasPixMonthlyAccess(s.id); if(r.changed) result.changed++;
        if(r.decision==='REVIEW') { result.review++; console.warn('[PIX ACCESS] REVIEW',s.id,r.reason); }
      } catch { result.errors++; console.error('[PIX ACCESS] Retryable failure',s.id); }
    }
    return result;
  } finally { running=false; }
}
