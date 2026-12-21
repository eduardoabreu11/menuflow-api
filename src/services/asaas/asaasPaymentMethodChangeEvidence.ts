import { HISTORIC_CARD_CHECKOUT } from './asaasPixMonthlyAccessPolicy.js';
import type { PoolClient } from 'pg';
import type { LocalPayment, Snapshot, RemotePayment, RemoteSubscription, PaymentMode, GatewayEvidence } from './asaasPaymentMethodChangePreview.js';

export type ChangeSnapshot = { subscriptionId:string; snapshot:Snapshot };
export type GatewayGet = <T>(path:string)=>Promise<T>;

type LocalSubscription = { id:string; status:string; pause:string; due:string; today:string; amount:string; customer:string|null; remote_id:string|null };
type Checkout = { status:string; subscription_id:string|null; remote_id:string|null; customer:string|null; paid_proof:boolean };
const paymentFields=`p.id,p.due_date::text AS due,p.amount::text,p.status,p.gateway_status,p.gateway_payment_id,
  (p.paid_at IS NOT NULL) AS paid,(p.owner_user_id=$1) IS TRUE AS owned,p.gateway_provider AS provider,
  p.gateway_response->>'origin' AS origin,p.gateway_response->>'stage' AS stage`;

export async function readChangeSnapshot(client:PoolClient,owner:string):Promise<ChangeSnapshot> {
  const {rows}=await client.query<LocalSubscription>(`SELECT s.id,s.status,s.billing_pause_state AS pause,
    s.next_billing_date::text AS due,(NOW() AT TIME ZONE 'America/Fortaleza')::date::text AS today,
    s.monthly_price::text AS amount,u.asaas_customer_id AS customer,s.asaas_subscription_id AS remote_id
    FROM subscriptions s JOIN users u ON u.id=s.owner_user_id AND u.role='RESTAURANT_OWNER'
    WHERE s.owner_user_id=$1 AND s.status<>'CANCELED' LIMIT 2`,[owner]);
  const s=rows[0];
  if(rows.length!==1 || !s) throw new Error('Assinatura unica do proprietario nao encontrada');
  const checkouts=(await client.query<Checkout>(`SELECT c.status,c.subscription_id,c.asaas_subscription_id AS remote_id,
    c.asaas_customer_id AS customer,EXISTS(SELECT 1 FROM asaas_webhook_events e
    WHERE e.event_name='CHECKOUT_PAID' AND e.processed_at IS NOT NULL
    AND e.payload->'checkout'->>'id'=c.asaas_checkout_id
    AND e.payload->'checkout'->>'externalReference'=c.id::text) AS paid_proof
    FROM asaas_checkout_sessions c WHERE c.owner_user_id=$1
    AND c.status IN ('CREATING','PENDING','PAID','EXPIRED') AND NOT (${HISTORIC_CARD_CHECKOUT}) LIMIT 101`,[owner])).rows;
  const mode:PaymentMode=s.remote_id===null?'PIX':'CREDIT_CARD';
  const card=checkouts.filter(c=>c.status==='PAID' && c.subscription_id===s.id && c.remote_id===s.remote_id && c.paid_proof);
  const customer=mode==='PIX'?s.customer:card.length===1?card[0]!.customer:null;
  if (!customer || !/^cus_[A-Za-z0-9_]+$/.test(customer)) throw new Error('Cliente Asaas comprovado nao encontrado');
  const conflicts=mode==='PIX'?checkouts.length:checkouts.length-card.length+(card.length===1?0:1);
  const prior=(await client.query<LocalPayment>(`SELECT ${paymentFields} FROM payments p
    WHERE p.subscription_id=$2 AND p.owner_user_id=$1 AND p.gateway_provider='ASAAS'
    AND p.status='PAID' AND p.paid_at IS NOT NULL
    AND p.gateway_response->>'origin'='SERVIU_PIX_MONTHLY_V1'
    AND p.gateway_response->>'stage'='LINKED'
    AND NULLIF(p.gateway_response->>'pixRenewalAppliedAt','') IS NOT NULL
    AND (p.due_date+INTERVAL '1 month')::date=$3::date LIMIT 2`,[owner,s.id,s.due])).rows;
  const local=(await client.query<LocalPayment>(`SELECT ${paymentFields} FROM payments p
    WHERE p.subscription_id=$2 AND p.due_date>=date_trunc('month',$3::date::timestamp)::date
    ORDER BY p.due_date,p.id LIMIT 101`,[owner,s.id,s.due])).rows;
  if (local.length>100 || checkouts.length>100) throw new Error('Volume exige revisao manual');
  const snapshot:Snapshot={mode,status:s.status,pause:s.pause,due:s.due,today:s.today,amount:s.amount,
    customer,remoteSubscriptionId:s.remote_id,conflictingCheckouts:conflicts,
    priorPix:prior.length===1?prior[0]!:null,localPayments:local};
  return {subscriptionId:s.id,snapshot};
}

export async function readChangeGatewayEvidence(snapshot:Snapshot,get:GatewayGet):Promise<GatewayEvidence> {
  const p=snapshot.priorPix?.gateway_payment_id;
  const remoteId=snapshot.remoteSubscriptionId;
  const priorPix=snapshot.mode==='PIX' && p && /^pay_[A-Za-z0-9_]+$/.test(p)
    ? await get<RemotePayment>('/payments/'+encodeURIComponent(p)) : null;
  const subscription=snapshot.mode==='CREDIT_CARD' && remoteId && /^sub_[A-Za-z0-9_]+$/.test(remoteId)
    ? await get<RemoteSubscription>('/subscriptions/'+encodeURIComponent(remoteId)) : null;
  const params=new URLSearchParams({customer:snapshot.customer,limit:'100',offset:'0','dueDate[ge]':snapshot.due.slice(0,7)+'-01'});
  const listing=await get<{data:RemotePayment[];hasMore:boolean}>('/payments?'+params.toString());
  const complete=Array.isArray(listing?.data) && listing.hasMore===false && listing.data.length<=100 &&
    listing.data.every(r=>r!==null && typeof r==='object');

  return {priorPix,subscription,payments:complete?listing.data:[],complete};
}
