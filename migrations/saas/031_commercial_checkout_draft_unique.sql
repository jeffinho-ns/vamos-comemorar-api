-- ============================================================================
-- SaaS — 031: um checkout por contratação (ADITIVA)
-- Segunda corrida esbarra neste índice. Não cria organização.
-- NÃO rodar contra produção.
-- ============================================================================

SET search_path TO meu_backup_db, public;

CREATE UNIQUE INDEX IF NOT EXISTS uq_commercial_checkout_draft
  ON commercial_checkouts (draft_id);
