// Read-only preflight. A successful preview is NOT authorization to charge,
// cancel, detach a recurrence, or change access. No gateway or SQL writes here.
export type PaymentMode = 'PIX' | 'CREDIT_CARD';
export type LocalPayment = { id: string; due: string; amount: string; status: string; gateway_status: string | null; gateway_payment_id: string | null; paid: boolean; owned: boolean; provider: string; origin: string | null; stage: string | null };
export type RemotePayment = { id: string; customer: string; dueDate: string; value: number; status: string; billingType: string; deleted?: boolean; externalReference?: string | null; subscription?: string | null; checkoutSession?: string | null };
export type RemoteSubscription = { id: string; customer: string; cycle: string; value: number; billingType: string; status: string; nextDueDate: string; deleted?: boolean };
export type Snapshot = {
  mode: PaymentMode; status: string; pause: string; due: string; today: string;
  amount: string; customer: string; remoteSubscriptionId: string | null;
  conflictingCheckouts: number; priorPix: LocalPayment | null;
  localPayments: LocalPayment[];
};
export type GatewayEvidence = {
  priorPix: RemotePayment | null; subscription: RemoteSubscription | null;
  payments: RemotePayment[]; complete: boolean;
};
export type Preview = {
  decision: 'REVIEW' | 'ALREADY_PAID' | 'EXISTING_CHARGE' | 'NO_COMPETING_CHARGE';
  currentMethod: PaymentMode; requestedMethod: PaymentMode; dueDate: string; reason: string;
  canExecute: false;
};
const CUSTOMER = /^cus_[A-Za-z0-9_]+$/;
const PAYMENT = /^pay_[A-Za-z0-9_]+$/;
const SUBSCRIPTION = /^sub_[A-Za-z0-9_]+$/;
const PIX_ORIGIN = 'SERVIU_PIX_MONTHLY_V1';
const RECEIVED = ['CONFIRMED', 'RECEIVED'];
function cents(n: unknown): number | null {
  if ((typeof n !== 'string' && typeof n !== 'number') || !/^\d+(?:\.\d{1,2})?$/.test(String(n))) return null;
  const [a,b=''] = String(n).split('.');
  const c = Number(a)*100 + Number(b.padEnd(2,'0'));
  return Number.isSafeInteger(c) && c > 0 ? c : null;
}
function validDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s+'T00:00:00Z');
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0,10)===s;
}
function nextMonth(s: string): string {
  const [y,m,d] = s.split('-').map(Number) as [number,number,number];
  const last = new Date(Date.UTC(y,m+1,0)).getUTCDate();
  return new Date(Date.UTC(y,m,Math.min(d,last))).toISOString().slice(0,10);
}
function matchingPayment(p: LocalPayment, r: RemotePayment, s: Snapshot): boolean {
  return p.owned && p.provider==='ASAAS' && PAYMENT.test(p.gateway_payment_id??'') &&
    p.gateway_payment_id===r.id && r.customer===s.customer && r.dueDate===p.due &&
    cents(p.amount)!==null && cents(p.amount)===cents(r.value) &&
    (s.mode==='PIX'
      ? p.origin===PIX_ORIGIN && p.stage==='LINKED' && r.billingType==='PIX' &&
        r.externalReference===p.id && !r.subscription && !r.checkoutSession
      : r.billingType==='CREDIT_CARD' && r.subscription===s.remoteSubscriptionId);
}
export function previewPaymentMethodChange(s: Snapshot, e: GatewayEvidence): Preview {
  const result=(decision:Preview['decision'],reason:string):Preview=>({
    decision,currentMethod:s.mode,requestedMethod:s.mode==='PIX'?'CREDIT_CARD':'PIX',
    dueDate:s.due,reason,canExecute:false,
  });
  const review=(reason:string)=>result('REVIEW',reason);
  if (!validDate(s.due) || !validDate(s.today) || s.status!=='ACTIVE' || s.pause!=='RUNNING' ||
      s.due<s.today || cents(s.amount)===null || !CUSTOMER.test(s.customer)) return review('Assinatura, vigencia ou estado de cobranca exige revisao');
  if (s.conflictingCheckouts!==0) return review('Checkout concorrente ou incerto');
  if (!e.complete) return review('Listagem remota incompleta');
  if (s.mode==='PIX') {
    const p=s.priorPix, r=e.priorPix;
    if (s.remoteSubscriptionId!==null || !p || !r || !validDate(p.due) ||
        p.status!=='PAID' || !p.paid || !RECEIVED.includes(p.gateway_status??'') ||
        nextMonth(p.due)!==s.due || !matchingPayment(p,r,s) ||
        r.deleted===true || !RECEIVED.includes(r.status)) return review('Prova positiva do ultimo periodo PIX ausente ou divergente');
  } else {
    const r=e.subscription;
    if (!r || !SUBSCRIPTION.test(s.remoteSubscriptionId??'') || r.id!==s.remoteSubscriptionId ||
        r.customer!==s.customer || r.billingType!=='CREDIT_CARD' || r.cycle!=='MONTHLY' ||
        r.status!=='ACTIVE' || r.deleted===true || cents(r.value)!==cents(s.amount) ||
        r.nextDueDate!==s.due) return review('Recorrencia remota nao comprovada ou vencimento divergente');
  }
  // Include all local and remote charges from the target month onward.
  // Cancelled local rows are intentionally not discarded: a late payment or
  // an unverified deletion requires review before any future implementation.
  if (s.localPayments.some(p=>!validDate(p.due) || p.due.slice(0,7)<s.due.slice(0,7) || !p.owned)) return review('Competencia local divergente');
  if (e.payments.some(r=>!validDate(r.dueDate) || r.dueDate.slice(0,7)<s.due.slice(0,7) ||
      r.customer!==s.customer || !PAYMENT.test(r.id))) return review('Listagem remota divergente');
  if (new Set(e.payments.map(r=>r.id)).size!==e.payments.length ||
      new Set(s.localPayments.map(p=>p.id)).size!==s.localPayments.length) return review('Registros duplicados');
  if (s.localPayments.length===0 && e.payments.length===0)
    return result('NO_COMPETING_CHARGE','Nenhuma cobranca local/remota listada a partir da competencia; ainda requer transicao segura');
  if (s.localPayments.length!==1 || e.payments.length!==1) return review('Cobrancas multiplas, nao conciliadas ou futuras');
  const p=s.localPayments[0]!, r=e.payments[0]!;
  if (!matchingPayment(p,r,s) || p.due!==s.due || cents(p.amount)!==cents(s.amount) || r.deleted===true)
    return review('Vinculo ou estado da cobranca exige conciliacao');
  if (p.status==='PAID' && p.paid && RECEIVED.includes(p.gateway_status??'') && RECEIVED.includes(r.status))
    return result('ALREADY_PAID','Competencia ja paga; nao cobrar novamente');
  if (['PENDING','OVERDUE'].includes(p.status) && !p.paid && ['PENDING','OVERDUE'].includes(r.status) &&
      p.gateway_status===r.status) return result('EXISTING_CHARGE','Cobranca do meio atual existe; nao abrir outro meio antes da resolucao comprovada');
  return review('Pagamento em processamento, cancelado, estornado ou divergente');
}
