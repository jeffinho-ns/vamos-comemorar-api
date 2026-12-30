-- Read-only inventory. Run in staging first. No storage or database mutations.
-- Inclui casas mesmo sem imagens. Não assume igualdade numérica entre place/bar/establishment.
BEGIN TRANSACTION READ ONLY;
SET LOCAL search_path TO meu_backup_db, public;

WITH houses AS (
  SELECT e.id AS establishment_id, e.organization_id, e.name, e.legacy_bar_id, e.legacy_place_id
  FROM establishments e
), refs AS (
  SELECT barid AS bar_id, NULL::int AS place_id, imageurl AS image_reference, 'menu_item' AS source
  FROM menu_items WHERE deleted_at IS NULL
  UNION ALL
  SELECT id, NULL, logourl, 'bar_logo' FROM bars
  UNION ALL
  SELECT id, NULL, coverimageurl, 'bar_cover' FROM bars
  UNION ALL
  SELECT id, NULL, popupimageurl, 'bar_popup' FROM bars
  UNION ALL
  SELECT NULL, id, logo, 'place_logo' FROM places
), mappings AS (
  SELECT h.establishment_id, h.organization_id, r.source, r.image_reference, r.bar_id, r.place_id,
         CASE
           WHEN r.bar_id IS NOT NULL AND r.place_id IS NULL THEN
             (SELECT count(*) FROM establishments e WHERE e.legacy_bar_id = r.bar_id)
           WHEN r.place_id IS NOT NULL THEN
             (SELECT count(*) FROM establishments e WHERE e.legacy_place_id = r.place_id)
           ELSE 0
         END AS mapping_count
  FROM refs r
  LEFT JOIN houses h ON (
    (r.bar_id IS NOT NULL AND h.legacy_bar_id = r.bar_id)
    OR (r.place_id IS NOT NULL AND h.legacy_place_id = r.place_id)
  )
  WHERE nullif(trim(r.image_reference), '') IS NOT NULL
    AND lower(trim(r.image_reference)) NOT IN ('null', 'undefined')
)
SELECT h.organization_id,
       o.name AS organization_name,
       h.establishment_id,
       h.establishment_id AS canonical_id,
       h.name AS establishment_name,
       h.legacy_place_id,
       h.legacy_bar_id,
       count(m.image_reference) AS identified
FROM houses h
LEFT JOIN meu_backup_db.organizations o ON o.id = h.organization_id
LEFT JOIN mappings m ON m.establishment_id = h.establishment_id AND m.mapping_count = 1
GROUP BY h.organization_id, o.name, h.establishment_id, h.name, h.legacy_place_id, h.legacy_bar_id
ORDER BY h.organization_id, h.establishment_id;

ROLLBACK;
