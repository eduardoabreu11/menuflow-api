// Restricted to the owner's presentation query (payments alias p).
// No financial state changes. Unknown/conflicting gateway statuses stay visible.
// A refund/chargeback or recorded paid_at must not disappear with an unpaid cancellation.
export const OWNER_PAYMENT_VISIBLE_SQL = `NOT (
  p.paid_at IS NULL
  AND UPPER(COALESCE(p.status::text, '')) IN ('CANCELED', 'CANCELLED')
  AND UPPER(COALESCE(p.gateway_status::text, '')) IN (
    '', 'PENDING', 'OVERDUE', 'DELETED', 'CANCELED', 'CANCELLED'
  )
)`;
