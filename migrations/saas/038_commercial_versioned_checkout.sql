-- ============================================================================
-- SaaS — 038: checkout versionado multi-estabelecimento e franquia (ADITIVA)
-- Não reescreve assinatura existente. Não define franquia. Não liga excedente.
-- NÃO rodar contra produção a partir desta fase.
-- ============================================================================

SET search_path TO meu_backup_db, public;

ALTER TABLE commercial_quote_lines
  ADD COLUMN IF NOT EXISTS establishment_ref VARCHAR(180),
  ADD COLUMN IF NOT EXISTS package_key VARCHAR(40),
  ADD COLUMN IF NOT EXISTS offer_key VARCHAR(40),
  ADD COLUMN IF NOT EXISTS offer_version INTEGER,
  ADD COLUMN IF NOT EXISTS discount_cents INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS monthly_cents INTEGER;

CREATE TABLE IF NOT EXISTS commercial_quote_houses (
  id                  SERIAL PRIMARY KEY,
  quote_id            INTEGER NOT NULL REFERENCES commercial_quotes(id) ON DELETE CASCADE,
  establishment_ref   VARCHAR(180) NOT NULL,
  package_key         VARCHAR(40),
  offer_key           VARCHAR(40) NOT NULL,
  offer_version       INTEGER NOT NULL,
  module_keys         TEXT[] NOT NULL,
  standalone_cents    INTEGER NOT NULL CHECK (standalone_cents >= 0),
  monthly_cents       INTEGER NOT NULL CHECK (monthly_cents >= 0),
  discount_cents      INTEGER NOT NULL CHECK (discount_cents >= 0),
  UNIQUE (quote_id, establishment_ref)
);

ALTER TABLE commercial_subscription_items
  ADD COLUMN IF NOT EXISTS establishment_ref VARCHAR(180),
  ADD COLUMN IF NOT EXISTS package_key VARCHAR(40),
  ADD COLUMN IF NOT EXISTS offer_key VARCHAR(40),
  ADD COLUMN IF NOT EXISTS offer_version INTEGER,
  ADD COLUMN IF NOT EXISTS discount_cents INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS contracted_cents INTEGER;

ALTER TABLE commercial_subscription_items
  DROP CONSTRAINT IF EXISTS commercial_subscription_items_subscription_id_item_key_key;

CREATE UNIQUE INDEX IF NOT EXISTS uq_commercial_subscription_items_house
  ON commercial_subscription_items (subscription_id, COALESCE(establishment_ref, ''), item_key);

CREATE TABLE IF NOT EXISTS commercial_subscription_houses (
  id                  SERIAL PRIMARY KEY,
  subscription_id     INTEGER NOT NULL REFERENCES commercial_subscriptions(id) ON DELETE CASCADE,
  establishment_ref   VARCHAR(180) NOT NULL,
  package_key         VARCHAR(40),
  offer_key           VARCHAR(40) NOT NULL,
  offer_version       INTEGER NOT NULL,
  module_keys         TEXT[] NOT NULL,
  monthly_cents       INTEGER NOT NULL CHECK (monthly_cents >= 0),
  discount_cents      INTEGER NOT NULL CHECK (discount_cents >= 0),
  establishment_id    INTEGER REFERENCES establishments(id),
  UNIQUE (subscription_id, establishment_ref)
);

CREATE TABLE IF NOT EXISTS commercial_provisioning_houses (
  id                  SERIAL PRIMARY KEY,
  run_id              INTEGER NOT NULL REFERENCES commercial_provisioning_runs(id) ON DELETE CASCADE,
  establishment_ref   VARCHAR(180) NOT NULL,
  establishment_id    INTEGER REFERENCES establishments(id),
  module_keys         TEXT[] NOT NULL,
  UNIQUE (run_id, establishment_ref)
);

CREATE TABLE IF NOT EXISTS commercial_usage_policies (
  id                       SERIAL PRIMARY KEY,
  organization_id          INTEGER NOT NULL REFERENCES organizations(id),
  establishment_id         INTEGER NOT NULL REFERENCES establishments(id),
  module_key               VARCHAR(40) NOT NULL CHECK (module_key IN ('whatsapp', 'sol', 'campanhas')),
  period                   VARCHAR(20) NOT NULL DEFAULT 'month' CHECK (period = 'month'),
  included_quantity        INTEGER,
  overage_amount_cents     INTEGER,
  alert_threshold          INTEGER,
  hard_limit               INTEGER,
  unlimited                BOOLEAN NOT NULL DEFAULT FALSE,
  overage_billing_enabled  BOOLEAN NOT NULL DEFAULT FALSE,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (unlimited = FALSE),
  CHECK (overage_billing_enabled = FALSE),
  UNIQUE (organization_id, establishment_id, module_key, period)
);

CREATE TABLE IF NOT EXISTS commercial_usage_counters (
  id                  SERIAL PRIMARY KEY,
  policy_id           INTEGER NOT NULL REFERENCES commercial_usage_policies(id) ON DELETE CASCADE,
  period_start        DATE NOT NULL,
  used_quantity       INTEGER NOT NULL DEFAULT 0 CHECK (used_quantity >= 0),
  UNIQUE (policy_id, period_start)
);

CREATE TABLE IF NOT EXISTS commercial_usage_alerts (
  id                  SERIAL PRIMARY KEY,
  policy_id           INTEGER NOT NULL REFERENCES commercial_usage_policies(id) ON DELETE CASCADE,
  period_start        DATE NOT NULL,
  level               VARCHAR(20) NOT NULL CHECK (level IN ('info', 'warning', 'limit')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
DECLARE
  constraint_name TEXT;
BEGIN
  FOR constraint_name IN
    SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'meu_backup_db'
       AND t.relname = 'commercial_onboarding_steps'
       AND c.contype = 'u'
  LOOP
    EXECUTE format('ALTER TABLE meu_backup_db.commercial_onboarding_steps DROP CONSTRAINT IF EXISTS %I', constraint_name);
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_commercial_onboarding_house
  ON commercial_onboarding_steps (organization_id, COALESCE(establishment_id, 0), flow_key, flow_version, step_key);
