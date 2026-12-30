'use strict';

function isEstablishmentMediaEnabled() {
  return process.env.ESTABLISHMENT_MEDIA_ENABLED === 'true';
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
  parseMediaModule,
  safeOriginalFilename,
};
