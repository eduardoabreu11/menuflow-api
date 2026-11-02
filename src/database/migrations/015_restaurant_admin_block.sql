
-- =====================================================
-- SERVIU - BLOQUEIO ADMINISTRATIVO INDEPENDENTE
-- Migration 015
-- =====================================================

ALTER TABLE restaurants
ADD COLUMN IF NOT EXISTS
  admin_blocked_at TIMESTAMPTZ;

-- Preserva os bloqueios administrativos existentes.
-- Restaurantes bloqueados sem marca financeira
-- são classificados como bloqueios administrativos.

UPDATE restaurants
SET admin_blocked_at = NOW()
WHERE status = 'BLOCKED'
  AND billing_blocked_at IS NULL
  AND admin_blocked_at IS NULL;
