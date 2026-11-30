'use strict';

const { JUSTINO_ESTABLISHMENT_ID } = require('./birthdayContactMapper');

function resolveBirthMonth(month) {
  const n = Number(month);
  if (Number.isFinite(n) && n >= 1 && n <= 12) return n;
  const sp = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    month: 'numeric',
  }).format(new Date());
  return Number(sp) || new Date().getMonth() + 1;
}

/**
 * Contatos com aniversário no mês, escopo por casa.
 * Por padrão só opt-in (regra Meta/LGPD para marketing).
 */
async function listBirthdayAudience(pool, options = {}) {
  const establishmentId = Number(options.establishmentId) || JUSTINO_ESTABLISHMENT_ID;
  const birthMonth = resolveBirthMonth(options.month);
  const requireOptIn = options.requireOptIn !== false;
  const tagsAny = Array.isArray(options.tagsAny)
    ? options.tagsAny.map((t) => String(t || '').trim()).filter(Boolean)
    : ['aniversario'];
  const limit = Math.min(Math.max(Number(options.limit) || 5000, 1), 10000);

  const filters = [
    'c.birth_date IS NOT NULL',
    'c.last_establishment_id = $1',
    `(
       c.birth_month = $2
       OR (c.birth_month IS NULL AND EXTRACT(MONTH FROM c.birth_date)::int = $2)
     )`,
  ];
  const params = [establishmentId, birthMonth];
  let idx = 3;

  if (requireOptIn) {
    filters.push('c.marketing_opt_in = TRUE');
  }

  if (tagsAny.length > 0) {
    filters.push(`c.tags && $${idx++}::text[]`);
    params.push(tagsAny);
  }

  params.push(limit);
  const sql = `
    SELECT c.*
      FROM whatsapp_contacts c
     WHERE ${filters.join(' AND ')}
     ORDER BY c.birth_day NULLS LAST, c.contact_name NULLS LAST, c.id ASC
     LIMIT $${idx}
  `;

  const result = await pool.query(sql, params);
  return {
    birthMonth,
    establishmentId,
    requireOptIn,
    count: result.rows.length,
    contacts: result.rows,
  };
}

async function countBirthdayAudience(pool, options = {}) {
  const preview = await listBirthdayAudience(pool, { ...options, limit: 10000 });
  return {
    birthMonth: preview.birthMonth,
    establishmentId: preview.establishmentId,
    requireOptIn: preview.requireOptIn,
    count: preview.count,
  };
}

module.exports = {
  resolveBirthMonth,
  listBirthdayAudience,
  countBirthdayAudience,
};
