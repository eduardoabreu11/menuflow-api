-- 022 - Outbox transacional de emails de confirmação financeira (Serviu).
-- Não altera, exclui ou atualiza dados financeiros existentes.
-- Executar somente após conferir que este número de migration está livre.

CREATE TABLE IF NOT EXISTS public.billing_email_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL CHECK (kind IN ('INITIAL_CHECKOUT', 'RECURRING_PAYMENT')),
  source_id UUID NOT NULL,
  recipient_email TEXT NOT NULL,
  recipient_name TEXT NOT NULL,
  restaurant_name TEXT NOT NULL,
  plan_name TEXT NOT NULL,
  amount NUMERIC(10,2) NOT NULL CHECK (amount >= 0),
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'SENDING', 'SENT', 'FAILED')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  locked_at TIMESTAMPTZ,
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ,
  provider_message_id TEXT,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT billing_email_outbox_source_unique UNIQUE(kind, source_id)
);

CREATE INDEX IF NOT EXISTS billing_email_outbox_queue_idx
  ON public.billing_email_outbox (next_retry_at, created_at)
  WHERE status IN ('PENDING', 'FAILED', 'SENDING');
