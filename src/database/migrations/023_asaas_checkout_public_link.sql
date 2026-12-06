-- 023: persiste a URL pública exata devolvida pelo Asaas.
-- Alteração aditiva e não destrutiva. Não modifica pagamentos nem assinaturas.
ALTER TABLE asaas_checkout_sessions
  ADD COLUMN IF NOT EXISTS checkout_url TEXT;
