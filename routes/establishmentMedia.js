'use strict';
const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const { randomUUID } = require('crypto');
const auth = require('../middleware/auth');
const tenantMiddleware = require('../tenancy/tenantMiddleware');
const { limiter60PerMin } = require('../middleware/rateLimiters');
const { authorizeMediaHouse, listAuthorizedMediaEstablishments } = require('../services/establishmentMediaAccess');
const { listMediaAssets } = require('../services/establishmentMediaCatalog');
const { persistUploadedAsset } = require('../services/establishmentMediaCatalogWrite');
const { deleteMediaAssetIfUnused, positiveAssetId } = require('../services/establishmentMediaDelete');
const { isEstablishmentMediaEnabled, parseMediaModule, safeOriginalFilename } = require('../services/establishmentMediaFlags');
const storage = require('../services/firebaseStorageAdminService');

module.exports = function establishmentMediaRouter(pool) {
  const router = express.Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 0 } });
  const route = '/establishments/:establishmentId/assets';
  router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (!isEstablishmentMediaEnabled()) return res.sendStatus(404);
    next();
  });
  router.use(limiter60PerMin);
  router.use(auth, tenantMiddleware());

  function authorize(write) {
    return async (req, res, next) => {
      try {
        const result = await authorizeMediaHouse(pool, req, req.params.establishmentId, {
          write,
          moduleKey: req.query.module,
        });
        if (result.status !== 200) return res.sendStatus(result.status);
        req.mediaHouse = result.house;
        next();
      } catch (err) {
        console.error('[media] authorization failed', err.message);
        res.sendStatus(503);
      }
    };
  }

  router.get('/establishments', async (req, res) => {
    try {
      const moduleKey = parseMediaModule(req.query.module);
      if (!moduleKey) return res.sendStatus(400);
      const result = await listAuthorizedMediaEstablishments(pool, req, moduleKey);
      if (result.status !== 200) return res.sendStatus(result.status);
      return res.json({ establishments: result.establishments });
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
    const uploadRunId = 'upload-' + randomUUID();
    try {
      await storage.uploadBuffer({ objectPath: path, buffer, contentType: 'image/webp' });
    } catch (err) {
      console.error('[media] storage upload failed', path, err.message);
      return res.status(503).json({ error: 'Não foi possível confirmar o cadastro da imagem.' });
    }
    // Não apaga o objeto se o insert falhar ou se a confirmação da transação for incerta.
    const persisted = await persistUploadedAsset(pool, {
      establishmentId: req.mediaHouse.id,
      userId: req.user.id,
      organizationId: req.mediaHouse.organization_id,
      storagePath: path,
      originalFilename: safeOriginalFilename(req.file.originalname),
      mimeType: 'image/webp',
      fileSize: buffer.length,
      runId: uploadRunId,
    });
    if (persisted.status !== 201) {
      return res.status(persisted.status).json({ error: persisted.error });
    }
    return res.status(201).json({ asset: serialize(persisted.asset) });
  });

  router.delete(route + '/:assetId', async (req, res, next) => {
    req.query.module = 'cardapio';
    return authorize(true)(req, res, next);
  }, async (req, res) => {
    const assetId = positiveAssetId(req.params.assetId);
    if (!assetId) return res.status(400).json({ error: 'Imagem inválida.' });
    try {
      const result = await deleteMediaAssetIfUnused(pool, req.mediaHouse, assetId);
      if (result.status !== 200) {
        return res.status(result.status).json({ error: result.error, usage: result.usage || undefined });
      }
      return res.json({ success: true, asset: result.asset });
    } catch (err) {
      console.error('[media] delete failed', req.mediaHouse.id, assetId, err.message);
      return res.sendStatus(503);
    }
  });
  return router;
};
