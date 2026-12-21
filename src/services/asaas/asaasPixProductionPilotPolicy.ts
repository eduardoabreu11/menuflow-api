// Production canary; method changes require an additional explicit opt-in.
// No mutation is allowed merely by setting ASAAS_ENV=production.
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FLAGS=['CREATION','ONBOARDING','POLLING','RENEWAL','RECOVERY','ACCESS','GENERATION','RUNTIME'] as const;
export function configuredProductionPixOrigin(env:NodeJS.ProcessEnv=process.env):string|null{
  try{
    const raw=env.FRONTEND_URL?.trim();
    if(!raw)return null;
    const u=new URL(raw);
    return u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&u.pathname==='/'&&!u.search&&!u.hash&&
      !['localhost','127.0.0.1','0.0.0.0','[::1]'].includes(u.hostname)?u.origin:null;
  }catch{return null;}
}
export function productionPixOriginAllowed(origin:string|undefined,env:NodeJS.ProcessEnv=process.env):boolean{
  const expected=configuredProductionPixOrigin(env);
  return expected!==null&&origin===expected;
}
export const PIX_PROD_MUTATION_DB=`current_database()='serviu_ovi3' AND current_schema()='public'
  AND host(inet_server_addr()) NOT IN ('127.0.0.1','::1')
  AND current_setting('transaction_read_only')='off'`;
const METHOD_FLAGS=['ASAAS_PAYMENT_METHOD_PANEL_ENABLED','ASAAS_PAYMENT_METHOD_CHANGE_ENABLED','ASAAS_PAYMENT_METHOD_AUTOMATION_ENABLED'] as const;
function methodScope(owner:string,env:NodeJS.ProcessEnv):boolean{
  return env.ASAAS_PAYMENT_METHOD_PRODUCTION_PILOT_ENABLED==='true'&&
    METHOD_FLAGS.every(k=>env[k]==='true')&&env.ASAAS_PAYMENT_METHOD_CHANGE_OWNER_ID===owner&&
    // Legacy checkout reconciliation independently excludes method-change intents.
    configuredProductionPixOrigin(env)!==null&&
    env.ASAAS_CHECKOUT_CALLBACK_BASE_URL?.replace(/\/$/,'')===configuredProductionPixOrigin(env);
}
export function productionPaymentMethodPilotOwner(env:NodeJS.ProcessEnv=process.env):string|null{
  const owner=productionPixPilotOwner(env);
  return owner&&methodScope(owner,env)?owner:null;
}
export function productionPixPilotOwner(env:NodeJS.ProcessEnv=process.env):string|null{
  const owner=env.ASAAS_PIX_PRODUCTION_PILOT_OWNER_ID??'';
  if(env.ASAAS_ENV!=='production'||env.ASAAS_BASE_URL?.trim().replace(/\/+$/,'')!=='https://api.asaas.com/v3'||
    env.DB_NAME!=='serviu_ovi3'||!configuredProductionPixOrigin(env)||!/^dpg-[a-z0-9-]+-a$/i.test(env.DB_HOST??'')||
    env.ASAAS_PIX_PRODUCTION_PILOT_ENABLED!=='true'||!UUID.test(owner)||
    env.ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID!==owner||
    env.ASAAS_WEBHOOK_RECOVERY_ENABLED!=='true'||
    ((METHOD_FLAGS.some(k=>env[k]==='true')||env.ASAAS_PAYMENT_METHOD_PRODUCTION_PILOT_ENABLED==='true')&&!methodScope(owner,env))||
    !FLAGS.every(k=>env['ASAAS_PIX_MONTHLY_'+k+'_ENABLED']==='true'))return null;
  return owner;
}
export function pixMutationAllowed(owner?:string,env:NodeJS.ProcessEnv=process.env):boolean{
  if(env.ASAAS_ENV==='sandbox')return true;
  const pilot=productionPixPilotOwner(env);
  return pilot!==null&&(owner===undefined||owner===pilot);
}
export function pixGatewayMatches(config:{environment:string;baseUrl:string},env:NodeJS.ProcessEnv=process.env):boolean{
  if(!pixMutationAllowed(undefined,env))return false;
  return config.environment===env.ASAAS_ENV&&
    config.baseUrl.replace(/\/+$/,'')===(env.ASAAS_ENV==='sandbox'?'https://api-sandbox.asaas.com/v3':'https://api.asaas.com/v3');
}
