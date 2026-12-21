import { productionPixPilotOwner,productionPixPilotOwners } from "./asaasPixProductionPilotPolicy.js";
// Runtime opt-in is distinct from the individual financial mutation flags.
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function pixRuntimeOwner(env:NodeJS.ProcessEnv=process.env):string|null {
  if(env.ASAAS_ENV==='production')return productionPixPilotOwner(env);
  const owner=env.ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID??'';
  const required=['CREATION','ONBOARDING','POLLING','RENEWAL','RECOVERY','ACCESS','GENERATION','RUNTIME'];
  if(env.ASAAS_ENV!=='sandbox'||env.DB_NAME!=='serviu_dev'||
    !['localhost','127.0.0.1','::1'].includes(env.DB_HOST??'')||
    (env.ASAAS_BASE_URL??'https://api-sandbox.asaas.com/v3').trim().replace(/\/+$/,'')!=='https://api-sandbox.asaas.com/v3'||
    !UUID.test(owner)||!required.every(k=>env['ASAAS_PIX_MONTHLY_'+k+'_ENABLED']==='true'))return null;
  return owner;
}
export function pixRuntimeOwners(env:NodeJS.ProcessEnv=process.env):string[]{
  if(env.ASAAS_ENV==='production')return productionPixPilotOwners(env);
  const owner=pixRuntimeOwner(env);
  return owner?[owner]:[];
}
export type PixRuntimeTasks={
  recoverReservation:(owner:string)=>Promise<unknown>;
  polling:(owner:string)=>Promise<unknown>;
  renewal:(owner:string)=>Promise<unknown>;
  access:(owner:string)=>Promise<unknown>;
  generation:(owner:string)=>Promise<unknown>;
};
export async function runPixRuntimeTasks(owner:string,tasks:PixRuntimeTasks,stillAuthorized:()=>boolean){
  const steps=['recoverReservation','polling','renewal','access','generation'] as const;
  const result:{completed:string[];failed:string[];interrupted:boolean}={completed:[],failed:[],interrupted:false};
  for(const step of steps){
    if(!stillAuthorized()){result.interrupted=true;break;}
    try{await tasks[step](owner);result.completed.push(step);}
    catch{result.failed.push(step);}
    // Do not issue a new charge after an inconclusive earlier step.
    // Existing applied/paid markers remain durable for the next cycle.
    if(result.failed.length && step==='access'){result.interrupted=true;break;}
  }
  return result;
}
