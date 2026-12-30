'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const jwt = require('jsonwebtoken');

const TEST_URL = process.env.MEDIA_TEST_DATABASE_URL ||
  'postgresql://media_test:media_test_local_only@127.0.0.1:55432/media_gallery_test';
const SECRET = 'Media-Gallery-Test-Secret-32chars!';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function stubFirebaseStorage() {
  const firebasePath = require.resolve('../../services/firebaseStorageAdminService');
  require.cache[firebasePath] = {
    id: firebasePath,
    filename: firebasePath,
    loaded: true,
    exports: {
      uploadBuffer: async () => {},
      deleteByUrlOrPath: async () => {},
      getBucket: () => ({ name: 'media-gallery-test' }),
    },
  };
}

function multipart(fields, file) {
  const boundary = '----MediaGalleryTestBoundary';
  const chunks = [];
  for (const [key, value] of Object.entries(fields || {})) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`
    ));
  }
  if (file) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`
    ));
    chunks.push(file.buffer);
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    body: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

function request(server, { method = 'GET', path: urlPath, token, headers = {}, body } = {}) {
  const address = server.address();
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: address.port,
      path: urlPath,
      method,
      headers: {
        ...(token ? { authorization: 'Bearer ' + token } : {}),
        ...headers,
      },
    }, (res) => {
      let payload = '';
      res.on('data', (chunk) => { payload += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: payload }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function tokenFor(user) {
  return jwt.sign(user, SECRET, { expiresIn: '1h' });
}

async function prepareMediaSchema(pool) {
  await pool.query(fs.readFileSync(path.join(__dirname, '../fixtures/establishmentMediaSchema.sql'), 'utf8'));
  await pool.query(`
    ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS recovery_run_id TEXT;
    ALTER TABLE user_establishment_permissions ADD COLUMN IF NOT EXISTS can_access_gallery BOOLEAN DEFAULT TRUE;
    ALTER TABLE establishments ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active';
    ALTER TABLE establishments ADD COLUMN IF NOT EXISTS config JSONB DEFAULT '{}'::jsonb;
    ALTER TABLE cardapio_images ADD COLUMN IF NOT EXISTS organization_id INTEGER;
    ALTER TABLE cardapio_images ADD COLUMN IF NOT EXISTS bar_id INTEGER;
    ALTER TABLE places ADD COLUMN IF NOT EXISTS organization_id INTEGER;
    ALTER TABLE bars ADD COLUMN IF NOT EXISTS slug TEXT;
    ALTER TABLE bars ADD COLUMN IF NOT EXISTS description TEXT;
    ALTER TABLE bars ADD COLUMN IF NOT EXISTS coverimages TEXT;
    ALTER TABLE bars ADD COLUMN IF NOT EXISTS address TEXT;
    ALTER TABLE bars ADD COLUMN IF NOT EXISTS rating NUMERIC;
    ALTER TABLE bars ADD COLUMN IF NOT EXISTS reviewscount INTEGER;
    ALTER TABLE bars ADD COLUMN IF NOT EXISTS latitude NUMERIC;
    ALTER TABLE bars ADD COLUMN IF NOT EXISTS longitude NUMERIC;
    ALTER TABLE bars ADD COLUMN IF NOT EXISTS amenities TEXT;
    ALTER TABLE bars ADD COLUMN IF NOT EXISTS facebook TEXT;
    ALTER TABLE bars ADD COLUMN IF NOT EXISTS instagram TEXT;
    ALTER TABLE bars ADD COLUMN IF NOT EXISTS whatsapp TEXT;
    ALTER TABLE bars ADD COLUMN IF NOT EXISTS partner_logos TEXT;
    ALTER TABLE eventos ADD COLUMN IF NOT EXISTS casa_do_evento TEXT;
    ALTER TABLE eventos ADD COLUMN IF NOT EXISTS nome_do_evento TEXT;
    ALTER TABLE eventos ADD COLUMN IF NOT EXISTS data_do_evento DATE;
    ALTER TABLE eventos ADD COLUMN IF NOT EXISTS hora_do_evento TEXT;
    ALTER TABLE eventos ADD COLUMN IF NOT EXISTS local_do_evento TEXT;
    ALTER TABLE eventos ADD COLUMN IF NOT EXISTS criado_em TIMESTAMPTZ DEFAULT now();
    ALTER TABLE eventos ADD COLUMN IF NOT EXISTS categoria TEXT;
    ALTER TABLE eventos ADD COLUMN IF NOT EXISTS mesas INTEGER;
    ALTER TABLE eventos ADD COLUMN IF NOT EXISTS valor_da_mesa NUMERIC;
    ALTER TABLE eventos ADD COLUMN IF NOT EXISTS brinde TEXT;
    ALTER TABLE eventos ADD COLUMN IF NOT EXISTS numero_de_convidados INTEGER;
    ALTER TABLE eventos ADD COLUMN IF NOT EXISTS descricao TEXT;
    ALTER TABLE eventos ADD COLUMN IF NOT EXISTS valor_da_entrada NUMERIC;
    ALTER TABLE eventos ADD COLUMN IF NOT EXISTS observacao TEXT;
    ALTER TABLE eventos ADD COLUMN IF NOT EXISTS tipo_evento TEXT;
    ALTER TABLE eventos ADD COLUMN IF NOT EXISTS dia_da_semana INTEGER;
    ALTER TABLE convidados ADD COLUMN IF NOT EXISTS qr_code TEXT;
    ALTER TABLE convidados ADD COLUMN IF NOT EXISTS entrada_tipo TEXT;
    ALTER TABLE convidados ADD COLUMN IF NOT EXISTS entrada_valor NUMERIC;
    ALTER TABLE executive_events ADD COLUMN IF NOT EXISTS name TEXT;
    ALTER TABLE executive_events ADD COLUMN IF NOT EXISTS event_date DATE;
    ALTER TABLE executive_events ADD COLUMN IF NOT EXISTS slug TEXT;
    ALTER TABLE executive_events ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE;
    ALTER TABLE executive_events ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();
    ALTER TABLE executive_events ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();
    CREATE SEQUENCE IF NOT EXISTS places_id_seq START 1000;
    ALTER TABLE places ALTER COLUMN id SET DEFAULT nextval('places_id_seq');
    SELECT setval('places_id_seq', GREATEST(1000, COALESCE((SELECT MAX(id) FROM places), 1000)));
    ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS name TEXT;
    ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS visible BOOLEAN DEFAULT TRUE;
    ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS description TEXT;
    ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS price NUMERIC;
    ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS categoryid INTEGER;
    ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS "order" INTEGER;
    ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS subcategory TEXT;
    CREATE TABLE IF NOT EXISTS menu_categories (
      id SERIAL PRIMARY KEY,
      name TEXT,
      barid INTEGER
    );
    CREATE TABLE IF NOT EXISTS toppings (
      id SERIAL PRIMARY KEY,
      name TEXT,
      price NUMERIC
    );
    CREATE TABLE IF NOT EXISTS item_toppings (
      item_id INTEGER,
      topping_id INTEGER
    );
  `);
}

async function seedMediaTenants(pool) {
  await pool.query(`
    TRUNCATE media_recovery_run_assets, media_recovery_runs, media_orphan_uploads, convidados, reservas, media_assets, memberships, user_establishment_permissions, establishment_modules,
             organization_modules, cardapio_images, menu_items, menu_categories, eventos, executive_events,
             photos, commodities, places, bars, establishments, users, organizations,
             role_permissions, permissions, roles, modules
    RESTART IDENTITY CASCADE
  `);
  await pool.query(`
    INSERT INTO organizations (id, name) VALUES (1, 'Org A'), (2, 'Org B');
    INSERT INTO users (id, email, role, organization_id, is_super_admin) VALUES
      (1, 'super@example.test', 'admin', NULL, TRUE),
      (7, 'admin-a@example.test', 'gerente', 1, FALSE),
      (8, 'admin-b@example.test', 'gerente', 2, FALSE),
      (9, 'reader-sitio@example.test', 'staff', 1, FALSE),
      (10, 'editor-sitio@example.test', 'staff', 1, FALSE),
      (11, 'multi-a@example.test', 'staff', 1, FALSE),
      (12, 'dual-org@example.test', 'staff', NULL, FALSE);
    INSERT INTO establishments (id, organization_id, name, legacy_place_id, legacy_bar_id) VALUES
      (100, 1, 'Sitio Ilha', 10, 15),
      (101, 1, 'Casa A2', 11, 16),
      (202, 2, 'Casa B', 30, 20);
    INSERT INTO roles (id, key) VALUES (1, 'manager'), (2, 'reader');
    INSERT INTO permissions (id, key) VALUES
      (1, 'cardapio:read'), (2, 'cardapio:update'),
      (3, 'eventos:read'), (4, 'eventos:update');
    INSERT INTO role_permissions (role_id, permission_id) VALUES
      (1, 1), (1, 2), (1, 3), (1, 4),
      (2, 1), (2, 3);
    INSERT INTO memberships (user_id, organization_id, establishment_id, role_id, is_active) VALUES
      (7, 1, NULL, 1, TRUE),
      (8, 2, 202, 1, TRUE),
      (9, 1, 100, 2, TRUE),
      (10, 1, 100, 1, TRUE),
      (11, 1, 100, 1, TRUE),
      (11, 1, 101, 1, TRUE),
      (12, 1, 100, 1, TRUE),
      (12, 2, 202, 1, TRUE);
    INSERT INTO modules (id, key, is_active) VALUES (1, 'cardapio', TRUE), (2, 'eventos', TRUE);
    INSERT INTO organization_modules (organization_id, module_id, is_enabled) VALUES
      (1, 1, TRUE), (1, 2, TRUE), (2, 1, TRUE), (2, 2, TRUE);
    INSERT INTO user_establishment_permissions
      (user_id, establishment_id, is_active, can_view_cardapio, can_create_cardapio, can_edit_cardapio, can_view_os, can_edit_os)
    VALUES
      (9, 15, TRUE, TRUE, FALSE, FALSE, TRUE, FALSE),
      (10, 15, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE),
      (11, 15, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE),
      (11, 16, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE);
    INSERT INTO places (id, slug, name, logo, organization_id) VALUES
      (10, 'sitio-ilha', 'Sitio Ilha', 'places/sitio-logo.webp', 1),
      (11, 'casa-a2', 'Casa A2', 'places/a2-logo.webp', 1),
      (30, 'casa-b', 'Casa B', 'places/b-logo.webp', 2);
    INSERT INTO bars (id, name, logourl) VALUES
      (15, 'Sitio Ilha', 'cardapio/sitio.webp'),
      (16, 'Casa A2', 'cardapio/a2.webp'),
      (20, 'Casa B', 'cardapio/b.webp');
    INSERT INTO menu_categories (id, name, barid) VALUES
      (1, 'Cat Sitio', 15),
      (2, 'Cat A2', 16),
      (3, 'Cat B', 20);
    INSERT INTO menu_items (barid, imageurl, organization_id, name, visible, categoryid) VALUES
      (15, 'cardapio/sitio-item.webp', 1, 'Item Sitio', TRUE, 1),
      (15, 'cardapio/keep-me.webp', 1, 'Keep Me', TRUE, 1),
      (16, 'cardapio/a2-item.webp', 1, 'Item A2', TRUE, 2),
      (20, 'cardapio/b-item.webp', 2, 'Item B', TRUE, 3);
    INSERT INTO cardapio_images (filename, original_name, file_size, mime_type, url, organization_id, bar_id)
    VALUES
      ('cardapio/sitio.webp', 'sitio.webp', 10, 'image/webp', '/public/images/cardapio/sitio.webp', 1, 15),
      ('cardapio/a2.webp', 'a2.webp', 10, 'image/webp', '/public/images/cardapio/a2.webp', 1, 16),
      ('cardapio/b.webp', 'b.webp', 10, 'image/webp', '/public/images/cardapio/b.webp', 2, 20);
    INSERT INTO eventos (id_place, organization_id, imagem_do_evento) VALUES
      (10, 1, 'events/sitio.webp'),
      (30, 2, 'events/b.webp');
    INSERT INTO reservas (id, evento_id, user_id) VALUES
      (1, 1, 10),
      (2, 2, 8);
    INSERT INTO convidados (id, reserva_id, nome, documento) VALUES
      (1, 1, 'Convidado A', '111'),
      (2, 2, 'Convidado B', '222');
    INSERT INTO executive_events (establishment_id, logo_url) VALUES
      (15, 'cardapio/sitio.webp'),
      (20, 'cardapio/b.webp');
    INSERT INTO media_assets (establishment_id, storage_path, original_filename, mime_type, file_size)
      VALUES (100, 'media/establishments/100/a.webp', 'a.webp', 'image/webp', 10),
             (100, 'media/establishments/100/b.webp', 'b.webp', 'image/webp', 10),
             (101, 'media/establishments/101/d.webp', 'd.webp', 'image/webp', 10),
             (202, 'media/establishments/202/c.webp', 'c.webp', 'image/webp', 10);
  `);
}

module.exports = {
  TEST_URL,
  SECRET,
  PNG_1X1,
  stubFirebaseStorage,
  multipart,
  request,
  tokenFor,
  prepareMediaSchema,
  seedMediaTenants,
};
