'use strict';

const IMAGE = /\.(jpg|jpeg|png|webp|gif|avif)$/i;
const STORAGE_PREFIX = /^(cardapio\/|events\/|cardapio-agilizaiapp\/|media\/establishments\/|places\/|executive-events\/)/;
const VARIANT_SUFFIX = /(_thumb|_sm|_md|_lg|_\d+x\d+|-\d+x\d+)$/i;

function isSafeStoragePath(path) {
  if (typeof path !== 'string' || !path) return false;
  if (!STORAGE_PREFIX.test(path)) return false;
  if (/[?#\\\x00-\x1f]/.test(path)) return false;
  if (path.split('/').some((part) => !part || part === '.' || part === '..')) return false;
  return IMAGE.test(path);
}

function classifyExternal(url) {
  const host = String(url.hostname || '').toLowerCase();
  if (url.protocol === 'ftp:' || url.protocol === 'ftps:') return 'ftp';
  if (host.includes('cloudinary.com') || host.includes('res.cloudinary.com')) return 'cloudinary';
  return 'external';
}

/**
 * Classifica uma referência de imagem sem buscar URL externa.
 * Nunca associa só pelo nome do arquivo.
 */
function classifyMediaReference(value, bucket, proxyOrigin) {
  if (typeof value !== 'string') {
    return { path: null, kind: 'invalid', reason: 'not_a_string' };
  }
  let text = value.trim();
  if (!text || /^(null|undefined)$/i.test(text)) {
    return { path: null, kind: 'empty', reason: 'empty' };
  }
  try {
    if (/^https?:\/\//i.test(text) || /^ftps?:\/\//i.test(text)) {
      const url = new URL(text);
      const prefix = '/v0/b/' + bucket + '/o/';
      if (url.hostname === 'firebasestorage.googleapis.com' && url.pathname.startsWith(prefix)) {
        text = decodeURIComponent(url.pathname.slice(prefix.length));
      } else if (proxyOrigin && url.origin === proxyOrigin && url.pathname.startsWith('/public/images/')) {
        text = decodeURIComponent(url.pathname.slice('/public/images/'.length));
      } else {
        return { path: null, kind: 'external', reason: classifyExternal(url) };
      }
    } else if (text.startsWith('gs://')) {
      const expected = 'gs://' + bucket + '/';
      if (!text.startsWith(expected)) {
        return { path: null, kind: 'external', reason: 'foreign_bucket' };
      }
      text = text.slice(expected.length);
    } else if (!text.includes('/') && IMAGE.test(text)) {
      return { path: null, kind: 'ambiguous', reason: 'basename_only' };
    }
    if (!isSafeStoragePath(text)) {
      return { path: null, kind: 'unresolved', reason: 'external_or_unresolved_reference' };
    }
    return { path: text, kind: 'storage', reason: null };
  } catch (_) {
    return { path: null, kind: 'unresolved', reason: 'unparseable' };
  }
}

function normalizeMediaReference(value, bucket, proxyOrigin) {
  return classifyMediaReference(value, bucket, proxyOrigin).path;
}

function parseMediaArray(value) {
  if (value == null) return [];
  let parsed = value;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch (_) {
      return null;
    }
  }
  return Array.isArray(parsed) ? parsed : null;
}

function variantGroupKey(storagePath) {
  if (typeof storagePath !== 'string') return null;
  const slash = storagePath.lastIndexOf('/');
  const dir = slash >= 0 ? storagePath.slice(0, slash + 1) : '';
  const file = slash >= 0 ? storagePath.slice(slash + 1) : storagePath;
  const dot = file.lastIndexOf('.');
  if (dot <= 0) return storagePath;
  const stem = file.slice(0, dot).replace(VARIANT_SUFFIX, '');
  const ext = file.slice(dot).toLowerCase();
  return dir + stem + ext;
}

function findVariantGroups(paths) {
  const groups = new Map();
  for (const path of [...new Set(paths)]) {
    const key = variantGroupKey(path);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(path);
  }
  return [...groups.entries()]
    .filter(([, members]) => members.length > 1)
    .map(([canonical, members]) => ({ canonical, members: members.slice().sort() }));
}

module.exports = {
  IMAGE,
  classifyMediaReference,
  normalizeMediaReference,
  parseMediaArray,
  isSafeStoragePath,
  variantGroupKey,
  findVariantGroups,
};
