BEGIN;

UPDATE subscriptions
SET owner_user_id = restaurants.owner_user_id
FROM restaurants
WHERE subscriptions.restaurant_id = restaurants.id
  AND subscriptions.owner_user_id IS NULL;

UPDATE payments
SET owner_user_id = subscriptions.owner_user_id
FROM subscriptions
WHERE payments.subscription_id = subscriptions.id
  AND payments.owner_user_id IS NULL
  AND subscriptions.owner_user_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM subscriptions
    WHERE owner_user_id IS NULL
  ) THEN
    RAISE EXCEPTION 'Ainda existem assinaturas sem owner_user_id';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM payments
    WHERE owner_user_id IS NULL
  ) THEN
    RAISE EXCEPTION 'Ainda existem faturas sem owner_user_id';
  END IF;
END $$;

ALTER TABLE subscriptions
  ALTER COLUMN owner_user_id SET NOT NULL;

ALTER TABLE payments
  ALTER COLUMN owner_user_id SET NOT NULL;

ALTER TABLE subscriptions
  DROP CONSTRAINT IF EXISTS subscriptions_restaurant_id_key;

CREATE INDEX IF NOT EXISTS idx_subscriptions_owner_user_id
  ON subscriptions(owner_user_id);

CREATE INDEX IF NOT EXISTS idx_payments_owner_user_id
  ON payments(owner_user_id);

COMMIT;