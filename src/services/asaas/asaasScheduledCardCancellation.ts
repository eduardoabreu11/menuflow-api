import type {Pool,PoolClient} from 'pg';
import {ownerLock,tx,lockRows,cols,compareIntent} from './asaasPaymentMethodChangeIntent.js';
import type {IntentRow} from './asaasPaymentMethodChangeIntent.js';
import {readChangeSnapshot,readChangeGatewayEvidence} from './asaasPaymentMethodChangeEvidence.js';
import type {GatewayGet} from './asaasPaymentMethodChangeEvidence.js';
import { verifyReturnedCardRemote } from './asaasReturnedCardProof.js';
import type {RemotePayment,RemoteSubscription} from './asaasPaymentMethodChangePreview.js';
import {replacementFor,withoutReplacement,requireRemovedReplacement} from './asaasOpenInvoiceReplacementEvidence.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAY=/^pay_[A-Za-z0-9_]+$/,SUB=/^sub_[A-Za-z0-9_]+$/,CHECKOUT=/^[A-Za-z0-9_-]{8,150}$/;
const ORIGIN='SERVIU_CARD_METHOD_CHANGE_V1';
const SCHEDULED='SCHEDULED',REQUESTED='CARD_CANCEL_REQUESTED',CONFIRMED='CARD_CANCEL_CONFIRMED';
type Input={ownerId:string;intentId:string;expectedDue:string;expectedGatewayPaymentId?:string;expectedRemoteSubscriptionId?:string};
type DeleteSubscription=(path:string)=>Promise<unknown>;
type Action='preview'|'cancel'|'reconcile';
type Result={decision:'CANCEL_READY'|'CARD_CANCEL_CONFIRMED'|'REVIEW';intentId:string;paymentId?:string|undefined;remoteSubscriptionId?:string|undefined;nextDue?:string;reused?:boolean|undefined;reason?:string|undefined};
type Payment=RemotePayment&{originalDueDate?:string|null;paymentDate?:string|null;clientPaymentDate?:string|null;confirmedDate?:string|null};
type Intent=IntentRow&{reserved_at:string|null};
type Session={id:string;owner_user_id:string;subscription_id:string;restaurant_id:string;plan_id:string;amount:string;status:string;asaas_customer_id:string;asaas_subscription_id:string|null;asaas_checkout_id:string|null;expired_safe:boolean;link_hidden:boolean};
type Marker={origin:string;stage:string;intentId:string;id:string;customer:string;subscription:string;checkoutSession:string;billingType:string;value:number;status:string;dueDate:string;paymentDate:string|null;cardCancelRequestedAt?:string;cardCancelConfirmedAt?:string;cancellationCheckoutLocalId?:string;deleted?:boolean};
type Local={id:string;owner_user_id:string;restaurant_id:string;subscription_id:string;amount:string;due:string;status:string;gateway_provider:string;gateway_payment_id:string;gateway_status:string;paid:boolean;meta:Marker};
function cents(v:unknown){const s=String(v);if(!/^\d+(\.\d{1,2})?$/.test(s))return null;const n=Math.round(Number(s)*100);return Number.isSafeInteger(n)&&n>0?n:null;}
function amount(a:unknown,b:unknown){const c=cents(a);return c!==null&&c===cents(b);}
function day(v:unknown):v is string{if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v))return false;const d=new Date(v+'T00:00:00Z');return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===v;}
function check(i:Input){if(!UUID.test(i.ownerId)||!UUID.test(i.intentId)||!day(i.expectedDue)||(i.expectedGatewayPaymentId&&!PAY.test(i.expectedGatewayPaymentId))||(i.expectedRemoteSubscriptionId&&!SUB.test(i.expectedRemoteSubscriptionId)))throw Error('Escopo invalido');}
class EvidenceError extends Error {}
function fail(reason:string):never{throw new EvidenceError(reason);}
async function list<T>(get:GatewayGet,path:string){const x=await get<{data:T[];hasMore:boolean}>(path);if(!Array.isArray(x?.data)||x.hasMore!==false||x.data.length>100||x.data.some(r=>!r||typeof r!=='object'))fail('Listagem incompleta');return x.data;}
function query(customer:string,extra:Record<string,string>={}){return new URLSearchParams({customer,limit:'100',offset:'0',...extra}).toString();}
async function read(c:PoolClient,i:Input){
  const a=(await c.query<Intent>(`SELECT ${cols},execution_reserved_at::text AS reserved_at FROM asaas_payment_method_changes WHERE id=$1 AND owner_user_id=$2`,[i.intentId,i.ownerId])).rows[0];
  if(!a||a.from_method!=='PIX'||a.to_method!=='CREDIT_CARD'||a.target_due_date!==i.expectedDue||
    !['EXECUTING','REVIEW'].includes(a.status)||!a.checkout_session_id||!a.reserved_at||a.previous_asaas_subscription_id!==null)fail('Intencao nao corresponde a cartao agendado');
  const state=await readChangeSnapshot(c,i.ownerId),replacement=await replacementFor(c,a,state),snap=withoutReplacement(state,replacement);
  if(replacement&&replacement.meta.pixSwitchPhase!=='REMOVED')fail('Restauracao PIX em andamento');
  if(!compareIntent(a,{ownerId:i.ownerId,expectedDue:i.expectedDue,targetMethod:'CREDIT_CARD'},state)||
    snap.status!=='ACTIVE'||snap.pause!=='RUNNING'||!snap.priorPix||!snap.priorPix.paid||snap.priorPix.status!=='PAID'||
    snap.localPayments.length!==1)fail('Assinatura, PIX anterior ou competencia divergente');
  // Refuse cancellation close to the automatic debit date; never cancel a past period.
  const b=(await c.query<{restaurant_id:string;plan_id:string;days:number;next_due:string}>(`SELECT s.restaurant_id,p.id AS plan_id,
    (s.next_billing_date-(NOW() AT TIME ZONE 'America/Fortaleza')::date)::int AS days,
    (s.next_billing_date+INTERVAL '1 month')::date::text AS next_due
    FROM subscriptions s JOIN restaurants r ON r.id=s.restaurant_id AND r.owner_user_id=s.owner_user_id
    JOIN plans p ON p.name=s.plan_name AND p.monthly_price=s.monthly_price AND p.is_active=true
    WHERE s.id=$1 AND s.owner_user_id=$2 AND s.asaas_subscription_id IS NULL LIMIT 2`,[a.subscription_id,a.owner_user_id])).rows;
  if(b.length!==1||b[0]!.days<2)fail('Competencia muito proxima ou vinculo divergente');
  const checkout=(await c.query<Session>(`SELECT id,owner_user_id,subscription_id,restaurant_id,plan_id,amount::text,status,
    asaas_customer_id,asaas_subscription_id,asaas_checkout_id,
    COALESCE(expires_at < NOW()-INTERVAL '1 hour',false) AS expired_safe,(checkout_url IS NULL) AS link_hidden FROM asaas_checkout_sessions WHERE id=$1`,[a.checkout_session_id])).rows[0];
  if(!checkout||checkout.owner_user_id!==a.owner_user_id||checkout.subscription_id!==a.subscription_id||
    checkout.restaurant_id!==b[0]!.restaurant_id||checkout.plan_id!==b[0]!.plan_id||checkout.asaas_customer_id!==a.asaas_customer_id||
    checkout.asaas_subscription_id!==null||!checkout.asaas_checkout_id||!CHECKOUT.test(checkout.asaas_checkout_id)||
    !amount(checkout.amount,a.amount)||!['PENDING','PAID','EXPIRED','CANCELED'].includes(checkout.status)||
    snap.conflictingCheckouts!==(checkout.status==='CANCELED'?0:1))fail('Checkout ou outra tentativa divergente');
  const p=(await c.query<Local>(`SELECT id,owner_user_id,restaurant_id,subscription_id,amount::text,due_date::text AS due,status,
    gateway_provider,gateway_payment_id,gateway_status,(paid_at IS NOT NULL) AS paid,gateway_response AS meta FROM payments WHERE id=$1`,
    [snap.localPayments[0]!.id])).rows[0];
  const m=p?.meta;
  if(!p||!m||p.owner_user_id!==a.owner_user_id||p.restaurant_id!==checkout.restaurant_id||p.subscription_id!==a.subscription_id||
    p.due!==a.target_due_date||p.paid||p.gateway_provider!=='ASAAS'||!PAY.test(p.gateway_payment_id)||!amount(p.amount,a.amount)||
    m.origin!==ORIGIN||m.intentId!==a.id||m.id!==p.gateway_payment_id||m.customer!==a.asaas_customer_id||
    m.checkoutSession!==checkout.asaas_checkout_id||!SUB.test(m.subscription)||m.billingType!=='CREDIT_CARD'||m.dueDate!==p.due||
    !amount(m.value,a.amount)||m.paymentDate!==null||![SCHEDULED,REQUESTED,CONFIRMED].includes(m.stage)||
    (m.stage===CONFIRMED?(p.status!=='CANCELED'||p.gateway_status!=='DELETED'||m.status!=='DELETED'||!m.cardCancelConfirmedAt):
      (p.status!=='PENDING'||p.gateway_status!=='PENDING'||m.status!=='PENDING'))||
    (m.stage===SCHEDULED?(a.status!=='EXECUTING'||!!m.cardCancelRequestedAt):
      (a.status!=='REVIEW'||!m.cardCancelRequestedAt||m.cancellationCheckoutLocalId!==checkout.id)))fail('Marcador de agendamento divergente');
  if((i.expectedGatewayPaymentId&&i.expectedGatewayPaymentId!==p.gateway_payment_id)||(i.expectedRemoteSubscriptionId&&i.expectedRemoteSubscriptionId!==m.subscription))fail('IDs do piloto divergentes');
  return {a,state,replacement,b:b[0]!,checkout,p};
}
type State=Awaited<ReturnType<typeof read>>;
function cardMatch(q:Payment|undefined,s:State){const m=s.p.meta;return !!q&&q.id===m.id&&q.customer===m.customer&&q.subscription===m.subscription&&q.checkoutSession===m.checkoutSession&&q.billingType==='CREDIT_CARD'&&q.dueDate===m.dueDate&&(!q.originalDueDate||q.originalDueDate===m.dueDate)&&amount(q.value,m.value)&&!q.paymentDate&&!q.clientPaymentDate&&!q.confirmedDate;}
function subMatch(q:RemoteSubscription|undefined,s:State){const m=s.p.meta;return !!q&&q.id===m.subscription&&q.customer===m.customer&&q.billingType==='CREDIT_CARD'&&q.cycle==='MONTHLY'&&amount(q.value,m.value);}
function canceled(q:Payment,s:State){return cardMatch(q,s)&&q.deleted===true&&['PENDING','DELETED'].includes(q.status);}
async function priorAndFuture(s:State,get:GatewayGet){
  const ev=await requireRemovedReplacement(s.state,s.replacement,await readChangeGatewayEvidence(s.state.snapshot,get),get),old=ev.priorPix,prior=s.state.snapshot.priorPix!;
  if(!ev.complete||!old||old.id!==prior.gateway_payment_id||old.customer!==s.a.asaas_customer_id||old.externalReference!==prior.id||
    old.billingType!=='PIX'||old.subscription||old.checkoutSession||old.dueDate!==prior.due||old.deleted===true||!['CONFIRMED','RECEIVED'].includes(old.status)||!amount(old.value,prior.amount))fail('PIX anterior nao comprovado');
  return ev.payments;
}
async function beforeDelete(s:State,get:GatewayGet){
  const future=await priorAndFuture(s,get);
  if(future.length!==1||!cardMatch(future[0],s)||future[0]!.status!=='PENDING'||future[0]!.deleted===true)fail('Cobranca remota concorrente ou nao pendente');
  const payment=await get<Payment>('/payments/'+encodeURIComponent(s.p.meta.id));
  if(!cardMatch(payment,s)||payment.status!=='PENDING'||payment.deleted===true)fail('Cobranca individual divergente');
  const sub=await get<RemoteSubscription>('/subscriptions/'+encodeURIComponent(s.p.meta.subscription));
  if(!subMatch(sub,s)||sub.status!=='ACTIVE'||sub.deleted===true||sub.nextDueDate!==s.b.next_due)fail('Recorrencia individual divergente');
  const subs=await list<RemoteSubscription>(get,'/subscriptions?'+query(s.a.asaas_customer_id));
  if(subs.length!==1||!subMatch(subs[0],s)||subs[0]!.status!=='ACTIVE'||subs[0]!.deleted===true||subs[0]!.nextDueDate!==sub.nextDueDate)fail('Outra recorrencia ou listagem divergente');
  const linked=await list<Payment>(get,'/subscriptions/'+encodeURIComponent(sub.id)+'/payments?limit=100&offset=0');
  if(linked.length!==1||!cardMatch(linked[0],s)||linked[0]!.status!=='PENDING'||linked[0]!.deleted===true)fail('Recorrencia tem outras cobrancas ou divergencia');
}
async function deletionProof(s:State,get:GatewayGet){
  const future=await priorAndFuture(s,get);
  if(future.length>1||future.some(q=>!canceled(q,s)))fail('Cobranca futura nao removida ou concorrente');
  const payment=await get<Payment>('/payments/'+encodeURIComponent(s.p.meta.id));
  if(!canceled(payment,s))fail('Remocao da cobranca ainda nao comprovada');
  const subs=await list<RemoteSubscription>(get,'/subscriptions?'+query(s.a.asaas_customer_id));
  if(subs.length>1||subs.some(q=>!subMatch(q,s)||q.deleted!==true))fail('Recorrencia ainda ativa ou concorrente');
  // Positive deletion evidence, not simply absence from the ordinary listing.
  const deleted=await list<RemoteSubscription>(get,'/subscriptions?'+query(s.a.asaas_customer_id,{deletedOnly:'true'}));
  const exact=deleted.filter(q=>q.id===s.p.meta.subscription);
  if(exact.length!==1||!subMatch(exact[0],s)||exact[0]!.deleted!==true)fail('Remocao da recorrencia ainda nao comprovada');
}
async function unchanged(c:PoolClient,i:Input,s:State){
  await lockRows(c,i.ownerId,s.a.subscription_id);
  const fresh=await read(c,i);
  if(JSON.stringify(fresh)!==JSON.stringify(s))fail('Vinculo local mudou durante consulta');
}
/** Sandbox only, existing scheduled card. Never changes access or releases PIX.
 * A durable marker precedes the single remote DELETE; a resumed run is GET only.
 * Final checkout closure, intent resolution and PIX scheduling are separate,
 * because a consumed checkout's remote lifecycle must be proven first. */
export async function cancelScheduledCard(db:Pool,i:Input,action:Action,get:GatewayGet,remove?:DeleteSubscription):Promise<Result>{
  check(i);
  if(!['preview','cancel','reconcile'].includes(action))throw Error('Acao invalida');
  return ownerLock(db,i.ownerId,async c=>{
    let state:State|undefined;
    const res=(decision:Result['decision'],reason?:string,reused?:boolean):Result=>({decision,intentId:i.intentId,
      paymentId:state?.p.gateway_payment_id,remoteSubscriptionId:state?.p.meta.subscription,nextDue:i.expectedDue,reason,reused});
    try{
      state=await tx(c,()=>read(c,i),true);
      if(state.p.meta.stage===SCHEDULED){
        await beforeDelete(state,get);
        if(action==='preview')return res('CANCEL_READY','Recorrencia e unica cobranca futura pendente comprovadas');
        if(action!=='cancel'||!remove)return res('REVIEW','Cancelamento ainda nao autorizado');
        const first=state;
        await tx(c,async()=>{
          await unchanged(c,i,first);
          const claimed=await c.query(`UPDATE payments SET gateway_response=gateway_response||$2::jsonb,gateway_updated_at=NOW()
            WHERE id=$1 AND status='PENDING' AND paid_at IS NULL AND gateway_response->>'stage'='SCHEDULED'`,
            [first.p.id,JSON.stringify({stage:REQUESTED,cardCancelRequestedAt:new Date().toISOString(),cancellationCheckoutLocalId:first.checkout.id})]);
          if(claimed.rowCount!==1)fail('Marcador mudou');
          const moved=await c.query("UPDATE asaas_payment_method_changes SET status='REVIEW',updated_at=NOW() WHERE id=$1 AND status='EXECUTING'",[i.intentId]);
          if(moved.rowCount!==1)fail('Intencao mudou');
        });
        // Exactly one DELETE attempt; even a lost response will only be reconciled.
        try{await remove('/subscriptions/'+encodeURIComponent(first.p.meta.subscription));}catch{/* outcome uncertain */}
        state=await tx(c,()=>read(c,i),true);
      }else if(action==='preview'){
        return res('REVIEW','Cancelamento ja reservado; utilizar conciliacao por GET');
      }
      await deletionProof(state,get);
      if(state.p.meta.stage===CONFIRMED)return res('CARD_CANCEL_CONFIRMED','Recorrencia e cobranca removidas; guarda mantida',true);
      if(state.p.meta.stage!==REQUESTED)fail('Marcador de cancelamento ausente');
      const proof=state;
      await tx(c,async()=>{
        await unchanged(c,i,proof);
        const updated=await c.query(`UPDATE payments SET status='CANCELED',gateway_status='DELETED',
          gateway_response=gateway_response||$2::jsonb,gateway_updated_at=NOW()
          WHERE id=$1 AND status='PENDING' AND paid_at IS NULL AND gateway_response->>'stage'=$3`,
          [proof.p.id,JSON.stringify({stage:CONFIRMED,status:'DELETED',cardCancelConfirmedAt:new Date().toISOString(),deleted:true}),REQUESTED]);
        if(updated.rowCount!==1)fail('Pagamento mudou');
        const hidden=await c.query('UPDATE asaas_checkout_sessions SET checkout_url=NULL,updated_at=NOW() WHERE id=$1 AND asaas_subscription_id IS NULL AND asaas_checkout_id=$2',[proof.checkout.id,proof.checkout.asaas_checkout_id]);
        if(hidden.rowCount!==1)fail('Checkout mudou');
      });
      return res('CARD_CANCEL_CONFIRMED','Recorrencia e cobranca removidas; guarda mantida',false);
    }catch(e){return res('REVIEW',e instanceof EvidenceError?e.message+'; nao repetir DELETE nem liberar PIX':'Prova de cancelamento ou vinculo inconclusivo; nao repetir DELETE nem liberar PIX');}
  });
}

/** A separate GET-only finalization. No fresh checkout, DELETE, payment or access change. */
export async function finalizeScheduledCardReturn(db:Pool,i:Input,get:GatewayGet):Promise<{decision:'PIX_RETURNED'|'ALREADY_FINALIZED'|'REVIEW';reason:string;nextDue:string}> {
  check(i);
  const result=(decision:'PIX_RETURNED'|'ALREADY_FINALIZED'|'REVIEW',reason:string)=>({decision,reason,nextDue:i.expectedDue});
  return ownerLock(db,i.ownerId,async c=>{
    try {
      const priorFinal=await tx(c,()=>c.query(`SELECT 1 FROM asaas_payment_method_changes a
        JOIN payments p ON p.subscription_id=a.subscription_id AND p.owner_user_id=a.owner_user_id AND p.due_date=a.target_due_date AND p.amount=a.amount
        JOIN asaas_checkout_sessions ch ON ch.id::text=p.gateway_response->>'cardReturnCheckoutLocalId' AND ch.owner_user_id=a.owner_user_id
          AND ch.subscription_id=a.subscription_id AND ch.asaas_checkout_id=p.gateway_response->>'checkoutSession'
        WHERE a.id=$1 AND a.owner_user_id=$2 AND a.target_due_date=$3::date AND a.status='CANCELED'
          AND a.from_method='PIX' AND a.to_method='CREDIT_CARD' AND a.checkout_session_id IS NULL AND a.execution_reserved_at IS NULL AND a.resolved_at IS NOT NULL
          AND ch.status='CANCELED' AND ch.checkout_url IS NULL AND ch.asaas_subscription_id IS NULL
          AND p.status='CANCELED' AND p.gateway_status='DELETED' AND p.paid_at IS NULL AND p.gateway_provider='ASAAS'
          AND p.gateway_response->>'origin'='SERVIU_CARD_METHOD_CHANGE_V1' AND p.gateway_response->>'stage'='CARD_RETURNED_TO_PIX'
          AND p.gateway_response->>'intentId'=a.id::text AND p.gateway_response->>'customer'=a.asaas_customer_id
          AND p.gateway_response->>'id'=p.gateway_payment_id AND p.gateway_response->>'deleted'='true'
          AND NULLIF(p.gateway_response->>'cardReturnFinalizedAt','') IS NOT NULL
          AND ($4::text IS NULL OR p.gateway_payment_id=$4) AND ($5::text IS NULL OR p.gateway_response->>'subscription'=$5)`,
          [i.intentId,i.ownerId,i.expectedDue,i.expectedGatewayPaymentId??null,i.expectedRemoteSubscriptionId??null]),true);
      if(priorFinal.rowCount===1)return result('ALREADY_FINALIZED','Encerramento local ja registrado; nenhuma nova operacao');
      const s=await tx(c,()=>read(c,i),true);
      const m=s.p.meta;
      if(s.replacement)fail('Restaurar fatura PIX original antes de encerrar a intencao');
      if(m.stage!==CONFIRMED||m.deleted!==true||m.status!=='DELETED'||!s.checkout.expired_safe||!s.checkout.link_hidden)
        fail('Cancelamento ainda nao confirmado ou checkout dentro da janela de seguranca');
      const requested=Date.parse(m.cardCancelRequestedAt??''),confirmed=Date.parse(m.cardCancelConfirmedAt??''),reserved=Date.parse(s.a.reserved_at??'');
      if(!Number.isFinite(requested)||!Number.isFinite(confirmed)||!Number.isFinite(reserved)||reserved>requested||requested>confirmed||confirmed>Date.now())
        fail('Cronologia de cancelamento divergente');
      await priorAndFuture(s,get);
      await verifyReturnedCardRemote({customer:m.customer,paymentId:m.id,subscriptionId:m.subscription,checkoutId:m.checkoutSession,due:m.dueDate,amount:s.p.amount},get);
      await tx(c,async()=>{
        await unchanged(c,i,s);
        const p=await c.query(`UPDATE payments SET gateway_response=gateway_response||$2::jsonb,gateway_updated_at=NOW()
          WHERE id=$1 AND status='CANCELED' AND gateway_status='DELETED' AND paid_at IS NULL AND gateway_response->>'stage'=$3`,
          [s.p.id,JSON.stringify({stage:'CARD_RETURNED_TO_PIX',cardReturnFinalizedAt:new Date().toISOString(),cardReturnReservedAt:s.a.reserved_at,cardReturnCheckoutLocalId:s.checkout.id}),CONFIRMED]);
        if(p.rowCount!==1)fail('Marcador divergiu');
        const ch=await c.query(`UPDATE asaas_checkout_sessions SET status='CANCELED',checkout_url=NULL,updated_at=NOW()
          WHERE id=$1 AND asaas_checkout_id=$2 AND asaas_subscription_id IS NULL AND checkout_url IS NULL
          AND expires_at < NOW()-INTERVAL '1 hour'`,[s.checkout.id,m.checkoutSession]);
        if(ch.rowCount!==1)fail('Checkout divergiu');
        const a=await c.query(`UPDATE asaas_payment_method_changes SET status='CANCELED',execution_reserved_at=NULL,checkout_session_id=NULL,resolved_at=NOW(),updated_at=NOW()
          WHERE id=$1 AND status='REVIEW' AND checkout_session_id=$2 AND execution_reserved_at IS NOT NULL`,[i.intentId,s.checkout.id]);
        if(a.rowCount!==1)fail('Intencao divergiu');
      });
      return result('PIX_RETURNED','Troca cancelada; PIX permanece vigente e geracao segue D-10');
    }catch(e){return result('REVIEW',e instanceof EvidenceError?e.message:'Prova remota/local inconclusiva ou operacao ja finalizada; nenhuma nova cobranca');}
  });
}
