/* =========================================================
   008 - CADASTRO PÚBLICO DO SERVIU
   ========================================================= */

-- WhatsApp do proprietário da conta
ALTER TABLE users
ADD COLUMN IF NOT EXISTS whatsapp VARCHAR(20);

-- Origem do cadastro
ALTER TABLE users
ADD COLUMN IF NOT EXISTS registration_source VARCHAR(20);

-- Prazo para confirmação do cadastro
ALTER TABLE users
ADD COLUMN IF NOT EXISTS registration_expires_at TIMESTAMPTZ;

-- Restringe os valores permitidos para a origem
ALTER TABLE users
ADD CONSTRAINT users_registration_source_check
CHECK (
  registration_source IS NULL
  OR registration_source IN ('PUBLIC')
);

-- Índice para localizar cadastros pendentes expirados
CREATE INDEX IF NOT EXISTS idx_users_pending_registration
ON users (registration_expires_at)
WHERE registration_source = 'PUBLIC'
  AND email_verified = false
  AND is_active = false;