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
      const requested = Number(req.query.establishment_id);
      const houses = await pool.query(
        `SELECT e.id, e.legacy_place_id, e.legacy_bar_id, e.name,
                COALESCE(array_agg(g.module_key ORDER BY g.module_key) FILTER (WHERE g.is_enabled), '{}') AS modules
           FROM meu_backup_db.establishments e
           LEFT JOIN meu_backup_db.commercial_grants g
             ON g.establishment_id = e.id AND g.organization_id = e.organization_id
          WHERE e.organization_id = $1
          GROUP BY e.id
          ORDER BY e.id`,
        [user.organization_id],
      );
      const mapped = houses.rows.map((row) => ({
        establishmentId: row.id,
        name: row.name,
        modules: row.modules || [],
        establishmentIds: [row.legacy_place_id, row.legacy_bar_id, row.id].map(Number).filter((id) => id > 0),
      }));
      const selected = Number.isInteger(requested) && requested > 0
        ? mapped.find((house) => house.establishmentIds.includes(requested) || house.establishmentId === requested)
        : null;
      if (Number.isInteger(requested) && requested > 0 && !selected) {
        return res.status(404).json({ success: false, error: 'Estabelecimento não encontrado' });
      }
      const modules = selected
        ? selected.modules
        : [...new Set(mapped.flatMap((house) => house.modules))];
      const establishmentIds = (selected ? [selected] : mapped).flatMap((house) => house.establishmentIds);
      res.json({
        success: true,
        data: {
          allowAll: false,
          modules,
          permissions: modules.flatMap((key) => [`${key}:read`, `${key}:update`]),
          organizationId: user.organization_id,
          establishmentIds: [...new Set(establishmentIds)],
          establishments: mapped,
          selectedEstablishmentId: selected ? selected.establishmentId : null,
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
