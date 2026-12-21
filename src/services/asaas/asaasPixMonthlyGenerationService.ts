import {pixRuntimeDefaultOwner} from './asaasPixProductionPilotPolicy.js';
import {noActiveMethodChange} from './asaasPaymentMethodLegacyIsolation.js';
import type { PoolClient } from 'pg';
import { verifyReturnedCardRemote } from './asaasReturnedCardProof.js';
import type { ReturnedCardProof } from './asaasReturnedCardProof.js';
import { asaasRequest } from './asaasClient.js';
import { createReservedAsaasPixMonthlyPayment } from './asaasPixMonthlyCreationService.js';
import { verifyPaidCardToPix } from './asaasPaidCardToPixProof.js';
import type { PaidCardProof } from './asaasPaidCardToPixProof.js';
import { PIX_PERIOD, HISTORIC_CARD_CHECKOUT, pixAccessEnabled } from './asaasPixMonthlyAccessPolicy.js';
import { isPixOnboardingPilot, withPixPilotOwnerLock } from './asaasPixMonthlyOnboardingService.js';

// Pilot only. No automatic backdated POST, no replacement of cancelled or uncertain charges.
const ORIGIN = 'SERVIU_PIX_MONTHLY_V1';
const CUSTOMER = /^cus_[A-Za-z0-9_]+$/;
const PAYMENT = /^pay_[A-Za-z0-9_]+$/;
const TODAY = "(NOW() AT TIME ZONE 'America/Fortaleza')::date";
type Candidate = { id: string; owner_user_id: string; due: string; days: number; amount: string; status: string; customer: string | null; prior_id: string; prior_gateway_id: string; prior_due: string; prior_amount: string; bridge:Record<string,unknown>|null };
type LocalPayment = { id: string; owner_user_id: string; due: string; amount: string; status: string; gateway_provider: string; gateway_payment_id: string | null; origin: string | null; stage: string | null; gateway_status:string|null; paid:boolean; meta:Record<string,unknown>|null };
type RemotePayment = { id: string; customer: string; externalReference?: string | null; billingType: string; dueDate: string; value: number; status: string; subscription?: string | null; checkoutSession?: string | null; deleted?:boolean };
export type GenerationResult = { decision: 'DISABLED' | 'NOT_DUE' | 'EXISTS' | 'CREATED' | 'REVIEW' | 'ERROR'; reason: string; paymentId?: string };
const review = (reason: string): GenerationResult => ({decision:'REVIEW',reason});
function cents(value: unknown): number | null {
  if ((typeof value !== 'string' && typeof value !== 'number') || !/^\d+(?:\.\d{1,2})?$/.test(String(value))) return null;
  const [a,b=''] = String(value).split('.');
  const n = Number(a)*100 + Number(b.padEnd(2,'0'));
  return Number.isSafeInteger(n) && n>0 ? n : null;
}
function enabled(owner: string): boolean {
  return process.env.ASAAS_PIX_MONTHLY_GENERATION_ENABLED === 'true' &&
    process.env.ASAAS_PIX_MONTHLY_RECOVERY_ENABLED === 'true' && pixAccessEnabled() && isPixOnboardingPilot(owner);
}
async function candidate(client: PoolClient, owner: string): Promise<Candidate[]> {
  const r = await client.query<Candidate>(`SELECT s.id,s.owner_user_id,s.status,s.next_billing_date::text AS due,
    (s.next_billing_date - ${TODAY})::int AS days,s.monthly_price::text AS amount,u.asaas_customer_id AS customer,
    p.id AS prior_id,p.gateway_payment_id AS prior_gateway_id,p.due_date::text AS prior_due,p.amount::text AS prior_amount,p.gateway_response->'cardToPix' AS bridge
    FROM subscriptions s JOIN users u ON u.id=s.owner_user_id AND u.role='RESTAURANT_OWNER'
    JOIN payments p ON ${PIX_PERIOD}
    WHERE s.owner_user_id=$1 AND (${noActiveMethodChange('s.owner_user_id')}) AND s.asaas_subscription_id IS NULL AND s.status IN ('ACTIVE','OVERDUE')
    AND NOT EXISTS (SELECT 1 FROM asaas_checkout_sessions c WHERE c.owner_user_id=s.owner_user_id AND c.status IN ('CREATING','PENDING','PAID','EXPIRED') AND NOT (${HISTORIC_CARD_CHECKOUT}))
    ORDER BY s.id,p.id LIMIT 2`,[owner]);
  return r.rows;
}
async function currentRows(client: PoolClient, c: Candidate): Promise<LocalPayment[]> {
  // Even cancelled or mismatched rows occupy the competence for this automatic flow.
  return (await client.query<LocalPayment>(`SELECT id,owner_user_id,due_date::text AS due,amount::text,status,gateway_provider,gateway_payment_id,
    gateway_response->>'origin' AS origin,gateway_response->>'stage' AS stage,gateway_status,(paid_at IS NOT NULL) AS paid,gateway_response AS meta
    FROM payments WHERE subscription_id=$1 AND date_trunc('month',due_date::timestamp)=date_trunc('month',$2::date::timestamp)
    ORDER BY id LIMIT 3`,[c.id,c.due])).rows;
}
// An ordinary CANCELED row still blocks issuance. Only a finalized return
// with exact local intent/checkout/payment bindings can be excluded.
async function partition(client:PoolClient,c:Candidate,rows:LocalPayment[]):Promise<{rows:LocalPayment[];proof?:ReturnedCardProof;paidProof?:PaidCardProof}>{
  if(c.bridge){
    const b=c.bridge,card=rows.filter(p=>p.origin==='SERVIU_CARD_TO_PIX_V1'&&p.stage==='CARD_TO_PIX_REMOVED');
    if(card.length!==1||!c.customer)return {rows};
    const p=card[0]!,m=p.meta;
    const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if(!m||p.owner_user_id!==c.owner_user_id||p.due!==c.due||p.status!=='CANCELED'||p.gateway_provider!=='ASAAS'||p.gateway_status!=='DELETED'||p.paid||
      b.origin!=='SERVIU_CARD_TO_PIX_V1'||b.stage!=='APPLIED'||b.customer!==c.customer||b.targetDue!==c.due||b.futureLocalId!==p.id||b.futurePaymentId!==p.gateway_payment_id||
      cents(p.amount)!==cents(c.amount)||!p.gateway_payment_id||m.id!==p.gateway_payment_id||m.customer!==b.customer||m.subscription!==b.remoteSubscriptionId||
      m.checkoutSession!==b.checkoutId||m.checkoutLocalId!==b.checkoutLocalId||m.priorPaymentLocalId!==c.prior_id||m.intentId!==b.intentId||
      m.status!=='DELETED'||m.deleted!==true||m.billingType!=='CREDIT_CARD'||m.dueDate!==c.due||m.paymentDate!==null||cents(m.value)!==cents(c.amount)||
      typeof b.intentId!=='string'||!uuid.test(b.intentId)||typeof b.checkoutLocalId!=='string'||!uuid.test(b.checkoutLocalId)||
      typeof b.remoteSubscriptionId!=='string'||typeof b.checkoutId!=='string'||typeof b.nextRemoteDue!=='string')return {rows};
    const times=[m.requestedAt,m.confirmedAt,b.appliedAt].map(v=>typeof v==='string'?Date.parse(v):NaN);
    if(times.some((v,i)=>!Number.isFinite(v)||v>Date.now()||(i>0&&v<times[i-1]!)))return {rows};
    const r=await client.query(`SELECT 1 FROM asaas_payment_method_changes a
      JOIN asaas_checkout_sessions ch ON ch.id=$2 AND ch.subscription_id=a.subscription_id AND ch.owner_user_id=a.owner_user_id
      WHERE a.id=$1 AND a.status='APPLIED' AND a.from_method='CREDIT_CARD' AND a.to_method='PIX'
        AND a.owner_user_id=$3 AND a.subscription_id=$4 AND a.target_due_date=$5::date AND a.amount=$6::numeric
        AND a.asaas_customer_id=$7 AND a.previous_asaas_subscription_id=$8 AND a.execution_reserved_at IS NOT NULL AND a.resolved_at IS NOT NULL
        AND ch.status='PAID' AND ch.asaas_checkout_id=$9 AND ch.asaas_subscription_id=a.previous_asaas_subscription_id
        AND ch.asaas_customer_id=a.asaas_customer_id AND ch.amount=a.amount AND ch.checkout_url IS NULL`,
      [b.intentId,b.checkoutLocalId,c.owner_user_id,c.id,c.due,c.amount,c.customer,b.remoteSubscriptionId,b.checkoutId]);
    if(r.rowCount!==1)return {rows};
    return {rows:rows.filter(x=>x.id!==p.id),paidProof:{customer:c.customer,remoteSubscriptionId:b.remoteSubscriptionId,checkoutId:b.checkoutId,
      priorPaymentId:c.prior_gateway_id,priorDue:c.prior_due,futurePaymentId:p.gateway_payment_id,due:c.due,amount:c.amount,priorAmount:c.prior_amount,nextRemoteDue:b.nextRemoteDue}};
  }
  const special=rows.filter(p=>p.origin==='SERVIU_CARD_METHOD_CHANGE_V1'&&p.stage==='CARD_RETURNED_TO_PIX');
  if(special.length!==1||!c.customer)return {rows};
  const p=special[0]!,m=p.meta;
  if(!m||p.owner_user_id!==c.owner_user_id||p.due!==c.due||p.status!=='CANCELED'||p.gateway_provider!=='ASAAS'||p.gateway_status!=='DELETED'||p.paid||
    cents(p.amount)!==cents(c.amount)||!p.gateway_payment_id||m.id!==p.gateway_payment_id||m.customer!==c.customer||m.dueDate!==c.due||
    m.billingType!=='CREDIT_CARD'||m.status!=='DELETED'||m.deleted!==true||m.paymentDate!==null||cents(m.value)!==cents(c.amount)||
    typeof m.intentId!=='string'||typeof m.cancellationCheckoutLocalId!=='string'||m.cardReturnCheckoutLocalId!==m.cancellationCheckoutLocalId||
    typeof m.subscription!=='string'||typeof m.checkoutSession!=='string')return {rows};
  const times=[m.cardReturnReservedAt,m.cardCancelRequestedAt,m.cardCancelConfirmedAt,m.cardReturnFinalizedAt].map(v=>typeof v==='string'?Date.parse(v):NaN);
  if(times.some((v,i)=>!Number.isFinite(v)||v>Date.now()||(i>0&&v<times[i-1]!)))return {rows};
  const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if(!uuid.test(m.intentId)||!uuid.test(m.cancellationCheckoutLocalId))return {rows};
  const r=await client.query(`SELECT 1 FROM asaas_payment_method_changes i
    JOIN asaas_checkout_sessions ch ON ch.id=$2 AND ch.owner_user_id=i.owner_user_id AND ch.subscription_id=i.subscription_id
    WHERE i.id=$1 AND i.status='CANCELED' AND i.from_method='PIX' AND i.to_method='CREDIT_CARD'
      AND i.owner_user_id=$3 AND i.subscription_id=$4 AND i.target_due_date=$5::date AND i.amount=$6::numeric
      AND i.asaas_customer_id=$7 AND i.prior_pix_payment_id=$8 AND i.previous_asaas_subscription_id IS NULL
      AND i.checkout_session_id IS NULL AND i.execution_reserved_at IS NULL AND i.resolved_at IS NOT NULL
      AND ch.status='CANCELED' AND ch.checkout_url IS NULL AND ch.asaas_checkout_id=$9 AND ch.asaas_subscription_id IS NULL
      AND ch.asaas_customer_id=i.asaas_customer_id AND ch.amount=i.amount
      AND ch.expires_at < NOW()-INTERVAL '1 hour'`,
      [m.intentId,m.cancellationCheckoutLocalId,c.owner_user_id,c.id,c.due,c.amount,c.customer,c.prior_id,m.checkoutSession]);
  if(r.rowCount!==1)return {rows};
  return {rows:rows.filter(x=>x.id!==p.id),proof:{customer:c.customer,paymentId:p.gateway_payment_id,subscriptionId:m.subscription,checkoutId:m.checkoutSession,due:c.due,amount:c.amount}};
}
function checkExisting(c: Candidate, rows: LocalPayment[]): GenerationResult | null {
  if (!rows.length) return null;
  const p=rows[0]!;
  if(rows.length!==1 || p.owner_user_id!==c.owner_user_id || p.due!==c.due || p.gateway_provider!=='ASAAS' || p.origin!==ORIGIN || cents(p.amount)!==cents(c.amount)) return review('Competencia ocupada por pagamento divergente');
  if(p.stage==='LINKED' && PAYMENT.test(p.gateway_payment_id??'') && ['PENDING','OVERDUE','PAID'].includes(p.status)) return {decision:'EXISTS',reason:'Mensalidade ja vinculada',paymentId:p.id};
  if(p.stage==='RESERVED' && p.gateway_payment_id===null && p.status==='PENDING') return null;
  return review('Competencia exige conciliacao; nao repetir POST');
}
function matches(a: Candidate,b: Candidate): boolean {
  return a.id===b.id && a.owner_user_id===b.owner_user_id && a.status===b.status && a.due===b.due && a.amount===b.amount && a.customer===b.customer && a.prior_id===b.prior_id && a.prior_gateway_id===b.prior_gateway_id && a.prior_due===b.prior_due && a.prior_amount===b.prior_amount && JSON.stringify(a.bridge)===JSON.stringify(b.bridge);
}
// One explicitly authorized owner per call. Calls existing transactional reservation/claim.
// All remote calls outside SQL transactions; claim in creation service is durable.
export async function generateAsaasPixMonthlyDue(owner=pixRuntimeDefaultOwner()): Promise<GenerationResult> {
  if(!enabled(owner)) return {decision:'DISABLED',reason:'Geracao PIX piloto desabilitada'};
  try {
    return await withPixPilotOwnerLock(owner,async(client)=>{
      const rows=await candidate(client,owner);
      const c=rows[0];
      if(!c || rows.length!==1) return review('Assinatura ou prova PIX vigente ausente, ambigua ou com checkout de cartao');
      if(c.days>10) return {decision:'NOT_DUE',reason:'Fora da janela D-10'};
      if(!CUSTOMER.test(c.customer??'') || cents(c.amount)===null || cents(c.prior_amount)===null) return review('Cliente ou valor local invalido');
      const originalRows=await currentRows(client,c);
      const local=await partition(client,c,originalRows);
      if(c.bridge&&!local.paidProof)return review('Prova local de migracao incompleta');
      const existing=checkExisting(c,local.rows);
      if(existing) return existing;
      if(c.days<0 || c.status!=='ACTIVE') return review('Competencia vencida sem cobranca; revisar antes de emitir');
      if(local.paidProof)await verifyPaidCardToPix(local.paidProof,<T>(path:string)=>asaasRequest<T>(path,{method:'GET'}),true);
      else {
      const prior=await asaasRequest<RemotePayment>(`/payments/${encodeURIComponent(c.prior_gateway_id)}`,{method:'GET'});
      if(!prior || prior.id!==c.prior_gateway_id || prior.customer!==c.customer || prior.externalReference!==c.prior_id || prior.billingType!=='PIX' || prior.subscription || prior.checkoutSession || prior.deleted===true || prior.dueDate!==c.prior_due || cents(prior.value)!==cents(c.prior_amount) || !['CONFIRMED','RECEIVED'].includes(prior.status)) return review('Pagamento anterior nao confirmado ou divergente');
      }
      if(local.proof)await verifyReturnedCardRemote(local.proof,<T>(path:string)=>asaasRequest<T>(path,{method:'GET'}));
      // Re-read all eligibility after the remote GET. Existing reservation and claim
      // still check competence and value under the original service's database locks.
      const fresh=await candidate(client,owner);
      const f=fresh[0];
      if(!enabled(owner) || fresh.length!==1 || !f || !matches(c,f) || f.days<0 || f.days>10) return review('Vinculo ou competencia mudou durante verificacao');
      const freshRows=await currentRows(client,f);
      const freshLocal=await partition(client,f,freshRows);
      if(JSON.stringify(freshRows)!==JSON.stringify(originalRows)||JSON.stringify(freshLocal.proof)!==JSON.stringify(local.proof)||JSON.stringify(freshLocal.paidProof)!==JSON.stringify(local.paidProof))return review('Pagamentos ou prova local mudaram durante consulta');
      const found=checkExisting(f,freshLocal.rows);
      if(found) return found;
      const created=await createReservedAsaasPixMonthlyPayment({ownerUserId:owner,subscriptionId:f.id,dueDate:f.due});
      return {decision:'CREATED',reason:'Mensalidade PIX vinculada',paymentId:created.localPaymentId};
    });
  } catch {
    // Error after REQUESTED must never trigger another POST; the next pass reads
    // the durable state and returns REVIEW. Avoid logging secrets from HTTP errors.
    return {decision:'ERROR',reason:'Falha ou lock ocupado; verificar reserva na proxima execucao'};
  }
}
