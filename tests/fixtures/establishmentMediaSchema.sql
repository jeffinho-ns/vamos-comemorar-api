CREATE SCHEMA IF NOT EXISTS meu_backup_db;
SET search_path TO meu_backup_db, public;

CREATE TABLE IF NOT EXISTS organizations (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT,
  role TEXT,
  organization_id INTEGER,
  is_super_admin BOOLEAN DEFAULT FALSE
);
CREATE TABLE IF NOT EXISTS establishments (
  id INTEGER PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  legacy_place_id INTEGER,
  legacy_bar_id INTEGER,
  status TEXT DEFAULT 'active'
);
CREATE TABLE IF NOT EXISTS roles (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS permissions (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS role_permissions (
  role_id INTEGER NOT NULL,
  permission_id INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memberships (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL,
  organization_id INTEGER NOT NULL,
  establishment_id INTEGER,
  role_id INTEGER NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS modules (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS organization_modules (
  organization_id INTEGER NOT NULL,
  module_id INTEGER NOT NULL,
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS establishment_modules (
  establishment_id INTEGER NOT NULL,
  module_id INTEGER NOT NULL,
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS user_establishment_permissions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL,
  establishment_id INTEGER NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  can_view_cardapio BOOLEAN DEFAULT TRUE,
  can_create_cardapio BOOLEAN DEFAULT FALSE,
  can_edit_cardapio BOOLEAN DEFAULT FALSE,
  can_access_gallery BOOLEAN DEFAULT TRUE,
  can_view_os BOOLEAN DEFAULT FALSE,
  can_create_os BOOLEAN DEFAULT FALSE,
  can_edit_os BOOLEAN DEFAULT FALSE
);
CREATE TABLE IF NOT EXISTS media_assets (
  id BIGSERIAL PRIMARY KEY,
  establishment_id INTEGER NOT NULL REFERENCES establishments(id) ON DELETE RESTRICT,
  uploaded_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  storage_path TEXT NOT NULL CHECK (length(trim(storage_path)) > 0),
  original_filename TEXT,
  mime_type TEXT,
  file_size BIGINT CHECK (file_size >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ,
  recovery_run_id TEXT,
  UNIQUE (establishment_id, storage_path)
);
CREATE TABLE IF NOT EXISTS media_recovery_runs (
  run_id TEXT PRIMARY KEY,
  database_name TEXT NOT NULL,
  bucket TEXT NOT NULL,
  environment TEXT NOT NULL,
  status TEXT NOT NULL,
  plan_hash TEXT,
  inserted_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  committed_at TIMESTAMPTZ,
  rolled_back_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS media_recovery_run_assets (
  run_id TEXT NOT NULL REFERENCES media_recovery_runs(run_id),
  media_asset_id BIGINT NOT NULL REFERENCES media_assets(id),
  establishment_id INTEGER NOT NULL REFERENCES establishments(id),
  storage_path TEXT NOT NULL,
  PRIMARY KEY (run_id, media_asset_id)
);
CREATE TABLE IF NOT EXISTS media_orphan_uploads (
  id BIGSERIAL PRIMARY KEY,
  run_id TEXT NOT NULL,
  establishment_id INTEGER NOT NULL REFERENCES establishments(id),
  organization_id INTEGER,
  storage_path TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  firebase_uploaded BOOLEAN NOT NULL DEFAULT TRUE,
  catalog_insert_confirmed BOOLEAN,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS bars (
  id INTEGER PRIMARY KEY,
  name TEXT,
  logourl TEXT,
  coverimageurl TEXT,
  popupimageurl TEXT
);
CREATE TABLE IF NOT EXISTS menu_items (
  id SERIAL PRIMARY KEY,
  barid INTEGER,
  imageurl TEXT,
  organization_id INTEGER,
  deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS cardapio_images (
  id SERIAL PRIMARY KEY,
  filename TEXT,
  original_name TEXT,
  file_size INTEGER,
  mime_type TEXT,
  url TEXT,
  type TEXT,
  entity_id INTEGER,
  entity_type TEXT,
  organization_id INTEGER,
  bar_id INTEGER,
  uploaded_at TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS eventos (
  id SERIAL PRIMARY KEY,
  casa_do_evento TEXT,
  nome_do_evento TEXT,
  data_do_evento DATE,
  hora_do_evento TEXT,
  local_do_evento TEXT,
  criado_em TIMESTAMPTZ DEFAULT now(),
  categoria TEXT,
  mesas INTEGER,
  valor_da_mesa NUMERIC,
  brinde TEXT,
  numero_de_convidados INTEGER,
  descricao TEXT,
  valor_da_entrada NUMERIC,
  observacao TEXT,
  tipo_evento TEXT,
  dia_da_semana INTEGER,
  id_place INTEGER,
  organization_id INTEGER,
  imagem_do_evento TEXT,
  imagem_do_combo TEXT
);
CREATE TABLE IF NOT EXISTS places (
  id INTEGER PRIMARY KEY,
  slug TEXT,
  name TEXT NOT NULL,
  email TEXT,
  description TEXT,
  logo TEXT,
  street TEXT,
  number TEXT,
  latitude NUMERIC,
  longitude NUMERIC,
  status TEXT DEFAULT 'active',
  visible BOOLEAN DEFAULT TRUE,
  organization_id INTEGER
);
CREATE TABLE IF NOT EXISTS photos (
  id SERIAL PRIMARY KEY,
  place_id INTEGER,
  photo TEXT,
  type TEXT,
  url TEXT
);
CREATE TABLE IF NOT EXISTS commodities (
  id SERIAL PRIMARY KEY,
  place_id INTEGER,
  icon TEXT,
  color TEXT,
  name TEXT,
  description TEXT
);
CREATE TABLE IF NOT EXISTS reservas (
  id SERIAL PRIMARY KEY,
  evento_id INTEGER,
  user_id INTEGER
);
CREATE TABLE IF NOT EXISTS convidados (
  id SERIAL PRIMARY KEY,
  reserva_id INTEGER,
  nome TEXT,
  documento TEXT,
  status TEXT,
  geo_checkin_status TEXT,
  data_checkin TIMESTAMPTZ,
  latitude_checkin NUMERIC,
  longitude_checkin NUMERIC
);
CREATE TABLE IF NOT EXISTS executive_events (
  id SERIAL PRIMARY KEY,
  establishment_id INTEGER,
  name TEXT,
  event_date DATE,
  logo_url TEXT,
  cover_image_url TEXT,
  slug TEXT,
  is_active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
