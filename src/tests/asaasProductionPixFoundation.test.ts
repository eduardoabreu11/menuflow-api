import { describe, expect, it } from "vitest";
import { pixEntitlementScope, pixEntitlementProof, pixAccessEnabled, PIX_ACCESS_PROOF } from "../services/asaas/asaasPixMonthlyAccessPolicy.js";
import { validatePaymentMethodCheckoutLink } from "../services/asaas/asaasCheckoutLink.js";
const prod = {ASAAS_ENV:'production',ASAAS_BASE_URL:'https://api.asaas.com/v3',DB_NAME:'serviu_ovi3',DB_HOST:'dpg-test-a'};
const flags = {ASAAS_PIX_MONTHLY_CREATION_ENABLED:'true',ASAAS_PIX_MONTHLY_RENEWAL_ENABLED:'true',ASAAS_PIX_MONTHLY_ACCESS_ENABLED:'true'};
const sandbox = {ASAAS_ENV:'sandbox',DB_NAME:'serviu_dev',DB_HOST:'localhost'};
const id='2ac12caf-a9d1-4e86-81c0-7f2ff71dd245';
describe('Production PIX foundation (no gateway or DB calls)',()=>{
  it('accepts only explicit Production configuration for entitlement',()=>{
    expect(pixEntitlementScope(prod)).toBe('production');
    for(const env of [{...prod,DB_HOST:'localhost'},{...prod,DB_NAME:'serviu_dev'},
      {...prod,DB_HOST:'another.example'},{...prod,ASAAS_BASE_URL:'https://api-sandbox.asaas.com/v3'},
      {...prod,ASAAS_BASE_URL:undefined},{...prod,ASAAS_ENV:'unknown'}]){
      expect(pixEntitlementScope(env)).toBeNull();expect(pixEntitlementProof(env)).toBe('FALSE');
    }
  });
  it('keeps read proof and write gates separate',()=>{
    const sql=pixEntitlementProof(prod);
    for(const proof of ["current_database() = 'serviu_ovi3'","current_schema() = 'public'","NOT IN ('127.0.0.1', '::1')","p.status = 'PAID'","pixRenewalAppliedAt","p.owner_user_id = s.owner_user_id","s.asaas_subscription_id IS NULL"])expect(sql).toContain(proof);
    expect(pixAccessEnabled({...prod,...flags})).toBe(false);
    expect(pixEntitlementProof({...prod,...flags})).toBe(sql);
    expect(pixEntitlementProof(sandbox)).toBe(PIX_ACCESS_PROOF);
    expect(pixAccessEnabled(sandbox)).toBe(false);
    expect(pixAccessEnabled({...sandbox,...flags})).toBe(true);
  });
  it('accepts official link only in its matching environment',()=>{
    const p='https://www.asaas.com/000/checkoutSession/show/'+id;
    const s='https://sandbox.asaas.com/checkoutSession/show/'+id;
    expect(validatePaymentMethodCheckoutLink(p,id,'production')).toBe(p);
    expect(validatePaymentMethodCheckoutLink(s,id,'sandbox')).toBe(s);
    expect(()=>validatePaymentMethodCheckoutLink(p,id,'sandbox')).toThrow();
    expect(()=>validatePaymentMethodCheckoutLink(s,id,'production')).toThrow();
    expect(()=>validatePaymentMethodCheckoutLink(p,id,'invalid')).toThrow();
    expect(validatePaymentMethodCheckoutLink('https://asaas.com/checkoutSession/show?id='+id,id,'production')).toContain(id);
  });
  it('rejects port, wrong path, ambiguous ID and false host',()=>{
    for(const link of [
      'https://www.asaas.com:8443/000/checkoutSession/show/'+id,
      'https://www.asaas.com/other/checkoutSession/show/'+id,
      'https://www.asaas.com/checkoutSession/show/other?id='+id,
      'https://www.asaas.com/checkoutSession/show/'+id+'?id=other',
      'https://www.asaas.com/checkoutSession/show?id='+id+'&id='+id,
      'https://www.asaas.com.evil.example/checkoutSession/show/'+id,
      'https://user@www.asaas.com/checkoutSession/show/'+id,
      'https://www.asaas.com/checkoutSession/show/'+id+'#fragment',
    ])expect(()=>validatePaymentMethodCheckoutLink(link,id,'production')).toThrow();
  });
});
