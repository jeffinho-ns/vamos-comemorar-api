-- ============================================================================
-- Agilizaiapp SaaS — bootstrap sintético de staging
-- Destino EXCLUSIVO: database agilizai_saas_staging.
-- Não importa dados da produção. Não contém credenciais nem PII real.
-- Executar manualmente uma única vez (ou repetir com segurança) antes do
-- runner de migrations. Este arquivo NÃO é executado automaticamente.
-- ============================================================================
DO $guard$
BEGIN
  IF current_database() <> 'agilizai_saas_staging' THEN
    RAISE EXCEPTION 'ABORTADO: database atual (%) não é agilizai_saas_staging', current_database();
  END IF;
END
$guard$;

BEGIN;

CREATE SCHEMA IF NOT EXISTS meu_backup_db;
SET LOCAL search_path TO meu_backup_db, public;

-- Tabelas legadas mínimas, com colunas exigidas pelas migrations 001–025.
-- Dados exclusivamente fictícios para validar dependências e backfills.
-- O legado usa meu_backup_db.users; a migration 037 também referencia
-- explicitamente public.users. Mantemos ambas com fixture sintética equivalente.
CREATE TABLE IF NOT EXISTS meu_backup_db.users (
  id SERIAL PRIMARY KEY,
  email VARCHAR(255) NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS public.users (
  id SERIAL PRIMARY KEY,
  email VARCHAR(255) NOT NULL UNIQUE,
  organization_id INTEGER
);

CREATE TABLE IF NOT EXISTS places (
  id BIGSERIAL PRIMARY KEY,
  slug VARCHAR(120),
  name VARCHAR(255) NOT NULL,
  visible BOOLEAN DEFAULT TRUE,
  email VARCHAR(255),
  description TEXT,
  logo VARCHAR(500),
  street VARCHAR(255),
  number BIGINT,
  latitude NUMERIC,
  longitude NUMERIC,
  status VARCHAR(30) DEFAULT 'active',
  phone VARCHAR(40),
  organization_id INTEGER
);

CREATE TABLE IF NOT EXISTS bars (
  id BIGSERIAL PRIMARY KEY,
  slug VARCHAR(120),
  name VARCHAR(255) NOT NULL,
  description TEXT,
  logourl VARCHAR(500),
  coverimageurl VARCHAR(500),
  coverimages TEXT,
  popupimageurl VARCHAR(500),
  address VARCHAR(255),
  amenities TEXT,
  rating NUMERIC,
  reviewscount BIGINT,
  latitude NUMERIC,
  longitude NUMERIC,
  facebook VARCHAR(255),
  instagram VARCHAR(255),
  whatsapp VARCHAR(255),
  partner_logos JSONB,
  menu_category_text_color VARCHAR(40),
  menu_subcategory_text_color VARCHAR(40),
  mobile_sidebar_text_color VARCHAR(40),
  menu_category_bg_color VARCHAR(40),
  menu_subcategory_bg_color VARCHAR(40),
  mobile_sidebar_bg_color VARCHAR(40),
  custom_seals JSONB,
  organization_id INTEGER,
  visible BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS restaurant_reservations (
  id SERIAL PRIMARY KEY,
  client_name VARCHAR(160) NOT NULL DEFAULT 'Convidado QA',
  client_phone VARCHAR(40),
  client_email VARCHAR(160),
  data_nascimento_cliente DATE,
  reservation_date DATE NOT NULL DEFAULT CURRENT_DATE,
  reservation_time TIME NOT NULL DEFAULT TIME '19:00',
  number_of_people INTEGER NOT NULL DEFAULT 2,
  area_id INTEGER,
  table_number VARCHAR(80),
  status VARCHAR(40) NOT NULL DEFAULT 'NOVA',
  origin VARCHAR(40),
  notes TEXT,
  created_by INTEGER,
  establishment_id INTEGER NOT NULL,
  evento_id INTEGER,
  blocks_entire_area BOOLEAN NOT NULL DEFAULT FALSE,
  area_display_name VARCHAR(160),
  event_type VARCHAR(80),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS menu_categories (
  id SERIAL PRIMARY KEY,
  barid INTEGER NOT NULL REFERENCES bars(id),
  name VARCHAR(80) NOT NULL,
  "order" INTEGER NOT NULL DEFAULT 0,
  organization_id INTEGER
);
CREATE TABLE IF NOT EXISTS menu_items (
  id SERIAL PRIMARY KEY,
  name VARCHAR(80) NOT NULL DEFAULT 'Item QA',
  description TEXT,
  price NUMERIC(10,2) NOT NULL DEFAULT 10,
  imageurl TEXT,
  categoryid INTEGER REFERENCES menu_categories(id),
  barid INTEGER NOT NULL REFERENCES bars(id),
  subcategory VARCHAR(80),
  "order" INTEGER NOT NULL DEFAULT 0,
  seals JSONB,
  organization_id INTEGER,
  visible BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS eventos (
  id SERIAL PRIMARY KEY,
  id_place INTEGER,
  organization_id INTEGER
);

CREATE TABLE IF NOT EXISTS restaurant_areas (
  id SERIAL PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  description TEXT,
  capacity_lunch INTEGER DEFAULT 0,
  capacity_dinner INTEGER DEFAULT 0,
  is_active BOOLEAN DEFAULT TRUE,
  establishment_id INTEGER REFERENCES places(id)
);
CREATE TABLE IF NOT EXISTS restaurant_tables (
  id SERIAL PRIMARY KEY,
  area_id INTEGER NOT NULL REFERENCES restaurant_areas(id),
  table_number VARCHAR(40) NOT NULL,
  capacity INTEGER NOT NULL,
  table_type VARCHAR(40),
  description TEXT,
  is_active BOOLEAN DEFAULT TRUE,
  establishment_id INTEGER REFERENCES places(id)
);

-- A migration 017 executa UPDATEs nessas três tabelas sem verificar existência.
CREATE TABLE IF NOT EXISTS promoters (
  promoter_id SERIAL PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS promoter_eventos (
  id SERIAL PRIMARY KEY,
  promoter_id INTEGER
);
CREATE TABLE IF NOT EXISTS promoter_convidados (
  id SERIAL PRIMARY KEY,
  promoter_id INTEGER
);

-- Fixtures sintéticas. IDs são obtidos por chaves naturais, sem assumir sequência.
INSERT INTO meu_backup_db.users (email)
VALUES ('qa-admin@example.invalid')
ON CONFLICT (email) DO NOTHING;
INSERT INTO public.users (email)
VALUES ('qa-admin@example.invalid')
ON CONFLICT (email) DO NOTHING;

INSERT INTO places (id, slug, name, visible, email, description, street, number, status)
SELECT 1001, 'staging-house-alpha', 'Staging House Alpha', TRUE,
       'alpha@example.invalid', 'Estabelecimento fictício de homologação',
       'Rua de Teste', 100, 'active'
WHERE NOT EXISTS (SELECT 1 FROM places WHERE slug = 'staging-house-alpha');

INSERT INTO places (id, slug, name, visible, email, description, street, number, status)
SELECT 1002, 'staging-house-beta', 'Staging House Beta', TRUE,
       'beta@example.invalid', 'Estabelecimento fictício de homologação',
       'Rua de Teste', 200, 'active'
WHERE NOT EXISTS (SELECT 1 FROM places WHERE slug = 'staging-house-beta');

INSERT INTO bars (id, slug, name, logourl, address, amenities, custom_seals)
SELECT 2001, 'staging-house-alpha', 'Staging House Alpha', 'https://example.invalid/alpha.png',
       'Rua de Teste, 100', 'Dados sintéticos', '[]'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM bars WHERE slug = 'staging-house-alpha');

INSERT INTO bars (id, slug, name, logourl, address, amenities, custom_seals)
SELECT 2002, 'staging-menu-only', 'Staging Menu Only', 'https://example.invalid/menu.png',
       'Rua de Teste, 300', 'Dados sintéticos', '[]'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM bars WHERE slug = 'staging-menu-only');

INSERT INTO restaurant_reservations (establishment_id, client_name)
SELECT p.id, 'Convidado QA'
FROM places p
WHERE p.slug = 'staging-house-alpha'
  AND NOT EXISTS (
    SELECT 1 FROM restaurant_reservations r
    WHERE r.establishment_id = p.id AND r.client_name = 'Convidado QA'
  );

INSERT INTO menu_items (barid, name, price)
SELECT b.id, 'Item de Cardápio QA', 10
FROM bars b
WHERE b.slug = 'staging-house-alpha'
  AND NOT EXISTS (
    SELECT 1 FROM menu_items m
    WHERE m.barid = b.id AND m.name = 'Item de Cardápio QA'
  );

INSERT INTO eventos (id_place)
SELECT p.id
FROM places p
WHERE p.slug = 'staging-house-alpha'
  AND NOT EXISTS (SELECT 1 FROM eventos e WHERE e.id_place = p.id);

DO $seed_promoters$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM promoters) THEN
    INSERT INTO promoters DEFAULT VALUES;
  END IF;
END
$seed_promoters$;

COMMIT;

-- Alinha as sequences após reservar IDs sintéticos fora do intervalo legado.
SELECT setval(pg_get_serial_sequence('meu_backup_db.places', 'id'), GREATEST(1002, COALESCE((SELECT MAX(id) FROM meu_backup_db.places), 1)), true);
SELECT setval(pg_get_serial_sequence('meu_backup_db.bars', 'id'), GREATEST(2002, COALESCE((SELECT MAX(id) FROM meu_backup_db.bars), 1)), true);

-- Diagnóstico rápido após bootstrap:
-- SELECT current_database(), current_schema();
-- SELECT 'users' AS tabela, count(*) FROM meu_backup_db.users
-- UNION ALL SELECT 'public.users', count(*) FROM public.users
-- UNION ALL SELECT 'places', count(*) FROM meu_backup_db.places
-- UNION ALL SELECT 'bars', count(*) FROM meu_backup_db.bars
-- UNION ALL SELECT 'restaurant_reservations', count(*) FROM meu_backup_db.restaurant_reservations
-- UNION ALL SELECT 'menu_items', count(*) FROM meu_backup_db.menu_items
-- UNION ALL SELECT 'eventos', count(*) FROM meu_backup_db.eventos
-- UNION ALL SELECT 'promoters', count(*) FROM meu_backup_db.promoters;
