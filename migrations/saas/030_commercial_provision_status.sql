-- ============================================================================
-- SaaS — 030: estado comercial awaiting_provisioning (ADITIVA)
-- Não provisiona organização nem módulo. Só amplia o CHECK da jornada.
-- NÃO rodar contra produção.
-- ============================================================================

SET search_path TO meu_backup_db, public;

ALTER TABLE commercial_drafts DROP CONSTRAINT IF EXISTS commercial_drafts_status_check;
ALTER TABLE commercial_drafts ADD CONSTRAINT commercial_drafts_status_check CHECK (status IN (
  'draft', 'account_created', 'email_pending', 'email_verified',
  'business_pending', 'business_completed', 'quote_ready',
  'awaiting_checkout', 'awaiting_provisioning', 'abandoned', 'expired'
));
