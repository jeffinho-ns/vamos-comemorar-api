-- ============================================================================
-- SaaS — 027: jornada comercial Self-Service (ADITIVA)
-- ----------------------------------------------------------------------------
-- Conta comercial separada de users. Não cria organização, assinatura,
-- subscription_items, mesa, cardápio ou campanha.
-- Não altera availability do catálogo. Nenhum item vira public.
-- NÃO rodar contra produção a partir desta fase.
-- ============================================================================

SET search_path TO meu_backup_db, public;

CREATE TABLE IF NOT EXISTS commercial_accounts (
  id                 SERIAL PRIMARY KEY,
  full_name          VARCHAR(160) NOT NULL,
  email              VARCHAR(180) NOT NULL UNIQUE,
  phone              VARCHAR(20) NOT NULL,
  password_hash      TEXT NOT NULL,
  terms_accepted_at  TIMESTAMPTZ NOT NULL,
  email_verified_at  TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS commercial_email_tokens (
  id            SERIAL PRIMARY KEY,
  account_id    INTEGER NOT NULL REFERENCES commercial_accounts(id) ON DELETE CASCADE,
  purpose       VARCHAR(20) NOT NULL CHECK (purpose IN ('verify', 'reset')),
  token_hash    CHAR(64) NOT NULL UNIQUE,
  expires_at    TIMESTAMPTZ NOT NULL,
  used_at       TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_commercial_email_tokens_account
  ON commercial_email_tokens (account_id, purpose);

CREATE TABLE IF NOT EXISTS commercial_businesses (
  id                  SERIAL PRIMARY KEY,
  account_id          INTEGER NOT NULL UNIQUE REFERENCES commercial_accounts(id) ON DELETE CASCADE,
  legal_name          VARCHAR(180) NOT NULL,
  trade_name          VARCHAR(180),
  document_kind       VARCHAR(8) CHECK (document_kind IN ('cpf', 'cnpj')),
  document_number     VARCHAR(14),
  segment             VARCHAR(40) NOT NULL,
  phone               VARCHAR(20),
  email               VARCHAR(180),
  postal_code         VARCHAR(8),
  address_line        VARCHAR(180),
  city                VARCHAR(80),
  state               VARCHAR(2),
  establishment_name  VARCHAR(180) NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS commercial_drafts (
  id                  SERIAL PRIMARY KEY,
  public_id           UUID NOT NULL UNIQUE,
  secret_hash         CHAR(64) NOT NULL,
  account_id          INTEGER REFERENCES commercial_accounts(id),
  status              VARCHAR(32) NOT NULL DEFAULT 'draft',
  selection           JSONB NOT NULL DEFAULT '[]'::jsonb,
  expires_at          TIMESTAMPTZ NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT commercial_drafts_status_check CHECK (status IN (
    'draft', 'account_created', 'email_pending', 'email_verified',
    'business_pending', 'business_completed', 'quote_ready',
    'awaiting_checkout', 'abandoned', 'expired'
  ))
);
CREATE INDEX IF NOT EXISTS idx_commercial_drafts_account ON commercial_drafts (account_id);

CREATE TABLE IF NOT EXISTS commercial_quotes (
  id            SERIAL PRIMARY KEY,
  draft_id      INTEGER NOT NULL REFERENCES commercial_drafts(id) ON DELETE CASCADE,
  version       INTEGER NOT NULL,
  purpose       VARCHAR(20) NOT NULL CHECK (purpose IN ('contract', 'demonstration')),
  currency      CHAR(3) NOT NULL DEFAULT 'BRL',
  total_cents   INTEGER NOT NULL CHECK (total_cents >= 0),
  valid_until   TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (draft_id, version)
);

CREATE TABLE IF NOT EXISTS commercial_quote_lines (
  id                SERIAL PRIMARY KEY,
  quote_id          INTEGER NOT NULL REFERENCES commercial_quotes(id) ON DELETE CASCADE,
  item_key          VARCHAR(40) NOT NULL,
  price_version_id  INTEGER REFERENCES catalog_price_versions(id),
  currency          CHAR(3) NOT NULL,
  interval          VARCHAR(20) NOT NULL,
  quantity          INTEGER NOT NULL CHECK (quantity > 0),
  unit_cents        INTEGER NOT NULL CHECK (unit_cents >= 0),
  total_cents       INTEGER NOT NULL CHECK (total_cents >= 0)
);

CREATE TABLE IF NOT EXISTS commercial_idempotency_keys (
  id               SERIAL PRIMARY KEY,
  scope            VARCHAR(80) NOT NULL,
  idempotency_key  VARCHAR(80) NOT NULL,
  response_status  INTEGER NOT NULL,
  response_body    JSONB NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (scope, idempotency_key)
);
