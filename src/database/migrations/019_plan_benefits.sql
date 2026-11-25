-- Serviu: beneficios descritivos dos planos cadastrados pelo MASTER.
-- Nao altera pagamentos, assinaturas ou planos existentes.
ALTER TABLE public.plans
  ADD COLUMN IF NOT EXISTS benefits text[] NOT NULL DEFAULT ARRAY[]::text[];
