'use strict';

const express = require('express');
const jwt = require('jsonwebtoken');
const { getJwtSecret } = require('../security/jwtSecret');
const { assertCommercialTestPool } = require('../commercial/portalGuard');

function readOperationsToken(header) {
  const token = String(header || '').startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return null;
  try {
    const payload = jwt.verify(token, getJwtSecret());
    if (!payload || payload.token_use !== 'operations' || !payload.id) return null;
    return payload;
  } catch (_error) {
    return null;
  }
}

module.exports = function operationalSession(pool) {
  const router = express.Router();
  router.use(async (_req, res, next) => {
    try {
      await assertCommercialTestPool(pool);
      return next();
    } catch (_error) {
      return res.status(404).json({ error: 'not_found' });
    }
  });

  router.get('/me/entitlements', async (req, res, next) => {
    try {
      const user = readOperationsToken(req.headers.authorization);
      if (!user) return res.status(401).json({ error: 'sessao_invalida' });
      const grants = await pool.query(
        `SELECT module_key FROM meu_backup_db.commercial_grants
          WHERE organization_id = $1 AND is_enabled = TRUE`,
        [user.organization_id],
      );
      const modules = grants.rows.map((row) => row.module_key);
      const places = await pool.query(
        `SELECT legacy_place_id, legacy_bar_id, id
           FROM meu_backup_db.establishments
          WHERE organization_id = $1`,
        [user.organization_id],
      );
      const establishmentIds = places.rows.flatMap((row) => [row.legacy_place_id, row.legacy_bar_id, row.id])
        .map(Number)
        .filter((id) => Number.isInteger(id) && id > 0);
      res.json({
        success: true,
        data: {
          allowAll: false,
          modules,
          permissions: modules.flatMap((key) => [`${key}:read`, `${key}:update`]),
          organizationId: user.organization_id,
          establishmentIds: [...new Set(establishmentIds)],
          legacyScoped: false,
          isAccountAdmin: false,
          commercialMode: 'self_service',
          menuAccess: modules
            .map((key) => (key === 'cardapio' ? 'cardapio' : key === 'reservas' ? 'restaurant-reservations' : null))
            .filter(Boolean),
        },
      });
    } catch (error) { next(error); }
  });

  router.get('/users/me', async (req, res, next) => {
    try {
      const user = readOperationsToken(req.headers.authorization);
      if (!user) return res.status(401).json({ error: 'sessao_invalida' });
      const found = await pool.query(
        `SELECT id, name, email, role FROM public.users WHERE id = $1`,
        [user.id],
      );
      if (!found.rows[0]) return res.status(401).json({ error: 'sessao_invalida' });
      res.json(found.rows[0]);
    } catch (error) { next(error); }
  });

  router.get('/establishment-permissions/my-permissions', async (req, res) => {
    const user = readOperationsToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: 'sessao_invalida' });
    res.json({ success: true, data: [] });
  });

  return router;
};
