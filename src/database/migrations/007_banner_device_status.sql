/* =========================================================
   007 - STATUS SEPARADO DOS BANNERS
========================================================= */

ALTER TABLE banners
ADD COLUMN IF NOT EXISTS desktop_is_active BOOLEAN
NOT NULL DEFAULT true;

ALTER TABLE banners
ADD COLUMN IF NOT EXISTS mobile_is_active BOOLEAN
NOT NULL DEFAULT true;


/* Mantém o status atual dos banners no desktop */
UPDATE banners
SET desktop_is_active = is_active;


/* Mobile só fica ativo se já existir imagem mobile */
UPDATE banners
SET mobile_is_active =
  CASE
    WHEN mobile_image_url IS NOT NULL
      AND TRIM(mobile_image_url) <> ''
    THEN is_active
    ELSE false
  END;