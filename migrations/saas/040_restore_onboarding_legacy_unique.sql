-- ============================================================================
-- SaaS — 040: restaura a unicidade legada de onboarding (ADITIVA)
-- Bancos que já aplicaram a 038 antiga perderam UNIQUE (organization_id, flow_key,
-- flow_version, step_key). Esta migration só recria essa restrição.
-- Não apaga passos. Falha fechado se houver duplicata. Não rodar em produção
-- sem revisão e backup. Produção ainda não recebeu a 038.
-- ============================================================================

SET search_path TO meu_backup_db, public;
SET lock_timeout = '5s';

DO $$
DECLARE
  duplicate_groups INTEGER;
BEGIN
  SELECT count(*) INTO duplicate_groups
    FROM (
      SELECT 1
        FROM commercial_onboarding_steps
       GROUP BY organization_id, flow_key, flow_version, step_key
      HAVING count(*) > 1
    ) duplicated;

  IF duplicate_groups > 0 THEN
    RAISE EXCEPTION 'onboarding legado duplicado; unique original não pode ser restaurada';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'meu_backup_db'
       AND t.relname = 'commercial_onboarding_steps'
       AND c.contype = 'u'
       AND pg_get_constraintdef(c.oid) = 'UNIQUE (organization_id, flow_key, flow_version, step_key)'
  ) THEN
    ALTER TABLE commercial_onboarding_steps
      ADD CONSTRAINT commercial_onboarding_steps_organization_id_flow_key_flow_version_step_key_key
      UNIQUE (organization_id, flow_key, flow_version, step_key);
  END IF;
END $$;
