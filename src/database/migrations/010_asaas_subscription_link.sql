
-- 010 - Vincular assinatura local à assinatura Asaas

ALTER TABLE subscriptions
ADD COLUMN IF NOT EXISTS asaas_subscription_id VARCHAR(150);

CREATE UNIQUE INDEX IF NOT EXISTS
idx_subscriptions_asaas_subscription_id
ON subscriptions (asaas_subscription_id)
WHERE asaas_subscription_id IS NOT NULL;
