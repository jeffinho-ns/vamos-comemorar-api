-- Read-only inventory. Run in staging first. No storage or database mutations.
BEGIN TRANSACTION READ ONLY;
SET LOCAL search_path TO meu_backup_db, public;

WITH refs AS (
  SELECT barid AS bar_id, imageurl AS image_reference, 'menu_item' AS source
  FROM menu_items WHERE deleted_at IS NULL
  UNION ALL
  SELECT id, logourl, 'bar_logo' FROM bars
  UNION ALL
  SELECT id, coverimageurl, 'bar_cover' FROM bars
  UNION ALL
  SELECT id, popupimageurl, 'bar_popup' FROM bars
), mappings AS (
  SELECT legacy_bar_id, count(*) AS mapping_count, min(id) AS establishment_id
  FROM establishments WHERE legacy_bar_id IS NOT NULL GROUP BY legacy_bar_id
), classified AS (
  SELECT r.*, CASE WHEN m.mapping_count = 1 THEN m.establishment_id END AS establishment_id,
    CASE WHEN m.mapping_count = 1 THEN 'mapped'
         WHEN m.mapping_count > 1 THEN 'ambiguous'
         ELSE 'unmapped' END AS mapping_status
  FROM refs r LEFT JOIN mappings m ON m.legacy_bar_id = r.bar_id
  WHERE nullif(trim(r.image_reference), '') IS NOT NULL
    AND lower(trim(r.image_reference)) NOT IN ('null', 'undefined')
)
SELECT establishment_id, bar_id, source, mapping_status,
       count(*) AS reference_count, count(DISTINCT image_reference) AS distinct_references
FROM classified GROUP BY establishment_id, bar_id, source, mapping_status
ORDER BY mapping_status, establishment_id, bar_id, source;

ROLLBACK;
