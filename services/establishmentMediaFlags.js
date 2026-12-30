'use strict';

const MAX_PG_INT = 2147483647;

function isEstablishmentMediaEnabled() {
  return process.env.ESTABLISHMENT_MEDIA_ENABLED === 'true';
}

/**
 * Allowlist de IDs canônicos de `establishments`.
 * Vazia, ausente ou inválida => conjunto vazio (ninguém habilitado).
 * Qualquer token inválido invalida a lista inteira (fail-closed).
 */
function parseEstablishmentMediaAllowlist(raw = process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return new Set();
  const ids = new Set();
  for (const part of text.split(',')) {
    const token = part.trim();
    if (!/^[1-9][0-9]*$/.test(token)) return new Set();
    const id = Number(token);
    if (!Number.isSafeInteger(id) || id <= 0 || id > MAX_PG_INT) return new Set();
    ids.add(id);
  }
  return ids;
}

function isEstablishmentMediaEnabledFor(establishmentId, env = process.env) {
  if (env.ESTABLISHMENT_MEDIA_ENABLED !== 'true') return false;
  const allowlist = parseEstablishmentMediaAllowlist(env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS);
  if (!allowlist.size) return false;
  const id = Number(establishmentId);
  return Number.isSafeInteger(id) && allowlist.has(id);
}

function parseMediaModule(value, fallback = 'cardapio') {
  const moduleKey = value == null || value === '' ? fallback : String(value);
  return ['cardapio', 'eventos'].includes(moduleKey) ? moduleKey : null;
}

function safeOriginalFilename(originalname) {
  const name = String(originalname == null ? '' : originalname).trim();
  return name ? name.slice(0, 255) : null;
}

module.exports = {
  isEstablishmentMediaEnabled,
  isEstablishmentMediaEnabledFor,
  parseEstablishmentMediaAllowlist,
  parseMediaModule,
  safeOriginalFilename,
};
