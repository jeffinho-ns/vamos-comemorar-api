SET search_path TO meu_backup_db, public;

CREATE TABLE IF NOT EXISTS commercial_onboarding_steps (
  id                SERIAL PRIMARY KEY,
  organization_id   INTEGER NOT NULL REFERENCES organizations(id),
  establishment_id  INTEGER REFERENCES establishments(id),
  account_id        INTEGER NOT NULL REFERENCES commercial_accounts(id),
  flow_key          VARCHAR(40) NOT NULL,
  flow_version      INTEGER NOT NULL,
  step_key          VARCHAR(40) NOT NULL,
  status            VARCHAR(20) NOT NULL CHECK (status IN ('pending', 'done', 'blocked', 'skipped')),
  payload           JSONB NOT NULL DEFAULT '{}'::jsonb,
  completed_at      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, flow_key, flow_version, step_key)
);
