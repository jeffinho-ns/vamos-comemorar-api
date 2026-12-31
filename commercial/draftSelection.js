'use strict';

function refuse(status, code) {
  const error = new Error(code);
  error.status = status;
  throw error;
}

function isVersionedSelection(selection) {
  return Boolean(selection && !Array.isArray(selection) && Array.isArray(selection.establishments));
}

function normalizeLegacyKeys(input) {
  const keys = Array.isArray(input && input.keys) ? input.keys.map(String) : [];
  return keys;
}

function normalizeEstablishments(list) {
  if (!Array.isArray(list) || !list.length || list.length > 100) refuse(400, 'estabelecimentos_invalidos');
  const seen = new Set();
  return list.map((entry) => {
    if (!entry || typeof entry.reference !== 'string' || !entry.reference.trim()) {
      refuse(400, 'estabelecimentos_invalidos');
    }
    const reference = entry.reference.trim();
    if (seen.has(reference)) refuse(400, 'estabelecimentos_invalidos');
    seen.add(reference);
    const hasPackage = entry.packageKey != null && String(entry.packageKey).trim() !== '';
    const hasModules = Array.isArray(entry.modules);
    if (hasPackage && hasModules && entry.modules.length) refuse(400, 'selecao_ambigua');
    if (hasPackage) return { reference, packageKey: String(entry.packageKey).trim() };
    if (!hasModules || !entry.modules.length) refuse(400, 'modulos_invalidos');
    return { reference, modules: entry.modules.map(String) };
  });
}

function normalizeDraftSelection(body, { versioned }) {
  const payload = body || {};
  if (versioned) {
    if (payload.establishments) {
      return { establishments: normalizeEstablishments(payload.establishments) };
    }
    refuse(409, 'jornada_nova_exige_estabelecimentos');
  }
  if (payload.establishments) refuse(409, 'jornada_nova_desligada');
  return normalizeLegacyKeys(payload);
}

function readStoredSelection(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object' && Array.isArray(raw.establishments)) {
    return { establishments: raw.establishments };
  }
  return [];
}

module.exports = {
  isVersionedSelection,
  normalizeDraftSelection,
  readStoredSelection,
};
