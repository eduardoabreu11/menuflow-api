import {describe,it,expect,vi,beforeEach,afterEach} from 'vitest';
const m=vi.hoisted(()=>({query:vi.fn(),request:vi.fn()}));
vi.mock('../database/database.js',()=>({pool:{query:m.query}}));
vi.mock('../services/asaas/asaasClient.js',()=>({asaasRequest:m.request}));
vi.mock('../config/asaas.js',()=>({ensureAsaasConfigured:()=>({environment:'production',baseUrl:'https://api.asaas.com/v3'})}));
import {createAsaasPixMonthlyCharge,getAsaasPixQrCode} from '../services/asaas/asaasPixMonthlyGatewayService.js';
import {assertProductionPixDatabase} from '../services/asaas/asaasPixProductionPilotProof.js';
const owner='3387f58e-9973-4cf4-9a2b-5847aa183a51';
const id='001b485f-e967-4ee1-8535-f945da8cc1f5';
const flags=Object.fromEntries(['CREATION','ONBOARDING','POLLING','RENEWAL','RECOVERY','ACCESS','GENERATION','RUNTIME'].map(k=>['ASAAS_PIX_MONTHLY_'+k+'_ENABLED','true']));
const env={...flags,ASAAS_ENV:'production',ASAAS_BASE_URL:'https://api.asaas.com/v3',DB_NAME:'serviu_ovi3',DB_HOST:'dpg-mock-a',
 FRONTEND_URL:'https://serviu.com.br',ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID:owner,ASAAS_PIX_PRODUCTION_PILOT_OWNER_ID:owner,
 ASAAS_PIX_PRODUCTION_PILOT_ENABLED:'true',ASAAS_WEBHOOK_RECOVERY_ENABLED:'true',
 ASAAS_PAYMENT_METHOD_CHANGE_ENABLED:'false',ASAAS_PAYMENT_METHOD_PANEL_ENABLED:'false',ASAAS_PAYMENT_METHOD_AUTOMATION_ENABLED:'false'};
const charge={localPaymentId:id,asaasCustomerId:'cus_mock',amount:5,dueDate:'2027-01-20',description:'Mensalidade'};
beforeEach(()=>{
 vi.resetAllMocks();
 for(const [k,v] of Object.entries(env))vi.stubEnv(k,v);
 m.query.mockImplementation(async(sql:string)=>sql.includes('current_database()')?{rows:[{safe:true}]}:{rowCount:1,rows:[{owner_user_id:owner}]});
 m.request.mockResolvedValue({id:'pay_mock',customer:'cus_mock',billingType:'PIX',value:5,dueDate:charge.dueDate,status:'PENDING',externalReference:id});
});
afterEach(()=>vi.unstubAllEnvs());
describe('gateway PIX Production mockado - sem chamadas reais',()=>{
 it('flag desligada recusa antes de DB e Asaas',async()=>{
  vi.stubEnv('ASAAS_PIX_PRODUCTION_PILOT_ENABLED','false');
  await expect(createAsaasPixMonthlyCharge(charge)).rejects.toThrow();
  expect(m.query).not.toHaveBeenCalled();expect(m.request).not.toHaveBeenCalled();
 });
 it('recusa banco divergente e owner errado antes de gateway',async()=>{
  m.query.mockResolvedValueOnce({rows:[{safe:false}]});
  await expect(createAsaasPixMonthlyCharge(charge)).rejects.toThrow();
  expect(m.query).toHaveBeenCalledTimes(1);expect(m.request).not.toHaveBeenCalled();
  await expect(assertProductionPixDatabase('d61a8a9a-9071-4502-b46a-438b9bdfa518')).rejects.toThrow();
  expect(m.query).toHaveBeenCalledTimes(1);
 });
 it('reserva alheia, ambigua ou sem prova nunca envia POST',async()=>{
  for(const count of [0,2]){
   m.query.mockResolvedValueOnce({rows:[{safe:true}]}).mockResolvedValueOnce({rowCount:count});
   await expect(createAsaasPixMonthlyCharge(charge)).rejects.toThrow();
  }
  expect(m.request).not.toHaveBeenCalled();
 });
 it('prova SQL exata precede unico POST mockado',async()=>{
  expect((await createAsaasPixMonthlyCharge(charge)).id).toBe('pay_mock');
  expect(m.query.mock.calls[1]?.[0]).toContain("p.gateway_response->>'stage'='REQUESTED'");
  expect(m.query.mock.calls[1]?.[0]).toContain("asaas_payment_method_changes");
  expect(m.query.mock.calls[1]?.[1]).toEqual([[owner],id,null,'cus_mock',5,charge.dueDate,'create']);
  expect(m.request).toHaveBeenCalledExactlyOnceWith('/payments',{method:'POST',body:{customer:'cus_mock',billingType:'PIX',value:5,dueDate:charge.dueDate,description:'Mensalidade',externalReference:id}});
 });
 it('prova do segundo owner e filtro UUID[] antes do POST; terceiro recusado',async()=>{
  const second='d61a8a9a-9071-4502-b46a-438b9bdfa518';
  vi.stubEnv('ASAAS_PIX_PRODUCTION_ADDITIONAL_OWNER_IDS',second);
  m.query.mockResolvedValueOnce({rows:[{safe:true}]}).mockResolvedValueOnce({rowCount:1,rows:[{owner_user_id:second}]});
  expect((await createAsaasPixMonthlyCharge(charge)).id).toBe('pay_mock');
  expect(m.query.mock.calls[1]?.[0]).toContain('p.owner_user_id=ANY($1::uuid[])');
  expect(m.query.mock.calls[1]?.[1]?.[0]).toEqual([owner,second]);
  m.request.mockClear();
  m.query.mockResolvedValueOnce({rows:[{safe:true}]}).mockResolvedValueOnce({rowCount:1,rows:[{owner_user_id:'00000000-0000-4000-8000-000000000001'}]});
  await expect(createAsaasPixMonthlyCharge(charge)).rejects.toThrow();
  expect(m.request).not.toHaveBeenCalled();
 });
 it('general release allows exact proven local reservation for a newly registered owner',async()=>{
  const other='00000000-0000-4000-8000-000000000001';
  vi.stubEnv('ASAAS_PIX_PRODUCTION_GENERAL_ENABLED','true');
  m.query.mockResolvedValueOnce({rows:[{safe:true}]}).mockResolvedValueOnce({rowCount:1,rows:[{owner_user_id:other}]});
  expect((await createAsaasPixMonthlyCharge(charge)).id).toBe('pay_mock');
  expect(m.query.mock.calls[1]?.[1]?.[0]).toBeNull();
  expect(m.query.mock.calls[1]?.[0]).toContain("p.gateway_response->>'stage'='REQUESTED'");
  m.request.mockClear();
  m.query.mockResolvedValueOnce({rows:[{safe:true}]}).mockResolvedValueOnce({rowCount:0,rows:[]});
  await expect(createAsaasPixMonthlyCharge(charge)).rejects.toThrow();
  expect(m.request).not.toHaveBeenCalled();
 });
 it('QR de cobranca alheia nunca consulta gateway',async()=>{
  m.query.mockResolvedValueOnce({rows:[{safe:true}]}).mockResolvedValueOnce({rowCount:0});
  await expect(getAsaasPixQrCode('pay_other')).rejects.toThrow();
  expect(m.request).not.toHaveBeenCalled();
 });
});
