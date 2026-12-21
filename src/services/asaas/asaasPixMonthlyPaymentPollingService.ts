import {pixRuntimeDefaultOwner} from './asaasPixProductionPilotPolicy.js';
import {noActiveMethodChangeLocked} from './asaasPaymentMethodLegacyIsolation.js';
import { HISTORIC_CARD_CHECKOUT } from './asaasPixMonthlyAccessPolicy.js';
import type { PoolClient } from 'pg';
import { asaasRequest } from './asaasClient.js';
import { isPixOnboardingPilot, withPixPilotOwnerLock } from './asaasPixMonthlyOnboardingService.js';
import { applyAsaasPixMonthlyRenewal } from './asaasPixMonthlyRenewalService.js';
import { enforceAsaasPixMonthlyAccess } from './asaasPixMonthlyAccessService.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAYMENT = /^pay_[A-Za-z0-9_]+$/;
const CUSTOMER = /^cus_[A-Za-z0-9_]+$/;
const ORIGIN = 'SERVIU_PIX_MONTHLY_V1';

type Binding = {
  id: string; owner_user_id: string; subscription_id: string; asaas_customer_id: string;
  amount: string; due_date: string; status: string; paid_at: Date | null;
  gateway_payment_id: string; gateway_response: {
    origin?: string; stage?: string; pixCancellationRequestedAt?: string;
    pixCancellationConfirmedAt?: string; pixRenewalAppliedAt?: string;
  };
  subscription_status: string; current_due: string; applied_due: string; current_amount: string;
};
type Remote = {
  id: string; customer: string; externalReference?: string | null;
  billingType: string; subscription?: string | null; checkoutSession?: string | null;
  installment?: string | null; value: number; dueDate: string; status: string;
  deleted?: boolean; paymentDate?: string | null; clientPaymentDate?: string | null;
  confirmedDate?: string | null; invoiceUrl?: string | null;
};
type PollResult =
  | { decision: 'DEFERRED' | 'REVIEW'; reason: string }
  | { decision: 'ACTIVE' | 'ACCESS_REVIEW'; paymentId: string; renewal: string; access: string; reason?: string };

const deferred = (reason: string): PollResult => ({decision:'DEFERRED',reason});
const review = (reason: string): PollResult => ({decision:'REVIEW',reason});

export function pixPaymentPollingEnabled(owner: string) {
  return isPixOnboardingPilot(owner) &&
    process.env.ASAAS_PIX_MONTHLY_POLLING_ENABLED === 'true' &&
    process.env.ASAAS_PIX_MONTHLY_RECOVERY_ENABLED === 'true' &&
    process.env.ASAAS_PIX_MONTHLY_RENEWAL_ENABLED === 'true' &&
    process.env.ASAAS_PIX_MONTHLY_ACCESS_ENABLED === 'true';
}
function cents(value: unknown): number | null {
  if ((typeof value !== 'string' && typeof value !== 'number') || !/^\d+(?:\.\d{1,2})?$/.test(String(value))) return null;
  const [a,b=''] = String(value).split('.');
  const n = Number(a)*100+Number(b.padEnd(2,'0'));
  return Number.isSafeInteger(n) && n>0 ? n : null;
}
async function tx<T>(client: PoolClient, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    const result = await work();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

// The owner advisory lock is held by the caller. Recheck all local proof
// under the established lock order, before AND after the remote GET.
async function readLocked(client: PoolClient, owner: string, paymentId: string): Promise<Binding | null> {
  const u = await client.query<{asaas_customer_id:string|null}>(
    "SELECT asaas_customer_id FROM users WHERE id=$1 AND role='RESTAURANT_OWNER' FOR UPDATE",[owner]);
  if(!await noActiveMethodChangeLocked(client,owner))return null;
  const customer = u.rows[0]?.asaas_customer_id;
  if (u.rowCount!==1 || !customer || !CUSTOMER.test(customer)) return null;
  const duplicate = await client.query('SELECT 1 FROM users WHERE asaas_customer_id=$1 AND id<>$2 LIMIT 1',[customer,owner]);
  if (duplicate.rowCount) return null;
  const subs = await client.query<{id:string}>(`
    SELECT id FROM subscriptions WHERE owner_user_id=$1 AND status<>'CANCELED'
    FOR UPDATE`,[owner]);
  if (subs.rowCount!==1 || !subs.rows[0]) return null;
  const s = subs.rows[0].id;
  const card = await client.query(`
    SELECT 1 FROM asaas_checkout_sessions c WHERE c.owner_user_id=$1
      AND c.status IN ('CREATING','PENDING','PAID','EXPIRED') AND NOT (${HISTORIC_CARD_CHECKOUT}) LIMIT 1`,[owner]);
  if (card.rowCount) return null;

  const found = await client.query<Binding>(`
    SELECT p.id,p.owner_user_id,p.subscription_id,u.asaas_customer_id,
      p.amount::text,p.due_date::text,p.status,p.paid_at,p.gateway_payment_id,p.gateway_response,
      s.status AS subscription_status,s.next_billing_date::text AS current_due,
      (p.due_date+INTERVAL '1 month')::date::text AS applied_due,s.monthly_price::text AS current_amount
    FROM payments p JOIN subscriptions s ON s.id=p.subscription_id AND s.owner_user_id=p.owner_user_id
      JOIN users u ON u.id=p.owner_user_id AND u.role='RESTAURANT_OWNER'
    WHERE p.id=$1 AND p.owner_user_id=$2 AND p.subscription_id=$3
      AND p.gateway_provider='ASAAS' AND s.asaas_subscription_id IS NULL
    FOR UPDATE OF p`,[paymentId,owner,s]);
  const p = found.rows[0];
  if (found.rowCount!==1 || !p || p.asaas_customer_id!==customer ||
      !PAYMENT.test(p.gateway_payment_id??'') || p.gateway_response?.origin!==ORIGIN ||
      p.gateway_response.stage!=='LINKED' || p.gateway_response.pixCancellationRequestedAt ||
      p.gateway_response.pixCancellationConfirmedAt || cents(p.amount)===null ||
      cents(p.current_amount)!==cents(p.amount) ||
      !['PENDING','ACTIVE','OVERDUE'].includes(p.subscription_status)) return null;
  if (p.status==='PAID') {
    if (!p.paid_at) return null;
    if (p.gateway_response.pixRenewalAppliedAt) {
      if (p.current_due!==p.applied_due || p.subscription_status==='PENDING') return null;
    } else if (p.due_date!==p.current_due) return null;
  } else if (!['PENDING','OVERDUE'].includes(p.status) || p.paid_at!==null ||
      p.gateway_response.pixRenewalAppliedAt || p.due_date!==p.current_due) return null;
  return p;
}

function matches(remote: Remote, row: Binding): boolean {
  return !!remote && remote.id===row.gateway_payment_id && remote.customer===row.asaas_customer_id &&
    remote.externalReference===row.id && remote.billingType==='PIX' &&
    !remote.subscription && !remote.checkoutSession && !remote.installment &&
    remote.deleted!==true && remote.dueDate===row.due_date && cents(remote.value)===cents(row.amount);
}
function same(a: Binding,b: Binding): boolean {
  return a.id===b.id && a.subscription_id===b.subscription_id && a.owner_user_id===b.owner_user_id &&
    a.asaas_customer_id===b.asaas_customer_id && a.gateway_payment_id===b.gateway_payment_id &&
    a.amount===b.amount && a.due_date===b.due_date;
}

// READ remote only. No synthetic webhook, no charge creation, no remote mutation.
// Each local transition is independently retryable using the existing durable renewal marker.
export async function reconcileAsaasPixMonthlyPaymentByPolling(owner: string,paymentId: string): Promise<PollResult> {
  if (!pixPaymentPollingEnabled(owner)) return deferred('Polling PIX nao autorizado neste ambiente/owner');
  if (!UUID.test(paymentId)) return review('Identificador invalido');
  const verified = await withPixPilotOwnerLock(owner, async client => {
    const snapshot = await tx(client,()=>readLocked(client,owner,paymentId));
    if (!snapshot) return {decision:'REVIEW',reason:'Vinculo PIX local inelegivel'} as const;
    const remote = await asaasRequest<Remote>(`/payments/${encodeURIComponent(snapshot.gateway_payment_id)}`,{method:'GET'});
    if (!matches(remote,snapshot)) return {decision:'REVIEW',reason:'Cobranca remota divergente ou removida'} as const;
    if (!['CONFIRMED','RECEIVED'].includes(remote.status)) {
      return ['PENDING','OVERDUE'].includes(remote.status)
        ? {decision:'DEFERRED',reason:'Aguardando pagamento no Asaas'} as const
        : {decision:'REVIEW',reason:'Status remoto exige revisao'} as const;
    }
    return tx(client,async()=>{
      const fresh = await readLocked(client,owner,paymentId);
      if (!fresh || !same(snapshot,fresh) || !matches(remote,fresh)) return {decision:'REVIEW',reason:'Vinculo PIX mudou durante GET'} as const;
      if (fresh.status!=='PAID') {
        const paidAt=remote.paymentDate??remote.clientPaymentDate??remote.confirmedDate??null;
        const changed=await client.query(`
          UPDATE payments SET status='PAID',
            paid_at=COALESCE(paid_at,$2::timestamptz,NOW()),
            gateway_status=$3,gateway_invoice_url=COALESCE($4,gateway_invoice_url),
            gateway_updated_at=NOW(),updated_at=NOW()
          WHERE id=$1 AND status IN ('PENDING','OVERDUE') AND paid_at IS NULL
        `,[fresh.id,paidAt,remote.status,remote.invoiceUrl??null]);
        if(changed.rowCount!==1) throw new Error('Falha ao registrar confirmacao PIX');
      }
      return {decision:'VERIFIED',row:fresh} as const;
    });
  });
  if (verified.decision==='REVIEW') return review(verified.reason);
  if (verified.decision==='DEFERRED') return deferred(verified.reason);
  const p=verified.row;
  const renewal=await applyAsaasPixMonthlyRenewal(p.id,{
    ownerId:p.owner_user_id,subscriptionId:p.subscription_id,gatewayPaymentId:p.gateway_payment_id,
    customerId:p.asaas_customer_id,amount:p.amount,dueDate:p.due_date,
  });
  if (renewal.decision==='DEFERRED') return deferred(renewal.reason);
  if (renewal.decision==='REVIEW') return review(renewal.reason);
  const access=await enforceAsaasPixMonthlyAccess(p.subscription_id);
  return {decision:access.decision==='ACTIVE'?'ACTIVE':'ACCESS_REVIEW',paymentId:p.id,
    renewal:renewal.decision,access:access.decision,...(access.reason?{reason:access.reason}:{})};
}

// Authorized pilot only. Automatic recovery when the inbox is empty, with a small
// bound and no card/legacy candidates. Subsequent workers can retry PAID rows.
export async function recoverAsaasPixMonthlyPaymentByPolling(owner=pixRuntimeDefaultOwner()) {
  if (!pixPaymentPollingEnabled(owner)) return deferred('Polling PIX desligado ou fora do piloto');
  // Validate actual connection BEFORE selecting any candidate.
  const rows=await withPixPilotOwnerLock(owner,async client=>client.query<{id:string}>(`
    SELECT p.id FROM payments p JOIN subscriptions s ON s.id=p.subscription_id AND s.owner_user_id=p.owner_user_id
    WHERE p.owner_user_id=$1 AND s.asaas_subscription_id IS NULL AND s.status IN ('PENDING','ACTIVE','OVERDUE')
      AND p.gateway_provider='ASAAS' AND p.gateway_response->>'origin'='SERVIU_PIX_MONTHLY_V1'
      AND p.gateway_response->>'stage'='LINKED' AND p.due_date=s.next_billing_date
      AND p.status IN ('PENDING','OVERDUE','PAID')
    ORDER BY p.id LIMIT 2`,[owner]));
  if (rows.rowCount!==1 || !rows.rows[0]) return deferred('Nenhuma competencia unica PIX a conciliar');
  return reconcileAsaasPixMonthlyPaymentByPolling(owner,rows.rows[0].id);
}
