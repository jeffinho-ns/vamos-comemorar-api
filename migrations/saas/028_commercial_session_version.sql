-- ============================================================================
-- SaaS — 028: versão de sessão da conta comercial (ADITIVA)
-- ----------------------------------------------------------------------------
-- Incrementar session_version invalida JWTs comerciais anteriores.
-- Não cria organização, assinatura nem recurso operacional.
-- NÃO rodar contra produção a partir desta fase.
-- ============================================================================

SET search_path TO meu_backup_db, public;

ALTER TABLE commercial_accounts
  ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 1;
