import assert from 'node:assert/strict';
import {describe,it} from 'vitest';
import {inOpenInvoiceWindow,invoiceDaysUntilDue,localOpenPixInvoice,provenOpenPixInvoice} from '../services/asaas/asaasOpenInvoicePaymentPolicy.js';
import type {Snapshot,LocalPayment,GatewayEvidence} from '../services/asaas/asaasPaymentMethodChangePreview.js';
import type {InvoiceRemotePayment} from '../services/asaas/asaasOpenInvoicePaymentPolicy.js';

const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', priorId='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const current:LocalPayment={id,due:'2027-01-18',amount:'10.00',status:'PENDING',gateway_status:'PENDING',gateway_payment_id:'pay_open',paid:false,owned:true,provider:'ASAAS',origin:'SERVIU_PIX_MONTHLY_V1',stage:'LINKED'};
const prior:LocalPayment={...current,id:priorId,due:'2026-12-18',status:'PAID',gateway_status:'RECEIVED',gateway_payment_id:'pay_prior',paid:true};
const snap:Snapshot={mode:'PIX',status:'ACTIVE',pause:'RUNNING',due:'2027-01-18',today:'2027-01-08',amount:'10.00',customer:'cus_owner',remoteSubscriptionId:null,conflictingCheckouts:0,priorPix:prior,localPayments:[current]};
const remote:InvoiceRemotePayment={id:'pay_open',customer:snap.customer,dueDate:snap.due,value:10,status:'PENDING',billingType:'PIX',deleted:false,externalReference:id,subscription:null,checkoutSession:null};
const evidence:GatewayEvidence={complete:true,priorPix:{...remote,id:'pay_prior',status:'RECEIVED',dueDate:prior.due,externalReference:priorId},subscription:null,payments:[remote]};
const prove=(s=snap,e=evidence,r:InvoiceRemotePayment|undefined=remote,d='EXISTING_CHARGE')=>provenOpenPixInvoice(s,e,r,d);
describe('Fatura disponivel - preflight sem efeitos financeiros',()=>{
  it('nao oferece troca D-11 nem logo apos o pagamento anterior',()=>{
    assert.equal(inOpenInvoiceWindow('2027-01-07','2027-01-18'),false);
    assert.equal(inOpenInvoiceWindow('2026-12-18','2027-01-18'),false);
  });
  it('abre exatamente D-10 e inclui o vencimento',()=>{
    for(const today of ['2027-01-08','2027-01-17','2027-01-18'])assert.equal(inOpenInvoiceWindow(today,snap.due),true);
  });
  it('nao autoriza alteracao automatica de competencia vencida',()=>assert.equal(inOpenInvoiceWindow('2027-01-19',snap.due),false));
  it('preserva mes, virada de ano e dia 31',()=>{
    assert.equal(invoiceDaysUntilDue('2026-12-22','2027-01-01'),10);
    assert.equal(invoiceDaysUntilDue('2027-01-21','2027-01-31'),10);
    assert.equal(inOpenInvoiceWindow('2028-02-19','2028-02-29'),true);
  });
  it('rejeita datas invalidas',()=>{
    for(const due of ['2027-02-29','2027-02-30','2027-01-1','abc'])assert.equal(inOpenInvoiceWindow('2027-01-18',due),false);
  });
  it('requer cobranca existente e vinculada, nao apenas data ou assinatura ativa',()=>{
    assert.equal(localOpenPixInvoice({...snap,localPayments:[]}),null);
    assert.equal(localOpenPixInvoice(snap)?.id,id);
  });
  it('rejeita pagamento local pago, cancelado ou incerto',()=>{
    for(const patch of [{status:'PAID'},{paid:true},{status:'CANCELED'},{gateway_status:'CONFIRMED'},{stage:'RESERVED'},{gateway_payment_id:null},{origin:null}])
      assert.equal(localOpenPixInvoice({...snap,localPayments:[{...current,...patch}]}),null);
  });
  it('rejeita plano inconsistente, outro owner, competencia, pausa ou checkout concorrente',()=>{
    for(const patch of [{status:'OVERDUE'},{pause:'PAUSED'},{remoteSubscriptionId:'sub_old'},{conflictingCheckouts:1},{priorPix:null},{mode:'CREDIT_CARD' as const}])
      assert.equal(localOpenPixInvoice({...snap,...patch}),null);
    for(const patch of [{owned:false},{amount:'20.00'},{due:'2027-01-19'},{provider:'OTHER'}])
      assert.equal(localOpenPixInvoice({...snap,localPayments:[{...current,...patch}]}),null);
  });
  it('requer listagem completa, sem outros pagamentos e prova anterior positiva',()=>{
    assert.equal(prove(),true);
    assert.equal(prove(snap,{...evidence,complete:false}),false);
    assert.equal(prove(snap,{...evidence,payments:[remote,{...remote,id:'pay_other'}]}),false);
    assert.equal(prove(snap,evidence,remote,'REVIEW'),false);
    assert.equal(prove(snap,evidence,remote,'NO_COMPETING_CHARGE'),false);
  });
  it('rejeita GET individual pago, apagado, sem prova de nao removido ou com data de baixa',()=>{
    for(const patch of [{status:'RECEIVED'},{status:'AUTHORIZED'},{deleted:true},{paymentDate:'2027-01-08'},{clientPaymentDate:'2027-01-08'},{confirmedDate:'2027-01-08'}])
      assert.equal(prove(snap,evidence,{...remote,...patch}),false);
    const {deleted:_,...unknown}=remote;
    assert.equal(prove(snap,evidence,unknown),false);
  });
  it('rejeita GET individual divergente em cliente, referencia, cobranca, valor, vencimento ou recorrencia',()=>{
    for(const patch of [{customer:'cus_other'},{externalReference:priorId},{id:'pay_other'},{value:20},{dueDate:'2027-01-19'},{originalDueDate:'2027-01-19'},{subscription:'sub_other'},{checkoutSession:'other'},{installment:'other'},{billingType:'CREDIT_CARD'}])
      assert.equal(prove(snap,evidence,{...remote,...patch}),false);
  });
  it('rejeita listagem paga mesmo quando GET individual diz pendente',()=>{
    assert.equal(prove(snap,{...evidence,payments:[{...remote,status:'RECEIVED'}]},remote),false);
  });
});
