'use strict';

const { normalizeWaId } = require('../whatsappInboxRepository');

const DEFAULT_TAGS = Object.freeze(['zig', 'aniversario']);
const JUSTINO_ESTABLISHMENT_ID = 1;

function parseBirthDate(raw) {
  if (raw == null || raw === '') return null;
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return raw.toISOString().slice(0, 10);
  }
  const text = String(raw).trim();
  if (!text) return null;

  let year;
  let month;
  let day;

  // yyyy-MM-dd ou yyyy-MM-ddTHH:mm...
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    year = Number(iso[1]);
    month = Number(iso[2]);
    day = Number(iso[3]);
  } else {
    // dd/MM/yyyy ou dd-MM-yyyy
    const br = text.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
    if (!br) return null;
    day = Number(br[1]);
    month = Number(br[2]);
    year = Number(br[3]);
  }

  const maxYear = new Date().getFullYear();
  if (year < 1920 || year > maxYear || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }

  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function birthMonthTag(birthDate) {
  if (!birthDate || birthDate.length < 7) return null;
  const month = birthDate.slice(5, 7);
  if (!/^(0[1-9]|1[0-2])$/.test(month)) return null;
  return `aniversario-${month}`;
}

function mapZigClienteRow(row, options = {}) {
  const establishmentId = Number(options.establishmentId) || JUSTINO_ESTABLISHMENT_ID;
  const waId = normalizeWaId(
    row?.telefone ?? row?.celular ?? row?.whatsapp ?? row?.phone ?? row?.phoneNumber ?? row?.wa_id ?? row?.waId
  );
  const birthDate = parseBirthDate(
    row?.data_nascimento ??
      row?.dataNascimento ??
      row?.birth_date ??
      row?.birthDate ??
      row?.birthday ??
      row?.nascimento ??
      row?.aniversario
  );
  const nome =
    String(
      row?.nome ?? row?.fullName ?? row?.customerName ?? row?.contact_name ?? row?.name ?? ''
    ).trim() || null;
  const email = String(row?.email ?? row?.client_email ?? row?.mail ?? '').trim() || null;
  const tags = Array.isArray(options.tags) && options.tags.length
    ? options.tags.map((t) => String(t).trim()).filter(Boolean)
    : [...DEFAULT_TAGS];
  const monthTag = birthMonthTag(birthDate);
  if (monthTag && !tags.includes(monthTag)) tags.push(monthTag);

  if (!waId) {
    return { ok: false, reason: 'telefone_invalido', raw: row };
  }

  return {
    ok: true,
    waId,
    contactName: nome,
    clientEmail: email,
    birthDate,
    lastEstablishmentId: establishmentId,
    tags,
  };
}

function mapZigClientesPayload(payload, options = {}) {
  const items = Array.isArray(payload?.items)
    ? payload.items
    : Array.isArray(payload?.rows)
      ? payload.rows
      : Array.isArray(payload)
        ? payload
        : [];

  const mapped = [];
  const skipped = [];
  for (const row of items) {
    const result = mapZigClienteRow(row, options);
    if (result.ok) mapped.push(result);
    else skipped.push(result);
  }
  return { mapped, skipped };
}

module.exports = {
  JUSTINO_ESTABLISHMENT_ID,
  DEFAULT_TAGS,
  parseBirthDate,
  birthMonthTag,
  mapZigClienteRow,
  mapZigClientesPayload,
};
