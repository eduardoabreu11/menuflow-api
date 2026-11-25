-- 018_future_invoice_cleanup_audit.sql
-- Registro duravel de cobrancas pre-geradas para conciliacao apos suspensao.
-- Nao remove, atualiza ou gera cobrancas no Asaas.
BEGIN;

CREATE TABLE IF NOT EXISTS public.asaas_future_invoice_cleanup (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  subscription_id UUID NOT NULL REFERENCES public.subscriptions(id) ON DELETE RESTRICT,
  pause_event_id BIGINT NOT NULL REFERENCES public.asaas_billing_pause_events(id) ON DELETE RESTRICT,
  asaas_payment_id VARCHAR(100) NOT NULL,
  original_due_date DATE,
  state VARCHAR(24) NOT NULL DEFAULT 'PLANNED'
    CHECK (state IN ('PLANNED','DELETE_REQUESTED','APPLIED','REVIEW')),
  gateway_status VARCHAR(48),
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT asaas_future_cleanup_unique_per_pause UNIQUE (pause_event_id, asaas_payment_id)
);

CREATE INDEX IF NOT EXISTS asaas_future_cleanup_pending_idx
  ON public.asaas_future_invoice_cleanup (pause_event_id, state)
  WHERE state <> 'APPLIED';
COMMIT;
