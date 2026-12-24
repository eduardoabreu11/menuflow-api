import { pixGatewayMatches,PIX_PROD_MUTATION_DB,productionPixGeneralEnabled,pixMutationAllowed } from "./asaasPixProductionPilotPolicy.js";
import {pool} from '../../database/database.js';
import {pixRuntimeOwners,runPixRuntimeTasks} from './asaasPixMonthlyRuntimePolicy.js';
import {withPixPilotOwnerLock} from './asaasPixMonthlyOnboardingService.js';
import {reconcileAsaasPixMonthlyPayment} from './asaasPixMonthlyReconciliationService.js';
import {recoverAsaasPixMonthlyPaymentByPolling} from './asaasPixMonthlyPaymentPollingService.js';
import {recoverPaidAsaasPixMonthlyRenewals} from './asaasPixMonthlyRenewalRecoveryService.js';
import {recoverAsaasPixMonthlyAccess} from './asaasPixMonthlyAccessService.js';
import {generateAsaasPixMonthlyDue} from './asaasPixMonthlyGenerationService.js';
import {asaasConfig} from '../../config/asaas.js';

const LOCK_A=736118, LOCK_B=20261220;
const GENERAL_BATCH=10;
let generalCursor:string|null=null;
const scope=()=>pixGatewayMatches(asaasConfig)?pixRuntimeOwners():[];

// Never retry an uncertain POST. Discovery is read-only against the gateway;
// the existing reconciliation service links only exact identity and value.
async function recoverRequested(owner:string){
  return withPixPilotOwnerLock(owner,async client=>{
    const found=await client.query<{id:string}>(`SELECT p.id FROM payments p
      JOIN subscriptions s ON s.id=p.subscription_id AND s.owner_user_id=p.owner_user_id
      WHERE p.owner_user_id=$1 AND s.asaas_subscription_id IS NULL
        AND s.status IN ('PENDING','ACTIVE','OVERDUE') AND p.due_date=s.next_billing_date
        AND p.status IN ('PENDING','OVERDUE') AND p.gateway_provider='ASAAS'
        AND p.gateway_response->>'origin'='SERVIU_PIX_MONTHLY_V1'
        AND p.gateway_response->>'stage'='REQUESTED' AND p.gateway_payment_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM asaas_payment_method_changes a
          WHERE a.owner_user_id=$1 AND a.status IN ('REQUESTED','EXECUTING','REVIEW'))
      ORDER BY p.id LIMIT 2`,[owner]);
    if(found.rows.length>1)throw new Error('Reservas ambiguas');
    if(found.rows.length===1){
      const result=await reconcileAsaasPixMonthlyPayment({ownerUserId:owner,localPaymentId:found.rows[0]!.id});
      if(result.decision!=='LINKED'&&result.decision!=='ALREADY_LINKED')throw new Error('Reserva exige revisao');
    }
  });
}

// Shared by the API cron and the standalone worker. Cluster-wide lock is
// separate from the per-owner lock already held by each financial service.
export async function runAsaasPixRuntimeOnce(){
  let owners=scope();
  const general=productionPixGeneralEnabled();
  if(!owners.length)return {decision:'DISABLED' as const};
  const client=await pool.connect();
  let acquired=false,discard=false;
  try{
    const check=await client.query<{safe:boolean}>(`SELECT (${process.env.ASAAS_ENV==='production'?PIX_PROD_MUTATION_DB:"current_database()='serviu_dev' AND current_schema()='public' AND host(inet_server_addr()) IN ('127.0.0.1','::1')"}) AS safe`);
    if(check.rows[0]?.safe!==true)return {decision:'REFUSED_DB' as const};
    const lock=await client.query<{ok:boolean}>('SELECT pg_try_advisory_lock($1::int,$2::int) AS ok',[LOCK_A,LOCK_B]);
    acquired=lock.rows[0]?.ok===true;
    if(!acquired)return {decision:'BUSY' as const};
    if(general){
      // Read-only candidate discovery under the current cluster lock. Only owners
      // with a locally evidenced PIX contract; never enumerate arbitrary users.
      const batch=await client.query<{owner_user_id:string}>(`SELECT DISTINCT s.owner_user_id
        FROM subscriptions s JOIN users u ON u.id=s.owner_user_id AND u.role='RESTAURANT_OWNER'
        WHERE s.asaas_subscription_id IS NULL AND s.status IN ('PENDING','ACTIVE','OVERDUE')
          AND ($1::uuid IS NULL OR s.owner_user_id>$1::uuid)
          AND EXISTS(SELECT 1 FROM payments p WHERE p.subscription_id=s.id AND p.owner_user_id=s.owner_user_id
            AND p.gateway_provider='ASAAS'
            AND (p.gateway_response->>'origin'='SERVIU_PIX_MONTHLY_V1' OR p.gateway_response->'cardToPix'->>'stage'='APPLIED'))
        ORDER BY s.owner_user_id LIMIT $2`,[generalCursor,GENERAL_BATCH]);
      owners=batch.rows.map(x=>x.owner_user_id);
      generalCursor=owners.length===GENERAL_BATCH?owners[owners.length-1]!:null;
      if(!owners.length)return {decision:'CYCLE' as const,owners:0,completed:[],failed:[],interrupted:false};
    }
    const results:Awaited<ReturnType<typeof runPixRuntimeTasks>>[]=[];
    for(const owner of owners){
      const result=await runPixRuntimeTasks(owner,{
        recoverReservation:recoverRequested,
        polling:async(id)=>{
          const r=await recoverAsaasPixMonthlyPaymentByPolling(id);
          if(r.decision==='REVIEW'||r.decision==='ACCESS_REVIEW')throw new Error('Polling exige revisao');
        },
        renewal:async(id)=>{
          const r=await recoverPaidAsaasPixMonthlyRenewals(id);
          if(r.errors||r.review||r.deferred)throw new Error('Renovacao exige revisao');
        },
        access:async(id)=>{
          const r=await recoverAsaasPixMonthlyAccess(id);
          if(r.errors||r.review)throw new Error('Acesso exige revisao');
        },
        generation:async(id)=>{
          const r=await generateAsaasPixMonthlyDue(id);
          if(r.decision==='ERROR'||r.decision==='REVIEW')throw new Error('Geracao exige revisao');
        },
      },()=>general?productionPixGeneralEnabled()&&pixGatewayMatches(asaasConfig)&&pixMutationAllowed(owner):scope().includes(owner));
      results.push(result);
    }
    if(results.length===1&&!general)return {decision:'CYCLE' as const,...results[0]!};
    return {decision:'CYCLE' as const,owners:results.length,completed:results[0]!.completed.filter(s=>results.every(r=>r.completed.includes(s))),failed:[...new Set(results.flatMap(r=>r.failed))],interrupted:results.some(r=>r.interrupted),ownerResults:results};
  }finally{
    if(acquired){
      try{const r=await client.query<{ok:boolean}>('SELECT pg_advisory_unlock($1::int,$2::int) AS ok',[LOCK_A,LOCK_B]);discard=r.rows[0]?.ok!==true;}
      catch{discard=true;}
    }
    client.release(discard);
  }
}
