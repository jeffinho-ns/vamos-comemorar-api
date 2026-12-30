'use strict';

/**
 * Pastas permitidas no upload legado do acervo compartilhado.
 * Recusa users/, RH, evidências, flyers e anexos privados.
 */
const SHARED_PREFIXES = [
  'cardapio',
  'cardapio-agilizaiapp',
  'events',
  'places',
  'media/establishments',
  'executive-events',
];

const PRIVATE_PREFIXES = [
  'users/',
  'rh/',
  'rh-ideia/',
  'operational-details/',
  'flyers/',
  'whatsapp/',
  'migrations/',
  'smoke-test/',
];

function isPrivateMediaPath(raw) {
  const path = String(raw == null ? '' : raw).trim().replace(/^\/+/, '').toLowerCase();
  if (!path) return false;
  return PRIVATE_PREFIXES.some((prefix) => path === prefix.slice(0, -1) || path.startsWith(prefix));
}

function normalizeSharedMediaFolder(raw) {
  const folder = String(raw == null ? '' : raw)
    .trim()
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  if (!folder) return null;
  if (folder.includes('\\') || folder.includes('\0') || /[\x00-\x1f]/.test(folder)) return null;
  const parts = folder.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return null;
  const allowed = SHARED_PREFIXES.some((prefix) => folder === prefix || folder.startsWith(prefix + '/'));
  return allowed ? folder : null;
}

function establishmentIdFromMediaFolder(folder) {
  const match = String(folder || '').match(/^media\/establishments\/([1-9][0-9]*)(?:\/|$)/);
  return match ? Number(match[1]) : null;
}

module.exports = {
  SHARED_PREFIXES,
  PRIVATE_PREFIXES,
  normalizeSharedMediaFolder,
  establishmentIdFromMediaFolder,
  isPrivateMediaPath,
};
