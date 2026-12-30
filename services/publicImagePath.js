'use strict';

/**
 * Valida objectPath público. Rejeita traversal sem allowlist agressiva,
 * para não quebrar prefixes já publicados (cardapio/, events/, media/, …).
 */

function decodeRepeated(value) {
  let current = String(value == null ? '' : value);
  for (let i = 0; i < 3; i += 1) {
    let next;
    try {
      next = decodeURIComponent(current);
    } catch (_) {
      return null;
    }
    if (next === current) return current;
    current = next;
  }
  return current;
}

function isSafePublicImagePath(raw) {
  const decoded = decodeRepeated(String(raw == null ? '' : raw).trim());
  if (decoded == null) return false;
  if (!decoded) return false;
  if (decoded.includes('\0') || /[\x00-\x1f]/.test(decoded)) return false;
  if (decoded.includes('\\')) return false;
  if (decoded.includes('://')) return false;
  if (decoded.startsWith('/') || decoded.startsWith('\\')) return false;
  const segments = decoded.split('/');
  if (segments.some((part) => !part || part === '.' || part === '..')) return false;
  if (decoded.includes('..')) return false;
  return true;
}

function normalizePublicImagePath(raw) {
  if (!isSafePublicImagePath(raw)) return null;
  return decodeRepeated(String(raw).trim());
}

module.exports = {
  isSafePublicImagePath,
  normalizePublicImagePath,
};
