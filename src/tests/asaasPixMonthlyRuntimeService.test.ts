import {describe,it,expect,vi,beforeEach,afterEach} from 'vitest';
const m=vi.hoisted(()=>({connect:vi.fn(),query:vi.fn(),release:vi.fn(),ownerLock:vi.fn(),
  reconciliation:vi.fn(),poll:vi.fn(),renew:vi.fn(),access:vi.fn(),generation:vi.fn(),config:{environment:'sandbox',baseUrl:'https://api-sandbox.asaas.com/v3'}}));
vi.mock('../database/database.js',()=>({pool:{connect:m.connect}}));
vi.mock('../config/asaas.js',()=>({asaasConfig:m.config}));
vi.mock('../services/asaas/asaasPixMonthlyOnboardingService.js',()=>({withPixPilotOwnerLock:m.ownerLock}));
vi.mock('../services/asaas/asaasPixMonthlyReconciliationService.js',()=>({reconcileAsaasPixMonthlyPayment:m.reconciliation}));
vi.mock('../services/asaas/asaasPixMonthlyPaymentPollingService.js',()=>({recoverAsaasPixMonthlyPaymentByPolling:m.poll}));
vi.mock('../services/asaas/asaasPixMonthlyRenewalRecoveryService.js',()=>({recoverPaidAsaasPixMonthlyRenewals:m.renew}));
vi.mock('../services/asaas/asaasPixMonthlyAccessService.js',()=>({recoverAsaasPixMonthlyAccess:m.access}));
vi.mock('../services/asaas/asaasPixMonthlyGenerationService.js',()=>({generateAsaasPixMonthlyDue:m.generation}));
import {runAsaasPixRuntimeOnce} from '../services/asaas/asaasPixMonthlyRuntimeService.js';
const owner='3387f58e-9973-4cf4-9a2b-5847aa183a51';
const flags=Object.fromEntries(['CREATION','ONBOARDING','POLLING','RENEWAL','RECOVERY','ACCESS','GENERATION','RUNTIME'].map(k=>['ASAAS_PIX_MONTHLY_'+k+'_ENABLED','true']));
const env={...flags,ASAAS_ENV:'sandbox',ASAAS_BASE_URL:'https://api-sandbox.asaas.com/v3',DB_NAME:'serviu_dev',DB_HOST:'localhost',ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID:owner};
beforeEach(()=>{
 vi.resetAllMocks();
 m.config.environment='sandbox';m.config.baseUrl='https://api-sandbox.asaas.com/v3';
 for(const [k,v] of Object.entries(env))vi.stubEnv(k,v);
 m.connect.mockResolvedValue({query:m.query,release:m.release});
 m.query.mockImplementation(async(sql:string)=>{
   if(sql.includes('current_database'))return {rows:[{safe:true}]};
   if(sql.includes('pg_try_advisory_lock')||sql.includes('pg_advisory_unlock'))return {rows:[{ok:true}]};
   throw new Error('Unexpected SQL');
 });
 m.ownerLock.mockImplementation(async(_owner:string,fn:Function)=>fn({query:async()=>({rows:[]})}));
 m.poll.mockResolvedValue({decision:'DEFERRED'});
 m.renew.mockResolvedValue({errors:0,review:0,deferred:0});
 m.access.mockResolvedValue({errors:0,review:0});
 m.generation.mockResolvedValue({decision:'NOT_DUE'});
});
afterEach(()=>vi.unstubAllEnvs());
describe('runtime PIX - pool e travas mockados, sem chamadas reais',()=>{
 it('Production nao abre conexao mesmo com todas as flags',async()=>{
  vi.stubEnv('ASAAS_ENV','production');
  expect(await runAsaasPixRuntimeOnce()).toEqual({decision:'DISABLED'});
  expect(m.connect).not.toHaveBeenCalled();
 });
 it('recusa banco real divergente antes do lock ou servicos',async()=>{
  m.query.mockResolvedValueOnce({rows:[{safe:false}]});
  expect(await runAsaasPixRuntimeOnce()).toEqual({decision:'REFUSED_DB'});
  expect(m.query).toHaveBeenCalledTimes(1);expect(m.release).toHaveBeenCalledWith(false);
  expect(m.poll).not.toHaveBeenCalled();
 });
 it('segundo processo ocupado nao inicia tarefas',async()=>{
  m.query.mockResolvedValueOnce({rows:[{safe:true}]}).mockResolvedValueOnce({rows:[{ok:false}]});
  expect(await runAsaasPixRuntimeOnce()).toEqual({decision:'BUSY'});
  expect(m.query).toHaveBeenCalledTimes(2);
  expect(m.generation).not.toHaveBeenCalled();
 });
 it('ciclo passa owner exato e libera lock',async()=>{
  expect(await runAsaasPixRuntimeOnce()).toMatchObject({decision:'CYCLE',failed:[],interrupted:false});
  expect(m.ownerLock).toHaveBeenCalledWith(owner,expect.any(Function));
  expect(m.renew).toHaveBeenCalledWith(owner);expect(m.access).toHaveBeenCalledWith(owner);
  expect(m.generation).toHaveBeenCalledOnce();
  expect(m.query.mock.calls[2]?.[0]).toContain('pg_advisory_unlock');
  expect(m.release).toHaveBeenCalledWith(false);
 });
 it('Production processes each owner under one global lock, isolating a failure',async()=>{
  const second='d61a8a9a-9071-4502-b46a-438b9bdfa518';
  const production={ASAAS_ENV:'production',ASAAS_BASE_URL:'https://api.asaas.com/v3',DB_NAME:'serviu_ovi3',DB_HOST:'dpg-mock-a',
    FRONTEND_URL:'https://serviu.com.br',ASAAS_PIX_PRODUCTION_PILOT_ENABLED:'true',ASAAS_PIX_PRODUCTION_PILOT_OWNER_ID:owner,
    ASAAS_PIX_PRODUCTION_ADDITIONAL_OWNER_IDS:second,ASAAS_WEBHOOK_RECOVERY_ENABLED:'true'};
  for(const [k,v] of Object.entries(production))vi.stubEnv(k,v);
  m.config.environment='production';m.config.baseUrl=production.ASAAS_BASE_URL;
  m.poll.mockResolvedValueOnce({decision:'REVIEW'});
  const result=await runAsaasPixRuntimeOnce();
  expect(result).toMatchObject({decision:'CYCLE',owners:2,failed:['polling'],interrupted:true});
  expect(m.poll.mock.calls).toEqual([[owner],[second]]);
  expect(m.renew.mock.calls).toEqual([[owner],[second]]);
  expect(m.access.mock.calls).toEqual([[owner],[second]]);
  expect(m.generation.mock.calls).toEqual([[second]]);
  expect(m.query.mock.calls.filter(([sql])=>String(sql).includes('pg_try_advisory_lock'))).toHaveLength(1);
 });
 it('general release discovers only local PIX owners, rotates bounded cursor and never falls back to primary',async()=>{
  const production={ASAAS_ENV:'production',ASAAS_BASE_URL:'https://api.asaas.com/v3',DB_NAME:'serviu_ovi3',DB_HOST:'dpg-mock-a',
    FRONTEND_URL:'https://serviu.com.br',ASAAS_PIX_PRODUCTION_PILOT_ENABLED:'true',ASAAS_PIX_PRODUCTION_PILOT_OWNER_ID:owner,
    ASAAS_PIX_PRODUCTION_GENERAL_ENABLED:'true',ASAAS_WEBHOOK_RECOVERY_ENABLED:'true'};
  for(const [k,v] of Object.entries(production))vi.stubEnv(k,v);
  m.config.environment='production';m.config.baseUrl=production.ASAAS_BASE_URL;
  const ids=Array.from({length:10},(_,i)=>'00000000-0000-4000-8000-'+String(i+1).padStart(12,'0'));
  const outsider='00000000-0000-4000-8000-000000000011';
  m.query.mockResolvedValueOnce({rows:[{safe:true}]}).mockResolvedValueOnce({rows:[{ok:true}]}).mockResolvedValueOnce({rows:ids.map(owner_user_id=>({owner_user_id}))});
  expect(await runAsaasPixRuntimeOnce()).toMatchObject({decision:'CYCLE',owners:10,failed:[]});
  expect(m.poll.mock.calls).toEqual(ids.map(id=>[id]));
  expect(m.query.mock.calls[2]?.[0]).toContain("p.gateway_response->>'origin'='SERVIU_PIX_MONTHLY_V1'");
  expect(m.query.mock.calls[2]?.[1]).toEqual([null,10]);
  m.query.mockClear();
  m.query.mockResolvedValueOnce({rows:[{safe:true}]}).mockResolvedValueOnce({rows:[{ok:true}]}).mockResolvedValueOnce({rows:[{owner_user_id:outsider}]});
  expect(await runAsaasPixRuntimeOnce()).toMatchObject({decision:'CYCLE',owners:1,failed:[]});
  expect(m.query.mock.calls[2]?.[1]).toEqual([ids[9],10]);
  expect(m.poll.mock.calls.at(-1)).toEqual([outsider]);
 });
 it('reserva incerta sem resultado nunca reemite e descarta sessao se unlock falha',async()=>{
  m.ownerLock.mockImplementationOnce(async(_owner:string,fn:Function)=>fn({query:async()=>({rows:[{id:'3387f58e-9973-4cf4-9a2b-5847aa183a51'}]})}));
  m.reconciliation.mockResolvedValueOnce({decision:'NONE'});
  m.query.mockResolvedValueOnce({rows:[{safe:true}]}).mockResolvedValueOnce({rows:[{ok:true}]}).mockResolvedValueOnce({rows:[{ok:false}]});
  expect(await runAsaasPixRuntimeOnce()).toMatchObject({decision:'CYCLE',failed:['recoverReservation'],interrupted:true});
  expect(m.reconciliation).toHaveBeenCalledOnce();expect(m.generation).not.toHaveBeenCalled();
  expect(m.release).toHaveBeenCalledWith(true);
 });
});
