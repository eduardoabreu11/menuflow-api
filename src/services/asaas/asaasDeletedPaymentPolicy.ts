// Asaas can return status PENDING together with deleted=true. Only a
// positively deleted, never-paid charge can be treated as canceled.
export type DeletionEvidence = {
  status: string; deleted?: boolean;
  paymentDate?: string | null; clientPaymentDate?: string | null; confirmedDate?: string | null;
};
export function classifyAsaasDeletion(p: DeletionEvidence): 'LIVE' | 'DELETED_UNPAID' | 'REVIEW' {
  if (p.deleted !== true && p.status !== 'DELETED') return 'LIVE';
  if (!['PENDING','OVERDUE','DELETED'].includes(p.status) ||
      p.paymentDate || p.clientPaymentDate || p.confirmedDate) return 'REVIEW';
  return 'DELETED_UNPAID';
}
