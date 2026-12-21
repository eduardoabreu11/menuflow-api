import {describe,it,expect} from 'vitest';
import {pixRuntimeOwner,runPixRuntimeTasks,type PixRuntimeTasks} from '../services/asaas/asaasPixMonthlyRuntimePolicy.js';
const owner='3387f58e-9973-4cf4-9a2b-5847aa183a51';
const flags=Object.fromEntries(['CREATION','ONBOARDING','POLLING','RENEWAL','RECOVERY','ACCESS','GENERATION','RUNTIME'].map(k=>['ASAAS_PIX_MONTHLY_'+k+'_ENABLED','true']));
const env={...flags,ASAAS_ENV:'sandbox',DB_NAME:'serviu_dev',DB_HOST:'localhost',ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID:owner};
function fixture(){
 const calls:string[]=[];
 const make=(name:string)=>async(id:string)=>{expect(id).toBe(owner);calls.push(name);};
 const tasks:PixRuntimeTasks={recoverReservation:make('recoverReservation'),polling:make('polling'),renewal:make('renewal'),access:make('access'),generation:make('generation')};
 return {calls,tasks};
}
describe('runtime PIX normal - guardas e ordem',()=>{
 it('exige opt-in completo e escopo local',()=>{
  expect(pixRuntimeOwner(env)).toBe(owner);
  for(const patch of [{ASAAS_ENV:'production'},{DB_NAME:'serviu_ovi3'},{DB_HOST:'remote'},{ASAAS_BASE_URL:'https://api.asaas.com/v3'},
   {ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID:'wrong'},...Object.keys(flags).map(k=>({[k]:'false'}))])
   expect(pixRuntimeOwner({...env,...patch})).toBeNull();
 });
 it('executa descoberta, baixa, renovacao, acesso e geracao em ordem',async()=>{
  const {calls,tasks}=fixture();
  const result=await runPixRuntimeTasks(owner,tasks,()=>true);
  expect(calls).toEqual(['recoverReservation','polling','renewal','access','generation']);
  expect(result).toEqual({completed:calls,failed:[],interrupted:false});
 });
 it('falha na recuperacao nao impede baixa e acesso, mas bloqueia nova emissao',async()=>{
  const {calls,tasks}=fixture();
  tasks.recoverReservation=async()=>{throw new Error('timeout');};
  const r=await runPixRuntimeTasks(owner,tasks,()=>true);
  expect(calls).toEqual(['polling','renewal','access']);
  expect(r.failed).toEqual(['recoverReservation']);expect(r.interrupted).toBe(true);
 });
 it('interrompe ao revogar autorizacao no meio do ciclo',async()=>{
  const {calls,tasks}=fixture();
  await runPixRuntimeTasks(owner,tasks,()=>calls.length<2);
  expect(calls).toEqual(['recoverReservation','polling']);
 });
});
