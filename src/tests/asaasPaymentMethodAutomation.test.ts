import {describe,it,expect,vi} from 'vitest';
vi.mock('../services/asaas/asaasClient.js',()=>({asaasRequest:vi.fn()}));
import {paymentMethodAutomationOwner,paymentMethodRecoveryGateway} from '../services/asaas/asaasPaymentMethodAutomation.js';
import {asaasRequest} from '../services/asaas/asaasClient.js';
const owner='f52d4e72-a301-4900-a2cb-53bd5e48fae3';
const env:NodeJS.ProcessEnv={ASAAS_PAYMENT_METHOD_AUTOMATION_ENABLED:'true',ASAAS_PAYMENT_METHOD_PANEL_ENABLED:'true',
 ASAAS_PAYMENT_METHOD_CHANGE_ENABLED:'true',ASAAS_PAYMENT_METHOD_CHANGE_OWNER_ID:owner,ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID:owner,
 ASAAS_ENV:'sandbox',ASAAS_BASE_URL:'https://api-sandbox.asaas.com/v3',DB_NAME:'serviu_dev',DB_HOST:'localhost',
 ...Object.fromEntries(['CREATION','ONBOARDING','RENEWAL','RECOVERY','ACCESS','GENERATION'].map(x=>['ASAAS_PIX_MONTHLY_'+x+'_ENABLED','true']))};
describe('automacao de troca: escopo e adaptador restrito',()=>{
 it('habilita somente piloto explicito',()=>expect(paymentMethodAutomationOwner(env)).toBe(owner));
 it.each([{ASAAS_PAYMENT_METHOD_AUTOMATION_ENABLED:'false'},{ASAAS_ENV:'production'},{DB_NAME:'serviu_ovi3'},
  {DB_HOST:'remote'},{ASAAS_WEBHOOK_RECOVERY_ENABLED:'true'},{ASAAS_CHECKOUT_FAST_RECONCILIATION_ENABLED:'true'},
  {ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID:'other'},{ASAAS_BASE_URL:'https://api.asaas.com/v3'}])('recusa escopo %j',patch=>{
   expect(paymentMethodAutomationOwner({...env,...patch})).toBeNull();
 });
 it('proibe POST de criacao ou cancelamento e DELETE',async()=>{
  vi.mocked(asaasRequest).mockClear();
  for(const p of ['/checkouts','/payments','/subscriptions','/checkouts/foo/cancel','/payments/pay_x/restore?foo=1'])
   expect(()=>paymentMethodRecoveryGateway.post(p,{})).toThrow();
  await expect(paymentMethodRecoveryGateway.remove('/subscriptions/sub_x')).rejects.toThrow();
  expect(asaasRequest).not.toHaveBeenCalled();
 });
});
