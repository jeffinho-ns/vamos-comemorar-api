'use strict';

/**
 * Esqueleto do disparo mensal automático (cenário 2).
 * Desligado por padrão: BIRTHDAY_MONTHLY_AUTO=true para ativar o processador.
 */

const { syncZigClientesToContacts } = require('../birthday/zigClientesSync');
const { prepareBirthdayCampaign, yearMonthFor } = require('../birthday/prepareBirthdayCampaign');
const { JUSTINO_ESTABLISHMENT_ID } = require('../birthday/birthdayContactMapper');

function isMonthlyAutoEnabled(env = process.env) {
  return String(env.BIRTHDAY_MONTHLY_AUTO || '').trim().toLowerCase() === 'true';
}

async function runMonthlyBirthdayPrepare(pool, options = {}) {
  const establishmentId = Number(options.establishmentId) || JUSTINO_ESTABLISHMENT_ID;
  const yearMonth = yearMonthFor(options.month, options.year);

  const existing = await pool.query(
    `SELECT * FROM birthday_campaign_runs
      WHERE establishment_id = $1 AND year_month = $2
      LIMIT 1`,
    [establishmentId, yearMonth]
  );
  if (existing.rows[0] && ['prepared', 'processing', 'completed'].includes(existing.rows[0].status)) {
    return {
      ok: true,
      skipped: true,
      reason: 'run_already_exists',
      run: existing.rows[0],
    };
  }

  const sync = await syncZigClientesToContacts(pool, {
    establishmentId,
    refreshFromAppsScript: options.refreshFromAppsScript !== false,
    env: options.env,
  });

  const prepared = await prepareBirthdayCampaign(pool, {
    establishmentId,
    month: options.month,
    year: options.year,
    userId: options.userId || null,
    imageUrl: options.imageUrl || null,
    metaTemplateName: options.metaTemplateName,
  });

  return {
    ok: true,
    skipped: false,
    autoSendEnabled: isMonthlyAutoEnabled(options.env || process.env),
    sync,
    prepared,
    note: isMonthlyAutoEnabled(options.env || process.env)
      ? 'AUTO ligado — chame o processador de batch em seguida.'
      : 'AUTO desligado — campanha/batch só preparados; dispare no admin.',
  };
}

module.exports = {
  isMonthlyAutoEnabled,
  runMonthlyBirthdayPrepare,
};
