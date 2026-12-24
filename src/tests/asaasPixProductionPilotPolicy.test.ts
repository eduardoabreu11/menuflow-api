import {describe,it,expect} from 'vitest';
import {productionPixPilotOwner,productionPixPilotOwners,productionPixGeneralEnabled,pixNewContractsPaused,productionPaymentMethodPilotOwner,pixRuntimeDefaultOwner,pixMutationAllowed,pixGatewayMatches,productionPixOriginAllowed,PIX_PROD_MUTATION_DB} from '../services/asaas/asaasPixProductionPilotPolicy.js';
import {pixRuntimeOwner,pixRuntimeOwners} from '../services/asaas/asaasPixMonthlyRuntimePolicy.js';
import {pixAccessEnabled,pixEntitlementProof} from '../services/asaas/asaasPixMonthlyAccessPolicy.js';
const owner='3387f58e-9973-4cf4-9a2b-5847aa183a51';
const flags=Object.fromEntries(['CREATION','ONBOARDING','POLLING','RENEWAL','RECOVERY','ACCESS','GENERATION','RUNTIME'].map(k=>['ASAAS_PIX_MONTHLY_'+k+'_ENABLED','true']));
const env={...flags,ASAAS_ENV:'production',ASAAS_BASE_URL:'https://api.asaas.com/v3',DB_NAME:'serviu_ovi3',DB_HOST:'dpg-mock-a',
 FRONTEND_URL:'https://serviu.com.br',ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID:owner,ASAAS_PIX_PRODUCTION_PILOT_OWNER_ID:owner,
 ASAAS_PIX_PRODUCTION_PILOT_ENABLED:'true',ASAAS_WEBHOOK_RECOVERY_ENABLED:'true'};
describe('PIX Production: piloto inicial, configuracao sem dados reais',()=>{
 it('autoriza apenas o owner explicitamente configurado',()=>{
  expect(productionPixPilotOwner(env)).toBe(owner);
  expect(pixRuntimeOwner(env)).toBe(owner);
  expect(pixMutationAllowed(owner,env)).toBe(true);
  expect(pixMutationAllowed('d61a8a9a-9071-4502-b46a-438b9bdfa518',env)).toBe(false);
  expect(pixAccessEnabled(env)).toBe(true);
  expect(pixGatewayMatches({environment:'production',baseUrl:'https://api.asaas.com/v3'},env)).toBe(true);
  expect(pixGatewayMatches({environment:'sandbox',baseUrl:'https://api-sandbox.asaas.com/v3'},env)).toBe(false);
 });
 it('autoriza lista explicita limitada sem trocar o owner principal',()=>{
  const second='d61a8a9a-9071-4502-b46a-438b9bdfa518';
  const multi={...env,ASAAS_PIX_PRODUCTION_ADDITIONAL_OWNER_IDS:second};
  expect(productionPixPilotOwners(multi)).toEqual([owner,second]);
  expect(productionPixPilotOwner(multi)).toBe(owner);
  expect(pixRuntimeOwners(multi)).toEqual([owner,second]);
  expect(pixRuntimeDefaultOwner(multi)).toBe('');
  expect(pixMutationAllowed(second,multi)).toBe(true);
  expect(pixMutationAllowed('00000000-0000-4000-8000-000000000001',multi)).toBe(false);
  for(const bad of [owner,second+','+second,'*',second+',',' '+second,second.toUpperCase(),[1,2,3,4].map(n=>'00000000-0000-4000-8000-00000000000'+n).join(',')]){
   const invalid={...env,ASAAS_PIX_PRODUCTION_ADDITIONAL_OWNER_IDS:bad};
   expect(productionPixPilotOwners(invalid)).toEqual([]);
   expect(pixMutationAllowed(owner,invalid)).toBe(false);
  }
 });
 it('general release explicitly unlocks valid UUIDs but not method changes or wrong environment',()=>{
  const outside='00000000-0000-4000-8000-000000000001';
  const global={...env,ASAAS_PIX_PRODUCTION_GENERAL_ENABLED:'true'};
  expect(productionPixGeneralEnabled(global)).toBe(true);
  expect(pixMutationAllowed(outside,global)).toBe(true);
  expect(pixMutationAllowed('not-a-uuid',global)).toBe(false);
  expect(pixRuntimeDefaultOwner(global)).toBe('');
  const paused={...global,ASAAS_PIX_PRODUCTION_NEW_CONTRACTS_PAUSED:'true'};
  expect(pixNewContractsPaused(paused)).toBe(true);
  expect(productionPixGeneralEnabled(paused)).toBe(true);
  expect(pixMutationAllowed(outside,paused)).toBe(true);
  expect(productionPaymentMethodPilotOwner(global)).toBeNull();
  for(const patch of [{ASAAS_PIX_PRODUCTION_PILOT_ENABLED:'false'},{ASAAS_PIX_MONTHLY_ACCESS_ENABLED:'false'},{DB_NAME:'serviu_dev'},{ASAAS_PIX_PRODUCTION_ADDITIONAL_OWNER_IDS:'*'}]){
   expect(productionPixGeneralEnabled({...global,...patch})).toBe(false);
   expect(pixMutationAllowed(outside,{...global,...patch})).toBe(false);
  }
 });
 it('falha fechado se falta qualquer flag, scope, worker ou origens',()=>{
  const invalid=[{ASAAS_PIX_PRODUCTION_PILOT_ENABLED:'false'},{ASAAS_PIX_PRODUCTION_PILOT_OWNER_ID:'other'},
   {ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID:'other'},{ASAAS_BASE_URL:''},{ASAAS_BASE_URL:'https://api-sandbox.asaas.com/v3'},
   {DB_NAME:'serviu_dev'},{DB_HOST:'127.0.0.1'},{DB_HOST:'dpg-mock-a.example.com'},{FRONTEND_URL:'http://serviu.com.br'},
   {FRONTEND_URL:'https://serviu.com.br/other'},{ASAAS_WEBHOOK_RECOVERY_ENABLED:'false'},
   {ASAAS_PAYMENT_METHOD_CHANGE_ENABLED:'true'},{ASAAS_PAYMENT_METHOD_PANEL_ENABLED:'true'},{ASAAS_PAYMENT_METHOD_AUTOMATION_ENABLED:'true'},
   ...Object.keys(flags).map(k=>({[k]:'false'}))];
  for(const patch of invalid){
   expect(productionPixPilotOwner({...env,...patch})).toBeNull();
   expect(pixRuntimeOwner({...env,...patch})).toBeNull();
   expect(pixAccessEnabled({...env,...patch})).toBe(false);
  }
 });
 it('desligar mutacoes nao remove prova de periodo pago',()=>{
  const disabled={...env,ASAAS_PIX_PRODUCTION_PILOT_ENABLED:'false'};
  expect(pixEntitlementProof(disabled)).toBe(pixEntitlementProof(env));
  expect(pixEntitlementProof(disabled)).toContain("p.status = 'PAID'");
  expect(PIX_PROD_MUTATION_DB).toContain("current_database()='serviu_ovi3'");
  expect(PIX_PROD_MUTATION_DB).toContain("current_schema()='public'");
  expect(PIX_PROD_MUTATION_DB).toContain("transaction_read_only");
 });
 it('mutacao de browser exige origem HTTPS exatamente configurada',()=>{
  expect(productionPixOriginAllowed('https://serviu.com.br',env)).toBe(true);
  for(const origin of [undefined,'null','http://serviu.com.br','https://serviu.com.br.evil.example','https://www.serviu.com.br','https://serviu.com.br:8443'])expect(productionPixOriginAllowed(origin,env)).toBe(false);
 });
});
