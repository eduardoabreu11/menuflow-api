
-- Garante um único pagamento local por cobrança Asaas.
-- Se já existirem IDs duplicados, a migration falhará
-- sem remover nem sobrescrever registros.

CREATE UNIQUE INDEX IF NOT EXISTS
  uq_serviu_asaas_gateway_payment_id
ON payments (gateway_payment_id)
WHERE gateway_payment_id IS NOT NULL;
