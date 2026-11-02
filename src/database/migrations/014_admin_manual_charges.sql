CREATE TABLE IF NOT EXISTS admin_manual_charges (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    restaurant_id UUID NOT NULL
        REFERENCES restaurants(id) ON DELETE RESTRICT,

    created_by_user_id UUID NOT NULL
        REFERENCES users(id),

    description VARCHAR(500) NOT NULL,

    amount NUMERIC(10,2) NOT NULL
        CHECK (amount > 0),

    due_date DATE NOT NULL,

    provider VARCHAR(20) NOT NULL
        CHECK (provider IN ('LOCAL', 'ASAAS')),

    status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN (
            'CREATING',
            'PENDING',
            'PAID',
            'OVERDUE',
            'CANCELED'
        )),

    asaas_payment_id VARCHAR(150) UNIQUE,
    asaas_invoice_url TEXT,

    payment_method VARCHAR(30),
    paid_at TIMESTAMPTZ,
    confirmed_by_user_id UUID
        REFERENCES users(id),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT valid_local_confirmation CHECK (
        confirmed_by_user_id IS NULL
        OR provider = 'LOCAL'
    )
);

CREATE INDEX IF NOT EXISTS
    idx_admin_manual_charges_restaurant
ON admin_manual_charges (
    restaurant_id,
    created_at DESC
);