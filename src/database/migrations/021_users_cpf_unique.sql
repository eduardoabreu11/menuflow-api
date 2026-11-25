-- NAO EXECUTAR antes de auditoria, backup e confirmacao do numero da migration.
-- Contas antigas sem CPF permanecem com NULL ate regularizacao.
BEGIN;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS cpf VARCHAR(11);
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint
   WHERE conrelid = 'public.users'::regclass AND conname = 'users_cpf_digits_check') THEN
  ALTER TABLE public.users ADD CONSTRAINT users_cpf_digits_check
   CHECK (cpf IS NULL OR cpf ~ '^[0-9]{11}$');
 END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS users_cpf_unique_idx ON public.users (cpf) WHERE cpf IS NOT NULL;
COMMIT;
