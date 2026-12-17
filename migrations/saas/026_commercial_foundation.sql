-- ============================================================================
-- SaaS — 026: fundação comercial (ADITIVA, NÃO EXECUTADA NESTA ENTREGA)
-- ----------------------------------------------------------------------------
-- Cria catálogo, preço versionado, dependência, item de assinatura e grant.
-- Não altera organization_modules, subscriptions.monthly_amount_cents,
-- permissões, WhatsApp, reservas nem cardápios existentes.
-- commercial_mode default 'managed' preserva o cliente atual.
-- Nenhum item nasce com availability = public.
-- NÃO rodar contra produção a partir desta fase.
-- ============================================================================

SET search_path TO meu_backup_db, public;

ALTER TABLE organizations
  ADD COLUMN IF NOT EXISTS commercial_mode VARCHAR(20) NOT NULL DEFAULT 'managed';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'organizations_commercial_mode_check'
  ) THEN
    ALTER TABLE organizations
      ADD CONSTRAINT organizations_commercial_mode_check
      CHECK (commercial_mode IN ('managed', 'self_service'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS commercial_catalog_items (
  id                   SERIAL PRIMARY KEY,
  key                  VARCHAR(40) NOT NULL UNIQUE,
  commercial_name      VARCHAR(120) NOT NULL,
  description          TEXT,
  category             VARCHAR(8) NOT NULL,
  status               VARCHAR(20) NOT NULL DEFAULT 'active',
  availability         VARCHAR(20) NOT NULL DEFAULT 'unavailable',
  billing_model        VARCHAR(20) NOT NULL DEFAULT 'fixed',
  provisioning_mode    VARCHAR(20) NOT NULL DEFAULT 'assisted',
  onboarding_flow_key  VARCHAR(40),
  suspension_policy    VARCHAR(40) NOT NULL DEFAULT 'block_new_keep_history',
  cancellation_policy  VARCHAR(40) NOT NULL DEFAULT 'keep_history',
  platform_essential   BOOLEAN NOT NULL DEFAULT FALSE,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT commercial_catalog_availability_check CHECK (
    availability IN ('internal', 'unavailable', 'consult', 'pilot', 'public')
  ),
  CONSTRAINT commercial_catalog_billing_check CHECK (
    billing_model IN ('fixed', 'usage', 'volume', 'transaction', 'hybrid', 'included')
  )
);

CREATE TABLE IF NOT EXISTS catalog_price_versions (
  id                 SERIAL PRIMARY KEY,
  catalog_item_id    INTEGER NOT NULL REFERENCES commercial_catalog_items(id),
  currency           CHAR(3) NOT NULL DEFAULT 'BRL',
  amount_cents       INTEGER NOT NULL CHECK (amount_cents >= 0),
  interval           VARCHAR(20) NOT NULL DEFAULT 'month',
  effective_from     DATE NOT NULL,
  effective_to       DATE,
  label              VARCHAR(60),
  included_quantity  INTEGER,
  overage_amount_cents INTEGER,
  UNIQUE (catalog_item_id, effective_from)
);
CREATE INDEX IF NOT EXISTS idx_catalog_price_item ON catalog_price_versions(catalog_item_id);

CREATE TABLE IF NOT EXISTS catalog_dependencies (
  id                  SERIAL PRIMARY KEY,
  catalog_item_id     INTEGER NOT NULL REFERENCES commercial_catalog_items(id),
  depends_on_item_id  INTEGER NOT NULL REFERENCES commercial_catalog_items(id),
  kind                VARCHAR(20) NOT NULL,
  alternative_group   VARCHAR(40) NOT NULL DEFAULT '',
  CONSTRAINT catalog_dependencies_kind_check CHECK (
    kind IN ('required', 'optional', 'alternative', 'addon', 'incompatible')
  ),
  CONSTRAINT catalog_dependencies_not_self CHECK (catalog_item_id <> depends_on_item_id),
  UNIQUE (catalog_item_id, depends_on_item_id, kind, alternative_group)
);

CREATE TABLE IF NOT EXISTS subscription_items (
  id                SERIAL PRIMARY KEY,
  organization_id   INTEGER NOT NULL REFERENCES organizations(id),
  catalog_item_id   INTEGER NOT NULL REFERENCES commercial_catalog_items(id),
  price_version_id  INTEGER REFERENCES catalog_price_versions(id),
  status            VARCHAR(30) NOT NULL DEFAULT 'pending_payment',
  custom_amount_cents INTEGER,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, catalog_item_id)
);
CREATE INDEX IF NOT EXISTS idx_subscription_items_org ON subscription_items(organization_id);

CREATE TABLE IF NOT EXISTS commercial_grants (
  id                SERIAL PRIMARY KEY,
  organization_id   INTEGER NOT NULL REFERENCES organizations(id),
  module_key        VARCHAR(40) NOT NULL,
  establishment_id  INTEGER,
  is_enabled        BOOLEAN NOT NULL,
  source            VARCHAR(40) NOT NULL DEFAULT 'legacy_snapshot',
  captured_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_commercial_grants_scope
  ON commercial_grants (organization_id, module_key, COALESCE(establishment_id, 0));

-- Sementes de catálogo. ON CONFLICT DO NOTHING não reescreve curadoria futura.
INSERT INTO commercial_catalog_items (
  key, commercial_name, description, category, status, availability, billing_model,
  provisioning_mode, onboarding_flow_key, platform_essential
) VALUES
  ('platform', 'Conta e estabelecimentos', 'Recursos essenciais da conta', 'D', 'active', 'internal', 'included', 'automatic', 'platform', TRUE),
  ('cardapio', 'Cardápio digital', 'Cardápio público por estabelecimento', 'A', 'active', 'unavailable', 'fixed', 'assisted', 'cardapio', FALSE),
  ('reservas', 'Reservas de mesas', 'Agenda, áreas e mesas', 'A', 'active', 'unavailable', 'fixed', 'assisted', 'reservas', FALSE),
  ('eventos', 'Eventos e listas', 'Eventos e listas de convidados', 'B', 'active', 'consult', 'fixed', 'assisted', 'eventos', FALSE),
  ('checkin', 'Check-in', 'Validação de presença', 'B', 'active', 'consult', 'fixed', 'assisted', 'checkin', FALSE),
  ('promoters', 'Promoters', 'Promoters de evento', 'B', 'active', 'consult', 'fixed', 'assisted', 'promoters', FALSE),
  ('cortesias', 'Cortesias', 'Regras de cortesia', 'C', 'active', 'unavailable', 'fixed', 'assisted', 'cortesias', FALSE),
  ('whatsapp', 'Canal WhatsApp', 'Inbox, Meta e coexistência', 'B', 'active', 'consult', 'hybrid', 'assisted', 'whatsapp', FALSE),
  ('sol', 'Agente SOL', 'Atendimento com inteligência artificial', 'C', 'active', 'unavailable', 'usage', 'assisted', 'sol', FALSE),
  ('campanhas', 'Campanhas WhatsApp', 'Disparo de templates', 'C', 'active', 'unavailable', 'usage', 'assisted', 'campanhas', FALSE),
  ('relatorios', 'Relatórios', 'Relatórios dos módulos contratados', 'D', 'active', 'internal', 'included', 'automatic', 'relatorios', TRUE),
  ('justino360', 'Justino360', 'Operação interna do grupo', 'E', 'active', 'internal', 'included', 'assisted', 'justino360', FALSE),
  ('rh_ideia', 'Ideia RH', 'People ops interno do grupo', 'E', 'active', 'internal', 'included', 'assisted', 'rh_ideia', FALSE),
  ('bi_justino', 'BI Justino', 'BI interno do grupo', 'E', 'active', 'internal', 'included', 'assisted', 'bi_justino', FALSE)
ON CONFLICT (key) DO NOTHING;

INSERT INTO catalog_price_versions (catalog_item_id, currency, amount_cents, interval, effective_from, label)
SELECT id, 'BRL', 15000, 'month', DATE '2026-12-05', 'referencia-inicial'
  FROM commercial_catalog_items WHERE key = 'cardapio'
ON CONFLICT (catalog_item_id, effective_from) DO NOTHING;

INSERT INTO catalog_price_versions (catalog_item_id, currency, amount_cents, interval, effective_from, label)
SELECT id, 'BRL', 45000, 'month', DATE '2026-12-05', 'referencia-inicial'
  FROM commercial_catalog_items WHERE key = 'reservas'
ON CONFLICT (catalog_item_id, effective_from) DO NOTHING;

INSERT INTO catalog_dependencies (catalog_item_id, depends_on_item_id, kind, alternative_group)
SELECT item.id, parent.id, edge.kind, edge.alternative_group
  FROM (VALUES
    ('sol', 'whatsapp', 'required', ''),
    ('campanhas', 'whatsapp', 'required', ''),
    ('promoters', 'eventos', 'required', ''),
    ('cortesias', 'promoters', 'addon', ''),
    ('checkin', 'reservas', 'alternative', 'checkin_channel'),
    ('checkin', 'eventos', 'alternative', 'checkin_channel'),
    ('whatsapp', 'reservas', 'optional', '')
  ) AS edge(item_key, parent_key, kind, alternative_group)
  JOIN commercial_catalog_items item ON item.key = edge.item_key
  JOIN commercial_catalog_items parent ON parent.key = edge.parent_key
ON CONFLICT (catalog_item_id, depends_on_item_id, kind, alternative_group) DO NOTHING;
