'use strict';

/**
 * Worker mensal de aniversário (Seu Justino).
 * Só agenda o "prepare"; envio em massa só se BIRTHDAY_MONTHLY_AUTO=true
 * (ainda assim o process do batch continua manual/admin nesta fase).
 */

const { isMonthlyAutoEnabled, runMonthlyBirthdayPrepare } = require('../services/campaigns/monthlyBirthdayAuto');

const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6h

function shouldRunToday(env = process.env) {
  const day = Number(env.BIRTHDAY_MONTHLY_DAY || 1);
  const spDay = Number(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      day: 'numeric',
    }).format(new Date())
  );
  return spDay === day;
}

function startBirthdayMonthlyWorker(pool, options = {}) {
  if (String(process.env.BIRTHDAY_MONTHLY_WORKER || '').trim().toLowerCase() === 'false') {
    console.log('[birthdayMonthlyWorker] desligado (BIRTHDAY_MONTHLY_WORKER=false)');
    return { stop() {} };
  }

  const intervalMs = Number(options.intervalMs) || Number(process.env.BIRTHDAY_MONTHLY_MS) || DEFAULT_INTERVAL_MS;
  let running = false;

  async function tick() {
    if (running) return;
    if (!shouldRunToday()) return;
    running = true;
    try {
      const result = await runMonthlyBirthdayPrepare(pool, {
        refreshFromAppsScript: true,
      });
      console.log(
        `[birthdayMonthlyWorker] prepare ok skipped=${Boolean(result.skipped)} auto=${isMonthlyAutoEnabled()} yearMonth=${result.prepared?.yearMonth || result.run?.year_month || 'n/a'}`
      );
    } catch (err) {
      console.error('[birthdayMonthlyWorker] falha:', err.message || err);
    } finally {
      running = false;
    }
  }

  const timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  setTimeout(tick, 15000).unref?.();

  console.log(
    `[birthdayMonthlyWorker] agendado a cada ${intervalMs}ms (auto_send=${isMonthlyAutoEnabled()})`
  );

  return {
    stop() {
      clearInterval(timer);
    },
  };
}

module.exports = {
  shouldRunToday,
  startBirthdayMonthlyWorker,
};
