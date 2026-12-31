'use strict';

/**
 * Isolamento de organização sempre ativo (independente de SAAS_MODE).
 * Super Admin vê tudo; demais usuários só as casas da própria empresa.
 *
 * Place id ≠ bar id no cardápio (ex.: Sitio Ilha place 10 / bar 15).
 * Use resolveAccessibleBarIds / canAccessBarId nas rotas de cardápio.
 */

const { loadUserScope } = require('./tenantScope');

async function filterScopeByActiveOrganization(pool, user, scope) {
  if (!scope) {
    return { organizationIds: [], establishmentIds: [] };
  }
  if (scope.isAdmin === true || scope.isSuperAdmin === true) return scope;
  const active = Number(user && user.active_organization_id);
  if (!Number.isFinite(active) || active <= 0) return scope;
  const organizationIds = (scope.organizationIds || [])
    .map(Number)
    .filter((id) => Number.isFinite(id) && id > 0);
  if (organizationIds.length && !organizationIds.includes(active)) {
    return { ...scope, organizationIds: [], establishmentIds: [] };
  }
  try {
    const { rows } = await pool.query(
      `SELECT id, legacy_place_id, legacy_bar_id
         FROM meu_backup_db.establishments
        WHERE organization_id = $1`,
      [active],
    );
    const allowed = new Set();
    for (const row of rows) {
      for (const value of [row.id, row.legacy_place_id, row.legacy_bar_id]) {
        const id = Number(value);
        if (Number.isFinite(id) && id > 0) allowed.add(id);
      }
    }
    const establishmentIds = (scope.establishmentIds || [])
      .map(Number)
      .filter((id) => Number.isFinite(id) && id > 0 && allowed.has(id));
    const placeIds = rows.map((row) => Number(row.legacy_place_id)).filter((id) => id > 0);
    const barIds = rows.map((row) => Number(row.legacy_bar_id)).filter((id) => id > 0);
    const canonicalIds = rows.map((row) => Number(row.id)).filter((id) => id > 0);
    return {
      ...scope,
      organizationIds: organizationIds.includes(active) ? [active] : organizationIds,
      establishmentIds,
      placeIds: (scope.placeIds || placeIds).filter((id) => placeIds.includes(Number(id))),
      barIds: (scope.barIds || barIds).filter((id) => barIds.includes(Number(id))),
      canonicalIds: (scope.canonicalIds || canonicalIds).filter((id) => canonicalIds.includes(Number(id))),
    };
  } catch (_) {
    return { ...scope, organizationIds: [], establishmentIds: [] };
  }
}

async function resolveActorScope(pool, user) {
  if (!user || !user.id) {
    return { isSuperAdmin: false, organizationIds: [], establishmentIds: [] };
  }
  if (user.is_super_admin === true) {
    return { isSuperAdmin: true, organizationIds: [], establishmentIds: [] };
  }
  const scope = await loadUserScope(pool, user);
  const filtered = await filterScopeByActiveOrganization(pool, user, {
    isSuperAdmin: false,
    organizationIds: scope.organizationIds || [],
    establishmentIds: scope.establishmentIds || [],
  });
  return {
    isSuperAdmin: false,
    organizationIds: filtered.organizationIds || [],
    establishmentIds: filtered.establishmentIds || [],
  };
}

function canAccessOperationalEstablishment(actorScope, establishmentId) {
  if (!actorScope) return false;
  if (actorScope.isSuperAdmin) return true;
  const id = Number(establishmentId);
  if (!Number.isFinite(id) || id <= 0) return false;
  return (actorScope.establishmentIds || []).includes(id);
}

function uniquePositiveIds(values) {
  return [...new Set((values || []).map(Number).filter((n) => Number.isFinite(n) && n > 0))];
}

function resolvedBarIdForHouse(row) {
  const barId = Number(row && row.legacy_bar_id);
  if (Number.isFinite(barId) && barId > 0) return barId;
  try {
    const {
      resolveCardapioBarIdForEstablishmentRow,
      previewMergedRules,
    } = require('../services/establishmentRules');
    const placeId = Number(row && row.legacy_place_id);
    const rules = previewMergedRules(row.config || {}, row.name, placeId || barId);
    const resolved = Number(resolveCardapioBarIdForEstablishmentRow(row, rules));
    if (Number.isFinite(resolved) && resolved > 0) return resolved;
  } catch (_) {
    /* ignore */
  }
  return null;
}

/**
 * Casas da org do ator cujos aliases (canônico/place/bar) batem com o escopo.
 * Place 10 e bar 10 são namespaces diferentes.
 */
async function loadActorHouses(pool, actorScope) {
  if (!actorScope || actorScope.isSuperAdmin) return null;
  const seedIds = uniquePositiveIds(actorScope.establishmentIds);
  if (!seedIds.length) return [];
  const orgIds = uniquePositiveIds(actorScope.organizationIds);
  const params = [seedIds];
  let orgFilter = '';
  if (orgIds.length > 0) {
    params.push(orgIds);
    orgFilter = ' AND organization_id = ANY($2::int[])';
  }
  const { rows } = await pool.query(
    `SELECT id, organization_id, legacy_bar_id, legacy_place_id, name, config
       FROM meu_backup_db.establishments
      WHERE (id = ANY($1::int[])
          OR legacy_place_id = ANY($1::int[])
          OR legacy_bar_id = ANY($1::int[]))
        ${orgFilter}`,
    params,
  );
  return rows;
}

/**
 * IDs de `bars` acessíveis ao ator. Não inclui place id.
 * null = Super Admin (sem filtro).
 */
async function resolveAccessibleBarIds(pool, actorScope) {
  if (!actorScope || actorScope.isSuperAdmin) return null;
  try {
    const houses = await loadActorHouses(pool, actorScope);
    const ids = new Set();
    for (const row of houses || []) {
      const barId = resolvedBarIdForHouse(row);
      if (barId) ids.add(barId);
    }
    return [...ids];
  } catch (_) {
    return [];
  }
}

async function resolveAccessiblePlaceIds(pool, actorScope) {
  if (!actorScope || actorScope.isSuperAdmin) return null;
  try {
    const houses = await loadActorHouses(pool, actorScope);
    return uniquePositiveIds((houses || []).map((row) => row.legacy_place_id));
  } catch (_) {
    return [];
  }
}

async function canAccessBarId(pool, actorScope, barId) {
  if (!actorScope) return false;
  if (actorScope.isSuperAdmin) return true;
  const id = Number(barId);
  if (!Number.isFinite(id) || id <= 0) return false;
  const accessible = await resolveAccessibleBarIds(pool, actorScope);
  return Array.isArray(accessible) && accessible.includes(id);
}

async function canAccessPlaceId(pool, actorScope, placeId) {
  if (!actorScope) return false;
  if (actorScope.isSuperAdmin) return true;
  const id = Number(placeId);
  if (!Number.isFinite(id) || id <= 0) return false;
  const accessible = await resolveAccessiblePlaceIds(pool, actorScope);
  return Array.isArray(accessible) && accessible.includes(id);
}

/**
 * Middleware factory: exige auth + establishment_id no body/query/params acessível.
 * Se não houver establishment_id, apenas garante usuário autenticado.
 */
function requireScopedEstablishment(pool, { from = 'auto' } = {}) {
  return async (req, res, next) => {
    try {
      if (!req.user || !req.user.id) {
        return res.status(401).json({ success: false, error: 'Não autenticado' });
      }
      const actor = await resolveActorScope(pool, req.user);
      req.actorScope = actor;
      if (actor.isSuperAdmin) return next();

      let establishmentId;
      if (from === 'query') establishmentId = req.query.establishment_id;
      else if (from === 'body') establishmentId = req.body?.establishment_id;
      else if (from === 'params') establishmentId = req.params.establishment_id || req.params.id;
      else {
        establishmentId =
          req.query.establishment_id ??
          req.body?.establishment_id ??
          req.params.establishment_id;
      }

      if (establishmentId == null || establishmentId === '') {
        return next();
      }
      if (!(await canAccessBarId(pool, actor, establishmentId))) {
        return res.status(404).json({ success: false, error: 'Não encontrado' });
      }
      return next();
    } catch (err) {
      console.error('[orgIsolation]', err);
      return res.status(500).json({ success: false, error: 'Erro de autorização' });
    }
  };
}

function sqlEstablishmentInScope(actorScope, column, startIndex) {
  if (!actorScope || actorScope.isSuperAdmin) {
    return { sql: '', params: [], nextIndex: startIndex };
  }
  const ids = actorScope.establishmentIds || [];
  if (ids.length === 0) {
    return { sql: ' AND FALSE', params: [], nextIndex: startIndex };
  }
  return {
    sql: ` AND ${column} = ANY($${startIndex}::int[])`,
    params: [ids],
    nextIndex: startIndex + 1,
  };
}

function sqlBarIdsInScope(barIds, column, startIndex) {
  if (barIds == null) {
    return { sql: '', params: [], nextIndex: startIndex };
  }
  if (!Array.isArray(barIds) || barIds.length === 0) {
    return { sql: ' AND FALSE', params: [], nextIndex: startIndex };
  }
  return {
    sql: ` AND ${column} = ANY($${startIndex}::int[])`,
    params: [barIds],
    nextIndex: startIndex + 1,
  };
}

module.exports = {
  resolveActorScope,
  filterScopeByActiveOrganization,
  canAccessOperationalEstablishment,
  resolveAccessibleBarIds,
  resolveAccessiblePlaceIds,
  canAccessBarId,
  canAccessPlaceId,
  loadActorHouses,
  requireScopedEstablishment,
  sqlEstablishmentInScope,
  sqlBarIdsInScope,
};
