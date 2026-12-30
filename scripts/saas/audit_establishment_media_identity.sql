-- Identidade de auditoria com privilégios mínimos.
-- Substitua os placeholders. Não coloque senha neste arquivo.
-- Não execute em produção sem revisão e autorização.
-- Este script NÃO cria o usuário; só documenta os GRANTs SELECT.

-- CREATE ROLE media_auditor LOGIN PASSWORD '<definir-fora-deste-arquivo>';

GRANT CONNECT ON DATABASE "<MEDIA_AUDIT_DATABASE_NAME>" TO media_auditor;
GRANT USAGE ON SCHEMA meu_backup_db TO media_auditor;

GRANT SELECT ON TABLE
  meu_backup_db.organizations,
  meu_backup_db.establishments,
  meu_backup_db.bars,
  meu_backup_db.places,
  meu_backup_db.photos,
  meu_backup_db.menu_items,
  meu_backup_db.cardapio_images,
  meu_backup_db.eventos,
  meu_backup_db.executive_events
TO media_auditor;

-- Depois da migration da galeria:
-- GRANT SELECT ON TABLE meu_backup_db.media_assets TO media_auditor;
-- GRANT SELECT ON TABLE meu_backup_db.media_recovery_runs TO media_auditor;
-- GRANT SELECT ON TABLE meu_backup_db.media_recovery_run_assets TO media_auditor;
-- GRANT SELECT ON TABLE meu_backup_db.media_orphan_uploads TO media_auditor;

ALTER ROLE media_auditor SET default_transaction_read_only = on;
