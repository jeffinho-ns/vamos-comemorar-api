-- Read-only extended inventory. Run in staging; no writes or storage calls.
-- Funciona antes e depois de media_assets. Inclui casas sem imagens.
BEGIN TRANSACTION READ ONLY;
SET LOCAL search_path TO meu_backup_db, public;

WITH bar_arrays AS (
  SELECT b.id AS source_id, b.id AS legacy_id, v.source, v.raw,
         CASE WHEN jsonb_typeof(v.raw) = 'array' THEN v.raw
              WHEN v.raw IS NULL OR v.raw = 'null'::jsonb THEN '[]'::jsonb END AS parsed
  FROM bars b
  CROSS JOIN LATERAL (VALUES
    ('bar_carousel', to_jsonb(b)->'coverimages'),
    ('bar_partner', to_jsonb(b)->'partner_logos'),
    ('bar_ad', to_jsonb(b)->'ad_images')
  ) v(source, raw)
), refs AS (
  SELECT mi.id AS source_id, mi.barid AS legacy_id, 'bar' AS id_kind, 'menu_item' AS source,
         mi.imageurl AS image_reference, NULL::text AS issue
  FROM menu_items mi WHERE mi.deleted_at IS NULL
  UNION ALL
  SELECT b.id, b.id, 'bar', v.source, v.ref, NULL
  FROM bars b CROSS JOIN LATERAL (VALUES
    ('bar_logo', b.logourl::text),
    ('bar_cover', b.coverimageurl::text),
    ('bar_popup', b.popupimageurl::text)
  ) v(source, ref)
  UNION ALL
  SELECT source_id, legacy_id, 'bar' AS id_kind, source,
    CASE WHEN jsonb_typeof(item) = 'string' THEN item #>> '{}'
         WHEN jsonb_typeof(item) = 'object' THEN item->>'url' END AS image_reference,
    CASE WHEN jsonb_typeof(item) NOT IN ('string','object') THEN 'invalid_entry'
         WHEN jsonb_typeof(item) = 'object' AND nullif(trim(item->>'url'),'') IS NULL THEN 'invalid_entry' END AS issue
  FROM bar_arrays CROSS JOIN LATERAL jsonb_array_elements(COALESCE(parsed, '[]'::jsonb)) item
  WHERE parsed IS NOT NULL
  UNION ALL
  SELECT source_id, legacy_id, 'bar', source, raw #>> '{}',
    CASE WHEN jsonb_typeof(raw) = 'string' THEN 'serialized_array_requires_parse' ELSE 'invalid_array' END
  FROM bar_arrays WHERE parsed IS NULL AND raw IS NOT NULL
  UNION ALL
  SELECT e.id, e.id_place, 'place', v.source, v.ref,
         CASE WHEN e.organization_id IS NULL THEN 'candidate_requires_source_review' END
  FROM eventos e CROSS JOIN LATERAL (VALUES
    ('event_image', e.imagem_do_evento::text),
    ('event_combo', e.imagem_do_combo::text)
  ) v(source, ref)
  UNION ALL
  SELECT e.id, e.establishment_id, 'executive', v.source, v.ref, NULL
  FROM executive_events e CROSS JOIN LATERAL (VALUES
    ('executive_logo', e.logo_url::text),
    ('executive_cover', e.cover_image_url::text)
  ) v(source, ref)
  UNION ALL
  SELECT p.id, p.id, 'place', 'place_logo', p.logo,
         CASE WHEN to_jsonb(p)->>'organization_id' IS NULL THEN 'candidate_requires_source_review' END
  FROM places p
  UNION ALL
  SELECT ph.id, ph.place_id, 'place', 'place_photo', COALESCE(to_jsonb(ph)->>'url', to_jsonb(ph)->>'photo'),
         CASE WHEN COALESCE(to_jsonb(ph)->>'organization_id', to_jsonb(p)->>'organization_id') IS NULL
              THEN 'candidate_requires_source_review' END
  FROM photos ph
  LEFT JOIN places p ON p.id = ph.place_id
  UNION ALL
  SELECT (to_jsonb(ci)->>'id')::int,
         COALESCE((to_jsonb(ci)->>'bar_id')::int, (to_jsonb(ci)->>'organization_id')::int),
         CASE WHEN to_jsonb(ci)->>'bar_id' IS NOT NULL THEN 'bar' ELSE 'organization' END,
         'cardapio_image',
         COALESCE(to_jsonb(ci)->>'filename', to_jsonb(ci)->>'url'),
         CASE WHEN to_jsonb(ci)->>'bar_id' IS NULL AND to_jsonb(ci)->>'organization_id' IS NULL THEN 'unmapped' END
  FROM cardapio_images ci
), classified AS (
  SELECT r.*, m.candidate_ids,
    CASE WHEN r.issue IS NOT NULL THEN r.issue
         WHEN cardinality(m.candidate_ids) = 0 THEN 'unmapped'
         WHEN cardinality(m.candidate_ids) > 1 THEN 'ambiguous'
         WHEN r.id_kind IN ('place', 'operational') THEN COALESCE(r.issue, 'mapped')
         ELSE 'mapped' END AS status
  FROM refs r
  CROSS JOIN LATERAL (
    SELECT ARRAY(SELECT DISTINCT e.id FROM establishments e
      WHERE (r.id_kind = 'bar' AND e.legacy_bar_id = r.legacy_id)
         OR (r.id_kind IN ('place', 'operational') AND e.legacy_place_id = r.legacy_id)
         OR (r.id_kind = 'organization' AND e.organization_id = r.legacy_id)
         OR (r.id_kind = 'executive' AND (
              e.legacy_bar_id = r.legacy_id
              OR e.legacy_place_id = r.legacy_id
              OR e.id = r.legacy_id
         ))
      ORDER BY e.id) AS candidate_ids
  ) m
  WHERE r.issue IS NOT NULL OR (
    nullif(trim(r.image_reference),'') IS NOT NULL
    AND lower(trim(r.image_reference)) NOT IN ('null','undefined')
  )
)
SELECT e.organization_id,
       o.name AS organization_name,
       e.id AS establishment_id,
       e.id AS canonical_id,
       e.name AS establishment_name,
       e.legacy_place_id,
       e.legacy_bar_id,
       c.source, c.source_id, c.legacy_id, c.id_kind, c.candidate_ids, c.status,
       c.image_reference
FROM establishments e
LEFT JOIN organizations o ON o.id = e.organization_id
LEFT JOIN classified c ON e.id = ANY (c.candidate_ids)
UNION ALL
SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL,
       c.source, c.source_id, c.legacy_id, c.id_kind, c.candidate_ids, c.status, c.image_reference
FROM classified c
WHERE cardinality(c.candidate_ids) = 0
   OR c.status IN ('unmapped', 'ambiguous', 'invalid_entry', 'invalid_array', 'serialized_array_requires_parse', 'candidate_requires_source_review')
ORDER BY 1, 3, 8, 13, 9;

ROLLBACK;
