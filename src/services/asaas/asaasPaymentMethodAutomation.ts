// Authenticated webhook inbox + bounded, explicitly scoped Sandbox recovery.
// No new checkout, payment, cancellation, or subscription creation from a webhook.
import type {Pool,PoolClient} from 'pg';
import {AppError} from '../../utils/AppError.js';
import {ownerLock,tx} from './asaasPaymentMethodChangeIntent.js';
import {panelEnabled,recoverPaymentMethodChangeOnce} from './asaasPaymentMethodPanel.js';
import {asaasRequest} from './asaasClient.js';
import {asaasConfig} from '../../config/asaas.js';

const CHECKOUT_EVENTS=new Set(['CHECKOUT_CREATED','CHECKOUT_PAID','CHECKOUT_CANCELED','CHECKOUT_EXPIRED']);
import {pixGatewayMatches} from './asaasPixProductionPilotPolicy.js';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESTORE=/^\/payments\/pay_[A-Za-z0-9_]+\/restore$/;
type Obj=Record<string,unknown>;
function object(x:unknown):Obj|null{return x&&typeof x==='object'&&!Array.isArray(x)?x as Obj:null;}
function str(x:unknown,max=200):string|null{return typeof x==='string'&&x.length>0&&x.length<=max?x:null;}

// Orthogonal to legacy webhook/fast recovery: the existing panel explicitly
// forbids both. Disabled by default; never enabled in production.
export function paymentMethodAutomationOwner(env:NodeJS.ProcessEnv=process.env):string|null{
 const owner=env.ASAAS_PAYMENT_METHOD_CHANGE_OWNER_ID;
 return env.ASAAS_PAYMENT_METHOD_AUTOMATION_ENABLED==='true'&&owner&&panelEnabled(owner,env)?owner:null;
}
export function configuredPaymentMethodWebhookOwner():string|null{
 const owner=process.env.ASAAS_PAYMENT_METHOD_CHANGE_OWNER_ID;
 return pixGatewayMatches(asaasConfig)&&owner&&panelEnabled(owner)?owner:null;
}
export function configuredPaymentMethodAutomationOwner():string|null{
 return pixGatewayMatches(asaasConfig)?paymentMethodAutomationOwner():null;
}

type CheckoutMatch={id:string;remote:string|null;customer:string;intent_status:string|null};
type Route={kind:'checkout';exact:boolean}|{kind:'payment'};
async function match(c:Pool|PoolClient,owner:string,body:Obj,event:string):Promise<Route|null>{
 if(CHECKOUT_EVENTS.has(event)){
  const ch=object(body.checkout),id=str(ch?.id,150),ref=str(ch?.externalReference);
  if(!id)throw new AppError('Checkout nao identificado',400);
  const r=await c.query<CheckoutMatch>(`SELECT c.id,c.asaas_checkout_id AS remote,c.asaas_customer_id AS customer,a.status AS intent_status
    FROM asaas_checkout_sessions c LEFT JOIN asaas_payment_method_changes a ON a.checkout_session_id=c.id
      AND a.owner_user_id=c.owner_user_id AND a.subscription_id=c.subscription_id
    WHERE c.owner_user_id=$1 AND (c.asaas_checkout_id=$2 OR c.id::text=$3)
      AND (a.id IS NOT NULL OR (c.status IN ('CANCELED','FAILED') AND c.subscription_id IS NOT NULL
        AND c.asaas_subscription_id IS NULL)) LIMIT 2`,[owner,id,ref]);
  if(!r.rows.length)return null;
  const row=r.rows[0]!;
  // A canceled historical switch can no longer be found via its intent's
  // checkout_session_id (cleared on rollback). Do not let late events revive it.
  if(r.rows.length!==1||ref!==row.id||(row.remote!==null&&row.remote!==id)||
    (ch?.customer!=null&&ch.customer!==row.customer))
    throw new AppError('Evento de troca com vinculo divergente',409);
  return {kind:'checkout',exact:row.remote===id};
 }
 if(!event.startsWith('PAYMENT_'))return null;
 const p=object(body.payment),id=str(p?.id,150);
 if(!id)throw new AppError('Pagamento nao identificado',400);
 // Route only an executing/review switch for the selected owner. Do not
 // consume unrelated payments or later ordinary recurrence payments.
 const r=await c.query(`SELECT a.id FROM asaas_payment_method_changes a
   LEFT JOIN asaas_checkout_sessions ch ON ch.id=a.checkout_session_id AND ch.owner_user_id=a.owner_user_id
     AND ch.subscription_id=a.subscription_id
   WHERE a.owner_user_id=$1 AND a.status IN ('EXECUTING','REVIEW') AND (
     ch.asaas_checkout_id=$2 OR a.previous_asaas_subscription_id=$3 OR
     (a.asaas_customer_id=$4 AND ($5::text IS NULL OR $5='CREDIT_CARD')) OR
     EXISTS(SELECT 1 FROM payments p WHERE p.owner_user_id=a.owner_user_id AND p.subscription_id=a.subscription_id
       AND p.gateway_payment_id=$6 AND (p.gateway_response->>'intentId'=a.id::text
         OR p.gateway_response->>'pixSwitchIntentId'=a.id::text))) LIMIT 2`,
   [owner,str(p?.checkoutSession,150),str(p?.subscription,150),str(p?.customer,150),str(p?.billingType,40),id]);
 if(r.rows.length>1)throw new AppError('Troca financeira ambigua',409);
 return r.rows.length===1?{kind:'payment'}:null;
}

// Called only AFTER the controller verified the configured webhook token.
// A receipt is not proof of a debit. No gateway call in this path.
export async function recordPaymentMethodWebhook(db:Pool,owner:string,payload:unknown){
 if(!UUID.test(owner))throw new Error('Owner invalido');
 const body=object(payload),event=str(body?.event,100),id=str(body?.id);
 if(!body||!event)return null;
 if(!CHECKOUT_EVENTS.has(event)&&!event.startsWith('PAYMENT_'))return null;
 // Read-only routing probe; unrelated owners do not acquire the pilot lock.
 if(!await match(db,owner,body,event))return null;
 if(!id)throw new AppError('ID do evento invalido',400);
 return ownerLock(db,owner,c=>tx(c,async()=>{
   const route=await match(c,owner,body,event);
   if(!route)return null;
   const inserted=await c.query(`INSERT INTO asaas_webhook_events(event_id,event_name,payload)
     VALUES($1,$2,$3::jsonb) ON CONFLICT(event_id) DO NOTHING`,[id,event,JSON.stringify(body)]);
   const stored=(await c.query<{exact:boolean}>(`SELECT (event_name=$2 AND payload=$3::jsonb) AS exact
     FROM asaas_webhook_events WHERE event_id=$1 FOR UPDATE`,[id,event,JSON.stringify(body)])).rows[0];
   if(stored?.exact!==true)throw new AppError('Evento repetido com conteudo divergente',409);
   // Mark only a bound checkout receipt as handled, never session PAID.
   // The paid-receipt marker is needed for the existing card access proof.
   if(route.kind==='checkout'&&route.exact)await c.query(`UPDATE asaas_webhook_events SET processed_at=NOW()
      WHERE event_id=$1 AND processed_at IS NULL`,[id]);
   return {received:true,duplicate:inserted.rowCount===0,event,payment_method_change:true,pending_reconciliation:true};
 }));
}

// A deliberately narrower adapter than the panel. A periodic recovery may
// restore the original PIX only through the proved/marked existing flow.
export const paymentMethodRecoveryGateway={
 get:<T>(path:string)=>asaasRequest<T>(path,{method:'GET'}),
 post:(path:string,body:unknown)=>{
   if(!RESTORE.test(path))throw new Error('POST proibido na recuperacao');
   return asaasRequest<{id?:string;link?:string}>(path,{method:'POST',body});
 },
 remove:async(_path:string):Promise<never>=>{throw new Error('DELETE proibido na recuperacao');},
 callbackUrl:'',
};

// Close only receipts whose exact financial identity is already proved by
// the durable APPLIED marker. Negative/ambiguous events remain in the inbox.
export async function closeProvenMethodPaymentReceipts(db:Pool,owner:string){
 return ownerLock(db,owner,c=>tx(c,async()=>{
  const r=await c.query(`UPDATE asaas_webhook_events e SET processed_at=NOW()
    FROM asaas_payment_method_changes a JOIN payments p ON p.owner_user_id=a.owner_user_id
      AND p.subscription_id=a.subscription_id AND p.due_date=a.target_due_date
      AND p.gateway_response->>'intentId'=a.id::text
    JOIN asaas_checkout_sessions ch ON ch.id=a.checkout_session_id AND ch.owner_user_id=a.owner_user_id
      AND ch.subscription_id=a.subscription_id
    WHERE a.owner_user_id=$1 AND a.status='APPLIED' AND a.from_method='PIX' AND a.to_method='CREDIT_CARD'
      AND p.status='PAID' AND p.paid_at IS NOT NULL AND p.gateway_provider='ASAAS'
      AND p.gateway_status IN ('CONFIRMED','RECEIVED') AND p.amount=a.amount
      AND p.gateway_response->>'origin'='SERVIU_CARD_METHOD_CHANGE_V1'
      AND p.gateway_response->>'stage'='LINKED' AND p.gateway_response->>'id'=p.gateway_payment_id
      AND p.gateway_response->>'subscription'=ch.asaas_subscription_id
      AND p.gateway_response->>'checkoutSession'=ch.asaas_checkout_id
      AND p.gateway_response->>'customer'=a.asaas_customer_id AND ch.status='PAID'
      AND e.processed_at IS NULL AND e.event_name IN ('PAYMENT_CREATED','PAYMENT_CONFIRMED','PAYMENT_RECEIVED')
      AND e.payload->'payment'->>'id'=p.gateway_payment_id
      AND e.payload->'payment'->>'checkoutSession'=ch.asaas_checkout_id
      AND e.payload->'payment'->>'subscription'=ch.asaas_subscription_id
      AND e.payload->'payment'->>'customer'=a.asaas_customer_id
      AND e.payload->'payment'->>'billingType'='CREDIT_CARD'
      AND e.payload->'payment'->>'dueDate'=a.target_due_date::text
      AND e.payload->'payment'->'value'=to_jsonb(a.amount)
      AND COALESCE(e.payload->'payment'->>'deleted','false')='false'
      AND (e.event_name='PAYMENT_CREATED' OR e.payload->'payment'->>'status' IN ('CONFIRMED','RECEIVED'))`,[owner]);
  return r.rowCount??0;
 }));
}

export async function runPaymentMethodAutomationOnce(db:Pool){
 const owner=configuredPaymentMethodAutomationOwner();
 if(!owner)return {decision:'DISABLED'};
 // Recover exact authenticated receipts stored during an interrupted webhook.
 if(process.env.ASAAS_ENV==='production'){
  const pending=await db.query<{payload:unknown}>(`SELECT e.payload FROM asaas_webhook_events e
    JOIN asaas_checkout_sessions c ON c.asaas_checkout_id=e.payload->'checkout'->>'id'
      AND c.id::text=e.payload->'checkout'->>'externalReference'
    JOIN asaas_payment_method_changes a ON a.checkout_session_id=c.id AND a.owner_user_id=c.owner_user_id
      AND a.subscription_id=c.subscription_id
    WHERE a.owner_user_id=$1 AND e.processed_at IS NULL
      AND e.event_name IN ('CHECKOUT_CREATED','CHECKOUT_PAID','CHECKOUT_CANCELED','CHECKOUT_EXPIRED')
      AND e.payload->>'id'=e.event_id AND e.payload->>'event'=e.event_name
    ORDER BY e.created_at LIMIT 10`,[owner]);
  for(const e of pending.rows)await recordPaymentMethodWebhook(db,owner,e.payload);
 }
 const result=await recoverPaymentMethodChangeOnce(db,owner,paymentMethodRecoveryGateway);
 await closeProvenMethodPaymentReceipts(db,owner);
 return result;
}
