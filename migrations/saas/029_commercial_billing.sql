-- ============================================================================
-- SaaS — 029: billing comercial self-service (ADITIVA)
-- ----------------------------------------------------------------------------
-- Não cria organização, estabelecimento, mesa, cardápio nem entitlement.
-- grants_entitlement e provisions_operations nascem false e o CHECK impede o contrário.
-- Cobrança proporcional nasce desligada.
-- NÃO rodar contra produção.
-- ============================================================================

SET search_path TO meu_backup_db, public;

CREATE TABLE IF NOT EXISTS commercial_checkouts (
  id                   SERIAL PRIMARY KEY,
  public_id            UUID NOT NULL UNIQUE,
  account_id           INTEGER NOT NULL REFERENCES commercial_accounts(id),
  draft_id             INTEGER NOT NULL REFERENCES commercial_drafts(id),
  quote_id             INTEGER NOT NULL REFERENCES commercial_quotes(id),
  provider             VARCHAR(20) NOT NULL CHECK (provider IN ('mock', 'mercadopago')),
  status               VARCHAR(20) NOT NULL CHECK (status IN ('open', 'returned', 'expired', 'completed')),
  amount_cents         INTEGER NOT NULL CHECK (amount_cents >= 0),
  currency             CHAR(3) NOT NULL DEFAULT 'BRL',
  idempotency_key      VARCHAR(80),
  external_reference   VARCHAR(80) NOT NULL UNIQUE,
  product              VARCHAR(32) NOT NULL DEFAULT 'agilizaiapp',
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_commercial_checkout_idem
  ON commercial_checkouts (account_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS commercial_subscriptions (
  id                        SERIAL PRIMARY KEY,
  public_id                 UUID NOT NULL UNIQUE,
  account_id                INTEGER NOT NULL REFERENCES commercial_accounts(id),
  checkout_id               INTEGER NOT NULL UNIQUE REFERENCES commercial_checkouts(id),
  status                    VARCHAR(20) NOT NULL CHECK (status IN ('incomplete', 'active', 'past_due', 'canceled')),
  amount_cents              INTEGER NOT NULL CHECK (amount_cents >= 0),
  currency                  CHAR(3) NOT NULL DEFAULT 'BRL',
  interval                  VARCHAR(20) NOT NULL DEFAULT 'month',
  current_period_end        TIMESTAMPTZ,
  provider_subscription_id  TEXT,
  grants_entitlement        BOOLEAN NOT NULL DEFAULT false,
  provisions_operations     BOOLEAN NOT NULL DEFAULT false,
  product                   VARCHAR(32) NOT NULL DEFAULT 'agilizaiapp',
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (grants_entitlement = false),
  CHECK (provisions_operations = false)
);

CREATE TABLE IF NOT EXISTS commercial_subscription_items (
  id                SERIAL PRIMARY KEY,
  subscription_id   INTEGER NOT NULL REFERENCES commercial_subscriptions(id) ON DELETE CASCADE,
  item_key          VARCHAR(40) NOT NULL,
  unit_cents        INTEGER NOT NULL CHECK (unit_cents >= 0),
  quantity          INTEGER NOT NULL CHECK (quantity > 0),
  status            VARCHAR(20) NOT NULL DEFAULT 'pending',
  UNIQUE (subscription_id, item_key)
);

CREATE TABLE IF NOT EXISTS commercial_invoices (
  id                SERIAL PRIMARY KEY,
  subscription_id   INTEGER NOT NULL REFERENCES commercial_subscriptions(id) ON DELETE CASCADE,
  cycle             INTEGER NOT NULL CHECK (cycle > 0),
  status            VARCHAR(20) NOT NULL CHECK (status IN ('open', 'paid', 'void', 'uncollectible')),
  amount_cents      INTEGER NOT NULL CHECK (amount_cents >= 0),
  currency          CHAR(3) NOT NULL DEFAULT 'BRL',
  due_at            TIMESTAMPTZ,
  fiscal_document   BOOLEAN NOT NULL DEFAULT false,
  CHECK (fiscal_document = false),
  UNIQUE (subscription_id, cycle)
);

CREATE TABLE IF NOT EXISTS commercial_payments (
  id            SERIAL PRIMARY KEY,
  invoice_id    INTEGER NOT NULL REFERENCES commercial_invoices(id) ON DELETE CASCADE,
  provider      VARCHAR(20) NOT NULL,
  external_id   TEXT NOT NULL,
  status        VARCHAR(20) NOT NULL CHECK (status IN ('pending', 'approved', 'refused', 'refunded', 'chargeback', 'failed')),
  amount_cents  INTEGER NOT NULL CHECK (amount_cents >= 0),
  currency      CHAR(3) NOT NULL DEFAULT 'BRL',
  sequence      INTEGER NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, external_id)
);

CREATE TABLE IF NOT EXISTS commercial_refunds (
  id            SERIAL PRIMARY KEY,
  payment_id    INTEGER NOT NULL REFERENCES commercial_payments(id),
  amount_cents  INTEGER NOT NULL CHECK (amount_cents >= 0),
  status        VARCHAR(20) NOT NULL CHECK (status IN ('requested', 'refunded')),
  simulated     BOOLEAN NOT NULL DEFAULT true,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS commercial_disputes (
  id                  SERIAL PRIMARY KEY,
  payment_id          INTEGER NOT NULL REFERENCES commercial_payments(id),
  external_id         TEXT NOT NULL UNIQUE,
  status              VARCHAR(20) NOT NULL CHECK (status IN ('opened', 'won', 'lost')),
  amount_cents        INTEGER,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS commercial_webhook_events (
  id                  SERIAL PRIMARY KEY,
  provider            VARCHAR(20) NOT NULL,
  external_event_id   VARCHAR(120) NOT NULL,
  topic               VARCHAR(40) NOT NULL,
  outcome             VARCHAR(40) NOT NULL,
  payload             JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, external_event_id)
);

CREATE TABLE IF NOT EXISTS commercial_billing_jobs (
  id          SERIAL PRIMARY KEY,
  kind        VARCHAR(40) NOT NULL,
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
  status      VARCHAR(20) NOT NULL DEFAULT 'pending',
  run_after   TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS commercial_change_requests (
  id                SERIAL PRIMARY KEY,
  subscription_id   INTEGER NOT NULL REFERENCES commercial_subscriptions(id),
  status            VARCHAR(20) NOT NULL CHECK (status IN ('pending', 'canceled')),
  requested_keys    JSONB NOT NULL,
  amount_cents      INTEGER NOT NULL CHECK (amount_cents >= 0),
  apply_at          VARCHAR(20) NOT NULL DEFAULT 'next_cycle',
  proportional      BOOLEAN NOT NULL DEFAULT false,
  CHECK (proportional = false),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
