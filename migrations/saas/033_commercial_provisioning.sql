SET search_path TO meu_backup_db, public;

CREATE TABLE IF NOT EXISTS commercial_provisioning_runs (
  id                 SERIAL PRIMARY KEY,
  subscription_id    INTEGER NOT NULL UNIQUE REFERENCES commercial_subscriptions(id),
  account_id         INTEGER NOT NULL REFERENCES commercial_accounts(id),
  status             VARCHAR(20) NOT NULL CHECK (status IN (
    'pending', 'processing', 'completed', 'failed', 'retry_scheduled', 'blocked', 'canceled'
  )),
  environment        VARCHAR(20) NOT NULL CHECK (environment IN ('isolated')),
  payment_provider   VARCHAR(20) NOT NULL,
  organization_id    INTEGER REFERENCES organizations(id),
  establishment_id   INTEGER REFERENCES establishments(id),
  attempts           INTEGER NOT NULL DEFAULT 0,
  last_error         TEXT,
  steps              JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS commercial_identity_links (
  id                SERIAL PRIMARY KEY,
  account_id        INTEGER NOT NULL REFERENCES commercial_accounts(id),
  organization_id   INTEGER NOT NULL REFERENCES organizations(id),
  link_kind         VARCHAR(40) NOT NULL CHECK (link_kind IN ('owner_explicit')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, organization_id)
);
