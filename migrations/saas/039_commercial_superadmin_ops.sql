-- ============================================================================
-- SaaS — 039: operação comercial de superadmin (ADITIVA)
-- Não reescreve mensalidade contratada. Não liga franquia ilimitada nem excedente.
-- NÃO rodar contra produção a partir desta fase.
-- ============================================================================

SET search_path TO meu_backup_db, public;

ALTER TABLE commercial_change_requests
  DROP CONSTRAINT IF EXISTS commercial_change_requests_status_check;

ALTER TABLE commercial_change_requests
  ADD CONSTRAINT commercial_change_requests_status_check
  CHECK (status IN ('pending', 'canceled', 'applied'));

ALTER TABLE commercial_change_requests
  ADD COLUMN IF NOT EXISTS applied_at TIMESTAMPTZ;

ALTER TABLE commercial_subscription_houses
  ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'active';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'commercial_subscription_houses_status_check'
  ) THEN
    ALTER TABLE commercial_subscription_houses
      ADD CONSTRAINT commercial_subscription_houses_status_check
      CHECK (status IN ('active', 'canceled'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS commercial_custom_contracts (
  id                  SERIAL PRIMARY KEY,
  organization_id     INTEGER REFERENCES organizations(id),
  account_id          INTEGER REFERENCES commercial_accounts(id),
  subscription_id     INTEGER REFERENCES commercial_subscriptions(id),
  status              VARCHAR(20) NOT NULL DEFAULT 'recorded'
                      CHECK (status IN ('recorded', 'canceled')),
  contracted_cents    INTEGER NOT NULL CHECK (contracted_cents >= 0),
  currency            CHAR(3) NOT NULL DEFAULT 'BRL',
  houses              JSONB NOT NULL DEFAULT '[]'::jsonb,
  reason              TEXT NOT NULL,
  created_by          INTEGER,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
