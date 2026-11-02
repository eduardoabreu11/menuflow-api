
-- =========================================================
-- 009 - CHECKOUT ASAAS DO SERVIU
-- =========================================================

-- Registra cada tentativa de checkout.
-- A assinatura só será ativada após confirmação do Asaas.

CREATE TABLE IF NOT EXISTS asaas_checkout_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    owner_user_id UUID NOT NULL
        REFERENCES users(id) ON DELETE RESTRICT,

    restaurant_id UUID NOT NULL
        REFERENCES restaurants(id) ON DELETE RESTRICT,

    plan_id UUID NOT NULL
        REFERENCES plans(id) ON DELETE RESTRICT,

    subscription_id UUID
        REFERENCES subscriptions(id) ON DELETE SET NULL,

    -- Preço utilizado na criação do checkout
    amount NUMERIC(12, 2) NOT NULL
        CHECK (amount > 0),

    -- Identificador devolvido pelo Asaas
    asaas_checkout_id VARCHAR(150) UNIQUE,

    -- Assinatura criada no gateway, quando disponível
    asaas_subscription_id VARCHAR(150),

    -- Controle local da tentativa de pagamento
    status VARCHAR(20) NOT NULL DEFAULT 'CREATING'
        CHECK (
            status IN (
                'CREATING',
                'PENDING',
                'PAID',
                'CANCELED',
                'EXPIRED',
                'FAILED'
            )
        ),

    expires_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Busca dos checkouts de um proprietário
CREATE INDEX IF NOT EXISTS idx_asaas_checkout_owner_status
ON asaas_checkout_sessions (
    owner_user_id,
    status
);

-- Busca dos checkouts de um restaurante
CREATE INDEX IF NOT EXISTS idx_asaas_checkout_restaurant
ON asaas_checkout_sessions (
    restaurant_id
);

-- Registra eventos recebidos do Asaas.
-- O ID único ajuda a impedir processamentos duplicados.

CREATE TABLE IF NOT EXISTS asaas_webhook_events (
    event_id VARCHAR(200) PRIMARY KEY,

    event_name VARCHAR(100) NOT NULL,

    payload JSONB NOT NULL,

    processed_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_asaas_webhook_pending
ON asaas_webhook_events (created_at)
WHERE processed_at IS NULL;
