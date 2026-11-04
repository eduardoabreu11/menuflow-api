
BEGIN;

-- ============================================
-- 1. PRESERVAR ASSINATURAS
-- ============================================

ALTER TABLE subscriptions
DROP CONSTRAINT fk_subscriptions_restaurant;

ALTER TABLE subscriptions
ADD CONSTRAINT fk_subscriptions_restaurant
FOREIGN KEY (restaurant_id)
REFERENCES restaurants(id)
ON DELETE SET NULL;

-- ============================================
-- 2. PRESERVAR PAGAMENTOS
-- ============================================

ALTER TABLE payments
DROP CONSTRAINT fk_payments_restaurant;

ALTER TABLE payments
ADD CONSTRAINT fk_payments_restaurant
FOREIGN KEY (restaurant_id)
REFERENCES restaurants(id)
ON DELETE SET NULL;

COMMIT;
