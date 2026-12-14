-- Validação RLS do staging Agilizaiapp.
-- Executar conectado EXCLUSIVAMENTE ao database agilizai_saas_staging:
--   psql "$SAAS_TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/saas/validate_rls_staging.sql
-- Não cria roles, não define senhas, não concede privilégios e não persiste alterações.
-- Todos os SET LOCAL e testes são revertidos ao final.

\set ON_ERROR_STOP on

DO $validate$
DECLARE
  db_name text := current_database();
  role_name text := current_user;
  is_super boolean;
  can_bypass boolean;
  tenant_id integer;
  visible_rows bigint;
  foreign_rows bigint;
  policy_count integer;
BEGIN
  IF db_name <> 'agilizai_saas_staging' THEN
    RAISE EXCEPTION 'ABORTADO: database atual (%) não é agilizai_saas_staging', db_name;
  END IF;

  SELECT rolsuper, rolbypassrls
    INTO is_super, can_bypass
  FROM pg_roles
  WHERE rolname = role_name;

  IF COALESCE(is_super, false) OR COALESCE(can_bypass, false) THEN
    RAISE EXCEPTION 'Validação inválida: role % ignora RLS (superuser/BYPASSRLS). Use uma role de teste sem bypass.', role_name;
  END IF;

  IF to_regclass('meu_backup_db.restaurant_reservations') IS NULL THEN
    RAISE EXCEPTION 'Tabela meu_backup_db.restaurant_reservations não existe. Bootstrap/migrations ainda não foram aplicados.';
  END IF;

  SELECT c.relrowsecurity, c.relforcerowsecurity
    INTO STRICT is_super, can_bypass
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'meu_backup_db'
    AND c.relname = 'restaurant_reservations';

  IF NOT is_super OR NOT can_bypass THEN
    RAISE EXCEPTION 'RLS precisa estar ENABLED e FORCE na tabela restaurant_reservations (enabled=%, forced=%)', is_super, can_bypass;
  END IF;

  SELECT count(*)
    INTO policy_count
  FROM pg_policies
  WHERE schemaname = 'meu_backup_db'
    AND tablename = 'restaurant_reservations'
    AND policyname = 'rls_tenant_restaurant_reservations';

  IF policy_count = 0 THEN
    RAISE EXCEPTION 'Policy rls_tenant_restaurant_reservations não encontrada.';
  END IF;

  SELECT min(organization_id)
    INTO tenant_id
  FROM meu_backup_db.restaurant_reservations
  WHERE organization_id IS NOT NULL;

  IF tenant_id IS NULL THEN
    RAISE EXCEPTION 'Fixture não contém reserva com organization_id; backfill não pode ser validado.';
  END IF;

  -- Teste positivo: a organização da fixture enxerga suas próprias reservas.
  PERFORM set_config('app.current_org', tenant_id::text, true);
  SELECT count(*) INTO visible_rows
  FROM meu_backup_db.restaurant_reservations;

  IF visible_rows = 0 THEN
    RAISE EXCEPTION 'Tenant % não consegue enxergar sua reserva de fixture.', tenant_id;
  END IF;

  -- Teste negativo: nenhuma linha de outra organização pode vazar.
  SELECT count(*) INTO foreign_rows
  FROM meu_backup_db.restaurant_reservations
  WHERE organization_id <> tenant_id OR organization_id IS NULL;

  IF foreign_rows <> 0 THEN
    RAISE EXCEPTION 'Vazamento RLS: % linhas fora do tenant % ficaram visíveis.', foreign_rows, tenant_id;
  END IF;

  -- Tenant inexistente deve receber zero linhas.
  PERFORM set_config('app.current_org', '2147483000', true);
  SELECT count(*) INTO visible_rows
  FROM meu_backup_db.restaurant_reservations;

  IF visible_rows <> 0 THEN
    RAISE EXCEPTION 'Tenant inexistente recebeu % linhas.', visible_rows;
  END IF;

  RAISE NOTICE 'RLS staging OK: db=%, role=%, tenant_fixture=%, tenant_inexistente=0 linhas.',
    db_name, role_name, tenant_id;
END
$validate$;
