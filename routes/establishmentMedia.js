'use strict';
const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const { randomUUID } = require('crypto');
const auth = require('../middleware/auth');
const tenantMiddleware = require('../tenancy/tenantMiddleware');
const { resolveEntitlements, hasModule } = require('../tenancy/entitlements');
const { applySelfServiceEnforcement } = require('../commercial/enforceOnRequest');
const { resolveMediaEstablishment, listMediaAssets } = require('../services/establishmentMediaCatalog');
const storage = require('../services/firebaseStorageAdminService');

module.exports = function establishmentMediaRouter(pool) {
  const router = express.Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 0 } });
  const route = '/establishments/:establishmentId/assets';
  router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (process.env.ESTABLISHMENT_MEDIA_ENABLED !== 'true') return res.sendStatus(404);
    next();
  });
  router.use(auth, tenantMiddleware());

  function authorize(write) {
    return async (req, res, next) => {
      try {
        const house = await resolveMediaEstablishment(pool, req, req.params.establishmentId);
        if (!house) return res.sendStatus(404);
        const moduleKey = req.query.module || 'cardapio';
        if (!['cardapio', 'eventos'].includes(moduleKey)) return res.sendStatus(400);
        if (req.user.is_super_admin !== true) {
          const ent = await applySelfServiceEnforcement(pool, await resolveEntitlements(pool, req.user));
          if (!hasModule(ent, moduleKey) || Number(ent.organizationId) !== Number(house.organization_id)) return res.sendStatus(403);
          const permission = moduleKey + (write ? ':update' : ':read');
          const result = await pool.query(
            `SELECT EXISTS (
                SELECT 1 FROM meu_backup_db.memberships m
                JOIN meu_backup_db.role_permissions rp ON rp.role_id = m.role_id
                JOIN meu_backup_db.permissions p ON p.id = rp.permission_id
                WHERE m.user_id = $1 AND m.organization_id = $2 AND m.is_active = TRUE
                  AND (m.establishment_id = $3 OR m.establishment_id IS NULL)
                  AND p.key = $4
              ) OR EXISTS (
                SELECT 1 FROM meu_backup_db.user_establishment_permissions u
                WHERE u.user_id = $1 AND u.is_active = TRUE AND u.establishment_id = $5
                  AND CASE WHEN $7 = 'eventos' THEN
                    CASE WHEN $6::boolean THEN (u.can_create_os IS TRUE OR u.can_edit_os IS TRUE)
                    ELSE (u.can_view_os IS TRUE OR u.can_create_os IS TRUE OR u.can_edit_os IS TRUE) END
                  ELSE CASE WHEN $6::boolean THEN
                    (u.can_create_cardapio IS TRUE OR u.can_edit_cardapio IS TRUE)
                    ELSE u.can_view_cardapio IS DISTINCT FROM FALSE END END
              ) AS allowed`,
            [req.user.id, house.organization_id, house.id, permission,
              house.legacy_place_id || house.legacy_bar_id || house.id, write, moduleKey]
          );
          if (result.rows[0]?.allowed !== true) return res.sendStatus(403);
          const modules = await pool.query(
            `SELECT m.key, em.is_enabled FROM meu_backup_db.establishment_modules em
              JOIN meu_backup_db.modules m ON m.id = em.module_id
              WHERE em.establishment_id = $1`, [house.id]);
          if (modules.rows.length && !modules.rows.some(m => m.key === moduleKey && m.is_enabled === true)) return res.sendStatus(403);
        }
        req.mediaHouse = house;
        next();
      } catch (err) {
        console.error('[media] authorization failed', err.message);
        res.sendStatus(503);
      }
    };
  }

  // Return only houses authorized by the same policy as the asset endpoints.
  router.get('/establishments', async (req, res) => {
    try {
      const result = await pool.query(
        'SELECT id, name FROM meu_backup_db.establishments WHERE ($1::boolean OR organization_id = $2) ORDER BY name, id',
        [req.user.is_super_admin === true, req.tenant?.primaryOrganizationId || null]
      );
      const houses = [];
      for (const row of result.rows) {
        let status = 200;
        const probe = { ...req, params: { establishmentId: String(row.id) } };
        const response = { sendStatus(code) { status = code; } };
        await authorize(false)(probe, response, () => { houses.push({ id: row.id, name: row.name }); });
        if (status === 503) return res.sendStatus(503);
      }
      return res.json({ establishments: houses });
    } catch (err) {
      console.error('[media] establishment list failed', err.message);
      return res.sendStatus(503);
    }
  });

  // Resolve only an explicit legacy bar mapping; never guess by numeric equality.
  router.get('/cardapio-bars/:barId/establishment', async (req, res) => {
    try {
      const barId = Number(req.params.barId);
      if (!Number.isSafeInteger(barId) || barId <= 0 || barId > 2147483647) return res.sendStatus(400);
      const result = await pool.query(
        'SELECT id FROM meu_backup_db.establishments WHERE legacy_bar_id = $1 LIMIT 2',
        [barId]
      );
      if (result.rows.length !== 1) return res.sendStatus(404);
      req.params.establishmentId = String(result.rows[0].id);
      return authorize(false)(req, res, () => res.json({ establishmentId: req.mediaHouse.id }));
    } catch (err) {
      console.error('[media] bar mapping failed', err.message);
      return res.sendStatus(503);
    }
  });

  router.get('/event-places/:placeId/establishment', async (req, res) => {
    try {
      const id = Number(req.params.placeId);
      if (!Number.isSafeInteger(id) || id <= 0 || id > 2147483647) return res.sendStatus(400);
      const result = await pool.query(
        'SELECT id FROM meu_backup_db.establishments WHERE legacy_place_id = $1 LIMIT 2', [id]);
      if (result.rows.length !== 1) return res.sendStatus(404);
      req.params.establishmentId = String(result.rows[0].id);
      return authorize(false)(req, res, () => res.json({ establishmentId: req.mediaHouse.id }));
    } catch (err) {
      console.error('[media] event place mapping failed', err.message);
      return res.sendStatus(503);
    }
  });

  const serialize = asset => ({ ...asset, url: '/public/images/' + encodeURIComponent(asset.storage_path) });

  router.get(route, authorize(false), async (req, res) => {
    try {
      const result = await listMediaAssets(pool, req.mediaHouse.id, req.query);
      res.json({ ...result, assets: result.assets.map(serialize) });
    } catch (err) {
      console.error('[media] list failed', err.message);
      res.sendStatus(503);
    }
  });

  router.post(route, authorize(true), (req, res, next) => {
    upload.single('image')(req, res, err => err ? res.status(400).json({ error: 'Arquivo inválido ou maior que 5 MB.' }) : next());
  }, async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Imagem obrigatória.' });
    let buffer;
    try {
      const image = sharp(req.file.buffer, { limitInputPixels: 25000000 });
      const metadata = await image.metadata();
      if (!['jpeg', 'png', 'webp'].includes(metadata.format)) return res.status(415).json({ error: 'Formato não suportado.' });
      buffer = await image.rotate().resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true }).webp({ quality: 85 }).toBuffer();
    } catch (_) {
      return res.status(400).json({ error: 'Imagem inválida.' });
    }
    const path = 'media/establishments/' + req.mediaHouse.id + '/' + randomUUID() + '.webp';
    try {
      await storage.uploadBuffer({ objectPath: path, buffer, contentType: 'image/webp' });
      const result = await pool.query(
        `INSERT INTO meu_backup_db.media_assets
          (establishment_id, uploaded_by_user_id, storage_path, original_filename, mime_type, file_size)
          VALUES ($1,$2,$3,$4,$5,$6)
          RETURNING id, establishment_id, storage_path, original_filename, mime_type, file_size, created_at`,
        [req.mediaHouse.id, req.user.id, path, req.file.originalname.slice(0,255), 'image/webp', buffer.length]
      );
      res.status(201).json({ asset: serialize(result.rows[0]) });
    } catch (err) {
      // Do not delete on ambiguous DB failure: the insert might have committed.
      // Reconcile orphan paths separately before any physical deletion.
      console.error('[media] upload failed', path, err.message);
      res.status(503).json({ error: 'Não foi possível confirmar o cadastro da imagem.' });
    }
  });
  return router;
};
