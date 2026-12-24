import {HISTORIC_CARD_CHECKOUT} from './asaasPixMonthlyAccessPolicy.js';
import {AppError} from '../../utils/AppError.js';
import {productionPixPilotOwners,productionPixGeneralEnabled,pixMutationAllowed,PIX_PROD_MUTATION_DB} from './asaasPixProductionPilotPolicy.js';

const refusal=()=>new AppError('PIX piloto Production sem prova de escopo',403);
// Lazy pool import: pure Sandbox tests and feature-disabled Production do not
// initialize an extra connection merely by importing this guard.
export async function assertProductionPixDatabase(owner?:string){
  if(process.env.ASAAS_ENV==='sandbox')return;
  if(!pixMutationAllowed(owner))throw refusal();
  const {pool}=await import('../../database/database.js');
  const r=await pool.query<{safe:boolean}>(`SELECT (${PIX_PROD_MUTATION_DB}) AS safe`);
  if(r.rows[0]?.safe!==true)throw refusal();
}
// The gateway adapter accepts production input ONLY when the actual local
// reservation belongs to the configured owner, exact customer and competence.
export async function assertProductionPixBinding(input:{localId?:string;remoteId?:string;customer?:string;amount?:number;due?:string;mode:'create'|'discover'|'linked'}){
  if(process.env.ASAAS_ENV==='sandbox')return;
  const owners=productionPixPilotOwners();
  if(!owners.length)throw refusal();
  const general=productionPixGeneralEnabled();
  if(input.mode==='linked'){
    if(!input.remoteId||!/^pay_[A-Za-z0-9_]+$/.test(input.remoteId))throw refusal();
  }else if(!input.localId||!input.customer||input.amount===undefined||!input.due)throw refusal();
  await assertProductionPixDatabase();
  const {pool}=await import('../../database/database.js');
  const r=await pool.query<{owner_user_id:string}>(`SELECT p.owner_user_id FROM payments p
    JOIN subscriptions s ON s.id=p.subscription_id AND s.owner_user_id=p.owner_user_id
    JOIN users u ON u.id=p.owner_user_id AND u.role='RESTAURANT_OWNER'
    WHERE ($1::uuid[] IS NULL OR p.owner_user_id=ANY($1::uuid[])) AND p.gateway_provider='ASAAS'
    AND p.gateway_response->>'origin'='SERVIU_PIX_MONTHLY_V1'
    AND u.asaas_customer_id ~ '^cus_[A-Za-z0-9_]+$'
    AND s.asaas_subscription_id IS NULL AND s.status IN ('PENDING','ACTIVE','OVERDUE')
    AND ($2::uuid IS NULL OR p.id=$2::uuid)
    AND ($3::text IS NULL OR p.gateway_payment_id=$3)
    AND ($4::text IS NULL OR u.asaas_customer_id=$4)
    AND ($5::numeric IS NULL OR p.amount=$5::numeric)
    AND ($6::date IS NULL OR p.due_date=$6::date)
    AND (($7='create' AND p.gateway_response->>'stage'='REQUESTED' AND p.gateway_payment_id IS NULL
       AND p.status='PENDING' AND p.paid_at IS NULL AND p.due_date=s.next_billing_date)
      OR ($7='discover' AND p.gateway_response->>'stage' IN ('REQUESTED','LINKED')
       AND p.status IN ('PENDING','OVERDUE') AND p.due_date=s.next_billing_date)
      OR ($7='linked' AND p.gateway_response->>'stage'='LINKED' AND p.gateway_payment_id IS NOT NULL))
    AND NOT EXISTS(SELECT 1 FROM asaas_checkout_sessions c WHERE c.owner_user_id=p.owner_user_id
      AND c.status IN ('CREATING','PENDING','PAID','EXPIRED') AND NOT (${HISTORIC_CARD_CHECKOUT}))
    AND NOT EXISTS(SELECT 1 FROM asaas_payment_method_changes a WHERE a.owner_user_id=p.owner_user_id
      AND a.status IN ('REQUESTED','EXECUTING','REVIEW'))
    AND NOT EXISTS(SELECT 1 FROM users x WHERE x.asaas_customer_id=u.asaas_customer_id AND x.id<>u.id)
    LIMIT 2`,[general?null:owners,input.localId??null,input.remoteId??null,input.customer??null,input.amount??null,input.due??null,input.mode]);
  if(r.rowCount!==1||!r.rows[0]||(!general&&!owners.includes(r.rows[0].owner_user_id))||!pixMutationAllowed(r.rows[0].owner_user_id))throw refusal();
}
