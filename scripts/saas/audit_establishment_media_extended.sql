-- Read-only extended inventory. Run in staging; no writes or storage calls.
BEGIN TRANSACTION READ ONLY;
SET LOCAL search_path TO meu_backup_db, public;

-- Parse both native JSON arrays and legacy JSON serialized as text.
-- Malformed values are reported, not silently imported.
CREATE OR REPLACE FUNCTION pg_temp.media_audit_array(value jsonb)
RETURNS jsonb LANGUAGE plpgsql AS $$
BEGIN
  IF jsonb_typeof(value) = 'string' THEN
    value := (value #>> '{}')::jsonb;
  END IF;
  IF jsonb_typeof(value) = 'array' THEN RETURN value; END IF;
  IF value IS NULL OR value = 'null'::jsonb THEN RETURN '[]'::jsonb; END IF;
  RETURN NULL;
EXCEPTION WHEN others THEN RETURN NULL;
END;
$$;

WITH bar_arrays AS (
  SELECT b.id AS source_id, b.id AS legacy_id, v.source, v.raw,
         pg_temp.media_audit_array(v.raw) AS parsed
  FROM bars b
  CROSS JOIN LATERAL (VALUES
    ('bar_carousel', to_jsonb(b)->'coverimages'),
    ('bar_partner', to_jsonb(b)->'partner_logos'),
    ('bar_ad', to_jsonb(b)->'ad_images')
  ) v(source, raw)
), refs AS (
  SELECT source_id, legacy_id, 'bar' AS id_kind, source,
    CASE WHEN jsonb_typeof(item) = 'string' THEN item #>> '{}'
         WHEN jsonb_typeof(item) = 'object' THEN item->>'url' END AS image_reference,
    CASE WHEN jsonb_typeof(item) NOT IN ('string','object') THEN 'invalid_entry'
         WHEN jsonb_typeof(item) = 'object' AND nullif(trim(item->>'url'),'') IS NULL THEN 'invalid_entry' END AS issue
  FROM bar_arrays CROSS JOIN LATERAL jsonb_array_elements(parsed) item
  UNION ALL
  SELECT source_id, legacy_id, 'bar', source, NULL, 'invalid_array'
  FROM bar_arrays WHERE parsed IS NULL
  UNION ALL
  SELECT e.id, e.id_place, 'operational', v.source, v.ref, NULL
  FROM eventos e CROSS JOIN LATERAL (VALUES
    ('event_image', e.imagem_do_evento::text),
    ('event_combo', e.imagem_do_combo::text)
  ) v(source, ref)
  UNION ALL
  SELECT e.id, e.establishment_id, 'operational', v.source, v.ref, NULL
  FROM executive_events e CROSS JOIN LATERAL (VALUES
    ('executive_logo', e.logo_url::text),
    ('executive_cover', e.cover_image_url::text)
  ) v(source, ref)
), classified AS (
  SELECT r.*, m.candidate_ids,
    CASE WHEN r.issue IS NOT NULL THEN r.issue
         WHEN cardinality(m.candidate_ids) = 0 THEN 'unmapped'
         WHEN cardinality(m.candidate_ids) > 1 THEN 'ambiguous'
         WHEN r.id_kind = 'operational' THEN 'candidate_requires_source_review'
         ELSE 'mapped' END AS status
  FROM refs r
  CROSS JOIN LATERAL (
    SELECT ARRAY(SELECT DISTINCT e.id FROM establishments e
      WHERE e.legacy_bar_id = r.legacy_id
         OR (r.id_kind = 'operational' AND e.legacy_place_id = r.legacy_id)
      ORDER BY e.id) AS candidate_ids
  ) m
  WHERE r.issue IS NOT NULL OR (
    nullif(trim(r.image_reference),'') IS NOT NULL
    AND lower(trim(r.image_reference)) NOT IN ('null','undefined')
  )
)
SELECT source, source_id, legacy_id, id_kind, candidate_ids, status,
       image_reference
FROM classified
ORDER BY source, status, source_id, image_reference;

ROLLBACK;
