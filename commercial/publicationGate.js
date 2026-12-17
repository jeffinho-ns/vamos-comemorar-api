'use strict';

/**
 * Cliente gerenciado, ou schema sem a coluna nova, segue o link público atual.
 * Self-service só aparece quando a publicação daquele canal está ligada.
 * Falha de leitura não publica um self-service por engano: se o modo já foi
 * lido como self_service, a falha posterior nega. Se a coluna não existe, preserva.
 */

function isPublishedFlag(config, channel) {
  const publication = config && config.publication;
  if (!publication || typeof publication !== 'object') return false;
  return publication[channel] === true;
}

async function decidePublicAccess(pool, { establishmentId, slug, channel }) {
  const id = Number(establishmentId);
  const hasId = Number.isFinite(id) && id > 0;
  const cleanSlug = String(slug || '').trim();
  if (!hasId && !cleanSlug) return { applies: false, allow: true, reason: 'unidentified' };
  if (!pool || typeof pool.query !== 'function') return { applies: false, allow: true, reason: 'no_pool' };

  let rows;
  try {
    const result = await pool.query(
      `SELECT e.commercial_mode, e.config, o.status AS organization_status
         FROM meu_backup_db.establishments e
         LEFT JOIN meu_backup_db.organizations o ON o.id = e.organization_id
        WHERE ($1::int > 0 AND (e.id = $1 OR e.legacy_place_id = $1 OR e.legacy_bar_id = $1))
           OR ($2::text <> '' AND e.slug = $2)
        LIMIT 1`,
      [hasId ? id : 0, cleanSlug],
    );
    rows = result.rows;
  } catch (error) {
    const undefinedColumn = error && (error.code === '42703' || /commercial_mode/.test(String(error.message || '')));
    if (undefinedColumn) return { applies: false, allow: true, reason: 'schema_legacy' };
    return { applies: true, allow: false, reason: 'lookup_failed' };
  }

  if (!rows.length) return { applies: false, allow: true, reason: 'not_in_catalog' };
  const row = rows[0];
  if (row.commercial_mode !== 'self_service') {
    return { applies: false, allow: true, reason: 'managed' };
  }
  if (['suspended', 'canceled'].includes(row.organization_status)) {
    return { applies: true, allow: false, reason: 'organization_suspended' };
  }
  const config = row.config && typeof row.config === 'object' ? row.config : {};
  const published = isPublishedFlag(config, channel);
  return {
    applies: true,
    allow: published,
    reason: published ? 'published' : 'not_published',
  };
}

function publicationMiddleware(pool, channel) {
  return async function gate(req, res, next) {
    if (req.user) return next();
    if (!['GET', 'POST'].includes(req.method)) return next();
    try {
      const decision = await decidePublicAccess(pool, {
        establishmentId:
          req.query?.establishment_id ||
          req.query?.establishmentId ||
          req.query?.barId ||
          req.query?.bar_id ||
          req.body?.establishment_id ||
          req.body?.establishmentId ||
          req.body?.barId ||
          req.body?.bar_id ||
          req.params?.establishmentId ||
          req.params?.barId,
        slug: req.params?.slug || req.query?.slug,
        channel,
      });
      if (decision.allow === false) {
        return res.status(404).json({ success: false, error: 'not_published' });
      }
      return next();
    } catch (_) {
      return res.status(404).json({ success: false, error: 'not_published' });
    }
  };
}

module.exports = {
  decidePublicAccess,
  publicationMiddleware,
  isPublishedFlag,
};
