'use strict';

const { runWithWhatsappLine } = require('./whatsappLineContext');
const { runWithWame } = require('../wame/wameContext');

async function loadHouseLine(pool, establishmentId) {
  const id = Number(establishmentId);
  if (!pool || !Number.isFinite(id) || id <= 0) return null;
  try {
    const { findActiveByEstablishmentId, toLineContext } = require('./whatsappPhoneLineService');
    return toLineContext(await findActiveByEstablishmentId(pool, id));
  } catch (error) {
    console.warn(
      `[houseOutbound] linha Meta indisponível establishment_id=${id}:`,
      error.message
    );
    return null;
  }
}

/**
 * Casa com linha Meta ativa envia pela Cloud API; sem linha, segue na Wame.
 * Sem wameCtx, a casa sem linha cai no provider global.
 */
async function runWithHouseOutbound(pool, establishmentId, wameCtx, fn) {
  const line = await loadHouseLine(pool, establishmentId);
  if (line?.phoneNumberId) return runWithWhatsappLine(line, fn);
  if (wameCtx) return runWithWame(wameCtx, fn);
  return fn();
}

module.exports = {
  loadHouseLine,
  runWithHouseOutbound,
};
