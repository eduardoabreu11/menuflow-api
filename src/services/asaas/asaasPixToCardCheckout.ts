import type { Pool,PoolClient } from 'pg';
import {randomUUID} from 'node:crypto';
import {localOpenPixInvoice,provenOpenPixInvoice,inOpenInvoiceWindow} from './asaasOpenInvoicePaymentPolicy.js';
import type {InvoiceRemotePayment} from './asaasOpenInvoicePaymentPolicy.js';
import {replacementFor,withoutReplacement,requireRemovedReplacement,exactPixRemote,exactPixIdentity,requireProof} from './asaasOpenInvoiceReplacementEvidence.js';
import {verifyReturnedCardRemote} from './asaasReturnedCardProof.js';
import {configuredProductionPixOrigin} from './asaasPixProductionPilotPolicy.js';
import { validatePaymentMethodCheckoutLink } from './asaasCheckoutLink.js';
import { ownerLock,tx,lockRows,cols,compareIntent,recheck,reservePaymentMethodExecution } from './asaasPaymentMethodChangeIntent.js';
import type { IntentRow,IntentInput } from './asaasPaymentMethodChangeIntent.js';
import type { GatewayGet } from './asaasPaymentMethodChangeEvidence.js';
import { readChangeSnapshot,readChangeGatewayEvidence } from './asaasPaymentMethodChangeEvidence.js';
import type { RemotePayment,RemoteSubscription } from './asaasPaymentMethodChangePreview.js';
import { previewPaymentMethodChange } from './asaasPaymentMethodChangePreview.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHECKOUT=/^[A-Za-z0-9_-]{8,150}$/;
const PAY=/^pay_[A-Za-z0-9_]+$/;
const SUB=/^sub_[A-Za-z0-9_]+$/;
const paidStates=['CONFIRMED','RECEIVED'];
type Input={ownerId:string;intentId:string;expectedDue:string};
type Session={id:string;owner_user_id:string;subscription_id:string;restaurant_id:string;plan_id:string;amount:string;status:string;asaas_customer_id:string;asaas_subscription_id:string|null;asaas_checkout_id:string|null;checkout_url:string|null;unexpired:boolean};
type Binding={restaurant_id:string;plan_name:string;plan_id:string;next_due:string;today:string};
type CardPayment=RemotePayment & {originalDueDate?:string|null;paymentDate?:string|null;clientPaymentDate?:string|null;confirmedDate?:string|null;invoiceUrl?:string|null};
type CheckoutResponse={id?:string;link?:string};
type GatewayPost=(path:string,body:unknown)=>Promise<CheckoutResponse>;
// The historical repair worker expects precisely the six fields in its original
// rejection evidence. Keep that proof contract separate from current preflight.
const historicalRejectedFields=['phone','address','addressNumber','postalCode','province','city'] as const;
const customerFields=[...historicalRejectedFields,'email'] as const;
type CustomerField=typeof customerFields[number];
type Result={decision:'CHECKOUT_READY'|'WAIT_PAYMENT'|'CARD_SCHEDULED'|'APPLIED'|'REVIEW'|'CUSTOMER_DATA_REQUIRED'|'REJECTED_RECOVERED';intentId:string;checkoutId?:string;checkoutUrl?:string;paymentId?:string;remoteSubscriptionId?:string;nextDue?:string;reason?:string;reused?:boolean;missingFields?:CustomerField[];rejectedCheckoutLocalId?:string};
/** Only the HTTP adapter may instantiate this for a positively rejected
 * request; never for timeouts or persistence errors. No raw body or PII. */
export class CheckoutPostRejected extends Error {
  constructor(){super('Asaas rejeitou explicitamente o POST');this.name='CheckoutPostRejected';}
}
type RejectionEvidence={checkoutLocalId:string;customerId:string;http:400;code:'invalid_object';fields:readonly string[]};
const sessionCols='id,owner_user_id,subscription_id,restaurant_id,plan_id,amount::text,status,asaas_customer_id,asaas_subscription_id,asaas_checkout_id,checkout_url,(expires_at>NOW()) AS unexpired';
function amount(v:string|number):number{
  const s=String(v);if(!/^\d+(\.\d{1,2})?$/.test(s))return -1;
  const n=Math.round(Number(s)*100);return Number.isSafeInteger(n)&&n>0?n:-1;
}
function sameAmount(a:string|number,b:string|number){const c=amount(a);return c>0&&c===amount(b);}
function day(v:unknown):v is string{
  if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v))return false;
  const d=new Date(v+'T00:00:00Z');return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===v;
}
function scope(i:Input){
  if(!UUID.test(i.intentId)||!UUID.test(i.ownerId)||!day(i.expectedDue))throw new Error('Troca ou data invalida');
}
function input(i:Input):IntentInput{return {ownerId:i.ownerId,expectedDue:i.expectedDue,targetMethod:'CREDIT_CARD'};}
function callbackBase(raw:string){
  let u:URL;try{u=new URL(raw);}catch{throw new Error('Callback invalido');}
  if(u.protocol!=='https:'||u.username||u.password||u.port||!u.hostname.includes('.')||u.hostname==='127.0.0.1'||/^(\d+\.){3}\d+$/.test(u.hostname))throw new Error('Callback HTTPS publico obrigatorio');
  if(process.env.ASAAS_ENV==='production'&&u.origin!==configuredProductionPixOrigin())throw new Error('Callback Production divergente');
  return u.origin;
}
function callback(base:string,status:string,id:string){const url=new URL('/',base);url.searchParams.set('checkout',status);url.searchParams.set('session',id);return url.toString();}
function safeCheckoutLink(link:unknown,id:string){
  return validatePaymentMethodCheckoutLink(link,id);
}
async function getIntent(c:PoolClient,i:Input,lock=false){
  const r=await c.query<IntentRow>(`SELECT ${cols} FROM asaas_payment_method_changes WHERE id=$1 AND owner_user_id=$2${lock?' FOR UPDATE':''}`,[i.intentId,i.ownerId]);
  const a=r.rows[0];
  if(!a||a.from_method!=='PIX'||a.to_method!=='CREDIT_CARD'||a.target_due_date!==i.expectedDue||a.previous_asaas_subscription_id!==null)throw new Error('Intencao PIX-cartao divergente');
  return a;
}
async function session(c:PoolClient,a:IntentRow,lock=false){
  if(!a.checkout_session_id)return undefined;
  return (await c.query<Session>(`SELECT ${sessionCols} FROM asaas_checkout_sessions WHERE id=$1${lock?' FOR UPDATE':''}`,[a.checkout_session_id])).rows[0];
}
function bound(a:IntentRow,s:Session){
  return s.id===a.checkout_session_id&&s.owner_user_id===a.owner_user_id&&s.subscription_id===a.subscription_id&&
    s.asaas_customer_id===a.asaas_customer_id&&sameAmount(s.amount,a.amount);
}
async function markReview(c:PoolClient,i:Input,reason:string):Promise<Result>{
  await tx(c,async()=>{
    await c.query("UPDATE asaas_payment_method_changes SET status='REVIEW',updated_at=NOW() WHERE id=$1 AND owner_user_id=$2 AND status IN ('EXECUTING','REVIEW')",[i.intentId,i.ownerId]);
  });
  return {decision:'REVIEW',intentId:i.intentId,reason};
}
async function list<T>(get:GatewayGet,path:string):Promise<T[]>{
  const p=await get<{data:T[];hasMore:boolean}>(path);
  if(!Array.isArray(p?.data)||p.hasMore!==false||p.data.length>100||p.data.some(x=>!x||typeof x!=='object'))throw new Error('Listagem remota incompleta');
  return p.data;
}
async function customerSubscriptions(get:GatewayGet,customer:string){
  return list<RemoteSubscription>(get,'/subscriptions?'+new URLSearchParams({customer,limit:'100',offset:'0'}).toString());
}
async function missingCustomerFields(get:GatewayGet,customer:string):Promise<CustomerField[]>{
  if(!/^cus_[A-Za-z0-9_]+$/.test(customer))throw new Error('Cliente Asaas divergente');
  const data=await get<Record<string,unknown>>('/customers/'+encodeURIComponent(customer));
  if(!data||data.id!==customer||data.deleted===true)throw new Error('Cliente Asaas divergente');
  return customerFields.filter(k=>{
    const v=data[k];
    if(k==='city')return !(typeof v==='number'&&Number.isSafeInteger(v)&&v>0)&&!(typeof v==='string'&&/^\d+$/.test(v.trim())&&Number(v)>0);
    if(k==='addressNumber'&&typeof v==='number')return !Number.isFinite(v)||v<0;
    if(typeof v!=='string'||!v.trim())return true;
    if(k==='email')return v.length>254||v!==v.trim()||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
    if(k==='postalCode')return v.replace(/\D/g,'').length!==8;
    if(k==='phone')return v.replace(/\D/g,'').length<10;
    return false;
  });
}
async function hasCheckoutEvent(c:PoolClient,localId:string){
  return (await c.query(`SELECT 1 FROM asaas_webhook_events
    WHERE (payload->'checkout'->>'externalReference'=$1)
       OR (payload->'payment'->>'externalReference'=$1)
    LIMIT 1`,[localId])).rowCount!==0;
}
async function binding(c:PoolClient,a:IntentRow,requireActive:boolean):Promise<Binding>{
  const b=await c.query<Binding>(`SELECT s.restaurant_id,s.plan_name,p.id AS plan_id,
    (s.next_billing_date + interval '1 month')::date::text AS next_due,
    (NOW() AT TIME ZONE 'America/Fortaleza')::date::text AS today
    FROM subscriptions s JOIN restaurants r ON r.id=s.restaurant_id AND r.owner_user_id=s.owner_user_id
    JOIN plans p ON p.name=s.plan_name AND p.monthly_price=s.monthly_price AND p.is_active=true
    JOIN users u ON u.id=s.owner_user_id AND u.role='RESTAURANT_OWNER'
    WHERE s.id=$1 AND s.owner_user_id=$2 AND s.next_billing_date=$3::date AND s.monthly_price=$4::numeric
      AND u.asaas_customer_id=$5 AND s.asaas_subscription_id IS NULL AND s.billing_pause_state='RUNNING'
      AND s.status IN ('ACTIVE','OVERDUE') AND (NOT $6::boolean OR s.status='ACTIVE')
    LIMIT 2`,[a.subscription_id,a.owner_user_id,a.target_due_date,a.amount,a.asaas_customer_id,requireActive]);
  if(b.rows.length!==1||!b.rows[0]?.restaurant_id)throw new Error('Vinculo local de plano/assinatura divergente');
  return b.rows[0]!;
}
function existingResult(i:Input,a:IntentRow,s:Session):Result{
  if(!bound(a,s)||!s.asaas_checkout_id||!CHECKOUT.test(s.asaas_checkout_id))return {decision:'REVIEW',intentId:i.intentId,reason:'Vinculo do checkout incompleto; nao repetir POST'};
  if(s.status==='PENDING'&&s.unexpired&&s.checkout_url&&a.status==='EXECUTING')
    return {decision:'CHECKOUT_READY',intentId:i.intentId,checkoutId:s.asaas_checkout_id,checkoutUrl:safeCheckoutLink(s.checkout_url,s.asaas_checkout_id),reused:true};
  if(s.status==='PAID')return {decision:'WAIT_PAYMENT',intentId:i.intentId,checkoutId:s.asaas_checkout_id,reused:true,reason:'Checkout registrado como pago; ainda requer prova financeira'};
  return {decision:'REVIEW',intentId:i.intentId,checkoutId:s.asaas_checkout_id,reason:'Checkout em estado terminal/incerto; nao criar outro'};
}

/** Explicit Sandbox pilot only. Creates a hosted session, not a payment or subscription in Serviu. */
export async function startPixToCardCheckout(db:Pool,i:Input,get:GatewayGet,post:GatewayPost,callbackUrl:string):Promise<Result>{
  scope(i);const base=callbackBase(callbackUrl);
  // Initial read uses the same environment/owner lock as the intent service.
  const initial=await ownerLock(db,i.ownerId,c=>getIntent(c,i));
  if(initial.status==='REQUESTED'){
    // Fail before taking the durable execution guard if plan/callback/remote subscription is invalid.
    const missing=await ownerLock(db,i.ownerId,async c=>{
      const a=await getIntent(c,i);await binding(c,a,true);
      const subs=await customerSubscriptions(get,a.asaas_customer_id);
      if(subs.length!==0)throw new Error('Cliente possui recorrencia remota; revisar antes de reservar');
      return missingCustomerFields(get,a.asaas_customer_id);
    });
    if(missing.length)return {decision:'CUSTOMER_DATA_REQUIRED',intentId:i.intentId,missingFields:missing};
    await reservePaymentMethodExecution(db,input(i),i.intentId,get);
  }
  return ownerLock<Result>(db,i.ownerId,async c=>{
    const a=await getIntent(c,i);
    if(a.status==='APPLIED')return {decision:'APPLIED',intentId:i.intentId,reused:true};
    if(!['EXECUTING','REVIEW'].includes(a.status)||!a.checkout_session_id)throw new Error('Intencao nao executavel');
    const found=await session(c,a);
    if(found){
      try{
        const r=existingResult(i,a,found);
        return r.decision==='REVIEW'?await markReview(c,i,r.reason!):r;
      }catch{return markReview(c,i,'Link armazenado invalido; nao repetir POST');}
    }
    if(a.status==='REVIEW')return {decision:'REVIEW',intentId:i.intentId,reason:'Execucao incerta sem checkout; nao repetir POST'};
    let b:Binding;
    try{
      // No session row means this executor has not yet attempted POST. Recheck all local and remote evidence.
      const state=await tx(c,()=>readChangeSnapshot(c,i.ownerId),true);
      const replacement=await replacementFor(c,a,state);
      if(replacement){
        const evidence=await requireRemovedReplacement(state,replacement,await readChangeGatewayEvidence(state.snapshot,get),get);
        const preview=previewPaymentMethodChange(withoutReplacement(state,replacement),evidence);
        requireProof(preview.decision==='NO_COMPETING_CHARGE'&&preview.dueDate===i.expectedDue&&inOpenInvoiceWindow(state.snapshot.today,state.snapshot.due));
      }else{
        const evidence=await readChangeGatewayEvidence(state.snapshot,get);
        const preview=previewPaymentMethodChange(state.snapshot,evidence);
        requireProof(preview.decision==='NO_COMPETING_CHARGE'&&preview.dueDate===i.expectedDue&&preview.requestedMethod==='CREDIT_CARD');
      }
      const subs=await customerSubscriptions(get,a.asaas_customer_id);
      if(subs.length!==0)throw new Error('Recorrencia remota concorrente');
      // Revalidate after reservation, before a durable dispatch marker or POST.
      const missing=await missingCustomerFields(get,a.asaas_customer_id);
      if(missing.length){
        // A removed invoice belongs to this reservation until restored.
        if(replacement)return markReview(c,i,'Cadastro mudou apos remocao; restaurar PIX antes de liberar');
        // Same owner lock, exact claimed intent with no dispatch marker.
        await tx(c,async()=>{
          await recheck(c,input(i),state);
          const fresh=await getIntent(c,i,true);
          if(fresh.status!=='EXECUTING'||fresh.checkout_session_id!==a.checkout_session_id||!compareIntent(fresh,input(i),state)||await session(c,fresh,true))throw new Error('Reserva mudou');
          if(await hasCheckoutEvent(c,a.checkout_session_id!))throw new Error('Evento inesperado');
          const reset=await c.query(`UPDATE asaas_payment_method_changes SET status='REQUESTED',checkout_session_id=NULL,
            execution_reserved_at=NULL,updated_at=NOW() WHERE id=$1 AND status='EXECUTING'`,[a.id]);
          if(reset.rowCount!==1)throw new Error('Reserva mudou');
        });
        return {decision:'CUSTOMER_DATA_REQUIRED',intentId:i.intentId,missingFields:missing};
      }
      b=await tx(c,async()=>{
        await recheck(c,input(i),state);
        const fresh=await getIntent(c,i,true);
        if(fresh.status!=='EXECUTING'||fresh.checkout_session_id!==a.checkout_session_id||!compareIntent(fresh,input(i),state)||await session(c,fresh,true))throw new Error('Reserva mudou');
        requireProof(JSON.stringify(await replacementFor(c,fresh,state))===JSON.stringify(replacement));
        const local=await binding(c,fresh,true);
        // This row is the durable dispatch marker. Never retry POST if it exists.
        await c.query(`INSERT INTO asaas_checkout_sessions(id,owner_user_id,restaurant_id,plan_id,subscription_id,amount,
          asaas_customer_id,status,expires_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,'CREATING',NOW()+interval '60 minutes')`,
          [a.checkout_session_id,a.owner_user_id,local.restaurant_id,local.plan_id,a.subscription_id,a.amount,a.asaas_customer_id]);
        return local;
      });
    }catch{return markReview(c,i,'Preflight de execucao divergente; verificar reserva antes de agir');}
    let out:CheckoutResponse;
    try{
      out=await post('/checkouts',{
        customer:a.asaas_customer_id,billingTypes:['CREDIT_CARD'],chargeTypes:['RECURRENT'],minutesToExpire:60,
        externalReference:a.checkout_session_id,
        callback:{successUrl:callback(base,'success',a.checkout_session_id),cancelUrl:callback(base,'cancel',a.checkout_session_id),expiredUrl:callback(base,'expired',a.checkout_session_id)},
        items:[{name:/^Plano\s/i.test(b.plan_name)?b.plan_name:'Plano '+b.plan_name,description:'Assinatura mensal do Serviu',quantity:1,value:amount(a.amount)/100}],
        subscription:{cycle:'MONTHLY',nextDueDate:a.target_due_date},
      });
    }catch(e){
      if(e instanceof CheckoutPostRejected){
        // Explicit gateway rejection only; do not release the financial guard automatically.
        try{
          await tx(c,async()=>{
            await lockRows(c,a.owner_user_id,a.subscription_id);
            const fresh=await getIntent(c,i,true),s=await session(c,fresh,true);
            if(fresh.status!=='EXECUTING'||!s||!bound(fresh,s)||s.status!=='CREATING'||s.asaas_checkout_id||s.asaas_subscription_id||s.checkout_url||await hasCheckoutEvent(c,s.id))throw new Error('Rejeicao com estado local divergente');
            const r=await c.query("UPDATE asaas_checkout_sessions SET status='FAILED',updated_at=NOW() WHERE id=$1 AND status='CREATING'",[s.id]);
            if(r.rowCount!==1)throw new Error('Marcador mudou');
            const marked=await c.query("UPDATE asaas_payment_method_changes SET status='REVIEW',updated_at=NOW() WHERE id=$1 AND status='EXECUTING'",[a.id]);
            if(marked.rowCount!==1)throw new Error('Intencao mudou');
          });
          return {decision:'REVIEW',intentId:i.intentId,rejectedCheckoutLocalId:a.checkout_session_id,reason:'POST rejeitado explicitamente pelo Asaas; checkout FAILED; exige recuperacao'};
        }catch{return markReview(c,i,'Rejeicao Asaas com persistencia inconclusiva; nao repetir checkout');}
      }
      return markReview(c,i,'POST inconclusivo; nao repetir checkout');
    }
    try{
      if(typeof out?.id!=='string'||!CHECKOUT.test(out.id))throw new Error('ID remoto ausente');
      // Persist positive remote ID before checking the display link.
      await tx(c,async()=>{
        await lockRows(c,a.owner_user_id,a.subscription_id);
        const fresh=await getIntent(c,i,true),s=await session(c,fresh,true);
        if(fresh.status!=='EXECUTING'||!s||!bound(fresh,s)||!['CREATING','PENDING','PAID'].includes(s.status)||
          (s.asaas_checkout_id&&s.asaas_checkout_id!==out.id)||s.asaas_subscription_id)throw new Error('Checkout local mudou');
        const r=await c.query("UPDATE asaas_checkout_sessions SET asaas_checkout_id=$2,updated_at=NOW() WHERE id=$1",[s.id,out.id]);
        if(r.rowCount!==1)throw new Error('Marcador mudou');
      });
      const link=safeCheckoutLink(out.link,out.id);
      const saved=await tx(c,async()=>{
        await lockRows(c,a.owner_user_id,a.subscription_id);
        const fresh=await getIntent(c,i,true),s=await session(c,fresh,true);
        if(fresh.status!=='EXECUTING'||!s||!bound(fresh,s)||!['CREATING','PENDING','PAID'].includes(s.status)||
          s.asaas_checkout_id!==out.id||s.asaas_subscription_id)throw new Error('Checkout local mudou');
        const r=await c.query<Session>(`UPDATE asaas_checkout_sessions SET asaas_checkout_id=$2,checkout_url=$3,
          status=CASE WHEN status='CREATING' THEN 'PENDING' ELSE status END,updated_at=NOW() WHERE id=$1 RETURNING ${sessionCols}`,[s.id,out.id,link]);
        return r.rows[0]!;
      });
      const r=existingResult(i,a,saved);return {...r,reused:false};
    }catch{return markReview(c,i,'Resposta, link ou persistencia inconclusiva; nao repetir checkout');}
  });
}

/** Operator-assisted recovery ONLY of the supplied, positively rejected
 * validation request. The CLI pins the evidence to the known Sandbox log.
 * Empty financial lists are additional checks, never standalone proof. */
export async function recoverRejectedPixToCardCheckout(db:Pool,i:Input,proof:RejectionEvidence,get:GatewayGet):Promise<Result>{
  scope(i);
  if(!UUID.test(proof.checkoutLocalId)||!/^cus_[A-Za-z0-9_]+$/.test(proof.customerId)||proof.http!==400||
    proof.code!=='invalid_object'||proof.fields.length!==historicalRejectedFields.length||
    !historicalRejectedFields.every(k=>proof.fields.includes(k)))throw new Error('Evidencia de rejeicao divergente');
  return ownerLock<Result>(db,i.ownerId,async c=>{
    const a=await getIntent(c,i);
    if((await c.query("SELECT 1 FROM payments WHERE gateway_response->>'pixSwitchIntentId'=$1 LIMIT 1",[a.id])).rowCount)throw new Error('Recuperar fatura PIX pela operacao de retorno');
    if(a.asaas_customer_id!==proof.customerId)throw new Error('Cliente da rejeicao divergente');
    // Read the historic session by its exact UUID, not by a new reservation.
    const old=(await c.query<Session>(`SELECT ${sessionCols} FROM asaas_checkout_sessions WHERE id=$1`,[proof.checkoutLocalId])).rows[0];
    if(!old||old.owner_user_id!==a.owner_user_id||old.subscription_id!==a.subscription_id||
      old.asaas_customer_id!==a.asaas_customer_id||!sameAmount(old.amount,a.amount)||
      !['CREATING','FAILED'].includes(old.status)||old.asaas_checkout_id!==null||old.asaas_subscription_id!==null||old.checkout_url!==null)
      throw new Error('Sessao rejeitada divergente');
    if(a.checkout_session_id!==proof.checkoutLocalId){
      // Replay of this *specific* evidence never resets a later attempt.
      if(old.status==='FAILED'&&['REQUESTED','EXECUTING','REVIEW','APPLIED'].includes(a.status))
        return {decision:'REJECTED_RECOVERED',intentId:i.intentId,rejectedCheckoutLocalId:old.id,reused:true};
      throw new Error('Reserva da rejeicao divergente');
    }
    if(a.status!=='REVIEW'||await hasCheckoutEvent(c,old.id))throw new Error('Estado ou evento da rejeicao divergente');
    const b=await binding(c,a,true);
    if(b.restaurant_id!==old.restaurant_id||b.plan_id!==old.plan_id)throw new Error('Vinculo da rejeicao divergente');
    const missing=await missingCustomerFields(get,a.asaas_customer_id);
    if(missing.length)return {decision:'CUSTOMER_DATA_REQUIRED',intentId:i.intentId,missingFields:missing};
    const state=await tx(c,()=>readChangeSnapshot(c,i.ownerId),true);
    if(!compareIntent(a,input(i),state)||state.snapshot.conflictingCheckouts!==(old.status==='CREATING'?1:0))throw new Error('Checkout concorrente ou estado divergente');
    const evidence=await readChangeGatewayEvidence(state.snapshot,get);
    const preview=previewPaymentMethodChange({...state.snapshot,conflictingCheckouts:0},evidence);
    if(preview.decision!=='NO_COMPETING_CHARGE'||preview.dueDate!==i.expectedDue||preview.requestedMethod!=='CREDIT_CARD'||
      (await customerSubscriptions(get,a.asaas_customer_id)).length!==0)
      throw new Error('Cobranca ou recorrencia concorrente; preservar REVIEW');
    return tx<Result>(c,async()=>{
      await recheck(c,input(i),state);
      const fresh=await getIntent(c,i,true),s=await session(c,fresh,true);
      if(fresh.status!=='REVIEW'||fresh.checkout_session_id!==old.id||!s||!bound(fresh,s)||JSON.stringify(s)!==JSON.stringify(old)||
        !compareIntent(fresh,input(i),state)||await hasCheckoutEvent(c,old.id))throw new Error('Estado ou evento da rejeicao mudou');
      const local=await binding(c,fresh,true);
      if(local.restaurant_id!==old.restaurant_id||local.plan_id!==old.plan_id)throw new Error('Vinculo da rejeicao mudou');
      const marked=await c.query("UPDATE asaas_checkout_sessions SET status='FAILED',updated_at=NOW() WHERE id=$1 AND status IN ('CREATING','FAILED')",[old.id]);
      if(marked.rowCount!==1)throw new Error('Marcador rejeitado mudou');
      // Preserve the FAILED checkout row. The 024 schema permits REQUESTED
      // only without a reserved UUID; the next claim generates a fresh UUID.
      const reset=await c.query(`UPDATE asaas_payment_method_changes SET status='REQUESTED',
        checkout_session_id=NULL,execution_reserved_at=NULL,updated_at=NOW()
        WHERE id=$1 AND status='REVIEW' AND checkout_session_id=$2`,[a.id,old.id]);
      if(reset.rowCount!==1)throw new Error('Intencao mudou');
      return {decision:'REJECTED_RECOVERED',intentId:i.intentId,rejectedCheckoutLocalId:old.id,reused:false};
    });
  });
}
function isTargetPayment(p:CardPayment,a:IntentRow,s:Session){
  return PAY.test(p.id)&&p.checkoutSession===s.asaas_checkout_id&&p.customer===a.asaas_customer_id&&
    p.billingType==='CREDIT_CARD'&&typeof p.subscription==='string'&&SUB.test(p.subscription)&&
    p.dueDate===a.target_due_date&&(!p.originalDueDate||p.originalDueDate===a.target_due_date)&&
    p.deleted!==true&&sameAmount(p.value,a.amount);
}
/** Gateway GET only. Record a positively linked scheduled payment as PENDING;
 * keep the PIX access period and durable reservation until actual payment proof.
 * Atomically promote the same payment and bind the recurrence when paid.
 * Explicit CLI for the pilot: no dependency on a webhook being delivered to localhost.
 * Never creates another checkout or modifies/cancels any remote payment/recurrence.
 */
export async function reconcilePixToCardCheckout(db:Pool,i:Input,get:GatewayGet):Promise<Result>{
  scope(i);
  return ownerLock<Result>(db,i.ownerId,async c=>{
    const a=await getIntent(c,i);
    if(a.status==='APPLIED')return {decision:'APPLIED',intentId:i.intentId,reused:true};
    if(!['EXECUTING','REVIEW'].includes(a.status))throw new Error('Intencao ainda nao executada');
    const s=await session(c,a);
    if(!s||!bound(a,s)||!s.asaas_checkout_id||!CHECKOUT.test(s.asaas_checkout_id)||s.asaas_subscription_id)
      return markReview(c,i,'Checkout local sem vinculo remoto comprovado');
    if(!['CREATING','PENDING','PAID'].includes(s.status))
      return markReview(c,i,'Checkout terminal; exige revisao da recorrencia antes de liberar PIX');
    try{
      const b=await binding(c,a,false);
      if(b.restaurant_id!==s.restaurant_id||b.plan_id!==s.plan_id)throw new Error('Plano ou restaurante divergiu');
      const state=await tx(c,()=>readChangeSnapshot(c,i.ownerId),true);
      const replacement=await replacementFor(c,a,state);
      const snap=withoutReplacement(state,replacement);
      if(!compareIntent(a,input(i),state)||snap.conflictingCheckouts!==1||snap.localPayments.length>1||
        !['ACTIVE','OVERDUE'].includes(snap.status)||snap.pause!=='RUNNING'||!snap.priorPix||snap.priorPix.status!=='PAID'||!snap.priorPix.paid)
        throw new Error('Estado local divergiu');
      const evidence=await requireRemovedReplacement(state,replacement,await readChangeGatewayEvidence(state.snapshot,get),get);
      const old=evidence.priorPix,prior=snap.priorPix;
      if(!evidence.complete||!old||old.id!==prior.gateway_payment_id||old.customer!==a.asaas_customer_id||
        old.billingType!=='PIX'||old.externalReference!==prior.id||old.subscription||old.checkoutSession||
        old.dueDate!==prior.due||old.deleted===true||!paidStates.includes(old.status)||!sameAmount(old.value,prior.amount))
        throw new Error('Periodo PIX anterior nao comprovado');
      const all=evidence.payments;
      const listed=await list<CardPayment>(get,'/payments?'+new URLSearchParams({checkoutSession:s.asaas_checkout_id,limit:'100',offset:'0'}).toString());
      const subs=await customerSubscriptions(get,a.asaas_customer_id);
      if(all.length===0&&listed.length===0&&subs.length===0&&snap.localPayments.length===0){
        if(s.status==='PAID')return markReview(c,i,'Evento PAID sem cobranca visivel; aguardar conciliacao');
        return {decision:'WAIT_PAYMENT',intentId:i.intentId,checkoutId:s.asaas_checkout_id,reason:'Nenhuma cobranca do checkout disponivel'};
      }
      // The Sandbox checkoutSession filter can return an empty list even when
      // the complete customer listing exposes the exact checkout relationship.
      // Never fall back to proximity by date or amount alone.
      const target=all.filter(p=>isTargetPayment(p,a,s));
      if(target.length!==1||new Set(listed.map(q=>q.id)).size!==listed.length||
        listed.some(q=>!all.some(r=>r.id===q.id&&r.customer===q.customer&&r.subscription===q.subscription&&r.checkoutSession===q.checkoutSession)||
          q.customer!==a.asaas_customer_id||q.checkoutSession!==s.asaas_checkout_id||q.subscription!==target[0]?.subscription||
          q.billingType!=='CREDIT_CARD'||q.deleted===true))
        throw new Error('Listagens do cliente e checkout divergentes');
      const p=await get<CardPayment>('/payments/'+encodeURIComponent(target[0]!.id));
      if(!p||p.id!==target[0]!.id||!isTargetPayment(p,a,s)||p.subscription!==target[0]!.subscription)
        throw new Error('Pagamento remoto divergente');
      const paid=paidStates.includes(p.status);
      const scheduled=p.status==='PENDING'&&p.dueDate>=b.today;
      if(!paid&&!scheduled){
        if(['PENDING','OVERDUE','AWAITING_RISK_ANALYSIS','AUTHORIZED'].includes(p.status))
          return {decision:'WAIT_PAYMENT',intentId:i.intentId,checkoutId:s.asaas_checkout_id,paymentId:p.id,reason:'Pagamento ainda nao confirmado'};
        throw new Error('Status remoto exige revisao');
      }
      const paidAt=paid?(p.paymentDate??p.clientPaymentDate??p.confirmedDate):null;
      if(paid&&(!day(paidAt)||paidAt>b.today))throw new Error('Data real de pagamento ausente ou divergente');
      if(scheduled&&(p.paymentDate||p.clientPaymentDate||p.confirmedDate))throw new Error('Pagamento pendente com data de baixa');
      const remote=await get<RemoteSubscription>('/subscriptions/'+encodeURIComponent(p.subscription!));
      if(!remote||remote.id!==p.subscription||remote.customer!==a.asaas_customer_id||remote.billingType!=='CREDIT_CARD'||
        remote.cycle!=='MONTHLY'||remote.status!=='ACTIVE'||remote.deleted===true||!sameAmount(remote.value,a.amount)||
        !day(remote.nextDueDate)||remote.nextDueDate<b.next_due||(scheduled&&remote.nextDueDate!==b.next_due))
        throw new Error('Recorrencia remota divergente');
      if(subs.length!==1||subs[0]?.id!==remote.id||subs[0]?.customer!==a.asaas_customer_id||subs[0]?.status!=='ACTIVE'||
        subs[0]?.deleted===true||subs[0]?.billingType!==remote.billingType||subs[0]?.cycle!==remote.cycle||
        !sameAmount(subs[0]!.value,remote.value)||subs[0]?.nextDueDate!==remote.nextDueDate)
        throw new Error('Outra recorrencia remota ou listagem incompleta');
      const current=all.filter(q=>day(q.dueDate)&&q.dueDate.slice(0,7)===a.target_due_date.slice(0,7));
      if(current.length!==1||current[0]?.id!==p.id||(paid?!paidStates.includes(current[0].status):current[0].status!=='PENDING')||
        new Set(all.map(q=>q.id)).size!==all.length||
        all.some(q=>!PAY.test(q.id)||!day(q.dueDate)||q.dueDate<a.target_due_date||q.customer!==a.asaas_customer_id||
          q.billingType!=='CREDIT_CARD'||q.subscription!==remote.id||q.deleted===true||!sameAmount(q.value,a.amount)))
        throw new Error('Cobranca concorrente ou listagem remota divergente');
      const existing=snap.localPayments[0];
      if(existing&&(!existing.owned||existing.provider!=='ASAAS'||existing.gateway_payment_id!==p.id||
        existing.due!==a.target_due_date||!sameAmount(existing.amount,a.amount)||existing.status!=='PENDING'||existing.paid||
        existing.gateway_status!=='PENDING'||existing.origin!=='SERVIU_CARD_METHOD_CHANGE_V1'||existing.stage!=='SCHEDULED'))
        throw new Error('Cobranca local concorrente ou sem prova de agendamento');
      return await tx<Result>(c,async()=>{
        await lockRows(c,a.owner_user_id,a.subscription_id);
        const fresh=await getIntent(c,i,true),checkout=await session(c,fresh,true);
        const latest=await readChangeSnapshot(c,i.ownerId);
        const local=await binding(c,fresh,false);
        if(!['EXECUTING','REVIEW'].includes(fresh.status)||fresh.checkout_session_id!==a.checkout_session_id||
          !checkout||!bound(fresh,checkout)||checkout.asaas_checkout_id!==s.asaas_checkout_id||checkout.asaas_subscription_id||
          !['CREATING','PENDING','PAID'].includes(checkout.status)||checkout.restaurant_id!==b.restaurant_id||checkout.plan_id!==b.plan_id||
          JSON.stringify(latest)!==JSON.stringify(state)||JSON.stringify(local)!==JSON.stringify(b)||!compareIntent(fresh,input(i),latest))
          throw new Error('Vinculo mudou durante GET');
        requireProof(JSON.stringify(await replacementFor(c,fresh,latest))===JSON.stringify(replacement));
        const meta=JSON.stringify({
          origin:'SERVIU_CARD_METHOD_CHANGE_V1',stage:paid?'LINKED':'SCHEDULED',intentId:a.id,id:p.id,
          customer:p.customer,subscription:remote.id,checkoutSession:s.asaas_checkout_id,billingType:p.billingType,
          value:p.value,status:p.status,dueDate:p.dueDate,originalDueDate:p.originalDueDate??null,paymentDate:paidAt,
        });
        if(existing){
          // Validate the complete reserved binding under the row lock; snapshot
          // projection alone does not include all gateway metadata.
          const matched=await c.query(`SELECT id FROM payments WHERE id=$1 AND owner_user_id=$2 AND
            restaurant_id=$3 AND subscription_id=$4 AND amount=$5::numeric AND due_date=$6::date
            AND status='PENDING' AND paid_at IS NULL AND gateway_provider='ASAAS' AND gateway_payment_id=$7
            AND gateway_status='PENDING' AND gateway_response @> $8::jsonb FOR UPDATE`,
            [existing.id,a.owner_user_id,b.restaurant_id,a.subscription_id,a.amount,a.target_due_date,p.id,JSON.stringify({
              origin:'SERVIU_CARD_METHOD_CHANGE_V1',stage:'SCHEDULED',intentId:a.id,id:p.id,customer:a.asaas_customer_id,
              subscription:remote.id,checkoutSession:s.asaas_checkout_id,billingType:'CREDIT_CARD',dueDate:a.target_due_date,
              status:'PENDING',paymentDate:null,value:p.value,
            })]);
          if(matched.rowCount!==1)throw new Error('Marcador local de agendamento divergente');
          if(paid){
            const promoted=await c.query(`UPDATE payments SET status='PAID',paid_at=$2::date::timestamptz,
              gateway_status=$3,gateway_response=$4::jsonb,gateway_updated_at=NOW() WHERE id=$1 AND status='PENDING' AND paid_at IS NULL`,
              [existing.id,paidAt,p.status,meta]);
            if(promoted.rowCount!==1)throw new Error('Pagamento agendado mudou');
          }
        }else{
          const inserted=await c.query(`INSERT INTO payments(owner_user_id,restaurant_id,subscription_id,amount,due_date,status,paid_at,gateway_provider,
            gateway_payment_id,gateway_status,gateway_response,gateway_created_at,gateway_updated_at)
            VALUES($1,$2,$3,$4,$5::date,$6,$7::date::timestamptz,'ASAAS',$8,$9,$10::jsonb,NOW(),NOW())`,
            [a.owner_user_id,b.restaurant_id,a.subscription_id,a.amount,a.target_due_date,paid?'PAID':'PENDING',paidAt,p.id,p.status,meta]);
          if(inserted.rowCount!==1)throw new Error('Pagamento nao registrado');
        }
        if(scheduled){
          // Do not claim CHECKOUT_PAID, change access, attach recurrence to the
          // legacy subscription or release the no-competing-PIX database guard.
          if(fresh.status==='REVIEW'){
            const restored=await c.query("UPDATE asaas_payment_method_changes SET status='EXECUTING',updated_at=NOW() WHERE id=$1 AND status='REVIEW'",[a.id]);
            if(restored.rowCount!==1)throw new Error('Intencao mudou');
          }
          return {decision:'CARD_SCHEDULED',intentId:i.intentId,checkoutId:s.asaas_checkout_id!,paymentId:p.id,
            remoteSubscriptionId:remote.id,nextDue:a.target_due_date,reused:!!existing};
        }
        const updated=await c.query(`UPDATE subscriptions SET asaas_subscription_id=$2,next_billing_date=$3::date,status='ACTIVE',updated_at=NOW()
          WHERE id=$1 AND owner_user_id=$4 AND asaas_subscription_id IS NULL AND next_billing_date=$5::date AND billing_pause_state='RUNNING'`,
          [a.subscription_id,remote.id,b.next_due,a.owner_user_id,a.target_due_date]);
        if(updated.rowCount!==1)throw new Error('Assinatura mudou');
        const linked=await c.query(`UPDATE asaas_checkout_sessions SET asaas_subscription_id=$2,status='PAID',updated_at=NOW()
          WHERE id=$1 AND asaas_subscription_id IS NULL AND subscription_id=$3 AND asaas_checkout_id=$4`,
          [s.id,remote.id,a.subscription_id,s.asaas_checkout_id]);
        if(linked.rowCount!==1)throw new Error('Checkout mudou');
        const done=await c.query("UPDATE asaas_payment_method_changes SET status='APPLIED',resolved_at=NOW(),updated_at=NOW() WHERE id=$1 AND status IN ('EXECUTING','REVIEW')",[a.id]);
        if(done.rowCount!==1)throw new Error('Intencao mudou');
        return {decision:'APPLIED',intentId:i.intentId,checkoutId:s.asaas_checkout_id!,paymentId:p.id,nextDue:b.next_due};
      });
    }catch{return markReview(c,i,'Prova de pagamento/recorrencia ou vinculo inconclusivo; nenhuma troca aplicada');}
  });
}

type OpenChoice={subscriptionId:string;due:string;amount:string};
type OpenGateway={get:GatewayGet;post:GatewayPost;remove:(path:string)=>Promise<unknown>;callbackUrl:string};
type OpenResult=Result|{decision:'READY'|'PIX_RETURNED'|'PIX_PAID'|'INVOICE_NOT_OPEN';intentId?:string;nextDue?:string};
async function eligibleOpen(c:PoolClient,owner:string,choice:OpenChoice,g:OpenGateway){
  callbackBase(g.callbackUrl);
  const state=await tx(c,()=>readChangeSnapshot(c,owner),true),s=state.snapshot;
  requireProof(state.subscriptionId===choice.subscriptionId&&s.due===choice.due&&s.amount===choice.amount);
  const p=localOpenPixInvoice(s);requireProof(p);
  const evidence=await readChangeGatewayEvidence(s,g.get);
  const individual=await g.get<InvoiceRemotePayment>('/payments/'+encodeURIComponent(p.gateway_payment_id!));
  requireProof(provenOpenPixInvoice(s,evidence,individual,previewPaymentMethodChange(s,evidence).decision));
  requireProof((await customerSubscriptions(g.get,s.customer)).length===0);
  const a:IntentRow={id:randomUUID(),owner_user_id:owner,subscription_id:state.subscriptionId,target_due_date:s.due,
    from_method:'PIX',to_method:'CREDIT_CARD',amount:s.amount,asaas_customer_id:s.customer,previous_asaas_subscription_id:null,
    prior_pix_payment_id:s.priorPix!.id,checkout_session_id:randomUUID(),status:'EXECUTING'};
  const b=await binding(c,a,true);
  const local=await c.query(`SELECT 1 FROM payments WHERE id=$1 AND restaurant_id=$2 AND owner_user_id=$3
    AND status='PENDING' AND paid_at IS NULL AND NOT (gateway_response ? 'pixCancellationRequestedAt')
    AND NOT (gateway_response ? 'pixRenewalAppliedAt')`,[p.id,b.restaurant_id,owner]);
  requireProof(local.rowCount===1);
  requireProof(!(await c.query('SELECT 1 FROM users WHERE asaas_customer_id=$1 AND id<>$2 LIMIT 1',[s.customer,owner])).rowCount);
  requireProof(!(await c.query("SELECT 1 FROM asaas_payment_method_changes WHERE owner_user_id=$1 AND status IN ('REQUESTED','EXECUTING','REVIEW')",[owner])).rowCount);
  return {state,p,a,b,missing:await missingCustomerFields(g.get,s.customer)};
}
/** The public flow has one durable reservation and exactly one DELETE attempt.
 * The historic paid PIX, subscription, base date and access are never written.
 * No checkout is dispatched until the exact open invoice is positively removed. */
export async function startOpenInvoicePixToCard(db:Pool,owner:string,choice:OpenChoice,g:OpenGateway,action:'preview'|'confirm'):Promise<OpenResult>{
  const out=await ownerLock<{decision:'READY'|'DISPATCH'|'REVIEW';id:string}|{decision:'CUSTOMER_DATA_REQUIRED';id:string;missing:CustomerField[]}>(db,owner,async c=>{
    const {state,p,a,b,missing}=await eligibleOpen(c,owner,choice,g);
    if(missing.length)return {decision:'CUSTOMER_DATA_REQUIRED' as const,id:a.id,missing};
    if(action==='preview')return {decision:'READY' as const,id:a.id};
    const i={ownerId:owner,intentId:a.id,expectedDue:a.target_due_date};
    await tx(c,async()=>{
      await recheck(c,input(i),state);
      requireProof(JSON.stringify(await binding(c,a,true))===JSON.stringify(b));
      requireProof(!(await c.query('SELECT 1 FROM users WHERE asaas_customer_id=$1 AND id<>$2 LIMIT 1',[a.asaas_customer_id,owner])).rowCount);
      const reserved=await c.query(`INSERT INTO asaas_payment_method_changes(id,owner_user_id,subscription_id,target_due_date,from_method,to_method,amount,
        asaas_customer_id,prior_pix_payment_id,checkout_session_id,status,execution_reserved_at)
        VALUES($1,$2,$3,$4::date,'PIX','CREDIT_CARD',$5,$6,$7,$8,'EXECUTING',NOW())`,
        [a.id,owner,a.subscription_id,a.target_due_date,a.amount,a.asaas_customer_id,a.prior_pix_payment_id,a.checkout_session_id]);
      requireProof(reserved.rowCount===1);
      const marked=await c.query(`UPDATE payments SET gateway_response=gateway_response||
        jsonb_build_object('pixSwitchIntentId',$2::text,'pixSwitchCheckoutLocalId',$3::text,
        'pixSwitchPhase','DELETE_REQUESTED','pixCancellationRequestedAt',NOW()::text),gateway_updated_at=NOW()
        WHERE id=$1 AND restaurant_id=$4 AND owner_user_id=$5 AND subscription_id=$6
        AND status='PENDING' AND gateway_status='PENDING' AND paid_at IS NULL
        AND NOT (gateway_response ? 'pixCancellationRequestedAt') AND NOT (gateway_response ? 'pixRenewalAppliedAt')`,
        [p.id,a.id,a.checkout_session_id,b.restaurant_id,owner,a.subscription_id]);
      requireProof(marked.rowCount===1);
    });
    try{
      const path='/payments/'+encodeURIComponent(p.gateway_payment_id!);
      // Re-read immediately before the one remote DELETE. Never delete paid PIX.
      const individual=await g.get<InvoiceRemotePayment>(path);
      requireProof(exactPixRemote(p,state.snapshot,individual,false)&&individual.status==='PENDING');
      try{await g.remove(path);}catch{/* a lost response is reconciled, never retried */}
      const r=await g.get<InvoiceRemotePayment>(path);
      requireProof(exactPixRemote(p,state.snapshot,r,true));
      const evidence=await readChangeGatewayEvidence(state.snapshot,g.get);
      requireProof(evidence.complete&&evidence.payments.length<=1&&evidence.payments.every(x=>exactPixRemote(p,state.snapshot,x,true)));
      await tx(c,async()=>{
        await recheck(c,input(i),state);
        const fresh=await getIntent(c,i,true);
        const marker=await replacementFor(c,fresh,state);
        requireProof(fresh.status==='EXECUTING'&&fresh.checkout_session_id===a.checkout_session_id&&marker?.meta.pixSwitchPhase==='DELETE_REQUESTED'&&marker.payment.id===p.id);
        const marked=await c.query(`UPDATE payments SET status='CANCELED',gateway_status='DELETED',
          gateway_response=gateway_response||jsonb_build_object('pixSwitchPhase','REMOVED','pixCancellationConfirmedAt',NOW()::text),
          gateway_updated_at=NOW() WHERE id=$1 AND status='PENDING' AND paid_at IS NULL`,[p.id]);
        requireProof(marked.rowCount===1);
      });
      return {decision:'DISPATCH' as const,id:a.id};
    }catch{
      await markReview(c,i,'Remocao PIX inconclusiva; nao repetir DELETE nem gerar checkout');
      return {decision:'REVIEW' as const,id:a.id};
    }
  });
  if(out.decision==='READY')return {decision:'READY'};
  if(out.decision==='CUSTOMER_DATA_REQUIRED')return {decision:out.decision,intentId:out.id,missingFields:out.missing};
  if(out.decision!=='DISPATCH')return {decision:'REVIEW',intentId:out.id};
  const i={ownerId:owner,intentId:out.id,expectedDue:choice.due};
  const result=await startPixToCardCheckout(db,i,g.get,g.post,g.callbackUrl);
  // Explicit rejection or a pre-dispatch failure is recoverable. Never retry
  // checkout POST. If dispatch is uncertain the return leaves REVIEW intact.
  if(result.decision==='REVIEW'||result.decision==='CUSTOMER_DATA_REQUIRED'){
    const returned=await returnOpenInvoiceToPix(db,i,g,'reconcile');
    if(returned.decision==='PIX_RETURNED'||returned.decision==='PIX_PAID')return returned;
  }
  return result;
}

/** Recover the *same* payment, never create a replacement charge. For a known
 * checkout require authenticated terminal event, or a proved scheduled-card
 * cancellation. An ambiguous checkout creation remains guarded. */
export async function returnOpenInvoiceToPix(db:Pool,i:Input,g:OpenGateway,action:'cancel'|'reconcile'):Promise<OpenResult>{
  const r=await recoverOpenInvoice(db,i,g,action);
  if(r.decision!=='RESTORE_SENT')return r;
  const next=await recoverOpenInvoice(db,i,g,'reconcile');
  if(next.decision==='RESTORE_SENT')return {decision:'REVIEW',intentId:i.intentId};
  return next;
}
async function recoverOpenInvoice(db:Pool,i:Input,g:OpenGateway,action:'cancel'|'reconcile'):Promise<OpenResult|{decision:'RESTORE_SENT';intentId:string}>{
  scope(i);
  return ownerLock<OpenResult|{decision:'RESTORE_SENT';intentId:string}>(db,i.ownerId,async c=>{
    const a=await getIntent(c,i);
    if(a.status==='CANCELED')return {decision:'PIX_RETURNED',intentId:i.intentId,nextDue:i.expectedDue};
    if(!['EXECUTING','REVIEW'].includes(a.status))return {decision:'REVIEW',intentId:i.intentId};
    try{
      const state=await tx(c,()=>readChangeSnapshot(c,i.ownerId),true),snap=state.snapshot;
      requireProof(compareIntent(a,input(i),state)&&['ACTIVE','OVERDUE'].includes(snap.status)&&snap.pause==='RUNNING');
      const r=await replacementFor(c,a,state);requireProof(r);
      requireProof(!(await c.query('SELECT 1 FROM users WHERE asaas_customer_id=$1 AND id<>$2 LIMIT 1',[a.asaas_customer_id,a.owner_user_id])).rowCount);
      const p=r.payment,path='/payments/'+encodeURIComponent(p.gateway_payment_id!);
      const s=await session(c,a);
      const events=await c.query<{event_name:string;exact:boolean}>(`SELECT event_name,
        ((payload->'checkout'->>'externalReference')=$1 AND (payload->'checkout'->>'id')=$2
          AND (payload->'checkout'->>'customer' IS NULL OR payload->'checkout'->>'customer'=$3)) IS TRUE AS exact
        FROM asaas_webhook_events WHERE payload->'checkout'->>'externalReference'=$1
          OR payload->'checkout'->>'id'=$2 OR payload->'payment'->>'externalReference'=$1`,[a.checkout_session_id,s?.asaas_checkout_id??null,a.asaas_customer_id]);
      const other=snap.localPayments.filter(x=>x.id!==p.id);
      let canceledCard:{id:string;paymentId:string;subscriptionId:string;checkoutId:string}|null=null;
      if(other.length===1&&s&&s.asaas_checkout_id){
        const local=other[0]!;
        const match=(await c.query<{meta:Record<string,unknown>}>(`SELECT gateway_response AS meta FROM payments WHERE id=$1 AND owner_user_id=$2 AND subscription_id=$3
          AND restaurant_id=$4 AND amount=$5::numeric AND due_date=$6::date AND gateway_provider='ASAAS'
          AND status='CANCELED' AND gateway_status='DELETED' AND paid_at IS NULL`,[local.id,a.owner_user_id,a.subscription_id,s.restaurant_id,a.amount,a.target_due_date])).rows[0]?.meta;
        requireProof(match&&local.owned&&match.origin==='SERVIU_CARD_METHOD_CHANGE_V1'&&match.stage==='CARD_CANCEL_CONFIRMED'&&
          match.intentId===a.id&&match.id===local.gateway_payment_id&&match.customer===a.asaas_customer_id&&match.checkoutSession===s.asaas_checkout_id&&
          match.cancellationCheckoutLocalId===s.id&&match.deleted===true&&match.status==='DELETED'&&match.paymentDate===null&&
          typeof match.cardCancelConfirmedAt==='string'&&typeof match.subscription==='string'&&SUB.test(match.subscription));
        requireProof((await c.query("SELECT 1 FROM asaas_checkout_sessions WHERE id=$1 AND checkout_url IS NULL AND expires_at<NOW()-INTERVAL '1 hour'",[s.id])).rowCount===1);
        canceledCard={id:local.id,paymentId:local.gateway_payment_id!,subscriptionId:match.subscription,checkoutId:s.asaas_checkout_id};
      }else requireProof(other.length===0);
      // No dispatch marker or explicit HTTP 400 marker is positive local proof.
      // A CREATING row with no remote ID may have reached Asaas: never restore.
      const noDispatch=!s&&events.rowCount===0&&snap.conflictingCheckouts===0;
      const rejected=!!s&&bound(a,s)&&s.status==='FAILED'&&!s.asaas_checkout_id&&!s.asaas_subscription_id&&!s.checkout_url&&events.rowCount===0&&snap.conflictingCheckouts===0;
      const terminal=!!s&&bound(a,s)&&!!s.asaas_checkout_id&&!s.asaas_subscription_id&&events.rows.some(e=>e.exact&&['CHECKOUT_CANCELED','CHECKOUT_EXPIRED'].includes(e.event_name))&&
        events.rows.every(e=>e.exact&&e.event_name!=='CHECKOUT_PAID')&&['CANCELED','EXPIRED','PENDING','CREATING'].includes(s.status)&&
        snap.conflictingCheckouts===(s.status==='CANCELED'?0:1);
      // Remote financial proof is required even for an authenticated terminal event.
      const individual=await g.get<InvoiceRemotePayment>(path);
      const removed=exactPixRemote(p,snap,individual,true);
      const restored=exactPixRemote(p,snap,individual,false);
      const paidDate=individual?.paymentDate??individual?.clientPaymentDate??individual?.confirmedDate;
      const paid=exactPixIdentity(p,snap,individual)&&individual.deleted===false&&paidStates.includes(individual.status)&&day(paidDate)&&paidDate<=snap.today;
      requireProof(removed||restored||paid);
      const originalMatches=(q:InvoiceRemotePayment)=>paid?
        exactPixIdentity(p,snap,q)&&q.deleted===false&&paidStates.includes(q.status):exactPixRemote(p,snap,q,removed);
      const e=await readChangeGatewayEvidence(snap,g.get),prior=snap.priorPix,old=e.priorPix;
      requireProof(e.complete&&prior&&prior.paid&&prior.status==='PAID'&&old&&old.id===prior.gateway_payment_id&&
        old.customer===a.asaas_customer_id&&old.externalReference===prior.id&&old.billingType==='PIX'&&!old.subscription&&!old.checkoutSession&&
        old.dueDate===prior.due&&old.deleted!==true&&paidStates.includes(old.status)&&sameAmount(old.value,prior.amount));
      const future=e.payments.filter(q=>q.id!==p.gateway_payment_id);
      const original=e.payments.filter(q=>q.id===p.gateway_payment_id);
      requireProof(original.length<=1&&original.every(originalMatches)&&(!(restored||paid)||original.length===1));
      if(canceledCard){
        requireProof(s&&bound(a,s)&&!s.asaas_subscription_id&&snap.conflictingCheckouts===(s.status==='CANCELED'?0:1));
        const filtered:GatewayGet=async<T>(url:string)=>{
          if(url.startsWith('/payments?')&&url.includes('dueDate%5Bge%5D')) {
            const x=await g.get<{data:InvoiceRemotePayment[];hasMore:boolean}>(url);
            requireProof(x.hasMore===false&&Array.isArray(x.data)&&x.data.filter(q=>q.id===p.gateway_payment_id).length<=1&&
              x.data.filter(q=>q.id===p.gateway_payment_id).every(originalMatches));
            return {...x,data:x.data.filter(q=>q.id!==p.gateway_payment_id)} as unknown as T;
          }
          return g.get<T>(url);
        };
        await verifyReturnedCardRemote({customer:a.asaas_customer_id,paymentId:canceledCard.paymentId,subscriptionId:canceledCard.subscriptionId,
          checkoutId:canceledCard.checkoutId,due:a.target_due_date,amount:a.amount},filtered);
      }else{
        requireProof(future.length===0&&(await customerSubscriptions(g.get,a.asaas_customer_id)).length===0);
        if(s?.asaas_checkout_id)requireProof((await list<RemotePayment>(g.get,'/payments?'+new URLSearchParams({checkoutSession:s.asaas_checkout_id,limit:'100',offset:'0'}))).length===0);
        if(!noDispatch&&!rejected&&!terminal){
          // On cancel, record a single request before POST and hide the link.
          // HTTP response alone is not a terminal checkout event.
          if(action==='cancel'&&s&&bound(a,s)&&['PENDING','CREATING'].includes(s.status)&&s.asaas_checkout_id&&CHECKOUT.test(s.asaas_checkout_id)&&!s.asaas_subscription_id&&
             !r.meta.pixSwitchCancelCheckoutAt&&r.meta.pixSwitchPhase==='REMOVED'&&removed&&events.rows.every(e=>e.exact&&e.event_name!=='CHECKOUT_PAID')){
            await tx(c,async()=>{
              await recheck(c,input(i),state);
              const fresh=await getIntent(c,i,true),ch=await session(c,fresh,true);
              requireProof(JSON.stringify(ch)===JSON.stringify(s)&&JSON.stringify(await replacementFor(c,fresh,state))===JSON.stringify(r));
              await c.query("UPDATE payments SET gateway_response=gateway_response||jsonb_build_object('pixSwitchCancelCheckoutAt',NOW()::text) WHERE id=$1",[p.id]);
              await c.query('UPDATE asaas_checkout_sessions SET checkout_url=NULL,updated_at=NOW() WHERE id=$1',[s.id]);
              await c.query("UPDATE asaas_payment_method_changes SET status='REVIEW',updated_at=NOW() WHERE id=$1",[a.id]);
            });
            try{await g.post('/checkouts/'+encodeURIComponent(s.asaas_checkout_id)+'/cancel',{});}catch{/* no repeated POST */}
            return {decision:'WAIT_PAYMENT',intentId:i.intentId,reason:'Aguardando evento terminal do checkout para restaurar PIX'};
          }
          return {decision:'REVIEW',intentId:i.intentId,reason:'Encerramento do checkout nao comprovado'};
        }
      }
      // Do not reopen a possibly in-flight DELETE, or retry a lost restore.
      requireProof(removed||r.meta.pixSwitchPhase==='RESTORE_REQUESTED'||(paid&&noDispatch&&r.meta.pixSwitchPhase==='DELETE_REQUESTED'));
      if(removed&&r.meta.pixSwitchPhase!=='RESTORE_REQUESTED'){
        await tx(c,async()=>{
          await recheck(c,input(i),state);
          const fresh=await getIntent(c,i,true);
          requireProof(JSON.stringify(await session(c,fresh,true))===JSON.stringify(s)&&JSON.stringify(await replacementFor(c,fresh,state))===JSON.stringify(r));
          const mark=await c.query(`UPDATE payments SET status='CANCELED',gateway_status='DELETED',gateway_response=gateway_response||
            jsonb_build_object('pixSwitchPhase','RESTORE_REQUESTED','pixCancellationConfirmedAt',COALESCE(gateway_response->>'pixCancellationConfirmedAt',NOW()::text),
            'pixSwitchRestoreRequestedAt',NOW()::text),gateway_updated_at=NOW() WHERE id=$1 AND paid_at IS NULL`,[p.id]);
          requireProof(mark.rowCount===1);
          await c.query("UPDATE asaas_payment_method_changes SET status='REVIEW',updated_at=NOW() WHERE id=$1",[a.id]);
        });
        try{await g.post(path+'/restore',{});}catch{/* next invocation is GET only */}
        // Validate and finalize immediately if positive; no second POST.
        // Release owner lock before calling reconciliation again.
        return {decision:'RESTORE_SENT',intentId:i.intentId};
      }
      requireProof((restored&&r.meta.pixSwitchPhase==='RESTORE_REQUESTED')||
        (paid&&(r.meta.pixSwitchPhase==='RESTORE_REQUESTED'||(noDispatch&&r.meta.pixSwitchPhase==='DELETE_REQUESTED'))));
      await tx(c,async()=>{
        await recheck(c,input(i),state);
        const fresh=await getIntent(c,i,true),ch=await session(c,fresh,true);
        requireProof(JSON.stringify(ch)===JSON.stringify(s)&&JSON.stringify(await replacementFor(c,fresh,state))===JSON.stringify(r));
        // Recheck all paid events before relinquishing the reservation.
        if(s&&!canceledCard)requireProof(!(await c.query(`SELECT 1 FROM asaas_webhook_events WHERE event_name='CHECKOUT_PAID'
          AND (payload->'checkout'->>'externalReference'=$1 OR payload->'checkout'->>'id'=$2)`,[s.id,s.asaas_checkout_id])).rowCount);
        // If payment raced the operation, leave the PIX for ordinary polling,
        // which records the real payment and applies renewal transactionally.
        const reopen=await c.query(`UPDATE payments SET status=$2,gateway_status=$2,
          gateway_response=(gateway_response-'pixCancellationRequestedAt'-'pixCancellationConfirmedAt'-'pixSwitchCancelCheckoutAt')||
            jsonb_build_object('pixSwitchPhase','RESTORED','pixSwitchRestoredAt',NOW()::text),gateway_updated_at=NOW()
          WHERE id=$1 AND status=$3 AND paid_at IS NULL`,[p.id,paid?'PENDING':individual.status,p.status]);
        requireProof(reopen.rowCount===1);
        if(canceledCard)requireProof((await c.query(`UPDATE payments SET gateway_response=gateway_response||
          jsonb_build_object('stage','CARD_RETURNED_TO_ORIGINAL_PIX','cardReturnFinalizedAt',NOW()::text),gateway_updated_at=NOW()
          WHERE id=$1 AND status='CANCELED' AND paid_at IS NULL AND gateway_response->>'stage'='CARD_CANCEL_CONFIRMED'`,[canceledCard.id])).rowCount===1);
        if(s&&!rejected)requireProof((await c.query("UPDATE asaas_checkout_sessions SET status='CANCELED',checkout_url=NULL,updated_at=NOW() WHERE id=$1 AND asaas_subscription_id IS NULL",[s.id])).rowCount===1);
        requireProof((await c.query(`UPDATE asaas_payment_method_changes SET status='CANCELED',checkout_session_id=NULL,execution_reserved_at=NULL,
          resolved_at=NOW(),updated_at=NOW() WHERE id=$1 AND owner_user_id=$2 AND status IN ('EXECUTING','REVIEW')`,[a.id,a.owner_user_id])).rowCount===1);
      });
      return {decision:paid?'PIX_PAID':'PIX_RETURNED',intentId:i.intentId,nextDue:i.expectedDue};
    }catch{return markReview(c,i,'Recuperacao PIX inconclusiva; nao repetir operacao remota');}
  });
}
