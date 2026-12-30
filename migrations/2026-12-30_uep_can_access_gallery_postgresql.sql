-- Permissão explícita de galeria por estabelecimento.
-- DEFAULT TRUE preserva o acesso atual de quem já entra pelo cardápio.
-- Aplica em public e/ou meu_backup_db, conforme a tabela existir.
-- Idempotente: reaplicar não recria a coluna e não apaga dados.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  sch text;
BEGIN
  FOR sch IN
    SELECT n.nspname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relname = 'user_establishment_permissions'
       AND c.relkind = 'r'
       AND n.nspname IN ('public', 'meu_backup_db')
  LOOP
    EXECUTE format(
      'ALTER TABLE %I.user_establishment_permissions ADD COLUMN IF NOT EXISTS can_access_gallery BOOLEAN DEFAULT TRUE',
      sch
    );
    EXECUTE format(
      'COMMENT ON COLUMN %I.user_establishment_permissions.can_access_gallery IS %L',
      sch,
      'Pode acessar a galeria de imagens do estabelecimento'
    );
    EXECUTE format(
      'UPDATE %I.user_establishment_permissions SET can_access_gallery = TRUE WHERE can_access_gallery IS NULL',
      sch
    );
  END LOOP;
END $$;

COMMIT;
