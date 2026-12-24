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
  const owner=env.ASAAS_PAYMENT_METHOD_CHANGE_OWNER_ID??'';
  return productionPixPilotOwners(env).includes(owner)&&methodScope(owner,env)?owner:null;
}
export function productionPixPilotOwners(env:NodeJS.ProcessEnv=process.env):string[]{
  const owner=env.ASAAS_PIX_PRODUCTION_PILOT_OWNER_ID??'';
  const raw=env.ASAAS_PIX_PRODUCTION_ADDITIONAL_OWNER_IDS;
  const owners=[owner,...(raw===undefined||raw===''?[]:raw.split(','))];
  // Bounded explicit allowlist. No wildcard, case variants or duplicate identities.
  if(owners.length>4||owners.some(x=>!UUID.test(x)||x!==x.toLowerCase())||new Set(owners).size!==owners.length)return [];
  if(env.ASAAS_ENV!=='production'||env.ASAAS_BASE_URL?.trim().replace(/\/+$/,'')!=='https://api.asaas.com/v3'||
    env.DB_NAME!=='serviu_ovi3'||!configuredProductionPixOrigin(env)||!/^dpg-[a-z0-9-]+-a$/i.test(env.DB_HOST??'')||
    env.ASAAS_PIX_PRODUCTION_PILOT_ENABLED!=='true'||!UUID.test(owner)||
    env.ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID!==owner||
    env.ASAAS_WEBHOOK_RECOVERY_ENABLED!=='true'||
    ((METHOD_FLAGS.some(k=>env[k]==='true')||env.ASAAS_PAYMENT_METHOD_PRODUCTION_PILOT_ENABLED==='true')&&!owners.some(id=>methodScope(id,env)))||
    !FLAGS.every(k=>env['ASAAS_PIX_MONTHLY_'+k+'_ENABLED']==='true'))return [];
  return owners;
}
// Legacy primary remains stable; never use it to filter a multi-owner operation.
export function productionPixPilotOwner(env:NodeJS.ProcessEnv=process.env):string|null{
  return productionPixPilotOwners(env)[0]??null;
}
// Deliberate separate launch switch. Every existing production safety gate remains required.
// Method changes remain independently scoped to the explicitly authorized pilot.
export function productionPixGeneralEnabled(env:NodeJS.ProcessEnv=process.env):boolean{
  return env.ASAAS_PIX_PRODUCTION_GENERAL_ENABLED==='true'&&productionPixPilotOwners(env).length>0;
}
export function pixNewContractsPaused(env:NodeJS.ProcessEnv=process.env):boolean{
  return env.ASAAS_ENV==='production'&&env.ASAAS_PIX_PRODUCTION_NEW_CONTRACTS_PAUSED==='true';
}
export function pixRuntimeDefaultOwner(env:NodeJS.ProcessEnv=process.env):string{
  if(env.ASAAS_ENV!=='production')return env.ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID??'';
  if(productionPixGeneralEnabled(env))return '';
  const owners=productionPixPilotOwners(env);
  return owners.length===1?owners[0]!: '';
}
export function pixMutationAllowed(owner?:string,env:NodeJS.ProcessEnv=process.env):boolean{
  if(env.ASAAS_ENV==='sandbox')return true;
  const pilots=productionPixPilotOwners(env);
  return pilots.length>0&&(owner===undefined||pilots.includes(owner)||(productionPixGeneralEnabled(env)&&UUID.test(owner)&&owner===owner.toLowerCase()));
}
export function pixGatewayMatches(config:{environment:string;baseUrl:string},env:NodeJS.ProcessEnv=process.env):boolean{
  if(!pixMutationAllowed(undefined,env))return false;
  return config.environment===env.ASAAS_ENV&&
    config.baseUrl.replace(/\/+$/,'')===(env.ASAAS_ENV==='sandbox'?'https://api-sandbox.asaas.com/v3':'https://api.asaas.com/v3');
}
