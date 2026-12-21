-- 024: durable intent of payment-method change. No existing rows are modified.
-- Run transactionally, with the intended schema as search_path.
CREATE TABLE asaas_payment_method_changes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  subscription_id UUID NOT NULL REFERENCES subscriptions(id) ON DELETE RESTRICT,
  target_due_date DATE NOT NULL,
  from_method VARCHAR(16) NOT NULL CHECK (from_method IN ('PIX','CREDIT_CARD')),
  to_method VARCHAR(16) NOT NULL CHECK (to_method IN ('PIX','CREDIT_CARD') AND to_method <> from_method),
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  asaas_customer_id VARCHAR(150) NOT NULL CHECK (asaas_customer_id ~ '^cus_[A-Za-z0-9_]+$'),
  previous_asaas_subscription_id VARCHAR(150),
  prior_pix_payment_id UUID REFERENCES payments(id) ON DELETE RESTRICT,
  checkout_session_id UUID UNIQUE,
  status VARCHAR(16) NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED','EXECUTING','REVIEW','APPLIED','CANCELED')),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  execution_reserved_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((from_method='PIX' AND previous_asaas_subscription_id IS NULL AND prior_pix_payment_id IS NOT NULL)
    OR (from_method='CREDIT_CARD' AND previous_asaas_subscription_id IS NOT NULL
      AND previous_asaas_subscription_id ~ '^sub_[A-Za-z0-9_]+$' AND prior_pix_payment_id IS NULL)),
  CHECK (
    (status='REQUESTED' AND execution_reserved_at IS NULL AND checkout_session_id IS NULL AND resolved_at IS NULL)
    OR (status IN ('EXECUTING','REVIEW') AND execution_reserved_at IS NOT NULL AND resolved_at IS NULL)
    OR (status='APPLIED' AND execution_reserved_at IS NOT NULL AND resolved_at IS NOT NULL)
    OR (status='CANCELED' AND execution_reserved_at IS NULL AND checkout_session_id IS NULL AND resolved_at IS NOT NULL)
  ),
  CHECK (checkout_session_id IS NULL OR (from_method='PIX' AND to_method='CREDIT_CARD'))
);
CREATE UNIQUE INDEX asaas_payment_method_changes_open_owner
  ON asaas_payment_method_changes(owner_user_id)
  WHERE status IN ('REQUESTED','EXECUTING','REVIEW');
CREATE UNIQUE INDEX asaas_payment_method_changes_open_subscription
  ON asaas_payment_method_changes(subscription_id)
  WHERE status IN ('REQUESTED','EXECUTING','REVIEW');

-- Guard issuance even if a legacy caller forgets to read the intent.
-- Inbound card events are not blocked: the old method still needs reconciliation.
-- REQUESTED is not a lock: normal billing continues until execution is reserved.
CREATE FUNCTION guard_asaas_method_change_pix_insert() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF NEW.gateway_provider='ASAAS'
     AND NEW.gateway_response->>'origin'='SERVIU_PIX_MONTHLY_V1'
     AND NEW.gateway_response->>'stage' IN ('RESERVED','REQUESTED') THEN
    PERFORM 1 FROM users WHERE id=(SELECT owner_user_id FROM subscriptions WHERE id=NEW.subscription_id) FOR UPDATE;
    IF EXISTS (
      SELECT 1 FROM asaas_payment_method_changes c
      WHERE c.subscription_id=NEW.subscription_id
        AND c.status IN ('EXECUTING','REVIEW')
        AND NEW.due_date>=date_trunc('month',c.target_due_date::timestamp)::date
    ) THEN
      RAISE EXCEPTION 'Competencia reservada para troca de pagamento' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_asaas_method_change_pix_insert
  BEFORE INSERT ON payments FOR EACH ROW EXECUTE FUNCTION guard_asaas_method_change_pix_insert();

-- Normal checkout creation cannot run concurrently with an uncertain switch.
-- A future executor may use only the pre-reserved checkout UUID.
CREATE FUNCTION guard_asaas_method_change_checkout_insert() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  PERFORM 1 FROM users WHERE id=NEW.owner_user_id FOR UPDATE;
  IF EXISTS (
    SELECT 1 FROM asaas_payment_method_changes c
    WHERE c.owner_user_id=NEW.owner_user_id AND c.status IN ('EXECUTING','REVIEW')
      AND NOT (c.status='EXECUTING' AND c.from_method='PIX'
        AND c.checkout_session_id IS NOT NULL AND c.checkout_session_id=NEW.id
        AND NEW.subscription_id IS NOT DISTINCT FROM c.subscription_id
        AND NEW.asaas_customer_id IS NOT DISTINCT FROM c.asaas_customer_id
        AND NEW.amount=c.amount AND NEW.status='CREATING')
  ) THEN
    RAISE EXCEPTION 'Checkout concorrente com troca de pagamento' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_asaas_method_change_checkout_insert
  BEFORE INSERT ON asaas_checkout_sessions FOR EACH ROW EXECUTE FUNCTION guard_asaas_method_change_checkout_insert();
COMMENT ON TABLE asaas_payment_method_changes IS 'SERVIU_PAYMENT_METHOD_CHANGE_V1';
