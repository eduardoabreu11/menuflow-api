import {describe,it,expect} from 'vitest';
import {panelEnabled,parsePanelAction} from '../services/asaas/asaasPaymentMethodPanel.js';
const id='f52d4e72-a301-4900-a2cb-53bd5e48fae3';
const env:NodeJS.ProcessEnv={
 ASAAS_PAYMENT_METHOD_PANEL_ENABLED:'true',ASAAS_PAYMENT_METHOD_CHANGE_ENABLED:'true',
 ASAAS_PAYMENT_METHOD_CHANGE_OWNER_ID:id,ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID:id,ASAAS_ENV:'sandbox',
 ASAAS_BASE_URL:'https://api-sandbox.asaas.com/v3',DB_NAME:'serviu_dev',DB_HOST:'localhost',
 ...Object.fromEntries(['CREATION','ONBOARDING','RENEWAL','RECOVERY','ACCESS','GENERATION'].map(x=>['ASAAS_PIX_MONTHLY_'+x+'_ENABLED','true'])),
};
const choice={action:'confirm',target:'PIX',subscriptionId:id,due:'2027-01-21',amount:'10.00'};
describe('painel de troca: escopo e contrato de entrada',()=>{
 it('habilita somente piloto explicitamente autorizado',()=>{
   expect(panelEnabled(id,env)).toBe(true);
   expect(panelEnabled('3164b86a-8b72-41f5-b561-60311a8ac3e7',env)).toBe(false);
   expect(panelEnabled(id,{...env,ASAAS_PAYMENT_METHOD_PANEL_ENABLED:'false'})).toBe(false);
 });
 it('recusa Production, banco remoto e rotinas legadas concorrentes',()=>{
   for(const patch of [{ASAAS_ENV:'production'},{DB_HOST:'remote.example'},{DB_NAME:'serviu_ovi3'},{ASAAS_WEBHOOK_RECOVERY_ENABLED:'true'},{ASAAS_CHECKOUT_FAST_RECONCILIATION_ENABLED:'true'},{ASAAS_PIX_MONTHLY_ACCESS_ENABLED:'false'}])
     expect(panelEnabled(id,{...env,...patch})).toBe(false);
 });
 it('aceita somente escolha e competencia confirmadas',()=>{
   expect(parsePanelAction(choice)).toEqual({action:'confirm',choice:{target:'PIX',subscriptionId:id,due:'2027-01-21',amount:'10.00'}});
   expect(parsePanelAction({...choice,due:'2027-02-30'})).toBeNull();
   expect(parsePanelAction({...choice,amount:10})).toBeNull();
   expect(parsePanelAction({...choice,amount:'0.00'})).toBeNull();
 });
 it('rejeita IDs de gateway e owner fornecidos pelo navegador',()=>{
   for(const patch of [{ownerId:id},{futurePaymentId:'pay_other'},{remoteSubscriptionId:'sub_other'},{checkoutId:'checkout_other'},{intentId:id}])
     expect(parsePanelAction({...choice,...patch})).toBeNull();
   expect(parsePanelAction({action:'refresh',intentId:id})).toEqual({action:'refresh',intentId:id});
   expect(parsePanelAction({action:'cancel',intentId:id,ownerId:id})).toBeNull();
 });
});
