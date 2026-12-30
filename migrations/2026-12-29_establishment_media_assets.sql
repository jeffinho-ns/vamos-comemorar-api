-- Expand only. Apply manually in staging after checking schema and backup.
-- Existing image references and storage objects are deliberately untouched.
-- Idempotente: reaplicar não recria objetos já existentes.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path TO meu_backup_db, public;

CREATE TABLE IF NOT EXISTS media_assets (
  id BIGSERIAL PRIMARY KEY,
  establishment_id INTEGER NOT NULL REFERENCES establishments(id) ON DELETE RESTRICT,
  uploaded_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  storage_path TEXT NOT NULL CHECK (length(trim(storage_path)) > 0),
  original_filename TEXT,
  mime_type TEXT,
  file_size BIGINT CHECK (file_size >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ,
  UNIQUE (establishment_id, storage_path)
);
-- Organization is derived from the canonical establishment, not duplicated.
-- Shared legacy paths can be catalogued for multiple authorized establishments.
CREATE INDEX IF NOT EXISTS idx_media_assets_establishment_active
  ON media_assets (establishment_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;
-- Lookup de recovery/conflito por path, sem exigir RLS nesta tabela.
CREATE INDEX IF NOT EXISTS idx_media_assets_storage_path_active
  ON media_assets (storage_path)
  WHERE deleted_at IS NULL;

-- Expand: o upload legado passa a gravar o tenant da imagem.
-- Colunas nulas, sem FK, para não falhar em IDs órfãos já existentes.
ALTER TABLE IF EXISTS cardapio_images ADD COLUMN IF NOT EXISTS organization_id INTEGER;
ALTER TABLE IF EXISTS cardapio_images ADD COLUMN IF NOT EXISTS bar_id INTEGER;

-- Places institucionais entram no catálogo; a coluna pode faltar em bases antigas.
DO $$
BEGIN
  IF to_regclass('meu_backup_db.places') IS NOT NULL THEN
    ALTER TABLE meu_backup_db.places ADD COLUMN IF NOT EXISTS organization_id INTEGER;
    CREATE INDEX IF NOT EXISTS idx_places_organization_id ON meu_backup_db.places (organization_id);
  ELSIF to_regclass('public.places') IS NOT NULL THEN
    ALTER TABLE public.places ADD COLUMN IF NOT EXISTS organization_id INTEGER;
    CREATE INDEX IF NOT EXISTS idx_places_organization_id ON public.places (organization_id);
  END IF;
END $$;
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS recovery_run_id TEXT;
CREATE INDEX IF NOT EXISTS idx_media_assets_recovery_run ON media_assets (recovery_run_id) WHERE recovery_run_id IS NOT NULL;
COMMIT;
