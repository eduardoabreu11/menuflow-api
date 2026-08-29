/* =========================================================
   004 - DIAS DE DISPONIBILIDADE DAS CATEGORIAS

   0 = Domingo
   1 = Segunda
   2 = Terça
   3 = Quarta
   4 = Quinta
   5 = Sexta
   6 = Sábado
========================================================= */

ALTER TABLE categories
ADD COLUMN IF NOT EXISTS available_weekdays SMALLINT[]
NOT NULL
DEFAULT ARRAY[0, 1, 2, 3, 4, 5, 6]::SMALLINT[];


/* =========================================================
   VALIDAÇÃO DOS DIAS
========================================================= */

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'categories_available_weekdays_check'
  ) THEN
    ALTER TABLE categories
    ADD CONSTRAINT categories_available_weekdays_check
    CHECK (
      cardinality(available_weekdays) BETWEEN 1 AND 7
      AND available_weekdays <@
        ARRAY[0, 1, 2, 3, 4, 5, 6]::SMALLINT[]
    );
  END IF;
END
$$;