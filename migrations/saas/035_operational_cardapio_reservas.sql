SET search_path TO meu_backup_db, public;

CREATE TABLE IF NOT EXISTS places (
  id SERIAL PRIMARY KEY,
  slug VARCHAR(160) UNIQUE,
  name VARCHAR(160) NOT NULL,
  email VARCHAR(160),
  description TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  visible BOOLEAN NOT NULL DEFAULT TRUE,
  organization_id INTEGER REFERENCES organizations(id),
  phone VARCHAR(40),
  street TEXT,
  number VARCHAR(20),
  logo TEXT
);

CREATE TABLE IF NOT EXISTS bars (
  id SERIAL PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  slug VARCHAR(160) UNIQUE,
  description TEXT,
  organization_id INTEGER REFERENCES organizations(id),
  logourl TEXT,
  coverimageurl TEXT,
  coverimages TEXT,
  address TEXT,
  visible BOOLEAN NOT NULL DEFAULT TRUE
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
  name VARCHAR(80) NOT NULL,
  description TEXT,
  price NUMERIC(10,2) NOT NULL,
  imageurl TEXT,
  categoryid INTEGER REFERENCES menu_categories(id),
  barid INTEGER NOT NULL REFERENCES bars(id),
  subcategory VARCHAR(80),
  "order" INTEGER NOT NULL DEFAULT 0,
  seals JSONB,
  organization_id INTEGER,
  visible BOOLEAN NOT NULL DEFAULT TRUE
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
