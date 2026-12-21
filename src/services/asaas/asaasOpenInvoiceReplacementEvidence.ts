// The only canceled PIX that can be excluded from switch preflight is the exact
// invoice removed by this durable intent, with positive individual GET proof.
import type {PoolClient} from 'pg';
import type {IntentRow} from './asaasPaymentMethodChangeIntent.js';
import type {ChangeSnapshot,GatewayGet} from './asaasPaymentMethodChangeEvidence.js';
import type {GatewayEvidence,LocalPayment,Snapshot} from './asaasPaymentMethodChangePreview.js';
import type {InvoiceRemotePayment} from './asaasOpenInvoicePaymentPolicy.js';

export type SwitchPhase='DELETE_REQUESTED'|'REMOVED'|'RESTORE_REQUESTED'|'RESTORED';
type Meta={origin?:string;stage?:string;pixSwitchIntentId?:string;pixSwitchCheckoutLocalId?:string;
  pixSwitchPhase?:SwitchPhase;pixCancellationRequestedAt?:string;pixCancellationConfirmedAt?:string;
  pixSwitchCancelCheckoutAt?:string;pixSwitchRestoreRequestedAt?:string;pixRenewalAppliedAt?:string};
export type Replacement={payment:LocalPayment;meta:Meta};
export function requireProof(ok:unknown):asserts ok {if(!ok)throw Error('Prova da substituicao PIX inconclusiva');}
const pay=/^pay_[A-Za-z0-9_]+$/;
function cents(x:unknown){if(typeof x!=='string'&&typeof x!=='number')return null;const s=String(x);if(!/^\d+(\.\d{1,2})?$/.test(s))return null;const n=Math.round(Number(s)*100);return n>0&&Number.isSafeInteger(n)?n:null;}
export function exactPixIdentity(p:LocalPayment,s:Snapshot,r:InvoiceRemotePayment|undefined):boolean {
  const v=cents(s.amount);
  return !!r&&v!==null&&cents(r.value)===v&&pay.test(r.id)&&r.id===p.gateway_payment_id&&
    r.customer===s.customer&&r.externalReference===p.id&&r.billingType==='PIX'&&!r.subscription&&!r.checkoutSession&&!r.installment&&
    r.dueDate===s.due&&(!r.originalDueDate||r.originalDueDate===s.due);
}
export function exactPixRemote(p:LocalPayment,s:Snapshot,r:InvoiceRemotePayment|undefined,deleted:boolean):boolean {
  return !!r&&exactPixIdentity(p,s,r)&&r.deleted===deleted&&
    (deleted?['PENDING','DELETED'].includes(r.status):['PENDING','OVERDUE'].includes(r.status))&&
    !r.paymentDate&&!r.clientPaymentDate&&!r.confirmedDate;
}
export async function replacementFor(c:PoolClient,a:IntentRow,state:ChangeSnapshot):Promise<Replacement|null>{
  const r=await c.query<{id:string;meta:Meta;restaurant_matches:boolean}>(`SELECT p.id,p.gateway_response AS meta,
    (p.restaurant_id=s.restaurant_id) IS TRUE AS restaurant_matches
    FROM payments p JOIN subscriptions s ON s.id=p.subscription_id AND s.owner_user_id=p.owner_user_id
    WHERE p.gateway_response->>'pixSwitchIntentId'=$1 LIMIT 2`,[a.id]);
  if(r.rows.length===0)return null;
  requireProof(r.rows.length===1&&a.checkout_session_id&&a.from_method==='PIX'&&a.to_method==='CREDIT_CARD'&&
    a.owner_user_id&&a.subscription_id===state.subscriptionId&&a.target_due_date===state.snapshot.due&&a.amount===state.snapshot.amount&&
    a.asaas_customer_id===state.snapshot.customer&&a.prior_pix_payment_id===state.snapshot.priorPix?.id);
  const row=r.rows[0]!,p=state.snapshot.localPayments.find(x=>x.id===row.id),m=row.meta;
  requireProof(row.restaurant_matches&&p&&p.owned&&p.provider==='ASAAS'&&p.origin==='SERVIU_PIX_MONTHLY_V1'&&p.stage==='LINKED'&&
    p.due===a.target_due_date&&p.amount===a.amount&&!p.paid&&pay.test(p.gateway_payment_id??'')&&
    m.pixSwitchCheckoutLocalId===a.checkout_session_id&&m.pixCancellationRequestedAt&&!m.pixRenewalAppliedAt&&
    ((m.pixSwitchPhase==='DELETE_REQUESTED'&&p.status==='PENDING'&&p.gateway_status==='PENDING')||
    (m.pixSwitchPhase==='REMOVED'&&p.status==='CANCELED'&&p.gateway_status==='DELETED'&&m.pixCancellationConfirmedAt)||
    (m.pixSwitchPhase==='RESTORE_REQUESTED'&&p.status==='CANCELED'&&p.gateway_status==='DELETED'&&m.pixCancellationConfirmedAt&&m.pixSwitchRestoreRequestedAt)));
  return {payment:p,meta:m};
}
export function withoutReplacement(state:ChangeSnapshot,r:Replacement|null):Snapshot{
  if(!r)return state.snapshot;
  requireProof(r.meta.pixSwitchPhase==='REMOVED'||r.meta.pixSwitchPhase==='RESTORE_REQUESTED');
  return {...state.snapshot,localPayments:state.snapshot.localPayments.filter(p=>p.id!==r.payment.id)};
}
export async function requireRemovedReplacement(state:ChangeSnapshot,r:Replacement|null,e:GatewayEvidence,get:GatewayGet):Promise<GatewayEvidence>{
  if(!r)return e;
  requireProof(r.meta.pixSwitchPhase==='REMOVED'&&e.complete);
  const p=r.payment,s=state.snapshot,id=p.gateway_payment_id!;
  requireProof(exactPixRemote(p,s,await get<InvoiceRemotePayment>('/payments/'+encodeURIComponent(id)),true));
  const listed=e.payments.filter(q=>q.id===id);
  requireProof(listed.length<=1&&listed.every(q=>exactPixRemote(p,s,q,true)));
  return {...e,payments:e.payments.filter(q=>q.id!==id)};
}
