import type {PoolClient} from 'pg';
// Migration 024 is mandatory before deploying this Production code.
// In Sandbox legacy test schemas can predate migration 024.
export function noActiveMethodChange(ownerExpr:string,env:NodeJS.ProcessEnv=process.env):string{
 return env.ASAAS_ENV!=='production'?'TRUE':`NOT EXISTS(SELECT 1 FROM asaas_payment_method_changes a
   WHERE a.owner_user_id=${ownerExpr} AND a.status IN ('REQUESTED','EXECUTING','REVIEW'))`;
}
export function legacyCheckoutAllowed(alias:string,env:NodeJS.ProcessEnv=process.env):string{
 if(env.ASAAS_ENV!=='production')return 'TRUE';
 return `${noActiveMethodChange(alias+'.owner_user_id',env)}
   AND NOT EXISTS(SELECT 1 FROM asaas_payment_method_changes a WHERE a.checkout_session_id=${alias}.id
     AND a.owner_user_id=${alias}.owner_user_id AND a.subscription_id=${alias}.subscription_id)
   AND NOT (${alias}.subscription_id IS NOT NULL AND ${alias}.asaas_subscription_id IS NULL
     AND ${alias}.status IN ('CREATING','PENDING','CANCELED','FAILED','EXPIRED'))`;
}
export function legacyPaymentAllowed(alias:string,env:NodeJS.ProcessEnv=process.env):string{
 if(env.ASAAS_ENV!=='production')return 'TRUE';
 const p=alias+".payload->'payment'";
 return `NOT EXISTS(SELECT 1 FROM asaas_payment_method_changes a
   LEFT JOIN asaas_checkout_sessions ch ON ch.id=a.checkout_session_id AND ch.owner_user_id=a.owner_user_id
     AND ch.subscription_id=a.subscription_id
   WHERE a.status IN ('REQUESTED','EXECUTING','REVIEW') AND (
     a.asaas_customer_id=${p}->>'customer' OR a.previous_asaas_subscription_id=${p}->>'subscription'
     OR ch.asaas_checkout_id=${p}->>'checkoutSession'
     OR EXISTS(SELECT 1 FROM payments pp WHERE pp.owner_user_id=a.owner_user_id AND pp.subscription_id=a.subscription_id
       AND pp.gateway_payment_id=${p}->>'id')))
   AND NOT EXISTS(SELECT 1 FROM payments pp WHERE pp.gateway_payment_id=${p}->>'id'
     AND (pp.gateway_response->>'origin' IN ('SERVIU_CARD_METHOD_CHANGE_V1','SERVIU_CARD_TO_PIX_V1')
       OR pp.gateway_response->'cardToPix'->>'stage'='APPLIED'))`;
}
// Call after acquiring the owner or subscription/checkout row locks. New
// transaction statement observes intents committed while those locks were awaited.
export async function noActiveMethodChangeLocked(client:PoolClient,owner:string):Promise<boolean>{
 if(process.env.ASAAS_ENV!=='production')return true;
 const r=await client.query<{allowed:boolean}>(`SELECT (${noActiveMethodChange('$1::uuid')}) AS allowed`,[owner]);
 return r.rows[0]?.allowed===true;
}
export async function legacyPaymentAllowedLocked(client:PoolClient,owner:string,payment:string):Promise<boolean>{
 if(!await noActiveMethodChangeLocked(client,owner))return false;
 if(process.env.ASAAS_ENV!=='production')return true;
 const r=await client.query<{allowed:boolean}>(`SELECT NOT EXISTS(SELECT 1 FROM payments p
   WHERE p.owner_user_id=$1 AND p.gateway_payment_id=$2 AND
   (p.gateway_response->>'origin' IN ('SERVIU_CARD_METHOD_CHANGE_V1','SERVIU_CARD_TO_PIX_V1')
    OR p.gateway_response->'cardToPix'->>'stage'='APPLIED')) AS allowed`,[owner,payment]);
 return r.rows[0]?.allowed===true;
}
