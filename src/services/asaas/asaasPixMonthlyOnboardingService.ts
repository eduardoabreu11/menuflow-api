import {noActiveMethodChangeLocked} from './asaasPaymentMethodLegacyIsolation.js';
import { pixMutationAllowed, pixNewContractsPaused, PIX_PROD_MUTATION_DB, pixGatewayMatches } from "./asaasPixProductionPilotPolicy.js";
import { HISTORIC_CARD_CHECKOUT } from "./asaasPixMonthlyAccessPolicy.js";
import type { PoolClient } from 'pg';
import { pool } from '../../database/database.js';
import { ensureAsaasConfigured } from '../../config/asaas.js';
import { AppError } from '../../utils/AppError.js';
import { asaasRequest } from './asaasClient.js';
import { createReservedAsaasPixMonthlyPayment } from './asaasPixMonthlyCreationService.js';
import { getAsaasPixQrCode } from './asaasPixMonthlyGatewayService.js';
import { PIX_LOCAL_DATABASE } from './asaasPixMonthlyAccessPolicy.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CUSTOMER = /^cus_[A-Za-z0-9_]+$/;
const PAYMENT = /^pay_[A-Za-z0-9_]+$/;
const ORIGIN = 'SERVIU_PIX_MONTHLY_V1';
const LOCK_NAMESPACE = 617302;
const conflict = (message: string) => new AppError(message, 409);

type Owner = { id: string; name: string; email: string | null; cpf: string | null; asaas_customer_id: string | null };
type Plan = { id: string; name: string; amount: string };
type Subscription = { id: string; restaurant_id: string | null; plan_name: string; amount: string; due: string; status: string; asaas_subscription_id: string | null };
type PaymentRow = { id: string; subscription_id: string; owner_user_id: string; amount: string; due: string; status: string; gateway_payment_id: string | null; gateway_response: { origin?: string; stage?: string; initialPlanId?: string; customerCreationRequestedAt?: string; pixRenewalAppliedAt?: string; pixCancellationRequestedAt?: string } | null; gateway_provider: string; asaas_customer_id: string | null; subscription_status: string; paid_at: Date | null };
type RemoteCustomer = { id: string; externalReference?: string | null; cpfCnpj?: string | null; deleted?: boolean };
type RemotePayment = { id: string; customer: string; billingType: string; externalReference?: string; dueDate: string; value: number; status: string; subscription?: string | null; checkoutSession?: string | null; installment?: string | null; deleted?: boolean; paymentDate?: string | null; clientPaymentDate?: string | null; confirmedDate?: string | null };
export type InitialPixInput = { ownerUserId: string; restaurantId: string; planId: string };

function cents(raw: unknown): number | null {
  if ((typeof raw !== 'string' && typeof raw !== 'number') || !/^\d+(?:\.\d{1,2})?$/.test(String(raw))) return null;
  const [a,b=''] = String(raw).split('.');
  const n = Number(a)*100 + Number(b.padEnd(2,'0'));
  return Number.isSafeInteger(n) && n>0 ? n : null;
}
export function normalizeOwnerCpf(raw: string | null): string {
  const cpf = (raw ?? '').replace(/[.\-\s]/g,'');
  if (!/^\d{11}$/.test(cpf) || /^(\d)\1{10}$/.test(cpf)) throw new AppError('CPF do proprietario invalido', 409);
  for (const count of [9,10]) {
    let sum = 0;
    for(let i=0;i<count;i++) sum += Number(cpf[i])*(count+1-i);
    const rest = (sum*10)%11;
    if (Number(cpf[count]) !== (rest===10?0:rest)) throw new AppError('CPF do proprietario invalido',409);
  }
  return cpf;
}
export function isPixOnboardingPilot(owner: string): boolean {
  if(process.env.ASAAS_ENV==='production')return pixMutationAllowed(owner);
  return process.env.ASAAS_ENV === 'sandbox' &&
    process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED === 'true' &&
    process.env.ASAAS_PIX_MONTHLY_ONBOARDING_ENABLED === 'true' &&
    UUID.test(owner) && owner === process.env.ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID &&
    ['localhost','127.0.0.1','::1'].includes(process.env.DB_HOST ?? '');
}
async function assertLocal(client: PoolClient) {
  const r=await client.query<{safe:boolean}>(`SELECT (${process.env.ASAAS_ENV==='production'?PIX_PROD_MUTATION_DB:PIX_LOCAL_DATABASE}) AS safe`);
  if(r.rows[0]?.safe!==true) throw new AppError('Banco efetivo nao autorizado para contratacao PIX',403);
}
function assertPilot(owner: string) {
  if(!isPixOnboardingPilot(owner)) throw new AppError('Contratacao PIX indisponivel',403);
  const config=ensureAsaasConfigured();
  if(!pixGatewayMatches(config)) throw new AppError('Ambiente Asaas PIX invalido',403);
}
// Shared with card checkout per explicitly authorized owner. No wait/queued pool exhaustion.
// Session lock spans local reservation and remote calls; no SQL transaction spans HTTP.
export async function withPixPilotOwnerLock<T>(owner: string, work: (client: PoolClient)=>Promise<T>): Promise<T> {
  assertPilot(owner);
  const client=await pool.connect();
  let locked=false, destroy=false;
  try {
    await assertLocal(client);
    const result=await client.query<{acquired:boolean}>('SELECT pg_try_advisory_lock($1::int, hashtext($2::text)) AS acquired',[LOCK_NAMESPACE,owner]);
    locked=result.rows[0]?.acquired===true;
    if(!locked) throw conflict('Outra contratacao esta em andamento');
    return await work(client);
  } finally {
    if(locked) {
      try {
        const r=await client.query<{released:boolean}>('SELECT pg_advisory_unlock($1::int, hashtext($2::text)) AS released',[LOCK_NAMESPACE,owner]);
        destroy=r.rows[0]?.released!==true;
      } catch { destroy=true; }
    }
    client.release(destroy);
  }
}
async function tx<T>(client: PoolClient, work:()=>Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    const value=await work(); await client.query('COMMIT'); return value;
  } catch(error) { await client.query('ROLLBACK'); throw error; }
}
async function lockOwner(client: PoolClient, owner: string): Promise<Owner> {
  const r=await client.query<Owner>("SELECT id,name,email,cpf,asaas_customer_id FROM users WHERE id=$1 AND role='RESTAURANT_OWNER' FOR UPDATE",[owner]);
  if(r.rows.length!==1 || !r.rows[0]) throw new AppError('Proprietario nao encontrado',404);
  normalizeOwnerCpf(r.rows[0].cpf);
  return r.rows[0];
}
async function assertNoCard(client: PoolClient, owner: string) {
  if(!await noActiveMethodChangeLocked(client,owner))throw conflict("Troca de metodo em conciliacao");
  // EXPIRED is deliberately conservative until terminal state has been reviewed.
  const r=await client.query(`SELECT 1 FROM asaas_checkout_sessions c WHERE c.owner_user_id=$1 AND c.status IN ('CREATING','PENDING','PAID','EXPIRED') AND NOT (${HISTORIC_CARD_CHECKOUT}) LIMIT 1`,[owner]);
  if(r.rowCount) throw conflict('Existe checkout de cartao; conclua ou revise antes de contratar PIX');
}
const PAY_SELECT = `SELECT p.id,p.subscription_id,p.owner_user_id,p.amount::text,p.due_date::text AS due,p.status,p.gateway_payment_id,p.gateway_response,p.gateway_provider,u.asaas_customer_id,s.status AS subscription_status,p.paid_at
  FROM payments p JOIN subscriptions s ON s.id=p.subscription_id AND s.owner_user_id=p.owner_user_id
  JOIN users u ON u.id=p.owner_user_id AND u.role='RESTAURANT_OWNER'
  WHERE s.asaas_subscription_id IS NULL AND s.status<>'CANCELED' AND p.owner_user_id=$1 AND p.subscription_id=$2
  AND p.due_date=s.next_billing_date AND (p.status<>'CANCELED'
    OR (s.status='PENDING' AND p.gateway_response->>'origin'='SERVIU_PIX_MONTHLY_V1'
        AND p.gateway_response->>'stage'='LINKED' AND p.gateway_response ? 'initialPlanId'))`;
function assertPix(p: PaymentRow | undefined): asserts p is PaymentRow {
  if(!p || p.gateway_provider!=='ASAAS' || p.gateway_response?.origin!==ORIGIN || cents(p.amount)===null) throw conflict('Competencia sem identificacao PIX confiavel');
}
async function reserveInitial(client: PoolClient, input: InitialPixInput) {
  return tx(client,async()=>{
    const owner=await lockOwner(client,input.ownerUserId);
    await assertNoCard(client,owner.id);
    const restaurant=await client.query("SELECT id FROM restaurants WHERE id=$1 AND owner_user_id=$2 AND status='ACTIVE' AND billing_blocked_at IS NULL AND admin_blocked_at IS NULL FOR UPDATE",[input.restaurantId,owner.id]);
    if(restaurant.rowCount!==1) throw new AppError('Restaurante nao elegivel',404);
    const plans=await client.query<Plan>('SELECT id,name,monthly_price::text AS amount FROM plans WHERE id=$1 AND is_active=true FOR SHARE',[input.planId]);
    const plan=plans.rows[0];
    if(plans.rows.length!==1 || !plan || cents(plan.amount)===null) throw new AppError('Plano indisponivel',404);
    const duplicateNames=await client.query('SELECT id FROM plans WHERE LOWER(TRIM(name))=LOWER(TRIM($1)) LIMIT 2',[plan.name]);
    if(duplicateNames.rows.length!==1) throw conflict('Nome de plano ambiguo');
    const subs=await client.query<Subscription>("SELECT id,restaurant_id,plan_name,monthly_price::text AS amount,next_billing_date::text AS due,status,asaas_subscription_id FROM subscriptions WHERE owner_user_id=$1 AND status<>'CANCELED' FOR UPDATE",[owner.id]);
    if(subs.rows.length>1) throw conflict('Assinaturas ambiguas');
    const s=subs.rows[0];
    if(s) {
      if(s.status!=='PENDING' || s.asaas_subscription_id!==null || s.restaurant_id!==input.restaurantId || s.plan_name!==plan.name || cents(s.amount)!==cents(plan.amount)) throw conflict('Proprietario ja possui assinatura; consulte a mensalidade atual');
      const rows=await client.query<PaymentRow>(`${PAY_SELECT} FOR UPDATE OF p`,[owner.id,s.id]);
      const p=rows.rows[0]; assertPix(p);
      if(rows.rows.length!==1 || (p.gateway_response?.initialPlanId && p.gateway_response.initialPlanId!==plan.id) || (p.gateway_response?.stage==='RESERVED' && p.gateway_response.initialPlanId!==plan.id) || cents(p.amount)!==cents(plan.amount)) throw conflict('Reserva PIX inicial divergente');
      return {owner,paymentId:p.id,subscriptionId:s.id,due:s.due,stage:p.gateway_response?.stage};
    }
    const created=await client.query<{id:string;due:string}>(`INSERT INTO subscriptions(owner_user_id,restaurant_id,status,plan_name,monthly_price,started_at,next_billing_date)
      VALUES($1,$2,'PENDING',$3,$4::numeric,(NOW() AT TIME ZONE 'America/Fortaleza')::date,(NOW() AT TIME ZONE 'America/Fortaleza')::date)
      RETURNING id,next_billing_date::text AS due`,[owner.id,input.restaurantId,plan.name,plan.amount]);
    const sub=created.rows[0]!;
    // Both rows committed together; positive PIX identity exists before any remote POST.
    const reserved=await client.query<{id:string}>(`INSERT INTO payments(owner_user_id,restaurant_id,subscription_id,amount,due_date,status,gateway_provider,gateway_response)
      VALUES($1,$2,$3,$4::numeric,$5::date,'PENDING','ASAAS',$6::jsonb) RETURNING id`,[owner.id,input.restaurantId,sub.id,plan.amount,sub.due,JSON.stringify({origin:ORIGIN,stage:'RESERVED',initialPlanId:plan.id})]);
    return {owner,paymentId:reserved.rows[0]!.id,subscriptionId:sub.id,due:sub.due,stage:'RESERVED'};
  });
}
function validCustomer(c: RemoteCustomer, owner: Owner, cpf: string): boolean {
  return !!c && CUSTOMER.test(c.id) && c.deleted!==true && c.externalReference===owner.id && (c.cpfCnpj??'').replace(/\D/g,'')===cpf;
}
async function verifyUniqueCustomer(client: PoolClient, owner: string, customer: string) {
  const other=await client.query('SELECT 1 FROM users WHERE asaas_customer_id=$1 AND id<>$2 LIMIT 1',[customer,owner]);
  if(other.rowCount) throw conflict('Cliente Asaas compartilhado; revisao necessaria');
}
async function ensureOwnerCustomer(client: PoolClient, owner: Owner, paymentId: string, subscriptionId: string): Promise<void> {
  const cpf=normalizeOwnerCpf(owner.cpf);
  if(owner.asaas_customer_id) {
    if(!CUSTOMER.test(owner.asaas_customer_id)) throw conflict('Cliente Asaas invalido');
    const remote=await asaasRequest<RemoteCustomer>(`/customers/${encodeURIComponent(owner.asaas_customer_id)}`,{method:'GET'});
    if(!validCustomer(remote,owner,cpf) || remote.id!==owner.asaas_customer_id) throw conflict('Cliente Asaas nao corresponde ao CPF e proprietario');
    await verifyUniqueCustomer(client,owner.id,remote.id);
    return;
  }
  // Durable one-shot claim. Never retry POST automatically after a timeout/crash.
  await tx(client,async()=>{
    const fresh=await lockOwner(client,owner.id);
    if(fresh.asaas_customer_id || normalizeOwnerCpf(fresh.cpf)!==cpf) throw conflict('Cadastro mudou; revise antes de criar cliente');
    const sub=await client.query("SELECT id FROM subscriptions WHERE id=$1 AND owner_user_id=$2 AND status='PENDING' AND asaas_subscription_id IS NULL FOR UPDATE",[subscriptionId,owner.id]);
    if(sub.rowCount!==1) throw conflict('Assinatura mudou');
    const claim=await client.query(`UPDATE payments SET gateway_response=jsonb_set(gateway_response,'{customerCreationRequestedAt}',to_jsonb(NOW()::text),true),updated_at=NOW()
      WHERE id=$1 AND owner_user_id=$2 AND subscription_id=$3 AND status='PENDING' AND gateway_response->>'origin'=$4 AND gateway_response->>'stage'='RESERVED'
      AND NOT (gateway_response ? 'customerCreationRequestedAt')`,[paymentId,owner.id,subscriptionId,ORIGIN]);
    if(claim.rowCount!==1) throw conflict('Criacao de cliente ja solicitada; conciliar antes de repetir');
  });
  const remote=await asaasRequest<RemoteCustomer>('/customers',{method:'POST',body:{name:owner.name, ...(owner.email?{email:owner.email}:{}),cpfCnpj:cpf,externalReference:owner.id,notificationDisabled:false}});
  if(!validCustomer(remote,owner,cpf)) throw conflict('Resposta do cliente Asaas divergente; conciliacao necessaria');
  await tx(client,async()=>{
    const fresh=await lockOwner(client,owner.id);
    if(fresh.asaas_customer_id || normalizeOwnerCpf(fresh.cpf)!==cpf) throw conflict('Cadastro mudou apos criacao remota');
    await verifyUniqueCustomer(client,owner.id,remote.id);
    const updated=await client.query('UPDATE users SET asaas_customer_id=$2,updated_at=NOW() WHERE id=$1 AND asaas_customer_id IS NULL',[owner.id,remote.id]);
    if(updated.rowCount!==1) throw conflict('Falha ao vincular cliente Asaas');
  });
}
async function readPayment(client: PoolClient, ownerId: string, subscriptionId: string, paymentId?: string) {
  const result=await client.query<PaymentRow>(`${PAY_SELECT}${paymentId?' AND p.id=$3':''}`,[ownerId,subscriptionId,...(paymentId?[paymentId]:[])]);
  const p=result.rows[0]; assertPix(p);
  if(result.rows.length!==1) throw conflict('Competencia PIX ambigua');
  const base={payment_id:p.id,subscription_id:p.subscription_id,amount:p.amount,due_date:p.due,can_cancel:false};
  const initialUnpaid=p.subscription_status==='PENDING' && p.paid_at===null &&
    UUID.test(p.gateway_response?.initialPlanId??'') && !p.gateway_response?.pixRenewalAppliedAt &&
    ['PENDING','OVERDUE','CANCELED'].includes(p.status);
  if(p.status==='PAID') return {...base,status:'PAID' as const,qr_code:null};
  if(p.gateway_response?.stage!=='LINKED' || !p.gateway_payment_id || !PAYMENT.test(p.gateway_payment_id) || !p.asaas_customer_id || !CUSTOMER.test(p.asaas_customer_id)) {
    return {...base,status:'REVIEW' as const,qr_code:null};
  }
  if(!['PENDING','OVERDUE','CANCELED'].includes(p.status)) throw conflict('Pagamento nao elegivel');
  const remote=await asaasRequest<RemotePayment>(`/payments/${encodeURIComponent(p.gateway_payment_id)}`,{method:'GET'});
  if(!remote || remote.id!==p.gateway_payment_id || remote.customer!==p.asaas_customer_id || remote.externalReference!==p.id || remote.billingType!=='PIX' || remote.subscription || remote.checkoutSession || remote.installment || remote.dueDate!==p.due || cents(remote.value)!==cents(p.amount)) throw conflict('Cobranca PIX remota divergente');
  if(['CONFIRMED','RECEIVED'].includes(remote.status)) return {...base,status:'AWAITING_CONFIRMATION' as const,qr_code:null};
  const remoteUnpaid=['PENDING','OVERDUE','DELETED'].includes(remote.status) &&
    !remote.paymentDate && !remote.clientPaymentDate && !remote.confirmedDate;
  const canCancel=initialUnpaid && remoteUnpaid;
  if(!remoteUnpaid || remote.deleted===true || remote.status==='DELETED' || p.status==='CANCELED' || p.gateway_response?.pixCancellationRequestedAt) {
    return {...base,can_cancel:canCancel,status:'REVIEW' as const,qr_code:null};
  }
  const qr=await getAsaasPixQrCode(p.gateway_payment_id);
  return {...base,can_cancel:canCancel,status:p.status,qr_code:{encoded_image:qr.encodedImage,payload:qr.payload,expiration_date:qr.expirationDate}};
}
export async function startOwnerPixCheckout(input: InitialPixInput) {
  assertPilot(input.ownerUserId);
  if(pixNewContractsPaused())throw new AppError('Novas contratacoes PIX temporariamente pausadas',503);
  if(!UUID.test(input.planId) || !UUID.test(input.restaurantId)) throw new AppError('Plano ou restaurante invalido',400);
  return withPixPilotOwnerLock(input.ownerUserId,async(client)=>{
    const r=await reserveInitial(client,input);
    if(r.stage==='LINKED') return readPayment(client,input.ownerUserId,r.subscriptionId,r.paymentId);
    if(r.stage!=='RESERVED') return readPayment(client,input.ownerUserId,r.subscriptionId,r.paymentId);
    const date=await client.query<{today:string}>("SELECT (NOW() AT TIME ZONE 'America/Fortaleza')::date::text AS today");
    if(r.due!==date.rows[0]?.today) throw conflict('Reserva inicial de outro dia; revisar antes de emitir');
    await ensureOwnerCustomer(client,r.owner,r.paymentId,r.subscriptionId);
    await createReservedAsaasPixMonthlyPayment({ownerUserId:input.ownerUserId,subscriptionId:r.subscriptionId,dueDate:r.due});
    return readPayment(client,input.ownerUserId,r.subscriptionId,r.paymentId);
  });
}
export async function getOwnerCurrentPixPayment(ownerId: string) {
  return withPixPilotOwnerLock(ownerId,async(client)=>{
    await assertNoCard(client,ownerId);
    const r=await client.query<{id:string}>("SELECT id FROM subscriptions WHERE owner_user_id=$1 AND asaas_subscription_id IS NULL AND status IN ('PENDING','ACTIVE','OVERDUE') LIMIT 2",[ownerId]);
    if(r.rows.length!==1 || !r.rows[0]) throw new AppError('Assinatura PIX nao encontrada',404);
    return readPayment(client,ownerId,r.rows[0].id);
  });
}
