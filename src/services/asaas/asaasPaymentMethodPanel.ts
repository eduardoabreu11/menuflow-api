import {productionPaymentMethodPilotOwner} from './asaasPixProductionPilotPolicy.js';
// Scoped adapter: the browser selects the method and confirms the displayed
// amount/competence. Gateway IDs are resolved server-side from the owner's evidence.
import type {Pool,PoolClient} from 'pg';
import {ownerLock,tx,cols,cancelRequestedPaymentMethodChange} from './asaasPaymentMethodChangeIntent.js';
import type {IntentRow} from './asaasPaymentMethodChangeIntent.js';
import {readChangeSnapshot,readChangeGatewayEvidence} from './asaasPaymentMethodChangeEvidence.js';
import type {GatewayGet} from './asaasPaymentMethodChangeEvidence.js';
import {previewPaymentMethodChange} from './asaasPaymentMethodChangePreview.js';
import type {PaymentMode,RemotePayment} from './asaasPaymentMethodChangePreview.js';
import {reconcilePixToCardCheckout,startOpenInvoicePixToCard,returnOpenInvoiceToPix} from './asaasPixToCardCheckout.js';
import {changePaidCardToPix} from './asaasPaidCardToPix.js';
import type {PaidCardInput} from './asaasPaidCardToPix.js';
import {cancelScheduledCard,finalizeScheduledCardReturn} from './asaasScheduledCardCancellation.js';
import {validatePaymentMethodCheckoutLink} from './asaasCheckoutLink.js';
import {HISTORIC_CARD_CHECKOUT,PIX_IDENTIFIED} from './asaasPixMonthlyAccessPolicy.js';
import {inOpenInvoiceWindow,localOpenPixInvoice,provenOpenPixInvoice} from './asaasOpenInvoicePaymentPolicy.js';
import type {InvoiceRemotePayment} from './asaasOpenInvoicePaymentPolicy.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAY=/^pay_[A-Za-z0-9_]+$/;
const SUB=/^sub_[A-Za-z0-9_]+$/;
const SANDBOX='https://api-sandbox.asaas.com/v3';
export function panelEnabled(owner:string,env:NodeJS.ProcessEnv=process.env){
  if(env.ASAAS_ENV==='production')return productionPaymentMethodPilotOwner(env)===owner;
  return UUID.test(owner)&&env.ASAAS_PAYMENT_METHOD_PANEL_ENABLED==='true'&&env.ASAAS_PAYMENT_METHOD_CHANGE_ENABLED==='true'&&
    env.ASAAS_PAYMENT_METHOD_CHANGE_OWNER_ID===owner&&env.ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID===owner&&
    env.ASAAS_ENV==='sandbox'&&(env.ASAAS_BASE_URL??SANDBOX).trim().replace(/\/+$/,'')===SANDBOX&&
    env.DB_NAME==='serviu_dev'&&['localhost','127.0.0.1','::1'].includes(env.DB_HOST??'')&&
    ['CREATION','ONBOARDING','RENEWAL','RECOVERY','ACCESS','GENERATION'].every(k=>env['ASAAS_PIX_MONTHLY_'+k+'_ENABLED']==='true')&&
    env.ASAAS_WEBHOOK_RECOVERY_ENABLED!=='true'&&env.ASAAS_CHECKOUT_FAST_RECONCILIATION_ENABLED!=='true';
}
export type PanelChoice={target:PaymentMode;subscriptionId:string;due:string;amount:string};
export type PanelAction={action:'preview'|'confirm';choice:PanelChoice}|{action:'refresh'|'cancel';intentId:string};
export function parsePanelAction(value:unknown):PanelAction|null{
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const b=value as Record<string,unknown>;
  const exact=(keys:string[])=>Object.keys(b).length===keys.length&&Object.keys(b).every(k=>keys.includes(k));
  if((b.action==='preview'||b.action==='confirm')&&exact(['action','target','subscriptionId','due','amount'])&&
    (b.target==='PIX'||b.target==='CREDIT_CARD')&&typeof b.subscriptionId==='string'&&UUID.test(b.subscriptionId)&&
    typeof b.due==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(b.due)&&typeof b.amount==='string'&&/^\d{1,10}\.\d{2}$/.test(b.amount)&&Number(b.amount)>0){
    const d=new Date(b.due+'T00:00:00Z');
    if(!Number.isFinite(d.getTime())||d.toISOString().slice(0,10)!==b.due)return null;
    return {action:b.action,choice:{target:b.target,subscriptionId:b.subscriptionId,due:b.due,amount:b.amount}};
  }
  if((b.action==='refresh'||b.action==='cancel')&&exact(['action','intentId'])&&typeof b.intentId==='string'&&UUID.test(b.intentId))return {action:b.action,intentId:b.intentId};
  return null;
}
type Sub={id:string;status:string;due:string;today:string;amount:string;remote:string|null;pix:boolean;pause:string};
type Open=IntentRow&{pix_switch_phase:string|null;pix_switch_cancel_checkout:boolean;stage:string|null;checkout_paid_event:boolean;checkout_terminal_event:boolean;checkout_status:string|null;checkout_remote:string|null;checkout_url:string|null;unexpired:boolean;expired_safe:boolean};
type Local={sub:Sub|null;open:Open|null};
type ChangeStage='REQUESTED'|'CHECKOUT_READY'|'WAIT_PAYMENT'|'CARD_SCHEDULED'|'RETURN_WAIT'|'REVIEW';
type PublicChange={id:string;from:PaymentMode;to:PaymentMode;due:string;amount:string;stage:ChangeStage;checkoutUrl:string|null;canCancel:boolean};
type InvoiceState='NOT_OPEN'|'OPEN'|'REVIEW'|'IN_PROGRESS';
export type PanelStatus={enabled:true;invoiceState:InvoiceState;subscriptionId:string|null;currentMethod:PaymentMode|null;due:string|null;amount:string|null;canChoose:boolean;change:PublicChange|null};
type Gateway={get:GatewayGet;post:(path:string,body:unknown)=>Promise<{id?:string;link?:string}>;remove:(path:string)=>Promise<unknown>;callbackUrl:string};
type ActionResult={decision:string;nextDue?:string};
function requireEvidence(ok:unknown):asserts ok{if(!ok)throw new Error('Estado financeiro nao elegivel');}
async function local(c:PoolClient,owner:string):Promise<Local>{
  const subs=(await c.query<Sub>(`SELECT s.id,s.status,s.next_billing_date::text AS due,(NOW() AT TIME ZONE 'America/Fortaleza')::date::text AS today,s.monthly_price::text AS amount,
    s.asaas_subscription_id AS remote,s.billing_pause_state AS pause,(${PIX_IDENTIFIED}) AS pix
    FROM subscriptions s WHERE s.owner_user_id=$1 AND s.status<>'CANCELED' LIMIT 2`,[owner])).rows;
  requireEvidence(subs.length<=1);
  const intents=(await c.query<Open>(`SELECT ${cols.split(',').map(x=>'a.'+x).join(',')},
    ch.status AS checkout_status,ch.asaas_checkout_id AS checkout_remote,ch.checkout_url,
    EXISTS(SELECT 1 FROM asaas_webhook_events e WHERE e.event_name='CHECKOUT_PAID'
      AND e.processed_at IS NOT NULL AND e.payload->'checkout'->>'id'=ch.asaas_checkout_id
      AND e.payload->'checkout'->>'externalReference'=ch.id::text
      AND (e.payload->'checkout'->>'customer' IS NULL OR e.payload->'checkout'->>'customer'=ch.asaas_customer_id)) AS checkout_paid_event,
    EXISTS(SELECT 1 FROM asaas_webhook_events e WHERE e.event_name IN ('CHECKOUT_CANCELED','CHECKOUT_EXPIRED')
      AND e.processed_at IS NOT NULL AND e.payload->'checkout'->>'id'=ch.asaas_checkout_id
      AND e.payload->'checkout'->>'externalReference'=ch.id::text
      AND (e.payload->'checkout'->>'customer' IS NULL OR e.payload->'checkout'->>'customer'=ch.asaas_customer_id)) AS checkout_terminal_event,
    COALESCE(ch.expires_at>NOW(),false) AS unexpired,
    COALESCE(ch.expires_at<NOW()-INTERVAL '1 hour',false) AS expired_safe,
    (SELECT p.gateway_response->>'pixSwitchPhase' FROM payments p WHERE p.owner_user_id=a.owner_user_id AND p.subscription_id=a.subscription_id
      AND p.gateway_response->>'pixSwitchIntentId'=a.id::text LIMIT 1) AS pix_switch_phase,
    EXISTS(SELECT 1 FROM payments p WHERE p.owner_user_id=a.owner_user_id AND p.subscription_id=a.subscription_id
      AND p.gateway_response->>'pixSwitchIntentId'=a.id::text AND p.gateway_response ? 'pixSwitchCancelCheckoutAt') AS pix_switch_cancel_checkout,
    (SELECT p.gateway_response->>'stage' FROM payments p WHERE p.owner_user_id=a.owner_user_id AND p.subscription_id=a.subscription_id
      AND p.due_date=a.target_due_date AND p.gateway_response->>'intentId'=a.id::text
      AND p.gateway_response->>'origin' IN ('SERVIU_CARD_METHOD_CHANGE_V1','SERVIU_CARD_TO_PIX_V1') LIMIT 1) AS stage
    FROM asaas_payment_method_changes a LEFT JOIN asaas_checkout_sessions ch ON ch.id=a.checkout_session_id
      AND ch.owner_user_id=a.owner_user_id AND ch.subscription_id=a.subscription_id AND ch.asaas_customer_id=a.asaas_customer_id AND ch.amount=a.amount
    WHERE a.owner_user_id=$1 AND a.status IN ('REQUESTED','EXECUTING','REVIEW') LIMIT 2`,[owner])).rows;
  requireEvidence(intents.length<=1);
  return {sub:subs[0]??null,open:intents[0]??null};
}
async function read(db:Pool,owner:string){return ownerLock(db,owner,c=>tx(c,()=>local(c,owner),true));}
function method(s:Sub|null):PaymentMode|null{return s?.remote?'CREDIT_CARD':s?.pix?'PIX':null;}
function changeStage(a:Open):ChangeStage{
  if(a.status==='REQUESTED')return 'REQUESTED';
  if(a.stage==='CARD_CANCEL_REQUESTED'||a.stage==='CARD_CANCEL_CONFIRMED'||a.pix_switch_phase==='RESTORE_REQUESTED')return 'RETURN_WAIT';
  if(a.status==='REVIEW')return a.pix_switch_cancel_checkout?'RETURN_WAIT':'REVIEW';
  if(a.stage==='SCHEDULED')return 'CARD_SCHEDULED';
  if(a.pix_switch_cancel_checkout||a.checkout_terminal_event)return 'RETURN_WAIT';
  if(a.checkout_paid_event)return 'WAIT_PAYMENT';
  if(a.checkout_status==='PENDING'&&a.unexpired&&a.checkout_remote&&a.checkout_url)return 'CHECKOUT_READY';
  return 'WAIT_PAYMENT';
}
function link(a:Open):string|null{
  if(changeStage(a)!=='CHECKOUT_READY'||!a.checkout_remote)return null;
  try{return validatePaymentMethodCheckoutLink(a.checkout_url,a.checkout_remote);}catch{return null;}
}
function eligibleWindow(s:Sub|null):s is Sub{
  return !!s&&s.status==='ACTIVE'&&s.pause==='RUNNING'&&!!method(s)&&inOpenInvoiceWindow(s.today,s.due);
}
// Read-only proof: outside D-10 and without a pending local PIX, no gateway request.
async function pixInvoiceState(db:Pool,owner:string,s:Sub,get:GatewayGet):Promise<InvoiceState>{
  return ownerLock(db,owner,async c=>{
    const state=await tx(c,()=>readChangeSnapshot(c,owner),true);
    const snap=state.snapshot;
    requireEvidence(state.subscriptionId===s.id&&snap.due===s.due&&snap.amount===s.amount);
    const p=localOpenPixInvoice(snap);
    if(!p)return snap.localPayments.length===0?'NOT_OPEN':'REVIEW';
    const evidence=await readChangeGatewayEvidence(snap,get);
    const decision=previewPaymentMethodChange(snap,evidence).decision;
    if(decision!=='EXISTING_CHARGE')return 'REVIEW';
    const individual=await get<InvoiceRemotePayment>('/payments/'+encodeURIComponent(p.gateway_payment_id!));
    if(!provenOpenPixInvoice(snap,evidence,individual,decision))return 'REVIEW';
    const latest=await tx(c,()=>readChangeSnapshot(c,owner),true);
    return JSON.stringify(latest)===JSON.stringify(state)?'OPEN':'REVIEW';
  });
}
export async function getPaymentMethodPanel(db:Pool,owner:string,get?:GatewayGet):Promise<PanelStatus>{
  const {sub:s,open:a}=await read(db,owner);const m=method(s);
  let invoiceState:InvoiceState=a?'IN_PROGRESS':'NOT_OPEN';
  if(!a&&eligibleWindow(s)&&get){
    try {
      if(m==='PIX')invoiceState=await pixInvoiceState(db,owner,s,get);
      else if(m==='CREDIT_CARD'){
        const i=await discoverPaidCard(db,owner,s,get);
        const r=await changePaidCardToPix(db,i,'preview',get);
        invoiceState=r.decision==='READY'?'OPEN':'REVIEW';
      }
    }catch{invoiceState='REVIEW';}
  }
  // An early REQUESTED intent is cancelable only; it cannot authorize a new checkout.
  return {enabled:true,invoiceState,subscriptionId:s?.id??null,currentMethod:m,due:s?.due??null,amount:s?.amount??null,canChoose:invoiceState==='OPEN',
    change:a?{id:a.id,from:a.from_method,to:a.to_method,due:a.target_due_date,amount:a.amount,stage:changeStage(a),checkoutUrl:link(a),
      canCancel:a.status==='REQUESTED'||(a.from_method==='PIX'&&a.status==='EXECUTING'&&a.stage==='SCHEDULED'&&a.expired_safe)||
        (!!a.pix_switch_phase&&!a.stage&&!a.checkout_paid_event&&!a.checkout_terminal_event&&!a.pix_switch_cancel_checkout&&a.pix_switch_phase!=='RESTORE_REQUESTED'&&
          (a.checkout_status==='PENDING'||(a.checkout_status==='CREATING'&&!!a.checkout_remote)||!a.checkout_status||a.checkout_status==='FAILED'))}:null};
}
function checkChoice(s:Local,choice:PanelChoice){
  requireEvidence(eligibleWindow(s.sub)&&s.sub.id===choice.subscriptionId&&s.sub.due===choice.due&&s.sub.amount===choice.amount&&method(s.sub)!==choice.target);
  requireEvidence(!s.open);
}
// Resolve an existing paid card checkout and its prior paid charge from the
// local owner/subscription; never use browser-provided gateway identifiers.
async function discoverPaidCard(db:Pool,owner:string,s:Sub,get:GatewayGet,recovery=false):Promise<PaidCardInput>{
  const proof=await ownerLock(db,owner,c=>tx(c,async()=>{
    requireEvidence(s.remote&&SUB.test(s.remote));
    const ch=(await c.query<{id:string;customer:string}>(`SELECT c.asaas_checkout_id AS id,c.asaas_customer_id AS customer
      FROM asaas_checkout_sessions c WHERE c.owner_user_id=$1 AND c.subscription_id=$2 AND c.asaas_subscription_id=$3 AND c.status='PAID'
      AND NOT (${HISTORIC_CARD_CHECKOUT}) LIMIT 2`,[owner,s.id,s.remote])).rows;
    requireEvidence(ch.length===1&&ch[0]&&/^cus_[A-Za-z0-9_]+$/.test(ch[0].customer)&&/^[A-Za-z0-9_-]{8,150}$/.test(ch[0].id));
    const prior=(await c.query<{id:string}>(`SELECT gateway_payment_id AS id FROM payments WHERE owner_user_id=$1 AND subscription_id=$2
      AND status='PAID' AND paid_at IS NOT NULL AND gateway_provider='ASAAS' AND (due_date+INTERVAL '1 month')::date=$3::date LIMIT 2`,[owner,s.id,s.due])).rows;
    requireEvidence(prior.length===1&&prior[0]&&PAY.test(prior[0].id));
    let future:string|null=null;
    if(recovery){
      const f=(await c.query<{id:string}>(`SELECT p.gateway_payment_id AS id FROM payments p JOIN asaas_payment_method_changes a
        ON a.id::text=p.gateway_response->>'intentId' AND a.owner_user_id=p.owner_user_id AND a.subscription_id=p.subscription_id
        WHERE p.owner_user_id=$1 AND p.subscription_id=$2 AND p.due_date=$3::date AND a.status='REVIEW' AND a.from_method='CREDIT_CARD' AND a.to_method='PIX'
        AND p.gateway_response->>'origin'='SERVIU_CARD_TO_PIX_V1' AND p.gateway_response->>'stage'='CANCEL_REQUESTED' LIMIT 2`,[owner,s.id,s.due])).rows;
      requireEvidence(f.length===1&&f[0]&&PAY.test(f[0].id));future=f[0].id;
    }
    return {customer:ch[0].customer,checkoutId:ch[0].id,priorPaymentId:prior[0].id,remoteSubscriptionId:s.remote,future};
  },true));
  let future=proof.future;
  if(!future){
    const r=await get<{data:RemotePayment[];hasMore:boolean}>('/payments?'+new URLSearchParams({customer:proof.customer,limit:'100',offset:'0','dueDate[ge]':s.due.slice(0,7)+'-01'}));
    requireEvidence(r&&r.hasMore===false&&Array.isArray(r.data)&&r.data.length===1);
    const p=r.data[0];requireEvidence(p&&PAY.test(p.id)&&p.customer===proof.customer&&p.subscription===proof.remoteSubscriptionId&&p.checkoutSession===proof.checkoutId&&p.billingType==='CREDIT_CARD'&&p.status==='PENDING'&&p.deleted!==true&&p.dueDate===s.due);
    future=p.id;
  }
  return {ownerId:owner,expectedDue:s.due,expectedAmount:s.amount,expectedSubscriptionId:s.id,remoteSubscriptionId:proof.remoteSubscriptionId,priorPaymentId:proof.priorPaymentId,futurePaymentId:future,checkoutId:proof.checkoutId};
}
// Read-only previews; actual execution revalidates every gateway proof again.
export async function performPanelAction(db:Pool,owner:string,action:PanelAction,g:Gateway,automatic=false):Promise<ActionResult>{
  const state=await read(db,owner);
  if('choice' in action){
    const choice=action.choice;checkChoice(state,choice);
    if(choice.target==='PIX'){
      const i=await discoverPaidCard(db,owner,state.sub!,g.get);
      requireEvidence(i.expectedDue===choice.due&&i.expectedAmount===choice.amount&&i.expectedSubscriptionId===choice.subscriptionId);
      return changePaidCardToPix(db,i,action.action==='preview'?'preview':'execute',g.get,action.action==='confirm'?g.remove:undefined);
    }
    const invoice=await pixInvoiceState(db,owner,state.sub!,g.get);
    if(invoice!=='OPEN')return {decision:invoice==='NOT_OPEN'?'INVOICE_NOT_OPEN':'REVIEW'};
    return startOpenInvoicePixToCard(db,owner,choice,g,action.action);
  }
  const a=state.open;requireEvidence(a&&a.id===action.intentId);
  const i={ownerId:owner,intentId:a.id,expectedDue:a.target_due_date};
  if(action.action==='cancel'){
    if(a.status==='REQUESTED'){await cancelRequestedPaymentMethodChange(db,owner,a.id);return {decision:'CANCELED'};}
    if(a.pix_switch_phase&&!a.stage)return returnOpenInvoiceToPix(db,i,g,'cancel');
    requireEvidence(a.from_method==='PIX'&&a.status==='EXECUTING'&&a.stage==='SCHEDULED'&&a.expired_safe);
    const r=await cancelScheduledCard(db,i,'cancel',g.get,g.remove);
    if(r.decision!=='CARD_CANCEL_CONFIRMED')return r;
    return a.pix_switch_phase?returnOpenInvoiceToPix(db,i,g,'reconcile'):finalizeScheduledCardReturn(db,i,g.get);
  }
  requireEvidence(a.status!=='REQUESTED');
  if(a.from_method==='CREDIT_CARD'){
    requireEvidence(state.sub&&state.sub.id===a.subscription_id&&state.sub.due===a.target_due_date&&state.sub.amount===a.amount);
    const p=await discoverPaidCard(db,owner,state.sub,g.get,true);
    return changePaidCardToPix(db,p,'reconcile',g.get);
  }
  if(a.stage==='CARD_CANCEL_REQUESTED'||a.stage==='CARD_CANCEL_CONFIRMED'){
    const r=a.stage==='CARD_CANCEL_CONFIRMED'?{decision:'CARD_CANCEL_CONFIRMED'}:await cancelScheduledCard(db,i,'reconcile',g.get);
    if(r.decision!=='CARD_CANCEL_CONFIRMED')return r;
    return a.pix_switch_phase?returnOpenInvoiceToPix(db,i,g,'reconcile'):finalizeScheduledCardReturn(db,i,g.get);
  }
  // Refresh is reconciliation only. It must never dispatch a new checkout.
  if(a.pix_switch_phase&&(!a.checkout_remote||a.pix_switch_cancel_checkout||a.checkout_terminal_event||a.pix_switch_phase==='RESTORE_REQUESTED'||['CANCELED','EXPIRED','FAILED'].includes(a.checkout_status??''))){
    const result=await returnOpenInvoiceToPix(db,i,g,'reconcile');
    if(result.decision==='REVIEW'&&(!automatic||a.checkout_paid_event)&&(a.pix_switch_cancel_checkout||(a.checkout_terminal_event&&a.checkout_paid_event))&&a.pix_switch_phase==='REMOVED'&&a.checkout_remote&&['PENDING','PAID'].includes(a.checkout_status??'')){
      // A card charge can win the race with a cancellation request. Only
      // positive financial reconciliation supersedes the cancellation review.
      // WAIT_PAYMENT (including an empty list) does not prove cancellation.
      const card=await reconcilePixToCardCheckout(db,i,g.get);
      if(card.decision==='CARD_SCHEDULED'||card.decision==='APPLIED')return card;
    }
    return result;
  }
  if(!a.checkout_remote)return {decision:'REVIEW'};
  return reconcilePixToCardCheckout(db,i,g.get);
}

// Automatic recovery never executes a new intention or dispatches a new checkout.
// The existing owner lock, durable markers and exact GET evidence remain authoritative.
export async function recoverPaymentMethodChangeOnce(db:Pool,owner:string,g:Gateway):Promise<ActionResult>{
 const {open:a}=await read(db,owner);
 if(!a||a.status==='REQUESTED')return {decision:'IDLE'};
 // No checkout ID + no terminal/restore marker is inconclusive. In particular
 // do not restore between PIX removal and the original checkout dispatch.
 if(a.from_method==='PIX'){
  const returning=a.stage==='CARD_CANCEL_REQUESTED'||a.stage==='CARD_CANCEL_CONFIRMED'||
    a.pix_switch_phase==='RESTORE_REQUESTED'||(a.checkout_status==='FAILED'&&!a.checkout_remote)||
    (!!a.checkout_remote&&(a.checkout_terminal_event||a.pix_switch_cancel_checkout));
  if(!returning&&!a.checkout_remote)return {decision:'REVIEW'};
  // A checkout event is not payment proof. Keep polling only a receipt-proven
  // session; never synthesize a paid receipt.
  if(!returning&&!a.checkout_paid_event)return {decision:'WAIT_CHECKOUT_EVENT'};
 }
 return performPanelAction(db,owner,{action:'refresh',intentId:a.id},g,true);
}
