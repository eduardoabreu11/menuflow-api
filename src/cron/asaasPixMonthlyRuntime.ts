import {pixRuntimeOwner} from '../services/asaas/asaasPixMonthlyRuntimePolicy.js';
import {runAsaasPixRuntimeOnce} from '../services/asaas/asaasPixMonthlyRuntimeService.js';
let started=false,running=false;
async function tick(){
  if(running)return;
  running=true;
  try{console.log('[PIX RUNTIME]',await runAsaasPixRuntimeOnce());}
  catch{console.warn('[PIX RUNTIME] Falha inconclusiva; aguardando proximo ciclo');}
  finally{running=false;}
}
export function startAsaasPixMonthlyRuntime(){
  if(started||!pixRuntimeOwner())return;
  started=true;void tick();
  const timer=setInterval(()=>void tick(),5*60_000);
  timer.unref();
  console.log('[PIX RUNTIME] piloto autorizado, ciclo 5 min',{environment:process.env.ASAAS_ENV});
}
