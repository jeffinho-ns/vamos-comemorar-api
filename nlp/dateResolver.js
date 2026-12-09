const TIME_ZONE = 'America/Sao_Paulo';

/** Índice alinhado ao Intl (0=domingo … 6=sábado) em America/Sao_Paulo. */
const WEEKDAY_INDEX = {
  domingo: 0,
  dom: 0,
  segunda: 1,
  seg: 1,
  terca: 2,
  tercafeira: 2,
  quarta: 3,
  qua: 3,
  quinta: 4,
  qui: 4,
  sexta: 5,
  sex: 5,
  sabado: 6,
  sab: 6,
};

const MONTH_LABEL_PT = [
  'janeiro',
  'fevereiro',
  'março',
  'abril',
  'maio',
  'junho',
  'julho',
  'agosto',
  'setembro',
  'outubro',
  'novembro',
  'dezembro',
];

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function getZonedParts(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  });
  const parts = formatter.formatToParts(date);
  const result = { year: 0, month: 0, day: 0, weekday: 0 };
  for (const part of parts) {
    if (part.type === 'year') result.year = Number(part.value);
    if (part.type === 'month') result.month = Number(part.value);
    if (part.type === 'day') result.day = Number(part.value);
    if (part.type === 'weekday') {
      const short = String(part.value || '').slice(0, 3).toLowerCase();
      const map = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
      result.weekday = map[short] ?? 0;
    }
  }
  return result;
}

function toIsoDate(year, month, day) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function addDaysToParts(parts, days) {
  const utc = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days, 12, 0, 0));
  return getZonedParts(utc);
}

function compareIso(leftIso, rightIso) {
  if (leftIso === rightIso) return 0;
  return leftIso < rightIso ? -1 : 1;
}

function nextOccurrenceOfWeekday(parts, weekday, options = {}) {
  const includeToday = options.includeToday === true;
  const forceStrictlyFuture = options.forceStrictlyFuture === true;
  let delta = (weekday - parts.weekday + 7) % 7;
  if (delta === 0 && !includeToday) delta = 7;
  if (forceStrictlyFuture && delta === 0) delta = 7;
  const target = addDaysToParts(parts, delta);
  return toIsoDate(target.year, target.month, target.day);
}

function parseNumericDate(text, today = getZonedParts()) {
  const match = String(text || '').match(/\b(\d{1,2})[\/-](\d{1,2})(?:[\/-](\d{2,4}))?\b/);
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  let year = match[3] ? Number(match[3]) : null;
  if (!Number.isFinite(day) || !Number.isFinite(month) || day < 1 || day > 31 || month < 1 || month > 12) {
    return null;
  }
  if (!year) {
    year = today.year;
    const candidate = toIsoDate(year, month, day);
    if (compareIso(candidate, toIsoDate(today.year, today.month, today.day)) < 0) {
      year += 1;
    }
  } else if (year < 100) {
    year += 2000;
  }
  return { iso: toIsoDate(year, month, day), confidence: 'high', source: 'numeric_date' };
}

// Nome do dia por extenso. "é a segunda vez que vamos" e "a segunda opção" são
// ordinais, não datas — por isso a palavra seguinte é conferida.
const WEEKDAY_NAME = '(domingo|segunda|terca|quarta|quinta|sexta|sabado)';
const ORDINAL_NOUN = '(?:vez|vezes|opcao|opcoes|tentativa|rodada)';
const WEEKDAY_NAME_TOKEN = `${WEEKDAY_NAME}(?!\\s+${ORDINAL_NOUN}\\b)`;
const WEEKDAY_MODIFIER = '(?:essa|esta|nesta|proxima|proximo|prox\\.?|que vem|agora)?';
const WEEKDAY_NAME_PATTERNS = [
  new RegExp(`\\b(?:proximo|proxima|prox\\.?)\\s+${WEEKDAY_NAME_TOKEN}\\b`, 'i'),
  new RegExp(`\\b${WEEKDAY_MODIFIER}\\s+${WEEKDAY_NAME_TOKEN}\\b`, 'i'),
  new RegExp(`\\b(?:para|pra|na|no|em)\\s+${WEEKDAY_MODIFIER}\\s*${WEEKDAY_NAME_TOKEN}\\b`, 'i'),
  new RegExp(
    `\\b(?:na\\s+)?(?:proxima|proximo|prox\\.?|que vem|agora)?\\s*${WEEKDAY_NAME_TOKEN}\\b`,
    'i'
  ),
];

// Abreviação só vale quando é a mensagem inteira ("sab", "na sex", "prox qui").
// Dentro de uma frase ela é outra palavra: "vocês irão ter onde realocar?" marcou
// reserva para terça. "ter" nunca é abreviação — é sempre o verbo.
const WEEKDAY_ABBREVIATION_ONLY = new RegExp(
  '^(?:(?:pra|para|na|no|nessa|nesta|essa|esta|proxima|proximo|prox)\\s+)*' +
    '(dom|seg|qua|qui|sex|sab)' +
    '(?:\\s+(?:que vem|agora))?$',
  'i'
);

function matchWeekdayKey(normalized) {
  for (const pattern of WEEKDAY_NAME_PATTERNS) {
    const match = normalized.match(pattern);
    if (match) return match[match.length - 1];
  }
  const bare = normalized.replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const abbreviation = bare.match(WEEKDAY_ABBREVIATION_ONLY);
  return abbreviation ? abbreviation[1] : null;
}

function resolveDateFromText(text, options = {}) {
  const normalized = normalizeText(text);
  if (!normalized) {
    return { ok: false, confidence: 'none', reason: 'empty_text' };
  }

  const ref = String(options.referenceDateIso || '');
  const reference = /^\d{4}-\d{2}-\d{2}$/.test(ref) ? new Date(ref+'T12:00:00Z') : null;
  const today = reference && Number.isFinite(reference.getTime()) && reference.toISOString().slice(0,10) === ref ? getZonedParts(reference) : getZonedParts();
  const todayIso = toIsoDate(today.year, today.month, today.day);

  if (/\bhoje\b/.test(normalized) || /\bhj\b/.test(normalized)) {
    return { ok: true, iso: todayIso, confidence: 'high', source: 'hoje' };
  }

  if (/\bamanha\b/.test(normalized)) {
    const tomorrow = addDaysToParts(today, 1);
    return {
      ok: true,
      iso: toIsoDate(tomorrow.year, tomorrow.month, tomorrow.day),
      confidence: 'high',
      source: 'amanha',
    };
  }

  const numeric = parseNumericDate(normalized, today);
  if (numeric) {
    return { ok: true, ...numeric };
  }

  // A named month must never fall through to a relative weekday in another month.
  const months = ['janeiro','fevereiro','marco','abril','maio','junho','julho','agosto','setembro','outubro','novembro','dezembro'];
  const named = normalized.match(/\b(?:em|de|para|no mes de)\s+(janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)(?:\s+(?:de\s+)?(20\d{2}))?\b/);
  if (named) {
    const month = months.indexOf(named[1])+1;
    const year = named[2] ? Number(named[2]) : today.year + (month < today.month ? 1 : 0);
    const explicitDay = normalized.match(/\b(?:dia\s+)?(\d{1,2})\s+de\s+(?:janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\b/);
    if (explicitDay) {
      const day = Number(explicitDay[1]);
      const dt = new Date(Date.UTC(year,month-1,day));
      if (day > 0 && dt.getUTCMonth() === month-1) return {ok:true,iso:toIsoDate(year,month,day),confidence:'high',source:'named_month_date'};
    }
    return {ok:false,confidence:'low',reason:'month_requires_day',month,year,needsConfirmation:true};
  }

  const dayOnly = normalized.match(/\bdia\s+(\d{1,2})\b/);
  if (dayOnly) {
    const day = Number(dayOnly[1]);
    let month = today.month;
    let year = today.year;
    if (day < today.day) {
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
    }
    return {
      ok: true,
      iso: toIsoDate(year, month, day),
      confidence: 'medium',
      source: 'dia_n',
    };
  }

  const weekdayKey = matchWeekdayKey(normalized);

  if (weekdayKey) {
    const weekday = WEEKDAY_INDEX[weekdayKey];
    if (weekday === undefined) {
      return { ok: false, confidence: 'low', reason: 'weekday_unknown' };
    }
    const includeToday = /\bagora\b/.test(normalized) || /\bhoje\b/.test(normalized);
    const forceStrictlyFuture =
      /\b(proximo|proxima|prox\.?|que vem)\b/.test(normalized) && !includeToday;
    const iso = nextOccurrenceOfWeekday(today, weekday, {
      includeToday,
      forceStrictlyFuture,
    });
    const ambiguous = /\bque vem\b/.test(normalized) && compareIso(iso, todayIso) <= 7;
    return {
      ok: true,
      iso,
      confidence: ambiguous ? 'medium' : 'high',
      source: 'weekday_relative',
      ambiguous,
      needsConfirmation: true,
      weekdayIndex: weekday,
    };
  }

  return { ok: false, confidence: 'none', reason: 'unparsed' };
}

function formatReservationDateLabels(iso) {
  const match = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    return {
      iso: iso || null,
      shortDate: null,
      weekdayWithDate: null,
      confirmationPhrase: null,
    };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const noonSp = new Date(`${iso}T12:00:00-03:00`);
  const weekdayName = new Intl.DateTimeFormat('pt-BR', {
    timeZone: TIME_ZONE,
    weekday: 'long',
  }).format(noonSp);
  const dd = String(day).padStart(2, '0');
  const mm = String(month).padStart(2, '0');
  const monthName = MONTH_LABEL_PT[month - 1] || '';

  return {
    iso,
    shortDate: `${dd}/${mm}`,
    fullDate: `${dd}/${mm}/${year}`,
    weekdayWithDate: `${weekdayName}, dia ${dd}/${mm}`,
    confirmationPhrase: `${weekdayName}, dia ${dd}/${mm}/${year}`,
    weekdayName,
    monthName,
  };
}

function resolveDateFromConversation(userText, messageHistory = [], options = {}) {
  const direct = resolveDateFromText(userText, options);
  if (direct.ok || direct.reason === 'month_requires_day') return direct;

  const history = Array.isArray(messageHistory) ? messageHistory : [];
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const item = history[index];
    if (item?.role !== 'user') continue;
    const parsed = resolveDateFromText(item.content, options);
    if (parsed.ok) return parsed;
  }
  return { ok: false, confidence: 'none', reason: 'unparsed' };
}

function buildTodayCalendarLabels(referenceDateIso) {
  const iso =
    String(referenceDateIso || '').slice(0, 10) ||
    toIsoDate(getZonedParts().year, getZonedParts().month, getZonedParts().day);
  return formatReservationDateLabels(iso);
}

function isDateInPastComparedToReference(iso, referenceDateIso) {
  const ref = String(referenceDateIso || '').slice(0, 10);
  const target = String(iso || '').slice(0, 10);
  if (!ref || !target) return false;
  return compareIso(target, ref) < 0;
}

/**
 * Sanidade: bloqueia datas absurdas no futuro (mais de N meses adiante).
 * Default = 12 meses. Útil para detectar alucinação de ano do LLM (ex.: 2027
 * quando hoje é 2026).
 */
function isDateTooFarInFuture(iso, referenceDateIso, maxMonthsAhead = 12) {
  const ref = String(referenceDateIso || '').slice(0, 10);
  const target = String(iso || '').slice(0, 10);
  if (!ref || !target) return false;
  const [refY, refM, refD] = ref.split('-').map(Number);
  const [tgtY, tgtM, tgtD] = target.split('-').map(Number);
  if (!refY || !tgtY) return false;
  const refDate = new Date(Date.UTC(refY, (refM || 1) - 1, refD || 1));
  const limit = new Date(Date.UTC(refY, (refM || 1) - 1 + maxMonthsAhead, refD || 1));
  const tgtDate = new Date(Date.UTC(tgtY, (tgtM || 1) - 1, tgtD || 1));
  return tgtDate > limit;
}

module.exports = {
  TIME_ZONE,
  resolveDateFromText,
  resolveDateFromConversation,
  formatReservationDateLabels,
  buildTodayCalendarLabels,
  isDateInPastComparedToReference,
  isDateTooFarInFuture,
  getZonedParts,
  toIsoDate,
};
