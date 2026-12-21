import {describe,it,expect,vi} from 'vitest';
import {productionPixPilotOwner,productionPixPilotOwners,productionPaymentMethodPilotOwner} from '../services/asaas/asaasPixProductionPilotPolicy.js';
import {legacyCheckoutAllowed,legacyPaymentAllowed,noActiveMethodChange,noActiveMethodChangeLocked,legacyPaymentAllowedLocked} from '../services/asaas/asaasPaymentMethodLegacyIsolation.js';
import type {PoolClient} from 'pg';
const owner='3387f58e-9973-4cf4-9a2b-5847aa183a51';
const env:NodeJS.ProcessEnv={...Object.fromEntries(['CREATION','ONBOARDING','POLLING','RENEWAL','RECOVERY','ACCESS','GENERATION','RUNTIME'].map(k=>['ASAAS_PIX_MONTHLY_'+k+'_ENABLED','true'])),
 ASAAS_ENV:'production',ASAAS_BASE_URL:'https://api.asaas.com/v3',DB_NAME:'serviu_ovi3',DB_HOST:'dpg-mock-a',
 FRONTEND_URL:'https://serviu.com.br',ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID:owner,ASAAS_PIX_PRODUCTION_PILOT_OWNER_ID:owner,
 ASAAS_PIX_PRODUCTION_PILOT_ENABLED:'true',ASAAS_WEBHOOK_RECOVERY_ENABLED:'true'};
const enabled={...env,ASAAS_PAYMENT_METHOD_PRODUCTION_PILOT_ENABLED:'true',ASAAS_PAYMENT_METHOD_CHANGE_OWNER_ID:owner,
 ASAAS_PAYMENT_METHOD_PANEL_ENABLED:'true',ASAAS_PAYMENT_METHOD_CHANGE_ENABLED:'true',ASAAS_PAYMENT_METHOD_AUTOMATION_ENABLED:'true',
 ASAAS_CHECKOUT_CALLBACK_BASE_URL:'https://serviu.com.br'};
describe('Production payment method: separate opt-in and durable isolation',()=>{
 it('initial PIX pilot does not authorize method changes',()=>{
  expect(productionPixPilotOwner(env)).toBe(owner);expect(productionPaymentMethodPilotOwner(env)).toBeNull();
 });
 it('requires the same owner, all flags and exact callback',()=>{
  expect(productionPaymentMethodPilotOwner(enabled)).toBe(owner);
  expect(productionPixPilotOwner(enabled)).toBe(owner);
  for(const patch of [{ASAAS_PAYMENT_METHOD_PRODUCTION_PILOT_ENABLED:'false'},{ASAAS_PAYMENT_METHOD_CHANGE_OWNER_ID:'other'},
    {ASAAS_PAYMENT_METHOD_PANEL_ENABLED:'false'},{ASAAS_PAYMENT_METHOD_CHANGE_ENABLED:'false'},
    {ASAAS_PAYMENT_METHOD_AUTOMATION_ENABLED:'false'},{ASAAS_CHECKOUT_CALLBACK_BASE_URL:'https://evil.test'},
    {ASAAS_WEBHOOK_RECOVERY_ENABLED:'false'}]){
    expect(productionPaymentMethodPilotOwner({...enabled,...patch})).toBeNull();
  }
 });
 it('coexists with ordinary checkout fast reconciliation without widening scope',()=>{
  const both={...enabled,ASAAS_CHECKOUT_FAST_RECONCILIATION_ENABLED:'true'};
  expect(productionPixPilotOwner(both)).toBe(owner);
  expect(productionPaymentMethodPilotOwner(both)).toBe(owner);
  expect(productionPaymentMethodPilotOwner({...both,ASAAS_PAYMENT_METHOD_CHANGE_OWNER_ID:'other'})).toBeNull();
  expect(productionPaymentMethodPilotOwner({...both,ASAAS_PAYMENT_METHOD_AUTOMATION_ENABLED:'false'})).toBeNull();
  expect(productionPaymentMethodPilotOwner({...both,ASAAS_WEBHOOK_RECOVERY_ENABLED:'false'})).toBeNull();
 });
 it('allows only one method-change owner from the explicit PIX allowlist',()=>{
  const second='d61a8a9a-9071-4502-b46a-438b9bdfa518';
  const multi={...enabled,ASAAS_PIX_PRODUCTION_ADDITIONAL_OWNER_IDS:second,ASAAS_PAYMENT_METHOD_CHANGE_OWNER_ID:second};
  expect(productionPixPilotOwners(multi)).toEqual([owner,second]);
  expect(productionPaymentMethodPilotOwner(multi)).toBe(second);
  expect(productionPaymentMethodPilotOwner({...multi,ASAAS_PAYMENT_METHOD_CHANGE_OWNER_ID:'00000000-0000-4000-8000-000000000001'})).toBeNull();
  expect(productionPixPilotOwners({...multi,ASAAS_PAYMENT_METHOD_AUTOMATION_ENABLED:'false'})).toEqual([]);
 });
 it('durable protection has no feature flag dependency',()=>{
  const disabled={ASAAS_ENV:'production'};
  const sql=legacyCheckoutAllowed('c',disabled);
  expect(sql).toContain('a.checkout_session_id=c.id');expect(sql).toContain('a.owner_user_id=c.owner_user_id');
  expect(sql).toContain("('REQUESTED','EXECUTING','REVIEW')");
  expect(legacyPaymentAllowed('e',disabled)).toContain('SERVIU_CARD_METHOD_CHANGE_V1');
  expect(legacyPaymentAllowed('e',disabled)).toContain("pp.gateway_response->'cardToPix'->>'stage'='APPLIED'");
  expect(noActiveMethodChange('s.owner_user_id',disabled)).toContain('a.owner_user_id=s.owner_user_id');
  expect(legacyCheckoutAllowed('c',{ASAAS_ENV:'sandbox'})).toBe('TRUE');
 });
 it('rechecks the durable owner guard after row locks, refusing missing proof',async()=>{
  vi.stubEnv('ASAAS_ENV','production');
  try{
   const query=vi.fn().mockResolvedValueOnce({rows:[{allowed:false}]}).mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[{allowed:true}]});
   const client={query} as unknown as PoolClient;
   expect(await noActiveMethodChangeLocked(client,owner)).toBe(false);
   expect(await noActiveMethodChangeLocked(client,owner)).toBe(false);
   expect(await noActiveMethodChangeLocked(client,owner)).toBe(true);
   expect(query.mock.calls[0]?.[1]).toEqual([owner]);
  }finally{vi.unstubAllEnvs();}
 });
 it('protects a first card payment but lets ordinary future recurrence proceed',async()=>{
  vi.stubEnv('ASAAS_ENV','production');
  try{
   const query=vi.fn().mockResolvedValueOnce({rows:[{allowed:true}]}).mockResolvedValueOnce({rows:[{allowed:false}]})
     .mockResolvedValueOnce({rows:[{allowed:true}]}).mockResolvedValueOnce({rows:[{allowed:true}]})
     .mockResolvedValueOnce({rows:[{allowed:false}]});
   const client={query} as unknown as PoolClient;
   expect(await legacyPaymentAllowedLocked(client,owner,'pay_first')).toBe(false);
   expect(await legacyPaymentAllowedLocked(client,owner,'pay_future')).toBe(true);
   expect(await legacyPaymentAllowedLocked(client,owner,'pay_active')).toBe(false);
   expect(query).toHaveBeenCalledTimes(5);
  }finally{vi.unstubAllEnvs();}
 });
});
