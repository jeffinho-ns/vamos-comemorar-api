'use strict';

const { isAffirmativeConfirmation } = require('./reservationDateHint');

const CORPORATE_RE =
  /\b(evento\s+(da\s+)?empresa|evento\s+corporativo|corporativ[oa]|pacote fechado|festa da empresa|happy hour (da )?empresa|workshop|congresso|formatura)\b/i;
// Vale para a palavra inteira ("confraternização", "confraternizações", "confraternizar").
// Antes o radical exigia fim de palavra logo depois e nunca casava.
const CONFRATERNIZATION_RE = /\bconfraterniz\w*/;
const CONFRATERNIZATION_LABEL = 'confraternizacao';
const EVENTO_ALONE_RE = /^(evento|um evento|e um evento|eh um evento|é um evento)(\s|$|[!.?,])/i;
const PACKAGE_RE = /\b(pacotes? fechados?|evento fechado|casa fechada|alugar a casa|locacao|loca[cç][aã]o)\b/i;
const PACKAGE_SHORT_RE = /^(fechado|pacote|o pacote|pacote fechado)(\s|$|[!.?,])/i;
const SIMPLE_MESA_RE =
  /\b(reserva simples|comandas?\s+individuais?|so (a )?mesa|só (a )?mesa|mesa normal|nao (e|é) pacote)\b/i;
const BOTH_OPTIONS_RE = /\b(os dois|as duas|ambos|quero (ver )?os dois|com valores)\b/i;
// Respostas curtas à pergunta "pacote fechado ou reserva de mesa com comandas individuais?".
const TABLE_CHOICE_RE = /\b(mesas?|comandas?|individual|individuais|segunda opcao)\b|^(a )?segunda$/;
const PACKAGE_CHOICE_RE = /\b(pacotes?|fechad[oa]|primeira opcao)\b|^(a |o )?primeir[oa]$/;

function normalizeLoose(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function mentionsConfraternization(text) {
  return CONFRATERNIZATION_RE.test(normalizeLoose(text));
}

function looksLikeCorporateEvent(text) {
  const raw = String(text || '').trim();
  if (!raw) return false;
  if (PACKAGE_RE.test(raw) || CORPORATE_RE.test(raw)) return true;
  const normalized = normalizeLoose(raw);
  if (CONFRATERNIZATION_RE.test(normalized)) return true;
  if (EVENTO_ALONE_RE.test(normalized)) return true;
  if (/\b(evento)\b/.test(normalized) && /\b(empresa|equipe|time|corporativ)/.test(normalized)) {
    return true;
  }
  return false;
}

/** Só vale logo depois da pergunta de formato; pergunta do cliente não é escolha. */
function parseModeChoice(text) {
  const raw = String(text || '').trim();
  if (!raw || raw.includes('?')) return '';
  const normalized = normalizeLoose(raw).replace(/[.!,;]+/g, ' ').replace(/\s+/g, ' ').trim();
  const table = TABLE_CHOICE_RE.test(normalized);
  const closedPackage = PACKAGE_CHOICE_RE.test(normalized);
  if (table === closedPackage) return '';
  return table ? 'mesa' : 'pacote_fechado';
}

function isCorporateEventState(workingState = {}) {
  const type = String(workingState.event_type || '').trim().toLowerCase();
  return type === 'corporativo' || type === 'confraternizacao' || workingState.is_corporate_event === true;
}

function recentUserText(messageHistory = [], userText = '') {
  const users = (messageHistory || [])
    .filter((msg) => msg?.role === 'user')
    .slice(-4)
    .map((msg) => String(msg.content || ''));
  return `${users.join(' ')} ${userText || ''}`.trim();
}

function parseCorporateEventPatch(userText, workingState = {}, messageHistory = []) {
  if (workingState.occasion_declined === true) return {};
  const text = String(userText || '').trim();
  const combined = recentUserText(messageHistory, text);
  const alreadyCorporate = isCorporateEventState(workingState);
  const askedOccasion = assistantAskedForOccasionCue(messageHistory);
  const patch = {};

  if (looksLikeCorporateEvent(text)) {
    patch.event_type = 'corporativo';
    patch.is_corporate_event = true;
    patch.is_birthday = false;
    // A Sol devolve a palavra do cliente: confraternização nem sempre é da empresa.
    if (mentionsConfraternization(text)) patch.event_label = CONFRATERNIZATION_LABEL;
  } else if (
    askedOccasion &&
    isAffirmativeConfirmation(text) &&
    looksLikeCorporateEvent(combined)
  ) {
    patch.event_type = 'corporativo';
    patch.is_corporate_event = true;
    patch.is_birthday = false;
  }

  if (PACKAGE_RE.test(text) || PACKAGE_SHORT_RE.test(text)) {
    patch.event_mode = 'pacote_fechado';
    patch.event_type = patch.event_type || 'corporativo';
    patch.is_corporate_event = true;
    patch.is_birthday = false;
  }

  if (SIMPLE_MESA_RE.test(text)) {
    patch.event_mode = 'mesa';
    if (alreadyCorporate || looksLikeCorporateEvent(combined)) {
      patch.event_type = 'corporativo';
      patch.is_corporate_event = true;
      patch.is_birthday = false;
    }
  }

  const askedMode = assistantAskedCorporateMode(messageHistory);
  const modeChoice = askedMode ? parseModeChoice(text) : '';
  if (askedMode && (SIMPLE_MESA_RE.test(text) || modeChoice === 'mesa')) {
    patch.event_mode = 'mesa';
  } else if (
    askedMode &&
    (PACKAGE_RE.test(text) ||
      PACKAGE_SHORT_RE.test(text) ||
      modeChoice === 'pacote_fechado' ||
      isAffirmativeConfirmation(text))
  ) {
    patch.event_mode = 'pacote_fechado';
  } else if (askedMode && BOTH_OPTIONS_RE.test(text)) {
    // Cliente quer ver os dois: começa pelo pacote fechado (equipe de eventos).
    patch.event_mode = 'pacote_fechado';
    patch.event_type = patch.event_type || 'corporativo';
    patch.is_corporate_event = true;
    patch.wants_both_event_options = true;
  }

  return patch;
}

function assistantAskedForOccasionCue(messageHistory = []) {
  const lastAssistant = [...(messageHistory || [])]
    .reverse()
    .find((msg) => msg?.role === 'assistant');
  const normalized = normalizeLoose(lastAssistant?.content || '');
  if (!normalized) return false;
  return (
    normalized.includes('data especial') ||
    normalized.includes('tipo aniversario') ||
    normalized.includes('e aniversario')
  );
}

function assistantAskedCorporateMode(messageHistory = []) {
  const lastAssistant = [...(messageHistory || [])]
    .reverse()
    .find((msg) => msg?.role === 'assistant');
  const normalized = normalizeLoose(lastAssistant?.content || '');
  if (!normalized) return false;
  return (
    normalized.includes('pacote fechado') &&
    (normalized.includes('reserva simples') || normalized.includes('comandas individuais'))
  );
}

function shouldAskCorporateMode(workingState = {}) {
  if (!isCorporateEventState(workingState)) return false;
  return !String(workingState.event_mode || '').trim();
}

function shouldCollectCorporatePackage(workingState = {}) {
  return isCorporateEventState(workingState) && workingState.event_mode === 'pacote_fechado';
}

function shouldCreateNormalReservationForEvent(workingState = {}) {
  if (!isCorporateEventState(workingState)) return true;
  return String(workingState.event_mode || '') === 'mesa';
}

function buildCorporateEventQuestion(workingState = {}) {
  if (shouldAskCorporateMode(workingState)) {
    const opening =
      workingState.event_label === CONFRATERNIZATION_LABEL
        ? 'Entendi, é uma confraternização.'
        : 'Entendi, é um evento da empresa.';
    return `${opening} Vocês preferem um pacote fechado de comidas e bebidas, ou uma reserva de mesa com comandas individuais?`;
  }
  if (shouldCollectCorporatePackage(workingState)) {
    const missing = [];
    if (!String(workingState.company_name || '').trim()) missing.push('o nome da empresa');
    if (!String(workingState.event_expectations || '').trim()) missing.push('o que vocês esperam do evento');
    if (!String(workingState.contact_preference || '').trim()) {
      missing.push('se prefere retorno por WhatsApp, e-mail ou ligação');
    }
    if (missing.length === 0) {
      return 'Perfeito. Já passei esses dados para a equipe de eventos — eles montam a proposta e te retornam por aqui.';
    }
    if (missing.length === 1) return `Pra equipe montar a proposta, me manda ${missing[0]}?`;
    return `Pra equipe montar a proposta, me manda ${missing[0]} e ${missing[1]}?`;
  }
  return '';
}

function assistantAskedCompanyName(messageHistory = []) {
  const normalized = normalizeLoose(lastAssistantCue(messageHistory));
  return normalized.includes('nome da empresa') || normalized.includes('manda o nome da empresa');
}

function assistantAskedExpectations(messageHistory = []) {
  const normalized = normalizeLoose(lastAssistantCue(messageHistory));
  return (
    normalized.includes('esperam do evento') ||
    normalized.includes('expectativas') ||
    normalized.includes('o que voces esperam')
  );
}

function lastAssistantCue(messageHistory = []) {
  const lastAssistant = [...(messageHistory || [])]
    .reverse()
    .find((msg) => msg?.role === 'assistant');
  return String(lastAssistant?.content || '');
}

/** "Pacote fechado" respondendo a pergunta de formato é a escolha, não a expectativa do evento. */
function isBareModeAnswer(text, messageHistory = []) {
  if (!assistantAskedCorporateMode(messageHistory)) return false;
  return String(text || '').trim().split(/\s+/).length <= 3 && parseModeChoice(text) !== '';
}

function parseCorporatePackageFields(userText, workingState = {}, messageHistory = []) {
  if (!shouldCollectCorporatePackage(workingState) && !PACKAGE_RE.test(userText || '')) {
    return {};
  }
  const text = String(userText || '').trim();
  if (!text || text.length < 2) return {};
  const patch = {};
  const pref = normalizeLoose(text);
  if (/\b(whats?|whatsapp|wpp|zap|ligacao|liga[cç]ao|e-?mail|email)\b/.test(pref) && !workingState.contact_preference) {
    if (/\blig/.test(pref)) patch.contact_preference = 'ligacao';
    else if (/e-?mail|email/.test(pref)) patch.contact_preference = 'email';
    else patch.contact_preference = 'whatsapp';
  }

  if (!workingState.company_name) {
    const companyLine = text.split('\n').find((line) =>
      /\b(empresa|club|ltda|s\.?a\.?)\b/i.test(line)
    );
    if (companyLine) {
      patch.company_name = companyLine.replace(/^.*empresa\s*:?\s*/i, '').trim();
    } else if (
      assistantAskedCompanyName(messageHistory) &&
      text.length <= 80 &&
      !looksLikeCorporateEvent(text) &&
      !PACKAGE_RE.test(text) &&
      !PACKAGE_SHORT_RE.test(text) &&
      !isAffirmativeConfirmation(text)
    ) {
      // Cliente mandou só o nome (ex.: "RECICLABR") depois da pergunta da empresa.
      patch.company_name = text.replace(/^empresa\s*:?\s*/i, '').trim();
    }
  }

  // "Empresa Acme Ltda" responde só o nome da empresa; não é o que esperam do evento.
  const onlyCompanyName = Boolean(patch.company_name) && text.split(/\s+/).length <= 5;
  if (
    !workingState.event_expectations &&
    !onlyCompanyName &&
    !EVENTO_ALONE_RE.test(normalizeLoose(text))
  ) {
    if (
      assistantAskedExpectations(messageHistory) &&
      text.length >= 3 &&
      !isAffirmativeConfirmation(text) &&
      !PACKAGE_SHORT_RE.test(text)
    ) {
      patch.event_expectations = text.slice(0, 400);
    } else if (
      text.length >= 12 &&
      !isAffirmativeConfirmation(text) &&
      !assistantAskedCompanyName(messageHistory) &&
      !isBareModeAnswer(text, messageHistory)
    ) {
      patch.event_expectations = text.slice(0, 400);
    }
  }
  return patch;
}

module.exports = {
  looksLikeCorporateEvent,
  isCorporateEventState,
  parseCorporateEventPatch,
  parseCorporatePackageFields,
  shouldAskCorporateMode,
  shouldCollectCorporatePackage,
  shouldCreateNormalReservationForEvent,
  buildCorporateEventQuestion,
  assistantAskedCorporateMode,
};
