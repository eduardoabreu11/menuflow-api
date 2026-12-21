import {productionPaymentMethodPilotOwner} from './asaasPixProductionPilotPolicy.js';
import {PIX_PROD_MUTATION_DB} from './asaasPixProductionPilotPolicy.js';
import type { Pool, PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { previewPaymentMethodChange } from './asaasPaymentMethodChangePreview.js';
import type { PaymentMode } from './asaasPaymentMethodChangePreview.js';
import { readChangeSnapshot, readChangeGatewayEvidence } from './asaasPaymentMethodChangeEvidence.js';
import type { GatewayGet, ChangeSnapshot } from './asaasPaymentMethodChangeEvidence.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SANDBOX='https://api-sandbox.asaas.com/v3';
const LOCK_NAMESPACE=617302; // shared with PIX onboarding/generation and card checkout
const datePattern=/^\d{4}-\d{2}-\d{2}$/;
type ChangeStatus='REQUESTED'|'EXECUTING'|'REVIEW'|'APPLIED'|'CANCELED';
export type IntentInput={ownerId:string;targetMethod:PaymentMode;expectedDue:string;expectedAmount?:string;expectedSubscriptionId?:string};
export type IntentRow={id:string;owner_user_id:string;subscription_id:string;target_due_date:string;
  from_method:PaymentMode;to_method:PaymentMode;amount:string;asaas_customer_id:string;
  previous_asaas_subscription_id:string|null;prior_pix_payment_id:string|null;
  checkout_session_id:string|null;status:ChangeStatus};
export type IntentResult={id:string;status:ChangeStatus;targetDue:string;from:PaymentMode;to:PaymentMode;
  checkoutSessionId:string|null;reused:boolean};
export const cols='id,owner_user_id,subscription_id,target_due_date::text,from_method,to_method,amount::text,asaas_customer_id,previous_asaas_subscription_id,prior_pix_payment_id,checkout_session_id,status';

function assertScope(owner:string) {
  if(process.env.ASAAS_ENV==='production'&&productionPaymentMethodPilotOwner()===owner)return;
  if(!UUID.test(owner)||process.env.ASAAS_ENV!=='sandbox' ||
     process.env.ASAAS_PAYMENT_METHOD_CHANGE_ENABLED!=='true' ||
     process.env.ASAAS_PAYMENT_METHOD_CHANGE_OWNER_ID!==owner ||
     (process.env.ASAAS_BASE_URL??SANDBOX).trim().replace(/\/+$/,'')!==SANDBOX ||
     !['localhost','127.0.0.1','::1'].includes(process.env.DB_HOST??''))
    throw new Error('Troca restrita ao piloto local Sandbox explicitamente autorizado');
}
async function assertDatabase(client:PoolClient) {
  if(process.env.ASAAS_ENV==='production'){
    const r=await client.query<{safe:boolean}>(`SELECT (${PIX_PROD_MUTATION_DB}) AS safe`);
    if(r.rows[0]?.safe!==true)throw new Error('Banco efetivo de troca Production nao autorizado');
    return;
  }
  const d=(await client.query<{db:string;addr:string;schema_name:string}>('SELECT current_database() AS db,host(inet_server_addr()) AS addr,current_schema() AS schema_name')).rows[0];
  if(!d || !['127.0.0.1','::1'].includes(d.addr) ||
     !((d.db==='serviu_dev'&&d.schema_name==='public')||
       (d.db==='serviu_access_test'&&process.env.RUN_SERVIU_PIX_PG_INTEGRATION==='1'&&/^payment_change_test_[a-f0-9]{32}$/.test(d.schema_name))))
    throw new Error('Banco efetivo de troca nao autorizado');
}
export async function ownerLock<T>(db:Pool,owner:string,work:(client:PoolClient)=>Promise<T>):Promise<T>{
  assertScope(owner);
  const client=await db.connect();
  let locked=false,destroy=false;
  try{
    await assertDatabase(client);
    const r=await client.query<{acquired:boolean}>('SELECT pg_try_advisory_lock($1::int,hashtext($2::text)) AS acquired',[LOCK_NAMESPACE,owner]);
    if(!(locked=r.rows[0]?.acquired===true))throw new Error('Outra operacao financeira do proprietario em andamento');
    assertScope(owner);
    return await work(client);
  }finally{
    if(locked)try{
      const r=await client.query<{released:boolean}>('SELECT pg_advisory_unlock($1::int,hashtext($2::text)) AS released',[LOCK_NAMESPACE,owner]);destroy=r.rows[0]?.released!==true;
    }catch{destroy=true;}
    client.release(destroy);
  }
}
export async function tx<T>(client:PoolClient,work:()=>Promise<T>,readOnly=false):Promise<T>{
  await client.query(readOnly?'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY':'BEGIN');
  try{
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='10s'");
    const value=await work();await client.query('COMMIT');return value;
  }catch(err){await client.query('ROLLBACK');throw err;}
}
export async function lockRows(client:PoolClient,owner:string,subscription:string){
  const u=await client.query("SELECT id FROM users WHERE id=$1 AND role='RESTAURANT_OWNER' FOR UPDATE",[owner]);
  if(u.rowCount!==1)throw new Error('Proprietario nao encontrado');
  const s=await client.query('SELECT id FROM subscriptions WHERE id=$1 AND owner_user_id=$2 FOR UPDATE',[subscription,owner]);
  if(s.rowCount!==1)throw new Error('Assinatura local mudou');
  await client.query('SELECT id FROM payments WHERE subscription_id=$1 FOR UPDATE',[subscription]);
  await client.query('SELECT id FROM asaas_checkout_sessions WHERE owner_user_id=$1 FOR UPDATE',[owner]);
}
export function compareIntent(row:IntentRow, input:IntentInput, state:ChangeSnapshot){
  const s=state.snapshot;
  return row.owner_user_id===input.ownerId && row.subscription_id===state.subscriptionId &&
    row.target_due_date===input.expectedDue && row.to_method===input.targetMethod && row.from_method===s.mode &&
    row.amount===s.amount && row.asaas_customer_id===s.customer &&
    row.previous_asaas_subscription_id===s.remoteSubscriptionId &&
    row.prior_pix_payment_id===(s.mode==='PIX'?s.priorPix?.id??null:null);
}
function result(row:IntentRow,reused=false):IntentResult{return {
  id:row.id,status:row.status,targetDue:row.target_due_date,from:row.from_method,to:row.to_method,
  checkoutSessionId:row.checkout_session_id,reused,
};}
export async function verifiedSnapshot(client:PoolClient,input:IntentInput,get:GatewayGet){
  if(!datePattern.test(input.expectedDue)||!['PIX','CREDIT_CARD'].includes(input.targetMethod))throw new Error('Destino ou vencimento invalido');
  const state=await tx(client,()=>readChangeSnapshot(client,input.ownerId),true);
  if((input.expectedAmount!==undefined&&state.snapshot.amount!==input.expectedAmount)||(input.expectedSubscriptionId!==undefined&&state.subscriptionId!==input.expectedSubscriptionId))throw new Error('Valor ou assinatura mudou desde a confirmacao');
  const evidence=await readChangeGatewayEvidence(state.snapshot,get);
  const preview=previewPaymentMethodChange(state.snapshot,evidence);
  if(preview.decision!=='NO_COMPETING_CHARGE'||preview.requestedMethod!==input.targetMethod||preview.dueDate!==input.expectedDue)
    throw new Error('Troca nao elegivel: '+preview.decision);
  return state;
}
export async function recheck(client:PoolClient,input:IntentInput,state:ChangeSnapshot){
  await lockRows(client,input.ownerId,state.subscriptionId);
  const fresh=await readChangeSnapshot(client,input.ownerId);
  // Compare the complete relevant local snapshot after the remote GET under locks.
  if(JSON.stringify(fresh)!==JSON.stringify(state))throw new Error('Estado financeiro mudou durante a consulta');
}
async function open(client:PoolClient,owner:string){
  return (await client.query<IntentRow>(`SELECT ${cols} FROM asaas_payment_method_changes WHERE owner_user_id=$1
    AND status IN ('REQUESTED','EXECUTING','REVIEW') FOR UPDATE`,[owner])).rows[0];
}

/** Only records intention. Existing billing continues normally. */
export async function requestPaymentMethodChange(db:Pool,input:IntentInput,get:GatewayGet):Promise<IntentResult>{
  return ownerLock(db,input.ownerId,async client=>{
    const state=await verifiedSnapshot(client,input,get);
    return tx(client,async()=>{
      await recheck(client,input,state);
      const existing=await open(client,input.ownerId);
      if(existing){
        if(existing.status==='REQUESTED'&&compareIntent(existing,input,state))return result(existing,true);
        throw new Error('Ja existe troca financeira em andamento ou divergente');
      }
      const s=state.snapshot;
      const inserted=await client.query<IntentRow>(`INSERT INTO asaas_payment_method_changes(
        owner_user_id,subscription_id,target_due_date,from_method,to_method,amount,asaas_customer_id,
        previous_asaas_subscription_id,prior_pix_payment_id)
        VALUES($1,$2,$3::date,$4,$5,$6,$7,$8,$9) RETURNING ${cols}`,
        [input.ownerId,state.subscriptionId,input.expectedDue,s.mode,input.targetMethod,s.amount,s.customer,
          s.remoteSubscriptionId,s.mode==='PIX'?s.priorPix?.id??null:null]);
      return result(inserted.rows[0]!);
    });
  });
}

/** Internal future executor boundary. NOT called by the current CLI or any API/worker.
 * Once claimed, do not retry a gateway mutation after an ambiguous response.
 * Migration guards stop new PIX reservations and unrelated checkouts.
 */
export async function reservePaymentMethodExecution(db:Pool,input:IntentInput,id:string,get:GatewayGet):Promise<IntentResult>{
  if(!UUID.test(id))throw new Error('ID de troca invalido');
  return ownerLock(db,input.ownerId,async client=>{
    const state=await verifiedSnapshot(client,input,get);
    return tx(client,async()=>{
      await recheck(client,input,state);
      const existing=await open(client,input.ownerId);
      if(!existing||existing.id!==id||existing.status!=='REQUESTED'||!compareIntent(existing,input,state))
        throw new Error('Troca nao reservavel; conciliacao necessaria');
      const r=await client.query<IntentRow>(`UPDATE asaas_payment_method_changes
        SET status='EXECUTING',execution_reserved_at=NOW(),checkout_session_id=$2,updated_at=NOW()
        WHERE id=$1 AND status='REQUESTED' RETURNING ${cols}`,[id,state.snapshot.mode==='PIX'?randomUUID():null]);
      if(r.rowCount!==1)throw new Error('Reserva concorrente');
      return result(r.rows[0]!);
    });
  });
}

/** Cancel safe only before execution; no gateway action has been attempted. */
export async function cancelRequestedPaymentMethodChange(db:Pool,owner:string,id:string):Promise<IntentResult>{
  if(!UUID.test(id))throw new Error('ID de troca invalido');
  return ownerLock(db,owner,client=>tx(client,async()=>{
    const u=await client.query("SELECT id FROM users WHERE id=$1 AND role='RESTAURANT_OWNER' FOR UPDATE",[owner]);
    if(u.rowCount!==1)throw new Error('Proprietario nao encontrado');
    const found=await client.query<IntentRow>(`SELECT ${cols} FROM asaas_payment_method_changes WHERE id=$1 AND owner_user_id=$2 FOR UPDATE`,[id,owner]);
    const row=found.rows[0];
    if(!row)throw new Error('Troca nao encontrada');
    if(row.status==='CANCELED')return result(row,true);
    if(row.status!=='REQUESTED')throw new Error('Execucao iniciada ou estado inconclusivo; nao cancelar sem conciliacao');
    const r=await client.query<IntentRow>(`UPDATE asaas_payment_method_changes SET status='CANCELED',resolved_at=NOW(),updated_at=NOW()
      WHERE id=$1 AND status='REQUESTED' RETURNING ${cols}`,[id]);
    return result(r.rows[0]!);
  }));
}

/** Retains the guard after uncertainty. No generic "mark paid" or "clear lock". */
export async function reviewPaymentMethodExecution(db:Pool,owner:string,id:string):Promise<IntentResult>{
  if(!UUID.test(id))throw new Error('ID de troca invalido');
  return ownerLock(db,owner,client=>tx(client,async()=>{
    const r=await client.query<IntentRow>(`UPDATE asaas_payment_method_changes SET status='REVIEW',updated_at=NOW()
      WHERE id=$1 AND owner_user_id=$2 AND status IN ('EXECUTING','REVIEW') RETURNING ${cols}`,[id,owner]);
    if(r.rowCount!==1)throw new Error('Execucao nao encontrada');
    return result(r.rows[0]!);
  }));
}
