SET search_path TO meu_backup_db, public;

ALTER TABLE commercial_checkouts
  ADD COLUMN IF NOT EXISTS init_point TEXT;
