// Only presentation/preflight. A positive result never authorizes a DELETE or POST.
// Keep the original billing date (including month-end); use the business calendar.
import type { Snapshot, GatewayEvidence, LocalPayment, RemotePayment } from './asaasPaymentMethodChangePreview.js';

const DAY = 86400000;
const PAY = /^pay_[A-Za-z0-9_]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CUSTOMER = /^cus_[A-Za-z0-9_]+$/;

function timestamp(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0,10) === value ? date.getTime() : NaN;
}
export function invoiceDaysUntilDue(today: string, due: string): number {
  return (timestamp(due) - timestamp(today)) / DAY;
}
export function inOpenInvoiceWindow(today: string, due: string): boolean {
  const days = invoiceDaysUntilDue(today,due);
  return Number.isInteger(days) && days >= 0 && days <= 10;
}
function cents(value: unknown): number | null {
  if ((typeof value !== 'string' && typeof value !== 'number') || !/^\d+(\.\d{1,2})?$/.test(String(value))) return null;
  const n = Math.round(Number(value)*100);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export type InvoiceRemotePayment = RemotePayment & {
  paymentDate?: string | null; clientPaymentDate?: string | null;
  confirmedDate?: string | null; installment?: string | null; originalDueDate?: string | null;
};

function exactOpenRemote(p: LocalPayment, s: Snapshot, r: InvoiceRemotePayment | undefined): boolean {
  return !!r && r.id === p.gateway_payment_id && r.customer === s.customer &&
    r.billingType === 'PIX' && r.externalReference === p.id && !r.subscription && !r.checkoutSession && !r.installment &&
    r.dueDate === s.due && (!r.originalDueDate || r.originalDueDate === s.due) &&
    cents(r.value) === cents(s.amount) && r.status === 'PENDING' && r.deleted === false &&
    !r.paymentDate && !r.clientPaymentDate && !r.confirmedDate;
}

/** Cheap local gate, before consulting the gateway. Never relies on a historic PAID row. */
export function localOpenPixInvoice(s: Snapshot): LocalPayment | null {
  if (s.mode !== 'PIX' || s.status !== 'ACTIVE' || s.pause !== 'RUNNING' ||
      !inOpenInvoiceWindow(s.today,s.due) || s.remoteSubscriptionId !== null ||
      s.conflictingCheckouts !== 0 || !CUSTOMER.test(s.customer) ||
      cents(s.amount) === null || !s.priorPix || s.localPayments.length !== 1) return null;
  const p = s.localPayments[0]!;
  return p.owned && UUID.test(p.id) && p.provider === 'ASAAS' &&
    p.origin === 'SERVIU_PIX_MONTHLY_V1' && p.stage === 'LINKED' &&
    p.status === 'PENDING' && p.gateway_status === 'PENDING' && !p.paid &&
    p.due === s.due && cents(p.amount) === cents(s.amount) && PAY.test(p.gateway_payment_id ?? '') ? p : null;
}

/** Requires the existing preflight's complete prior-period proof in addition
 * to the exact, individually retrieved pending invoice. No automatic removal. */
export function provenOpenPixInvoice(s: Snapshot, e: GatewayEvidence, individual: InvoiceRemotePayment | undefined,
    preflightDecision: string): boolean {
  const p = localOpenPixInvoice(s);
  return !!p && preflightDecision === 'EXISTING_CHARGE' && e.complete && e.payments.length === 1 &&
    exactOpenRemote(p,s,e.payments[0]) && exactOpenRemote(p,s,individual);
}
