import {HISTORIC_CARD_CHECKOUT} from './asaasPixMonthlyAccessPolicy.js';
import type {Pool,PoolClient} from 'pg';
import {ownerLock,tx,lockRows} from './asaasPaymentMethodChangeIntent.js';
import type {GatewayGet} from './asaasPaymentMethodChangeEvidence.js';
import {cardCents,requireCardProof as must,verifyPaidCardToPix} from './asaasPaidCardToPixProof.js';
import type {PaidCardProof} from './asaasPaidCardToPixProof.js';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORIGIN='SERVIU_CARD_TO_PIX_V1';
export type PaidCardInput={ownerId:string;expectedDue:string;remoteSubscriptionId:string;priorPaymentId:string;futurePaymentId:string;checkoutId:string;expectedAmount?:string;expectedSubscriptionId?:string};
type Sub={id:string;restaurant_id:string;amount:string;due:string;next_due:string;days:number;status:string;billing_pause_state:string;asaas_subscription_id:string|null;user_customer:string|null};
type Checkout={id:string;status:string;subscription_id:string;restaurant_id:string;asaas_checkout_id:string;asaas_subscription_id:string;asaas_customer_id:string;amount:string;paid_event:boolean;expired:boolean;link_hidden:boolean};
type Payment={id:string;owner_user_id:string;restaurant_id:string;due:string;amount:string;status:string;gateway_provider:string;gateway_payment_id:string;gateway_status:string;paid:boolean;meta:Record<string,unknown>};
type Intent={id:string;status:string;from_method:string;to_method:string;subscription_id:string;target_due_date:string;amount:string;asaas_customer_id:string;previous_asaas_subscription_id:string|null;reserved:string|null};
type Result={decision:'READY'|'CARD_TO_PIX_APPLIED'|'ALREADY_APPLIED'|'REVIEW';nextDue:string;reason:string};
const money=(a:unknown,b:unknown)=>cardCents(a)!==null&&cardCents(a)===cardCents(b);
const paymentSelect=`SELECT id,owner_user_id,restaurant_id,due_date::text AS due,amount::text,status,gateway_provider,gateway_payment_id,gateway_status,(paid_at IS NOT NULL) AS paid,gateway_response AS meta FROM payments`;
async function read(c:PoolClient,i:PaidCardInput){
 const subs=(await c.query<Sub>(`SELECT s.id,s.restaurant_id,s.monthly_price::text AS amount,s.next_billing_date::text AS due,
   (s.next_billing_date+INTERVAL '1 month')::date::text AS next_due,(s.next_billing_date-(NOW() AT TIME ZONE 'America/Fortaleza')::date)::int AS days,
   s.status,s.billing_pause_state,s.asaas_subscription_id,u.asaas_customer_id AS user_customer
   FROM subscriptions s JOIN users u ON u.id=s.owner_user_id AND u.role='RESTAURANT_OWNER'
   JOIN restaurants r ON r.id=s.restaurant_id AND r.owner_user_id=s.owner_user_id
   WHERE s.owner_user_id=$1 AND s.status<>'CANCELED' LIMIT 2`,[i.ownerId])).rows;
 const s=subs[0];
 must(subs.length===1&&s&&s.status==='ACTIVE'&&s.billing_pause_state==='RUNNING'&&s.asaas_subscription_id===i.remoteSubscriptionId&&s.due===i.expectedDue&&s.days>=2&&cardCents(s.amount)!==null&&(!i.expectedAmount||s.amount===i.expectedAmount)&&(!i.expectedSubscriptionId||s.id===i.expectedSubscriptionId),'Assinatura ou competencia divergente');
 const checkouts=(await c.query<Checkout>(`SELECT ch.id,ch.status,ch.subscription_id,ch.restaurant_id,ch.asaas_checkout_id,ch.asaas_subscription_id,ch.asaas_customer_id,ch.amount::text,
   (ch.expires_at<NOW()-INTERVAL '1 hour') AS expired,(ch.checkout_url IS NULL) AS link_hidden,
   EXISTS(SELECT 1 FROM asaas_webhook_events e WHERE e.event_name='CHECKOUT_PAID' AND e.processed_at IS NOT NULL
     AND e.payload->'checkout'->>'id'=ch.asaas_checkout_id AND e.payload->'checkout'->>'externalReference'=ch.id::text) AS paid_event
   FROM asaas_checkout_sessions ch WHERE ch.owner_user_id=$1 AND ch.status IN ('CREATING','PENDING','PAID','EXPIRED') AND NOT (${HISTORIC_CARD_CHECKOUT.replace(/\bc\./g,'ch.')}) LIMIT 2`,[i.ownerId])).rows;
 const ch=checkouts[0];
 must(checkouts.length===1&&ch&&ch.status==='PAID'&&ch.subscription_id===s.id&&ch.restaurant_id===s.restaurant_id&&ch.asaas_checkout_id===i.checkoutId&&ch.asaas_subscription_id===i.remoteSubscriptionId&&ch.paid_event&&ch.expired&&ch.link_hidden&&money(ch.amount,s.amount)&&/^cus_[A-Za-z0-9_]+$/.test(ch.asaas_customer_id)&&(!s.user_customer||s.user_customer===ch.asaas_customer_id),'Checkout pago ou cliente divergente');
 const duplicate=await c.query(`SELECT 1 FROM users WHERE asaas_customer_id=$1 AND id<>$2 UNION ALL
   SELECT 1 FROM asaas_checkout_sessions WHERE asaas_customer_id=$1 AND owner_user_id<>$2 LIMIT 1`,[ch.asaas_customer_id,i.ownerId]);
 must(!duplicate.rowCount,'Cliente vinculado a outro proprietario');
 const priors=(await c.query<Payment>(`${paymentSelect} WHERE subscription_id=$1 AND (due_date+INTERVAL '1 month')::date=$2::date AND status='PAID' LIMIT 2`,[s.id,s.due])).rows;
 const p=priors[0];
 must(priors.length===1&&p&&p.owner_user_id===i.ownerId&&p.restaurant_id===s.restaurant_id&&p.paid&&p.gateway_provider==='ASAAS'&&p.gateway_payment_id===i.priorPaymentId&&['RECEIVED','CONFIRMED'].includes(p.gateway_status)&&money(p.amount,s.amount)&&p.meta&&p.meta.subscription===i.remoteSubscriptionId&&p.meta.checkoutSession===i.checkoutId&&p.meta.customer===ch.asaas_customer_id&&p.meta.id===p.gateway_payment_id&&p.meta.dueDate===p.due&&p.meta.cardToPix===undefined,'Periodo anterior pago nao comprovado');
 const proof:PaidCardProof={customer:ch.asaas_customer_id,remoteSubscriptionId:i.remoteSubscriptionId,checkoutId:i.checkoutId,priorPaymentId:i.priorPaymentId,priorDue:p.due,futurePaymentId:i.futurePaymentId,due:s.due,amount:s.amount,priorAmount:p.amount,nextRemoteDue:s.next_due};
 const future=(await c.query<Payment>(`${paymentSelect} WHERE subscription_id=$1 AND due_date>=date_trunc('month',$2::date::timestamp)::date LIMIT 2`,[s.id,s.due])).rows;
 const intents=(await c.query<Intent>(`SELECT id,status,from_method,to_method,subscription_id,target_due_date::text,amount::text,asaas_customer_id,previous_asaas_subscription_id,execution_reserved_at::text AS reserved
   FROM asaas_payment_method_changes WHERE owner_user_id=$1 AND status IN ('REQUESTED','EXECUTING','REVIEW') LIMIT 2`,[i.ownerId])).rows;
 const a=intents[0],f=future[0];
 must(future.length<=1&&intents.length<=1,'Cobranca ou intencao concorrente');
 if(f)must(f.owner_user_id===i.ownerId&&f.restaurant_id===s.restaurant_id&&f.gateway_provider==='ASAAS'&&f.gateway_payment_id===i.futurePaymentId&&f.due===s.due&&money(f.amount,s.amount)&&f.status==='PENDING'&&!f.paid&&f.gateway_status==='PENDING'&&f.meta&&f.meta.id===f.gateway_payment_id&&f.meta.subscription===i.remoteSubscriptionId&&f.meta.checkoutSession===i.checkoutId&&f.meta.customer===proof.customer,'Pagamento futuro local divergente');
 if(a)must(a.status==='REVIEW'&&a.from_method==='CREDIT_CARD'&&a.to_method==='PIX'&&a.subscription_id===s.id&&a.target_due_date===s.due&&money(a.amount,s.amount)&&a.asaas_customer_id===proof.customer&&a.previous_asaas_subscription_id===i.remoteSubscriptionId&&a.reserved&&f&&f.meta.origin===ORIGIN&&f.meta.stage==='CANCEL_REQUESTED'&&f.meta.intentId===a.id&&f.meta.priorPaymentLocalId===p.id&&f.meta.checkoutLocalId===ch.id,'Reserva de cancelamento divergente');
 else if(f)must(f.meta.origin===undefined&&f.meta.stage===undefined,'Pagamento futuro ja reservado por outro fluxo');
 return {s,ch,p,proof,f,a};
}
type State=Awaited<ReturnType<typeof read>>;
async function recheck(c:PoolClient,i:PaidCardInput,s:State){await lockRows(c,i.ownerId,s.s.id);const fresh=await read(c,i);must(JSON.stringify(fresh)===JSON.stringify(s),'Estado local mudou durante GET');}
export async function changePaidCardToPix(db:Pool,i:PaidCardInput,action:'preview'|'execute'|'reconcile',get:GatewayGet,remove?:(path:string)=>Promise<unknown>):Promise<Result>{
 must(UUID.test(i.ownerId)&&/^\d{4}-\d{2}-\d{2}$/.test(i.expectedDue)&&/^sub_[A-Za-z0-9_]+$/.test(i.remoteSubscriptionId)&&[i.priorPaymentId,i.futurePaymentId].every(x=>/^pay_[A-Za-z0-9_]+$/.test(x))&&i.priorPaymentId!==i.futurePaymentId&&/^[A-Za-z0-9_-]{8,150}$/.test(i.checkoutId),'Escopo invalido');
 const result=(decision:Result['decision'],reason:string):Result=>({decision,reason,nextDue:i.expectedDue});
 return ownerLock(db,i.ownerId,async c=>{
  try{
   const applied=await tx(c,()=>c.query(`SELECT 1 FROM asaas_payment_method_changes a JOIN subscriptions s ON s.id=a.subscription_id AND s.owner_user_id=a.owner_user_id
     JOIN payments p ON p.subscription_id=s.id AND p.owner_user_id=s.owner_user_id
     JOIN payments f ON f.subscription_id=s.id AND f.owner_user_id=s.owner_user_id AND f.gateway_payment_id=$5
     WHERE a.owner_user_id=$1 AND a.target_due_date=$2::date AND a.previous_asaas_subscription_id=$3
       AND a.from_method='CREDIT_CARD' AND a.to_method='PIX' AND a.status='APPLIED' AND s.asaas_subscription_id IS NULL
       AND p.gateway_payment_id=$4 AND p.status='PAID' AND p.paid_at IS NOT NULL AND p.gateway_response->'cardToPix'->>'intentId'=a.id::text
       AND p.gateway_response->'cardToPix'->>'checkoutId'=$6 AND f.status='CANCELED' AND f.gateway_status='DELETED' AND f.paid_at IS NULL
       AND f.gateway_response->>'intentId'=a.id::text AND f.gateway_response->>'stage'='CARD_TO_PIX_REMOVED'`,
     [i.ownerId,i.expectedDue,i.remoteSubscriptionId,i.priorPaymentId,i.futurePaymentId,i.checkoutId]),true);
   if(applied.rowCount===1)return result('ALREADY_APPLIED','Migracao local ja registrada; nenhuma operacao');
   let s=await tx(c,()=>read(c,i),true);
   if(!s.a){
    await verifyPaidCardToPix(s.proof,get,false);
    if(action==='preview')return result('READY','Pagamento anterior e unica cobranca futura pendente confirmados');
    if(action!=='execute'||!remove)return result('REVIEW','Cancelamento nao reservado');
    const initial=s;
    await tx(c,async()=>{
     await recheck(c,i,initial);
     const a=(await c.query<{id:string}>(`INSERT INTO asaas_payment_method_changes(owner_user_id,subscription_id,target_due_date,from_method,to_method,amount,asaas_customer_id,previous_asaas_subscription_id,status,execution_reserved_at)
       VALUES($1,$2,$3,'CREDIT_CARD','PIX',$4,$5,$6,'REVIEW',NOW()) RETURNING id`,[i.ownerId,initial.s.id,i.expectedDue,initial.s.amount,initial.proof.customer,i.remoteSubscriptionId])).rows[0]!;
     const m={origin:ORIGIN,stage:'CANCEL_REQUESTED',intentId:a.id,priorPaymentLocalId:initial.p.id,checkoutLocalId:initial.ch.id,
       id:i.futurePaymentId,customer:initial.proof.customer,subscription:i.remoteSubscriptionId,checkoutSession:i.checkoutId,billingType:'CREDIT_CARD',dueDate:i.expectedDue,value:Number(initial.s.amount),status:'PENDING',paymentDate:null,requestedAt:new Date().toISOString()};
     if(initial.f){
      const r=await c.query('UPDATE payments SET gateway_response=gateway_response||$2::jsonb,gateway_updated_at=NOW() WHERE id=$1 AND status=\'PENDING\' AND paid_at IS NULL',[initial.f.id,JSON.stringify(m)]);must(r.rowCount===1,'Reserva mudou');
     }else await c.query(`INSERT INTO payments(owner_user_id,restaurant_id,subscription_id,amount,due_date,status,gateway_provider,gateway_payment_id,gateway_status,gateway_response,gateway_created_at,gateway_updated_at)
       VALUES($1,$2,$3,$4,$5,'PENDING','ASAAS',$6,'PENDING',$7::jsonb,NOW(),NOW())`,[i.ownerId,initial.s.restaurant_id,initial.s.id,initial.s.amount,i.expectedDue,i.futurePaymentId,JSON.stringify(m)]);
    });
    // Durable reservation was committed before the only DELETE attempt.
    // A restart or ambiguous response must reconcile using GET only.
    try{await remove('/subscriptions/'+encodeURIComponent(i.remoteSubscriptionId));}catch{/* uncertain */}
    s=await tx(c,()=>read(c,i),true);
   }else if(action==='preview')return result('REVIEW','Reserva existe; conciliar sem repetir DELETE');
   must(s.a&&s.f,'Reserva duravel ausente');
   await verifyPaidCardToPix(s.proof,get,true);
   const confirmed=s,a=s.a,f=s.f,at=new Date().toISOString();
   await tx(c,async()=>{
    await recheck(c,i,confirmed);
    const marker={origin:ORIGIN,stage:'APPLIED',intentId:a.id,checkoutLocalId:confirmed.ch.id,checkoutId:i.checkoutId,remoteSubscriptionId:i.remoteSubscriptionId,
      futurePaymentId:i.futurePaymentId,futureLocalId:f.id,customer:confirmed.proof.customer,targetDue:i.expectedDue,nextRemoteDue:confirmed.proof.nextRemoteDue,appliedAt:at};
    const paid=await c.query(`UPDATE payments SET gateway_response=gateway_response||$2::jsonb,gateway_updated_at=NOW() WHERE id=$1 AND status='PAID' AND paid_at IS NOT NULL`,[confirmed.p.id,JSON.stringify({cardToPix:marker})]);must(paid.rowCount===1,'Periodo pago mudou');
    const canceled=await c.query(`UPDATE payments SET status='CANCELED',gateway_status='DELETED',gateway_response=gateway_response||$2::jsonb,gateway_updated_at=NOW()
      WHERE id=$1 AND status='PENDING' AND paid_at IS NULL AND gateway_response->>'stage'='CANCEL_REQUESTED'`,[f.id,JSON.stringify({stage:'CARD_TO_PIX_REMOVED',status:'DELETED',deleted:true,confirmedAt:at})]);must(canceled.rowCount===1,'Cobranca futura mudou');
    const user=await c.query('UPDATE users SET asaas_customer_id=$2 WHERE id=$1 AND (asaas_customer_id IS NULL OR asaas_customer_id=$2)',[i.ownerId,confirmed.proof.customer]);must(user.rowCount===1,'Cliente mudou');
    const sub=await c.query(`UPDATE subscriptions SET asaas_subscription_id=NULL,updated_at=NOW() WHERE id=$1 AND owner_user_id=$2 AND asaas_subscription_id=$3 AND status='ACTIVE' AND next_billing_date=$4::date`,[confirmed.s.id,i.ownerId,i.remoteSubscriptionId,i.expectedDue]);must(sub.rowCount===1,'Assinatura mudou');
    const intent=await c.query("UPDATE asaas_payment_method_changes SET status='APPLIED',resolved_at=NOW(),updated_at=NOW() WHERE id=$1 AND status='REVIEW'",[a.id]);must(intent.rowCount===1,'Intencao mudou');
   });
   return result('CARD_TO_PIX_APPLIED','Recorrencia removida, periodo pago preservado; PIX segue D-10');
  }catch(e){return result('REVIEW',e instanceof Error&&/^[A-Za-z0-9 ;,.-]{1,120}$/.test(e.message)&&!/(HTTP|fetch|token|password|duplicate key)/i.test(e.message)?e.message:'Prova inconclusiva; nenhuma repeticao de DELETE');}
 });
}
