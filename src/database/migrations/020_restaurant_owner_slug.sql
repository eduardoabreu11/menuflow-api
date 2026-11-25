-- 020: permitir mesmo slug em proprietarios diferentes, resolvendo cardapio por restaurant.id
-- Executar SOMENTE depois de instalar as novas rotas/public links e verificar a producao separadamente.
BEGIN;
-- Preserva a unicidade de slug no mesmo proprietario (case-insensitive).
CREATE UNIQUE INDEX IF NOT EXISTS restaurants_owner_slug_unique_lower_idx
  ON public.restaurants (owner_user_id, lower(trim(slug)));
ALTER TABLE public.restaurants DROP CONSTRAINT IF EXISTS restaurants_slug_key;
DROP INDEX IF EXISTS public.restaurants_slug_unique_lower_idx;
COMMIT;
