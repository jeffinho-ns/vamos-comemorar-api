SET search_path TO meu_backup_db, public;

ALTER TABLE commercial_identity_links
  ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES public.users(id);
