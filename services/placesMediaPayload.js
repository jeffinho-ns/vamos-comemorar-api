'use strict';

const { normalizeSharedMediaFolder } = require('./establishmentMediaFolders');
const { normalizePublicImagePath } = require('./publicImagePath');

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function parseCommodities(raw) {
  if (raw == null || raw === '') return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw badRequest('commodities inválidas');
      return parsed;
    } catch (error) {
      if (error.status === 400) throw error;
      throw badRequest('commodities inválidas');
    }
  }
  throw badRequest('commodities inválidas');
}

function extractCandidatePath(raw) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value) return '';
  const publicMarker = '/public/images/';
  const publicIndex = value.indexOf(publicMarker);
  if (publicIndex >= 0) {
    try {
      return decodeURIComponent(value.slice(publicIndex + publicMarker.length).split('?')[0]);
    } catch (_) {
      return '';
    }
  }
  if (/firebasestorage\.googleapis\.com/i.test(value)) {
    const match = value.match(/\/o\/([^?]+)/);
    if (!match) return '';
    try {
      return decodeURIComponent(match[1]);
    } catch (_) {
      return '';
    }
  }
  return value;
}

function sanitizePlaceMediaRef(raw) {
  if (raw == null || raw === '') return null;
  const candidate = extractCandidatePath(raw);
  const normalized = normalizePublicImagePath(candidate);
  if (!normalized) return null;
  const folder = normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : normalized;
  if (!normalizeSharedMediaFolder(folder) && !normalizeSharedMediaFolder(normalized)) return null;
  return normalized;
}

function photosFromJson(raw) {
  if (raw == null || raw === '') return [];
  const list = Array.isArray(raw) ? raw : null;
  if (!list) throw badRequest('photos inválidas');
  return list.map((entry) => {
    const value = typeof entry === 'string' ? entry : (entry && (entry.url || entry.photo));
    const sanitized = sanitizePlaceMediaRef(value);
    if (!sanitized) throw badRequest('Referência de imagem inválida.');
    return { photo: sanitized, type: 'photos', url: sanitized };
  });
}

function resolvePlaceMedia(req) {
  const files = req.files || {};
  const body = req.body || {};
  let logo = files.logo && files.logo[0] ? files.logo[0].filename : null;
  if (!logo && body.logo) {
    logo = sanitizePlaceMediaRef(body.logo);
    if (!logo) throw badRequest('Referência de imagem inválida.');
  }

  let photos = [];
  if (files.photos && files.photos.length) {
    photos = files.photos.map((file) => ({
      photo: file.filename,
      type: 'photos',
      url: file.filename,
    }));
  } else if (body.photos != null && body.photos !== '') {
    photos = photosFromJson(body.photos);
  }

  return {
    logo,
    photos,
    commodities: parseCommodities(body.commodities),
  };
}

module.exports = {
  parseCommodities,
  sanitizePlaceMediaRef,
  resolvePlaceMedia,
};
