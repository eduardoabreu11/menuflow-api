/* =========================================================
   006 - MELHORIAS DOS BANNERS

   0 = Domingo
   1 = Segunda
   2 = Terça
   3 = Quarta
   4 = Quinta
   5 = Sexta
   6 = Sábado
========================================================= */

ALTER TABLE banners
ADD COLUMN IF NOT EXISTS mobile_image_url VARCHAR(500);

ALTER TABLE banners
ADD COLUMN IF NOT EXISTS available_weekdays SMALLINT[]
NOT NULL
DEFAULT ARRAY[0,1,2,3,4,5,6]::SMALLINT[];

ALTER TABLE banners
DROP CONSTRAINT IF EXISTS banners_available_weekdays_check;

ALTER TABLE banners
ADD CONSTRAINT banners_available_weekdays_check
CHECK (
  cardinality(available_weekdays) BETWEEN 1 AND 7
  AND available_weekdays <@
    ARRAY[0,1,2,3,4,5,6]::SMALLINT[]
);