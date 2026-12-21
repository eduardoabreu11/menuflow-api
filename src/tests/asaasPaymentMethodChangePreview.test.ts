import { describe, expect, it } from 'vitest';
import { previewPaymentMethodChange } from '../services/asaas/asaasPaymentMethodChangePreview.js';
import type { Snapshot, GatewayEvidence, LocalPayment, RemotePayment } from '../services/asaas/asaasPaymentMethodChangePreview.js';
const local=(overrides:Partial<LocalPayment>={}):LocalPayment=>({
  id:'local-1',due:'2026-12-16',amount:'10.00',status:'PAID',gateway_status:'RECEIVED',
  gateway_payment_id:'pay_prior',paid:true,owned:true,provider:'ASAAS',
  origin:'SERVIU_PIX_MONTHLY_V1',stage:'LINKED',...overrides,
});
const remote=(overrides:Partial<RemotePayment>={}):RemotePayment=>({
  id:'pay_prior',customer:'cus_test',dueDate:'2026-12-16',value:10,status:'RECEIVED',
  billingType:'PIX',deleted:false,externalReference:'local-1',...overrides,
});
const pix=(overrides:Partial<Snapshot>={}):Snapshot=>({
  mode:'PIX',status:'ACTIVE',pause:'RUNNING',due:'2027-01-16',today:'2026-12-16',amount:'10.00',
  customer:'cus_test',remoteSubscriptionId:null,conflictingCheckouts:0,priorPix:local(),localPayments:[],...overrides,
});
const evidence=(overrides:Partial<GatewayEvidence>={}):GatewayEvidence=>({
  priorPix:remote(),subscription:null,payments:[],complete:true,...overrides,
});
const card=():Snapshot=>pix({mode:'CREDIT_CARD',remoteSubscriptionId:'sub_test',priorPix:null});
const cardEvidence=():GatewayEvidence=>evidence({priorPix:null,subscription:{
  id:'sub_test',customer:'cus_test',billingType:'CREDIT_CARD',cycle:'MONTHLY',
  value:10,status:'ACTIVE',nextDueDate:'2027-01-16',deleted:false,
}});
const dueLocal=(overrides:Partial<LocalPayment>={}):LocalPayment=>local({
  id:'local-2',due:'2027-01-16',status:'PENDING',paid:false,gateway_status:'PENDING',
  gateway_payment_id:'pay_due',...overrides,
});
const dueRemote=(overrides:Partial<RemotePayment>={}):RemotePayment=>remote({
  id:'pay_due',dueDate:'2027-01-16',status:'PENDING',externalReference:'local-2',...overrides,
});
describe('Troca PIX / cartao - preflight somente leitura',()=>{
  it('identifica PIX para cartao sem autorizar execucao',()=>{
    expect(previewPaymentMethodChange(pix(),evidence())).toMatchObject({decision:'NO_COMPETING_CHARGE',requestedMethod:'CREDIT_CARD',dueDate:'2027-01-16',canExecute:false});
  });
  it('identifica cartao para PIX sem autorizar execucao',()=>{
    expect(previewPaymentMethodChange(card(),cardEvidence())).toMatchObject({decision:'NO_COMPETING_CHARGE',requestedMethod:'PIX',canExecute:false});
  });
  it('mantem competencia quando ha cobranca PIX pendente',()=>{
    expect(previewPaymentMethodChange(pix({localPayments:[dueLocal()]}),evidence({payments:[dueRemote()]})).decision).toBe('EXISTING_CHARGE');
  });
  it('identifica cobranca recorrente de cartao existente',()=>{
    expect(previewPaymentMethodChange({...card(),localPayments:[dueLocal({origin:null,stage:null})]},
      {...cardEvidence(),payments:[dueRemote({billingType:'CREDIT_CARD',subscription:'sub_test'})]}).decision).toBe('EXISTING_CHARGE');
  });
  it('nao autoriza nova cobranca de mes pago',()=>{
    expect(previewPaymentMethodChange(pix({localPayments:[dueLocal({status:'PAID',paid:true,gateway_status:'RECEIVED'})]}),
      evidence({payments:[dueRemote({status:'RECEIVED'})]})).decision).toBe('ALREADY_PAID');
  });
  it('recusa pagamento remoto sem vinculo local',()=>{
    expect(previewPaymentMethodChange(pix(),evidence({payments:[dueRemote()]})).decision).toBe('REVIEW');
  });
  it('recusa pagamento local sem prova remota',()=>{
    expect(previewPaymentMethodChange(pix({localPayments:[dueLocal()]}),evidence()).decision).toBe('REVIEW');
  });
  it('recusa checkout concorrente',()=>{
    expect(previewPaymentMethodChange(pix({conflictingCheckouts:1}),evidence()).decision).toBe('REVIEW');
  });
  it('recusa lista remota incompleta',()=>{
    expect(previewPaymentMethodChange(pix(),evidence({complete:false})).decision).toBe('REVIEW');
  });
  it('recusa ultimo PIX estornado ou removido',()=>{
    for(const r of [remote({status:'REFUNDED'}),remote({deleted:true})]) expect(previewPaymentMethodChange(pix(),evidence({priorPix:r})).decision).toBe('REVIEW');
  });
  it('recusa PIX anterior de outro cliente ou valor divergente',()=>{
    for(const r of [remote({customer:'cus_other'}),remote({value:11})]) expect(previewPaymentMethodChange(pix(),evidence({priorPix:r})).decision).toBe('REVIEW');
  });
  it('recusa recorrencia remota inativa ou data divergente',()=>{
    const sub=cardEvidence().subscription!;
    for(const r of [{...sub,status:'INACTIVE'},{...sub,nextDueDate:'2027-02-16'}]) expect(previewPaymentMethodChange(card(),evidence({subscription:r})).decision).toBe('REVIEW');
  });
  it('recusa assinatura vencida, suspensao, ou status pendente',()=>{
    for(const s of [pix({today:'2027-01-17'}),pix({pause:'PAUSE_PENDING'}),pix({status:'PENDING'})]) expect(previewPaymentMethodChange(s,evidence()).decision).toBe('REVIEW');
  });
  it('recusa cancelamento local sem confirmar pagamento remoto',()=>{
    expect(previewPaymentMethodChange(pix({localPayments:[dueLocal({status:'CANCELED'})]}),
      evidence({payments:[dueRemote({deleted:true})]})).decision).toBe('REVIEW');
  });
  it('respeita vencimento ultimo dia do mes sem avancar duas competencias',()=>{
    expect(previewPaymentMethodChange(pix({due:'2027-02-28',priorPix:local({due:'2027-01-31'})}),
      evidence({priorPix:remote({dueDate:'2027-01-31'})})).decision).toBe('NO_COMPETING_CHARGE');
  });
  it('recusa cobranca de outro owner ou competencia futura',()=>{
    expect(previewPaymentMethodChange(pix({localPayments:[dueLocal({owned:false})]}),evidence({payments:[dueRemote()]})).decision).toBe('REVIEW');
    expect(previewPaymentMethodChange(pix({localPayments:[dueLocal({due:'2027-02-16'})]}),evidence({payments:[dueRemote({dueDate:'2027-02-16'})]})).decision).toBe('REVIEW');
  });
});
