import {pool} from '../database/database.js';
import {configuredPaymentMethodAutomationOwner,runPaymentMethodAutomationOnce} from '../services/asaas/asaasPaymentMethodAutomation.js';
let started=false,running=false;
async function cycle(){
 if(running)return;
 running=true;
 try{
  const result=await runPaymentMethodAutomationOnce(pool);
  console.log('[ASAAS METHOD RECOVERY]',{decision:result.decision});
 }catch{
  // Do not log gateway payloads, credentials or customer data.
  console.warn('[ASAAS METHOD RECOVERY] inconclusivo; aguardando proximo ciclo');
 }finally{running=false;}
}
export function startAsaasPaymentMethodAutomation(){
 if(started||!configuredPaymentMethodAutomationOwner())return;
 started=true;
 void cycle();
 const timer=setInterval(()=>{void cycle();},60_000);
 timer.unref();
 console.log('[ASAAS METHOD RECOVERY] piloto explicitamente autorizado, ciclo 60s');
}
