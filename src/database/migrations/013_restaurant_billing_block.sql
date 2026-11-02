
ALTER TABLE restaurants
ADD COLUMN IF NOT EXISTS billing_blocked_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS
  idx_restaurants_billing_blocked
ON restaurants (billing_blocked_at)
WHERE billing_blocked_at IS NOT NULL;
