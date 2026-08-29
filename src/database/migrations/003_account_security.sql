/* =========================================================
   003 - SEGURANÇA DA CONTA
   - Verificação de e-mail
   - Alteração de e-mail
   - Recuperação de senha
   ========================================================= */


/* =========================================================
   1. STATUS DE VERIFICAÇÃO DO E-MAIL
   ========================================================= */

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_name = 'users'
      AND column_name = 'email_verified'
  ) THEN

    ALTER TABLE users
      ADD COLUMN email_verified BOOLEAN NOT NULL DEFAULT false;

    ALTER TABLE users
      ADD COLUMN email_verified_at TIMESTAMPTZ;

    /*
      Usuários que já existiam antes desta migration
      serão considerados verificados para não quebrar
      contas existentes.
    */
    UPDATE users
    SET
      email_verified = true,
      email_verified_at = NOW();
  END IF;
END
$$;


/* Caso email_verified já exista mas email_verified_at não exista */
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_name = 'users'
      AND column_name = 'email_verified_at'
  ) THEN
    ALTER TABLE users
      ADD COLUMN email_verified_at TIMESTAMPTZ;
  END IF;
END
$$;


/* =========================================================
   2. GARANTIR E-MAIL ÚNICO IGNORANDO MAIÚSCULAS/MINÚSCULAS
   ========================================================= */

CREATE UNIQUE INDEX IF NOT EXISTS
  users_email_normalized_unique
ON users (LOWER(TRIM(email)));


/* =========================================================
   3. CÓDIGOS TEMPORÁRIOS
   ========================================================= */

CREATE TABLE IF NOT EXISTS user_verification_codes (
  id BIGSERIAL PRIMARY KEY,

  user_id UUID NOT NULL
    REFERENCES users(id)
    ON DELETE CASCADE,

  target_email VARCHAR(255) NOT NULL,

  purpose VARCHAR(30) NOT NULL,

  code_hash VARCHAR(64) NOT NULL,

  attempts INTEGER NOT NULL DEFAULT 0,

  max_attempts INTEGER NOT NULL DEFAULT 5,

  expires_at TIMESTAMPTZ NOT NULL,

  consumed_at TIMESTAMPTZ,

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT user_verification_codes_purpose_check
    CHECK (
      purpose IN (
        'EMAIL_VERIFICATION',
        'EMAIL_CHANGE',
        'PASSWORD_RESET'
      )
    ),

  CONSTRAINT user_verification_codes_attempts_check
    CHECK (attempts >= 0),

  CONSTRAINT user_verification_codes_max_attempts_check
    CHECK (max_attempts > 0)
);


/* =========================================================
   4. ÍNDICES
   ========================================================= */

CREATE INDEX IF NOT EXISTS
  idx_user_verification_codes_lookup
ON user_verification_codes (
  user_id,
  purpose,
  target_email,
  created_at DESC
);

CREATE INDEX IF NOT EXISTS
  idx_user_verification_codes_expiration
ON user_verification_codes (
  expires_at
);

CREATE INDEX IF NOT EXISTS
  idx_user_verification_codes_active
ON user_verification_codes (
  user_id,
  purpose,
  target_email
)
WHERE consumed_at IS NULL;