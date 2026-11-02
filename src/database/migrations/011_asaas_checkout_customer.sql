
-- 011 - Identificar o cliente do checkout Asaas

ALTER TABLE asaas_checkout_sessions
ADD COLUMN IF NOT EXISTS asaas_customer_id VARCHAR(150);

CREATE INDEX IF NOT EXISTS
idx_asaas_checkout_customer
ON asaas_checkout_sessions (asaas_customer_id)
WHERE asaas_customer_id IS NOT NULL;
