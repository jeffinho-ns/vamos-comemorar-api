const OpenAI = require('openai');
const { AgentPromptBuilder } = require('./AgentPromptBuilder');
const { getAgentToolDefinitions, executeAgentToolCall, consultHighlineReservationAreas } = require('./agentTools');
const {
  mergeWorkingState,
  extractWorkingStatePatchFromToolResult,
} = require('./agentMemoryService');
const {
  isInformationalFaqTurn,
  looksLikeCustomerQuestion,
  looksLikeReservationPushOnly,
  looksLikeEventProgramQuestion,
  looksLikeEventTicketQuestion,
  looksLikeAreaAvailabilityQuestion,
  extractPartySizeFromText,
  detectFaqTopicsFromUserText,
  expandFaqTopicSeedAliases,
} = require('./faqTopicCanonical');
const {
  prefetchEstablishmentFaqs,
  loadRelevantFaqsForEstablishment,
  loadFaqsMatchingDateMention,
  detectRelevantFaqTopics,
  buildFaqKnowledgeBlock,
  selectDirectFaqEntries,
} = require('./faqPrefetchService');
const {
  executeFaqInstruction,
  composeFaqReferenceReply,
} = require('./faqInstructionReply');
const {
  analyzeFaqAnswer,
  customerFacingFaqText,
  detectConversationWeekday,
  fallbackInstructionReply,
  shouldExecuteAsInstruction,
} = require('./faqAnswerRole');
const { isHighlineEstablishment, suggestHighlineAreaForSlot } = require('./highlineReservationAreas');
const {
  applyOutputLimit,
  resolveAgentModels,
  getAgentToolRoundLimits,
} = require('./openAiConfig');
const {
  modelRequiresResponsesForTools,
  requestResponsesAssistantMessage,
  normalizeReasoningEffort,
} = require('./responsesToolClient');
const { looksLikeFreshReservationStart } = require('../conversationEngine/helpers');
const { loadActiveAssets } = require('../flyer/flyerService');
const {
  buildPromptBlock: buildFlyerPromptBlock,
  collectArtsFromToolTrace,
  looksLikeHousePhotoAsk,
} = require('../flyer/flyerAssetCatalog');
const { tryHousePhotoReply } = require('./housePhotoFastPath');
const {
  loadActiveSettings: loadActiveAssistantSettings,
  loadExternalLinksBlock,
} = require('./assistantSettingsService');
const { buildReservationDateHint, looksLikeReservationIntent, isAffirmativeConfirmation } = require('./reservationDateHint');
const {
  shouldSkipFaqFirst,
  hasOperationalReservationSlot,
  isReservationFunnelInProgress,
  buildReservationFunnelPromptBlock,
  buildNextFieldQuestion,
  parseReservationFieldsFromUserText,
  shouldAutoRunAvailabilityCheck,
  getReservationMissingFields,
  buildAvailabilityCheckedPatch,
  tryAdvanceFunnelFromUserMessage,
  inferAvailabilityCheckedFromHistory,
  looksLikeAdEntryGreeting,
  detectOpeningGreeting,
  detectClientCorrectingPreviousReply,
  isFirstUserMessageInConversation,
  extractFirstName,
  looksLikeIdentityPayload,
  looksLikeClosingThanks,
  reservationAlreadyCreated,
  lastAssistantClosedReservation,
  prefixReplyWithContactName,
  shouldAskOccasion,
} = require('./reservationFunnel');
const {
  isCorporateEventState,
  looksLikeCorporateEvent,
  shouldAskCorporateMode,
  shouldCollectCorporatePackage,
  shouldCreateNormalReservationForEvent,
  buildCorporateEventQuestion,
} = require('./corporateEventFunnel');
const {
  breakRepeatedFunnelQuestion, areaAnswerAfterQuestion, fold,
} = require('./funnelAntiLoop');
const { evaluateWorkingStateSlot } = require('./reservationSlotGuard');
const { humanizeCreateError } = require('./reservationCreateError');
const { buildGuestListSecondMessage } = require('../whatsappReservationService');
const { resolveDateFromConversation } = require('../../nlp/dateResolver');
const {
  looksLikeDayProgramQuestion,
  weekdayFaqTopicForIso,
  formatEventProgramReply,
  formatEventProgramPromptBlock,
  isWeeklyOnlyProgram,
  resolveDayProgram,
} = require('./establishmentEventProgram');
const {
  appendSalesPull,
  buildSalesPullQuestion,
  keepFunnelState,
  shouldSkipSalesPull,
} = require('./salesFunnelPull');
const { buildAvailabilityAskReply } = require('./availabilityAskReply');
const { recordOpenAiUsageSafe, recordZeroTokenPath, runWithOpenAiUsageContext } = require('./aiUsageRepository');
const { tripOpenAiCircuit } = require('./openaiCircuitBreaker');
const {
  tryDeterministicReservationClose,
  reservationFunnelIsComplete: isFunnelCompleteForDeterministic,
} = require('./deterministicReservationClose');
const { sanitizeListOrGridReply } = require('./replyListSanitize');
const { sanitizeToOneQuestion } = require('./oneQuestionSanitize');
const { shouldUseTimeoutFallback } = require('./solTimeoutFallback');
const {
  buildSaturdaySeatingConfirmationNotice,
  applySaturdaySeatingHeadsUp,
} = require('./saturdaySeatingNotice');

function looksLikeBookingDataTurn(text) {
  const raw = String(text || '');
  if (!raw.trim()) return false;
  const party = extractPartySizeFromText(raw);
  const hasParty = Number.isFinite(party) && party > 0;
  const hasTime = /\b\d{1,2}\s*(?:h|:|hrs?|horas?)\b/i.test(raw) || /\b\d{1,2}:\d{2}\b/.test(raw);
  const hasDate =
    /\b\d{1,2}[\/\-]\d{1,2}(?:[\/\-]\d{2,4})?\b/.test(raw) ||
    /\bdia\s+\d{1,2}\b/i.test(raw) ||
    /\b(hoje|amanh[aã]|segunda|ter[cç]a|quarta|quinta|sexta|s[aá]bado|domingo)\b/i.test(raw);
  return hasParty && (hasTime || hasDate);
}

const FUNNEL_ADVANCE_KEYS = [
  'reservation_time',
  'quantidade_convidados',
  'area_label',
  'area_preferida',
  'client_name',
  'client_email',
  'data_nascimento',
  'event_type',
  'occasion_declined',
];

async function maybeReplyFromFunnelData({
  pool,
  workingState,
  previousWorkingState = {},
  context,
  runtimeContext,
  userText,
  messageHistory,
  textFieldPatch,
  informationalOnly,
}) {
  if (looksLikeHousePhotoAsk(userText) || looksLikeCustomerQuestion(userText)) return null;
  // O receptor do WhatsApp já incorpora a mensagem ao estado. A mesma área
  // nas duas leituras não significa que o cliente deixou de responder.
  const choice = areaAnswerAfterQuestion(userText, workingState.establishment_id, messageHistory)?.area_label;
  const answeredArea = Boolean(choice && choice === workingState.area_label);
  // "Mesas Redondas" também aciona a FAQ de mesas. Só a escolha nominal tem
  // precedência sobre a FAQ; "valor das mesas redondas" continua sendo dúvida.
  const name = fold(userText).replace(/^(?:(?:prefiro|quero|pode ser) )?(?:(?:a|as|o|os|no|na) )?/, '');
  const namedChoice = answeredArea && name && ` ${fold(choice)} `.includes(` ${name} `);
  if ((informationalOnly || shouldPrioritizeFaqForCurrentTurn(userText)) && !namedChoice) return null;
  if (
    isCorporateEventState(workingState) &&
    (shouldAskCorporateMode(workingState) || shouldCollectCorporatePackage(workingState))
  ) {
    return null;
  }
  const advanced = FUNNEL_ADVANCE_KEYS.some((key) => {
    const nextVal = textFieldPatch?.[key];
    if (nextVal == null || nextVal === '') return false;
    return String(nextVal) !== String(previousWorkingState?.[key] ?? '');
  });
  if (!advanced && !answeredArea) return null;
  if (!isReservationFunnelInProgress(workingState, messageHistory)) return null;
  if (reservationFunnelIsComplete(workingState) && !shouldAskOccasion(workingState)) return null;

  let state = workingState;
  let toolTrace = [];
  const beforeCheck = String(state.availability_checked_for || '');
  const awaitingDate = answeredArea && state.pending_reservation_date_iso && !state.reservation_date;
  if (pool && !awaitingDate) {
    const ensured = await ensureAvailabilityChecked({
      pool,
      workingState: state,
      context,
      runtimeContext,
      toolTrace,
      assistantMessage: { content: '' },
      userText,
      messageHistory,
    }).catch(() => null);
    if (ensured) {
      state = ensured.workingState;
      toolTrace = ensured.toolTrace;
    }
  }
  if (reservationFunnelIsComplete(state)) {
    return { workingState: state, toolTrace, replyText: null };
  }

  const checkedNow =
    toolTrace.length > 0 && String(state.availability_checked_for || '') !== beforeCheck;
  const lastResult = toolTrace[toolTrace.length - 1]?.result;
  if (checkedNow && (lastResult?.capacidade?.pode_reservar === false ||
    lastResult?.is_open === false || lastResult?.party_size_allowed === false)) {
    return {
      replyText:
        synthesizeAvailabilityFromToolResult(lastResult) ||
        'Esse horário está cheio. Quer tentar outro?',
      workingState: state,
      toolTrace,
      preReservationResult: null,
      guestListLink: null,
    };
  }

  const time = String(state.reservation_time || '').slice(0, 5);
  const party = Number(state.quantidade_convidados);
  const lead = answeredArea
    ? (choice === 'qualquer' ? 'Anotei que você não tem preferência de área.' : `Anotei sua preferência: ${choice}.`)
    : checkedNow && time && lastResult?.capacidade?.pode_reservar === true
      ? `Perfeito, temos disponibilidade às ${time}${
          Number.isFinite(party) && party > 0 ? ` para ${party} pessoas` : ''
        }.`
      : '';
  const question = buildSalesPullQuestion(state) || buildNextFieldQuestion(state);
  if (!lead && !question) return { workingState: state, toolTrace, replyText: null };
  const combined = [lead, question].filter(Boolean).join(' ');
  const anti = breakRepeatedFunnelQuestion({
    nextQuestion: combined,
    messageHistory,
    workingState: state,
    buildNextQuestion: buildNextFieldQuestion,
  });
  return {
    replyText: anti.replyText || combined,
    workingState: anti.workingState || state,
    toolTrace,
    preReservationResult: null,
    guestListLink: null,
    handoffToEvents: Boolean(anti.handoff),
  };
}

function looksLikeInternalOperatingLeak(text) {
  const t = String(text || '');
  if (!t) return false;
  return (
    /REGRAS DO PAINEL DE RESERVAS/i.test(t) ||
    /override_capacidade\s*=/i.test(t) ||
    /Hor[aá]rio semanal cadastrado/i.test(t) ||
    /Antes de prometer hor[aá]rio ou criar pr[eé]-reserva/i.test(t) ||
    (/Estabelecimento:\s*.+\(id\s*\d+\)/i.test(t) && /Janelas liberadas|Fechado: fechado/i.test(t))
  );
}

let openaiClient = null;
const promptBuilder = new AgentPromptBuilder();

function getOpenAI() {
  if (!openaiClient) {
    const key = process.env.OPENAI_API_KEY;
    if (!key) {
      throw new Error('OPENAI_API_KEY não definida no ambiente.');
    }
    openaiClient = new OpenAI({ apiKey: key });
  }
  return openaiClient;
}

function getReferenceDateIso() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

/**
 * Monta mensagens para a OpenAI com prefixo cacheável primeiro.
 * Ordem fixa (não inverter nem mesclar): system estático → system dinâmico → histórico.
 * A API cacheia o maior prefixo idêntico; o estático deve ser byte-a-byte igual entre turnos
 * da mesma casa enquanto assistantSettings não mudarem.
 */
function buildOpenAiMessages(messageHistory, staticSystemPrompt, dynamicSystemPrompt = '') {
  const staticContent = String(staticSystemPrompt || '').trim();
  if (!staticContent) {
    throw new Error('staticSystemPrompt é obrigatório para montar mensagens do agente.');
  }
  const messages = [{ role: 'system', content: staticContent }];
  const dynamic = String(dynamicSystemPrompt || '').trim();
  if (dynamic) {
    messages.push({ role: 'system', content: dynamic });
  }
  for (const item of messageHistory || []) {
    const content = String(item?.content || '').trim();
    if (!content) continue;
    messages.push({
      role: item.role === 'assistant' ? 'assistant' : 'user',
      content,
    });
  }
  if (messages.length === 1) {
    throw new Error('Histórico sem mensagens do usuário para o agente.');
  }
  return messages;
}

function toolCallFingerprint(toolCall) {
  const name = String(toolCall?.function?.name || '').trim();
  const args = String(toolCall?.function?.arguments || '{}').trim();
  return `${name}:${args}`;
}

function toolTraceHasFingerprint(toolTrace = [], fingerprint) {
  return (toolTrace || []).some((entry) => {
    if (!entry?.name) return false;
    const args = entry?.args != null ? JSON.stringify(entry.args) : '';
    return `${entry.name}:${args}` === fingerprint;
  });
}

function sanitizeToolResultForModel(toolResult = {}) {
  if (!toolResult || typeof toolResult !== 'object') return toolResult;
  const copy = { ...toolResult };
  delete copy.painel_resumo;
  delete copy.artes_para_enviar;
  return copy;
}

function formatReservationDateLabel(isoDate) {
  const iso = String(isoDate || '').slice(0, 10);
  const [year, month, day] = iso.split('-');
  if (year && month && day) return `${day}/${month}/${year}`;
  return 'esse dia';
}

function extractWindowLabels(windows = []) {
  return windows
    .map((window) => {
      if (typeof window === 'string') return window.trim();
      return String(window?.label || window?.start_time || window?.start || '').trim();
    })
    .filter(Boolean)
    .slice(0, 6);
}

function synthesizeAvailabilityFromToolResult(result = {}) {
  if (!result || result.ok === false) return null;

  const dateLabel = formatReservationDateLabel(result.reservation_date);
  const horarioConsultado = String(result.horario_consultado || '').trim().slice(0, 5);

  if (result.is_open === false) {
    return result.note
      ? String(result.note).trim()
      : `Pra ${dateLabel} a casa não abre — quer que eu veja outra data pra você?`;
  }

  if (result.party_size_allowed === false && result.party_size_message) {
    return String(result.party_size_message).trim();
  }

  if (result.capacidade?.pode_reservar === false) {
    const motivos = [];
    if (result.capacidade.lista_espera_no_horario) {
      motivos.push('já tem gente na lista de espera nesse horário');
    }
    if (Number(result.capacidade.vagas_disponiveis) === 0) {
      motivos.push('a casa está quase no limite');
    }
    const extra = motivos.length ? ` (${motivos.join('; ')})` : '';
    const horarioBit = horarioConsultado ? ` às ${horarioConsultado}` : '';
    return `Pra ${dateLabel}${horarioBit} está bem cheio${extra}. Quer testar outro horário ou prefere que eu te coloque na lista de espera?`;
  }

  if (horarioConsultado && result.capacidade?.pode_reservar === true) {
    const pessoas = Number(result.quantidade_pessoas);
    const pessoasBit =
      Number.isFinite(pessoas) && pessoas > 0 ? ` para ${pessoas} pessoas` : '';
    return `Perfeito, ${dateLabel} às ${horarioConsultado} tem vaga sim${pessoasBit}.`;
  }

  const labels = horarioConsultado
    ? []
    : extractWindowLabels(result.windows).filter(
        (label) => !/^\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}$/.test(String(label).trim())
      );
  if (labels.length > 0) {
    return `Boa, ${dateLabel} a casa abre! Temos esses horários disponíveis: ${labels.join(', ')}. Qual fica melhor pra você?`;
  }

  if (result.is_open !== false && result.capacidade?.pode_reservar !== false) {
    const pessoas = Number(result.quantidade_pessoas);
    const pessoasBit =
      Number.isFinite(pessoas) && pessoas > 0
        ? ` pra ${pessoas} pessoa${pessoas === 1 ? '' : 's'}`
        : '';
    if (Number.isFinite(pessoas) && pessoas >= 16) {
      return `Show, ${dateLabel}${pessoasBit} a gente organiza no Deck juntando mesas — pode ser que não caiba todo mundo sentado de uma vez, mas sua reserva fica garantida e a equipe cuida na hora. Qual horário fica melhor pra você?`;
    }
    if (pessoasBit) {
      return `Boa, ${dateLabel}${pessoasBit} está liberado. Qual horário fica melhor pra você?`;
    }
    return `Boa, ${dateLabel} está aberto pra reserva. Qual horário fica melhor pra você?`;
  }

  return null;
}

// Pequenas variações de fechamento para não soar como bot quando a mesma
// confirmação acontece muitas vezes ao dia. Seleção é DETERMINÍSTICA com base
// em um seed (geralmente data+hora da reserva) — dentro do mesmo turno a
// frase é estável (importante para os guards e para reprodutibilidade em
// testes), mas entre clientes diferentes varia naturalmente.
const RESERVATION_CLOSING_VARIANTS = [
  'Qualquer coisa, é só chamar.',
  'Te espero aqui, qualquer coisa me chama.',
  'Qualquer dúvida, me dá um toque por aqui.',
];

function pickVariant(variants, seed) {
  if (!Array.isArray(variants) || variants.length === 0) return '';
  const text = String(seed || '');
  if (!text) return variants[0];
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) | 0;
  }
  return variants[Math.abs(hash) % variants.length];
}

function synthesizeReplyFromToolTrace(toolTrace = [], workingState = {}) {
  for (let index = toolTrace.length - 1; index >= 0; index -= 1) {
    const entry = toolTrace[index];
    const result = entry?.result;
    if (!result) continue;

    if (entry.name === 'criar_pre_reserva') {
      if (result.pre_reserva) {
        const pre = result.pre_reserva;
        const houseId = Number(
          pre.establishment_id ||
            workingState?.establishment_id ||
            workingState?.estabelecimento_id
        );
        const dateLabel = formatReservationDateLabel(pre.reservation_date);
        const areaBit = pre.area_label ? ` na ${pre.area_label}` : '';
        const opener = houseId === 1 ? 'Fechado!' : 'Fechado! 🎉';
        const lines = [
          `${opener} Sua reserva ficou pra ${dateLabel} às ${pre.reservation_time}${areaBit}.`,
        ];
        const saturdayNotice = buildSaturdaySeatingConfirmationNotice({
          establishmentId: houseId,
          reservationDate: pre.reservation_date,
          reservationTime: pre.reservation_time,
        });
        if (saturdayNotice) {
          lines.push(saturdayNotice);
        } else if (pre.mesas_combinadas?.mesas_count) {
          lines.push(
            `Separei ${pre.mesas_combinadas.mesas_count} mesas juntas pra caber todo mundo.`
          );
        }
        lines.push(
          pickVariant(
            RESERVATION_CLOSING_VARIANTS,
            `${pre.reservation_date || ''}-${pre.reservation_time || ''}-${pre.reservation_id || ''}`
          )
        );
        return lines.filter(Boolean).join('\n\n');
      }
      if (result.ok === false || result.duplicate === true) {
        const humanized = humanizeCreateError(result, workingState);
        if (humanized.replyText) return humanized.replyText;
      }
      continue;
    }

    if (result.ok === false) continue;

    if (entry.name === 'consultar_faq_estabelecimento' && result.answer) {
      if (shouldExecuteAsInstruction(result.answer)) {
        return fallbackInstructionReply(result.answer);
      }
      const speech = customerFacingFaqText(result.answer);
      if (speech) return speech;
      continue;
    }

    if (entry.name === 'verificar_disponibilidade') {
      const availabilityReply = synthesizeAvailabilityFromToolResult(result);
      if (availabilityReply) return availabilityReply;
    }

    if (entry.name === 'consultar_areas_mesa_reserva' && result.ok) {
      if (result.todas_areas_cheias) {
        return (
          result.mensagem_hostess ||
          'Olha, tá tudo cheio nesse dia. Posso te colocar na lista de espera — assim que abrir mesa eu te chamo aqui mesmo, beleza?'
        );
      }
      const suggestion = suggestHighlineAreaForSlot({
        snapshot: result,
        horario: result.horario || result.horario_consultado || result.reservation_time,
        partySize: result.quantidade_pessoas,
      });
      if (suggestion?.question) return suggestion.question;
      return 'No Highline tem vaga nesse horário. Quantas pessoas vêm com você pra eu indicar a melhor área?';
    }

    if (entry.name === 'criar_lista_espera' && result.ok) {
      const pos = result.lista_espera?.position;
      const posBit = pos ? ` Você ficou em ${pos}º na fila.` : '';
      return `${result.mensagem_hostess || 'Pronto, te coloquei na lista de espera. Assim que abrir mesa eu te aviso por aqui mesmo.'}${posBit}`;
    }
  }

  return null;
}

function shouldPrioritizeFaqForCurrentTurn(userText) {
  return isInformationalFaqTurn(userText);
}

// ============================================================================
// TRAVA DE PRODUÇÃO: o agente (tools, reservas, funil) está em teste com
// gpt-6.1-sol. Function calling desse modelo só existe na Responses API.
// A frase final, mesmo no expediente, fica com a Sol. Terra só entra como
// fallback de acesso/compat — timeout de 25s não cai nela nem na grade.
//
// FAQ e resumos de histórico continuam no modelo econômico
// (OPENAI_ECONOMY_MODEL, default gpt-4o-mini).
//
// NÃO faça downgrade do fallback para gpt-5.4 ou gpt-4o sem aprovação —
// regressão de data, área e tom já foi medida em produção (commit 28f7406).
//
// Emergência, só via env, sem deploy:
//   OPENAI_AGENT_MODEL=gpt-5.5
//   OPENAI_AGENT_REASONING_EFFORT=low
// ============================================================================
const OPENAI_MAX_RETRIES = Number(process.env.OPENAI_RETRY_MAX || 2);
const OPENAI_RETRY_BASE_MS = Number(process.env.OPENAI_RETRY_BASE_MS || 700);
const OPENAI_REQUEST_TIMEOUT_MS = Number(process.env.OPENAI_REQUEST_TIMEOUT_MS || 25000);
const OPENAI_AGENT_TEMPERATURE = Number(process.env.OPENAI_AGENT_TEMPERATURE || 0.3);

function modelSupportsCustomTemperature(modelName) {
  const normalized = String(modelName || '').trim().toLowerCase();
  // Em produção, a família gpt-5.x (inclui gpt-5.5) rejeita temperatura custom.
  // Mantemos o default do provedor para evitar 400 UNSUPPORTED_VALUE.
  return !/^gpt-5(\b|[-.])/.test(normalized);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeOpenAiError(error) {
  const status = Number(error?.status || error?.statusCode || error?.response?.status || 0);
  const code = String(error?.code || error?.error?.code || '').toUpperCase();
  const detail = String(error?.error?.message || error?.message || 'erro desconhecido na OpenAI');
  return { status, code, detail };
}

function isBillingOrQuotaError(error) {
  const { status, code, detail } = normalizeOpenAiError(error);
  const text = String(detail || '').toLowerCase();
  if (code === 'INSUFFICIENT_QUOTA') return true;
  return (
    status === 429 &&
    (/quota|billing|exceeded your current|insufficient_quota/i.test(text) ||
      code === 'INSUFFICIENT_QUOTA')
  );
}

function isModelAccessError(error) {
  if (isBillingOrQuotaError(error)) return false;

  const { status, code, detail } = normalizeOpenAiError(error);
  const text = String(detail || '').toLowerCase();
  if (status === 404 || status === 403) return true;
  if (code === 'MODEL_NOT_FOUND' || code === 'INSUFFICIENT_PERMISSIONS') return true;
  return (
    /model [`'"]?[\w.-]+[`'"]? (does not exist|is not available|not found)/i.test(text) ||
    /do not have access to it/i.test(text) ||
    /you do not have access to this model/i.test(text)
  );
}

/** Erros 400 de compatibilidade (ex.: max_tokens no gpt-5.5) — tenta modelo fallback antes de falhar o turno. */
function isOpenAiCompatError(error) {
  if (isModelAccessError(error)) return true;
  const { status, detail } = normalizeOpenAiError(error);
  const text = String(detail || '').toLowerCase();
  if (![400, 422].includes(status)) return false;
  return (
    /max[_\s-]?tokens|max[_\s-]?completion[_\s-]?tokens|unsupported|not supported|temperature|tool_choice|invalid request/i.test(
      text
    ) || (text.includes('model') && /(invalid|unsupported|unrecognized)/i.test(text))
  );
}

function isRetryableOpenAiError(error) {
  if (isBillingOrQuotaError(error)) return false;

  const { status, code, detail } = normalizeOpenAiError(error);
  if ([408, 409, 429].includes(status) || status >= 500) return true;
  if (
    ['ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED', 'EAI_AGAIN', 'ENOTFOUND', 'OPENAI_EMPTY_RESPONSE'].includes(
      code
    )
  ) {
    return true;
  }
  const text = detail.toLowerCase();
  return (
    text.includes('timeout') ||
    text.includes('timed out') ||
    text.includes('rate limit') ||
    text.includes('temporar') ||
    text.includes('overloaded') ||
    text.includes('try again')
  );
}

function computeBackoffMs(attempt) {
  const exp = OPENAI_RETRY_BASE_MS * Math.pow(2, Math.max(0, attempt - 1));
  const jitter = Math.floor(Math.random() * 220);
  return exp + jitter;
}

async function withTimeout(promise, timeoutMs) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`OpenAI timeout após ${timeoutMs}ms`);
      err.code = 'OPENAI_TIMEOUT';
      reject(err);
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function resolveTurnReasoningEffort(modelName, toolChoice) {
  const envEffort = String(process.env.OPENAI_AGENT_REASONING_EFFORT || '').trim();
  if (envEffort) return normalizeReasoningEffort(envEffort);
  const model = String(modelName || '').toLowerCase();
  if (toolChoice === 'none' && model.startsWith('gpt-6.1-sol')) return 'medium';
  return 'low';
}

async function requestAssistantCompletion(messages, tools, toolChoice = 'auto', outputMode = 'conversational') {
  const scheduled = resolveAgentModels();
  const primaryModel = scheduled.primary;
  const fallbackModel = scheduled.fallback;

  async function requestWithModel(modelName) {
    if (modelRequiresResponsesForTools(modelName)) {
      const maxRetries = Number.isFinite(OPENAI_MAX_RETRIES) && OPENAI_MAX_RETRIES >= 0
        ? OPENAI_MAX_RETRIES
        : 2;
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        try {
          const result = await withTimeout(
            requestResponsesAssistantMessage({
              client: getOpenAI(),
              model: modelName,
              messages,
              tools,
              toolChoice,
              outputMode,
              reasoningEffort: resolveTurnReasoningEffort(modelName, toolChoice),
            }),
            OPENAI_REQUEST_TIMEOUT_MS
          );
          await recordOpenAiUsageSafe(null, {
            path: 'agent',
            model: modelName,
            usage: result.usage,
            requestId: result.requestId,
            meta: { outputMode, toolChoice: toolChoice ?? null, api: 'responses' },
          });
          console.log(`[agentService] modelo do turno: ${modelName} (${scheduled.shift})`);
          return result.message;
        } catch (error) {
          const retryable = isRetryableOpenAiError(error);
          const { status, code, detail } = normalizeOpenAiError(error);
          const isLastAttempt = attempt >= maxRetries;
          if (!retryable || isLastAttempt) {
            if (isBillingOrQuotaError(error)) tripOpenAiCircuit('quota');
            const enriched = new Error(
              `Falha na OpenAI: ${detail} (status=${status || 'n/a'} code=${code || 'n/a'} attempt=${attempt + 1}/${maxRetries + 1} model=${modelName})`
            );
            enriched.status = status;
            enriched.code = code || error?.code;
            enriched.modelName = modelName;
            enriched.originalError = error;
            throw enriched;
          }
          const waitMs = computeBackoffMs(attempt + 1);
          console.warn(
            `[agentService] OpenAI instável; retry ${attempt + 1}/${maxRetries} em ${waitMs}ms (status=${status || 'n/a'} code=${code || 'n/a'} model=${modelName})`
          );
          await sleep(waitMs);
        }
      }
      return null;
    }

    const payload = applyOutputLimit(
      {
        model: modelName,
        messages,
      },
      outputMode
    );
    if (
      Number.isFinite(OPENAI_AGENT_TEMPERATURE) &&
      modelSupportsCustomTemperature(modelName)
    ) {
      payload.temperature = OPENAI_AGENT_TEMPERATURE;
    }
    if (tools?.length) {
      payload.tools = tools;
      payload.tool_choice = toolChoice;
    }

    const maxRetries = Number.isFinite(OPENAI_MAX_RETRIES) && OPENAI_MAX_RETRIES >= 0
      ? OPENAI_MAX_RETRIES
      : 2;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const completion = await withTimeout(
          getOpenAI().chat.completions.create(payload),
          OPENAI_REQUEST_TIMEOUT_MS
        );
        await recordOpenAiUsageSafe(null, {
          path: 'agent',
          model: modelName,
          usage: completion?.usage,
          requestId: completion?.id ?? null,
          meta: { outputMode, toolChoice: toolChoice ?? null },
        });
        const cachedTokens = Number(completion?.usage?.prompt_tokens_details?.cached_tokens);
        if (Number.isFinite(cachedTokens) && cachedTokens > 0) {
          console.debug(
            `[agentService] OpenAI prompt cache hit: cached_tokens=${cachedTokens} model=${modelName}`
          );
        }
        const message = completion?.choices?.[0]?.message || null;
        const hasContent = Boolean(String(message?.content || '').trim());
        const hasToolCalls = Array.isArray(message?.tool_calls) && message.tool_calls.length > 0;
        if (message && (hasContent || hasToolCalls)) {
          console.log(`[agentService] modelo do turno: ${modelName} (${scheduled.shift})`);
          return message;
        }
        const emptyError = new Error(
          `OpenAI retornou resposta vazia (model=${modelName} attempt=${attempt + 1}/${maxRetries + 1})`
        );
        emptyError.status = 502;
        emptyError.code = 'OPENAI_EMPTY_RESPONSE';
        throw emptyError;
      } catch (error) {
        const retryable = isRetryableOpenAiError(error);
        const { status, code, detail } = normalizeOpenAiError(error);
        const isLastAttempt = attempt >= maxRetries;
        if (!retryable || isLastAttempt) {
          if (isBillingOrQuotaError(error)) {
            tripOpenAiCircuit('quota');
          }
          const enriched = new Error(
            `Falha na OpenAI: ${detail} (status=${status || 'n/a'} code=${code || 'n/a'} attempt=${attempt + 1}/${maxRetries + 1} model=${modelName})`
          );
          enriched.status = status;
          enriched.code = code || error?.code;
          enriched.modelName = modelName;
          enriched.originalError = error;
          throw enriched;
        }
        const waitMs = computeBackoffMs(attempt + 1);
        console.warn(
          `[agentService] OpenAI instável; retry ${attempt + 1}/${maxRetries} em ${waitMs}ms (status=${status || 'n/a'} code=${code || 'n/a'} model=${modelName})`
        );
        await sleep(waitMs);
      }
    }
    return null;
  }
  try {
    return await requestWithModel(primaryModel);
  } catch (error) {
    const shouldFallbackModel =
      fallbackModel &&
      String(fallbackModel) !== String(primaryModel) &&
      !shouldUseTimeoutFallback(error) &&
      (isOpenAiCompatError(error) ||
        (modelRequiresResponsesForTools(primaryModel) && isRetryableOpenAiError(error)));
    if (!shouldFallbackModel) throw error;
    console.warn(
      `[agentService] fallback de modelo ativado: ${primaryModel} -> ${fallbackModel} (${error.message})`
    );
    return requestWithModel(fallbackModel);
  }
}

function reservationFunnelIsComplete(workingState = {}) {
  return getReservationMissingFields(workingState).length === 0;
}

function lastToolCallByName(toolTrace = [], name) {
  for (let i = toolTrace.length - 1; i >= 0; i -= 1) {
    if (toolTrace[i]?.name === name) return toolTrace[i];
  }
  return null;
}

/**
 * Fecha a pré-reserva sem LLM quando todos os dados já estão no workingState.
 * Consulta áreas no sistema (Highline) e chama criar_pre_reserva direto —
 * evita gasto de tokens e o caso em que o modelo tinha tudo e não registrava.
 */
async function forceCreatePreReservaIfReady({
  pool,
  workingState,
  context,
  runtimeContext,
  toolTrace,
  userText = '',
}) {
  if (!pool) return { workingState, toolTrace, replyText: null };
  if (reservationAlreadyCreated(workingState)) {
    return { workingState, toolTrace, replyText: null };
  }
  if (!shouldCreateNormalReservationForEvent(workingState)) {
    return { workingState, toolTrace, replyText: null };
  }
  const slotGuard = evaluateWorkingStateSlot(workingState);
  if (!slotGuard.ok) {
    return { workingState, toolTrace, replyText: slotGuard.replyText };
  }
  if (!reservationFunnelIsComplete(workingState) && !isFunnelCompleteForDeterministic(workingState)) {
    return { workingState, toolTrace, replyText: null };
  }
  if (lastToolCallByName(toolTrace, 'criar_pre_reserva')) {
    return { workingState, toolTrace, replyText: null };
  }

  const closed = await tryDeterministicReservationClose({
    pool,
    workingState,
    context,
    runtimeContext,
    toolTrace,
    userText,
  }).catch((error) => {
    console.warn('[agentService] fechamento determinístico falhou:', error.message);
    return null;
  });

  if (!closed) {
    return { workingState, toolTrace, replyText: null };
  }

  let replyText =
    closed.replyText ||
    synthesizeReplyFromToolTrace(closed.toolTrace, closed.workingState) ||
    (closed.toolResult?.ok
      ? 'Pronto, fechei sua reserva! Qualquer coisa, é só chamar.'
      : null);
  const guestLink = closed.toolResult?.guest_list_link || closed.guestListLink || null;
  const partySize = Number(closed.workingState?.quantidade_convidados);
  if (guestLink && partySize > 4 && replyText && !String(replyText).includes(guestLink)) {
    replyText = `${replyText}\n\n${buildGuestListSecondMessage(guestLink, {
      birthdayDrink:
        (closed.workingState?.event_type === 'aniversario' ||
          closed.workingState?.is_birthday === true) &&
        partySize > 5,
    })}`.trim();
  }

  return {
    workingState: closed.workingState,
    toolTrace: closed.toolTrace,
    replyText,
    toolResult: closed.toolResult || null,
  };
}

/**
 * Detecta padrões textuais de "confirmação de reserva" que o LLM às vezes
 * inventa SEM ter chamado a tool criar_pre_reserva — gerando para o cliente
 * a falsa impressão de que a reserva está registrada. Quando isso acontece,
 * a resposta é substituída por uma pergunta segura pelo próximo dado faltante.
 */
// Observação: \b não funciona ao redor de caracteres acentuados em regex JS
// base, então usamos limites brandos (início/fim de palavra via espaços ou
// pontuação) onde caracteres especiais aparecem.
const FAKE_CONFIRMATION_PATTERNS = [
  /confirmamos sua reserva/i,
  /reserva\s+(est[áa]\s+)?confirmada/i,
  /estaremos esperando por voc/i,
  /[ée] com (grande )?(satisfa[cç][aã]o|prazer)/i,
  /(?:^|[\s,.;!?])(caro|cara|caros|caras)\s+[A-ZÀ-Ÿ]/, // "Caro Jefferson", "Cara Maria"
  /atenciosamente/i,
  /cordialmente/i,
  /equipe do vamos comemorar/i,
  /equipe do highline/i,
  /sua mesa (est[aá]|fica|j[aá])/i,
  /reserva (concluida|conclu[ií]da|finalizada|feita com sucesso)/i,
];

const FORBIDDEN_AREA_NAMES = [
  /terra[cç]o/i,
  /(?:^|[\s,.;!?(])balc[aã]o(?=$|[\s,.;!?)])/i,
  /[áa]rea coberta/i,
  /[áa]rea descoberta/i,
  /[áa]rea vip(?! consum)/i, // "Área VIP" sozinha (mas permite "Área VIP consumível" se vier do FAQ de camarote)
  /mezanino/i,
  /pista interna/i,
  // Nomes antigos do painel (Deck Frente/Esquerdo/Direito) — traduzir para labels novos.
  /[áa]rea\s+deck\s*-\s*(frente|esquerdo|direito)/i,
];

function looksLikeFakeReservationConfirmation(text) {
  const t = String(text || '');
  if (!t) return false;
  return FAKE_CONFIRMATION_PATTERNS.some((re) => re.test(t));
}

function forbiddenAreaPatterns(establishmentId) {
  const id = Number(establishmentId);
  if (id === 1) {
    return FORBIDDEN_AREA_NAMES.filter((pattern) => !/coberta|descoberta/.test(pattern.source));
  }
  if (id === 8) {
    return FORBIDDEN_AREA_NAMES.filter((pattern) => !/balc/i.test(pattern.source));
  }
  if (id === 9) {
    return FORBIDDEN_AREA_NAMES.filter(
      (pattern) => !/coberta|descoberta|balc/i.test(pattern.source)
    );
  }
  return FORBIDDEN_AREA_NAMES;
}

function recoveryAfterForbiddenArea(workingState = {}) {
  const id = Number(workingState.establishment_id || workingState.estabelecimento_id);
  const hasArea = String(workingState.area_label || workingState.area_preferida || '').trim();
  if (id === 8 && !hasArea) return 'No Pracinha, prefere o Balcão ou a Praça?';
  if (id === 1 && !hasArea) return 'Você prefere a área coberta ou a área descoberta?';
  if (id === 9 && !hasArea) return 'Você prefere área interna, área externa ou o salão?';
  if (id === 7 && !hasArea) {
    return 'Qual área combina melhor pra você: Deck - Mesas, Deck - Mesas Redondas ou Bar Central?';
  }
  return buildSafeFollowupQuestion(workingState);
}

function containsForbiddenAreaName(text, establishmentId = null) {
  const t = String(text || '');
  if (!t) return false;
  return forbiddenAreaPatterns(establishmentId).some((re) => re.test(t));
}

function lastSuccessfulPreReserva(toolTrace = []) {
  for (let i = toolTrace.length - 1; i >= 0; i -= 1) {
    const entry = toolTrace[i];
    if (entry?.name === 'criar_pre_reserva' && entry?.result?.ok && entry?.result?.pre_reserva) {
      return entry;
    }
  }
  return null;
}

function buildSafeFollowupQuestion(workingState = {}) {
  try {
    const nextQ = buildNextFieldQuestion(workingState);
    if (nextQ) return nextQ;
  } catch (_e) {
    // ignore
  }
  return 'Pra eu deixar tudo certo no seu nome, me passa o nome completo?';
}

function finishSanitizedReply(result, workingState = {}, settings = null) {
  const state = workingState && typeof workingState === 'object' ? workingState : {};
  let text = String(result?.text || '').trim();
  let blocked = Boolean(result?.blocked);
  let reason = result?.reason;
  if (text) {
    const beforeList = text;
    if (!settings?.use_bullets) {
      text = sanitizeListOrGridReply(text, {
        workingState: state,
        alreadySaidTime: state.reservation_time,
      });
      if (text !== beforeList) {
        blocked = true;
        reason = reason || 'list_or_grid';
      }
    }
    const beforeQuestion = text;
    if (sanitizeToOneQuestion(text) !== beforeQuestion) {
      const bundled = buildNextFieldQuestion(state);
      text = bundled || sanitizeToOneQuestion(text);
      blocked = true;
      reason = reason || 'multiple_questions';
    }
  }
  return { ...result, text, blocked, reason };
}

/**
 * Padrões de tom formal proibido — disparam guard SEMPRE (mesmo quando a
 * reserva foi criada com sucesso). O tom da casa é concierge de WhatsApp.
 */
const FORMAL_TONE_PATTERNS = [
  /(?:^|[\s,.;!?])(caro|cara|caros|caras)\s+[A-ZÀ-Ÿ]/, // "Caro Jefferson", "Cara Maria"
  /atenciosamente/i,
  /cordialmente/i,
  /equipe (do |de )?vamos comemorar/i,
  /equipe (do |de )?highline/i,
  /[ée] com (grande )?(satisfa[cç][aã]o|prazer|alegria)/i,
  /agradecemos por escolher/i,
  /experi[eê]ncia memor[aá]vel/i,
  /estamos ansiosos/i,
];

function looksLikeFormalToneViolation(text) {
  const t = String(text || '');
  if (!t) return false;
  return FORMAL_TONE_PATTERNS.some((re) => re.test(t));
}

/**
 * Aplica guards determinísticos à resposta do LLM antes de devolver ao cliente.
 *  - Quando há criar_pre_reserva ok, SEMPRE usa a resposta sintética dos dados
 *    reais da reserva (ignora texto livre do LLM para evitar alucinação de
 *    data/área/quantidade na confirmação).
 *  - Bloqueia confirmação de reserva quando criar_pre_reserva NÃO rodou ok.
 *  - Bloqueia tom formal ("Caro X", "Atenciosamente") em qualquer caso.
 *  - Bloqueia nomes de área proibidos (Terraço, Balcão, Área Coberta, etc.).
 *  - Bloqueia sugestão de múltiplas reservas pro mesmo grupo.
 */
function sanitizeAssistantReply(
  replyText,
  { toolTrace = [], workingState = {}, establishmentId = null, assistantSettings = null } = {}
) {
  const houseId = Number(
    establishmentId || workingState.establishment_id || workingState.estabelecimento_id
  );
  const settings = assistantSettings && typeof assistantSettings === 'object' ? assistantSettings : null;
  const finish = (result) => finishSanitizedReply(result, workingState, settings);
  const text = String(replyText || '').trim();
  if (!text) return finish({ text, blocked: false });

  const successPre = lastSuccessfulPreReserva(toolTrace);

  // QUANDO HÁ RESERVA OK: SEMPRE usa a resposta sintetizada com os dados REAIS
  // da reserva. O texto do LLM pode (e historicamente DEVE) ser descartado
  // porque ele tende a alucinar data, ano, área, capacidade e nome próprio —
  // mesmo quando a tool foi chamada corretamente. Só permitimos fallback ao
  // texto do LLM se a síntese falhar.
  if (successPre) {
    const synthetic = synthesizeReplyFromToolTrace(toolTrace, {
      ...workingState,
      establishment_id: houseId || workingState?.establishment_id,
    });
    if (synthetic) {
      const llmAddedRisk =
        looksLikeFormalToneViolation(text) || containsForbiddenAreaName(text, houseId);
      if (llmAddedRisk) {
        console.warn(
          '[agentService] guard: descartando texto do LLM (risco detectado) e usando síntese determinística da reserva.'
        );
      }
      return finish({
        text: synthetic,
        blocked: text !== synthetic,
        reason: llmAddedRisk
          ? 'deterministic_confirmation_override_risky'
          : 'deterministic_confirmation_override',
      });
    }
  }

  if (!successPre && looksLikeFakeReservationConfirmation(text)) {
    const safe = buildNextFieldQuestion(workingState);
    console.warn(
      '[agentService] guard: bloqueado texto de confirmação falsa de reserva (sem criar_pre_reserva ok).'
    );
    return finish({
      text: safe,
      blocked: true,
      reason: 'fake_reservation_confirmation',
    });
  }

  // Tom formal SEMPRE bloqueado, independente de ter reserva ou não.
  if (looksLikeFormalToneViolation(text)) {
    console.warn(
      '[agentService] guard: detectado tom formal proibido — substituindo por resposta neutra.'
    );
    const safe = successPre
      ? synthesizeReplyFromToolTrace(toolTrace) ||
        'Pronto, fechei sua reserva. Qualquer coisa, é só chamar.'
      : buildSafeFollowupQuestion(workingState);
    return finish({ text: safe, blocked: true, reason: 'formal_tone' });
  }

  if (containsForbiddenAreaName(text, houseId)) {
    console.warn(
      '[agentService] guard: detectado nome de área proibido — sanitizando o nome inválido.'
    );
    if (successPre) {
      const safe =
        synthesizeReplyFromToolTrace(toolTrace) ||
        'Pronto, fechei sua reserva. Qualquer coisa, é só chamar.';
      return finish({ text: safe, blocked: true, reason: 'forbidden_area_name' });
    }
    const { sanitizeForbiddenAreaNames, hasUsefulReservationProse } = require('./reservationAreaSanitize');
    const sanitized = sanitizeForbiddenAreaNames(text, houseId);
    const stillForbidden = containsForbiddenAreaName(sanitized, houseId);
    const useful = hasUsefulReservationProse(sanitized);
    if (sanitized && useful && !stillForbidden) {
      return finish({ text: sanitized, blocked: true, reason: 'forbidden_area_name' });
    }
    return finish({
      text: recoveryAfterForbiddenArea(workingState),
      blocked: true,
      reason: 'forbidden_area_name',
    });
  }

  if (looksLikeInternalOperatingLeak(text)) {
    console.warn(
      '[agentService] guard: bloqueado vazamento do bloco operacional interno pro WhatsApp.'
    );
    const safe = buildSafeFollowupQuestion(workingState);
    return finish({ text: safe, blocked: true, reason: 'operating_block_leak' });
  }

  // Bloqueia plano de "fazer N reservas SEPARADAS" pro mesmo grupo.
  // PERMITE "combinar/juntar N mesas em uma reserva" (feature legítima do
  // modal /admin/restaurant-reservations "Reservar múltiplas mesas").
  if (
    /\b(tr[eê]s|3|duas|2|quatro|4|cinco|5) reservas? (na|no|para|pro)\b/i.test(text) &&
    !/\b(uma|1) reserva\b/i.test(text)
  ) {
    console.warn(
      '[agentService] guard: bloqueado plano de múltiplas reservas pro mesmo grupo.'
    );
    const safe =
      'Para grupos maiores, eu deixo tudo em UMA reserva só. Quer seguir assim?';
    return finish({ text: safe, blocked: true, reason: 'multi_reservation_attempt' });
  }

  return finish({ text, blocked: false });
}

async function requestHostSentence(messages, tools, assistantMessage, toolTrace, workingState) {
  const hasTools = Boolean(assistantMessage?.tool_calls?.length);
  const avail = [...(toolTrace || [])].reverse().find(
    (entry) => entry?.name === 'verificar_disponibilidade' && entry?.result && entry.result.ok !== false
  );
  if (!hasTools && !avail) return '';

  const proseMessages = (messages || []).map((message) => ({ ...message }));
  if (hasTools) proseMessages.push(assistantMessage);
  const hasToolMessage = proseMessages.some((message) => message.role === 'tool');
  if (avail && !hasToolMessage) {
    proseMessages.push({
      role: 'user',
      content:
        `Fatos da consulta, use só isto e não invente vaga: ${JSON.stringify(sanitizeToolResultForModel(avail.result))}. ` +
        'Responda agora em uma ou duas frases de WhatsApp, como anfitrião da casa. ' +
        'Se o cliente já escolheu o horário e a consulta confirma, confirme esse horário. ' +
        'Faça uma pergunta só. Sem lista, sem markdown.',
    });
  }

  try {
    const forced = await requestAssistantCompletion(proseMessages, tools, 'none', 'funnel');
    const replyText = String(forced?.content || '').trim();
    if (!replyText) return '';
    const sanitized = sanitizeAssistantReply(replyText, {
      toolTrace,
      workingState,
      assistantSettings: workingState.assistantSettings || null,
    });
    if (sanitized.blocked) return '';
    return sanitized.text;
  } catch (error) {
    console.warn('[agentService] frase do anfitrião falhou:', error.message);
    return '';
  }
}

async function finalizeAssistantReply(
  messages,
  tools,
  assistantMessage,
  toolTrace,
  { funnelFallback = null, workingState = {}, assistantSettings = null } = {}
) {
  const sanitizeOpts = { toolTrace, workingState, assistantSettings };
  let replyText = String(assistantMessage?.content || '').trim();
  if (replyText) {
    const sanitized = sanitizeAssistantReply(replyText, sanitizeOpts);
    return sanitized.text;
  }

  if (assistantMessage?.tool_calls?.length) {
    messages.push(assistantMessage);
    const forced = await requestAssistantCompletion(messages, tools, 'none');
    replyText = String(forced?.content || '').trim();
    if (replyText) {
      const sanitized = sanitizeAssistantReply(replyText, sanitizeOpts);
      return sanitized.text;
    }
  }

  const synthesized = synthesizeReplyFromToolTrace(toolTrace);
  if (synthesized) return synthesized;

  for (let index = toolTrace.length - 1; index >= 0; index -= 1) {
    if (toolTrace[index]?.name === 'verificar_disponibilidade') {
      const availabilityReply = synthesizeAvailabilityFromToolResult(toolTrace[index]?.result);
      if (availabilityReply) return availabilityReply;
      break;
    }
  }

  if (funnelFallback) return funnelFallback;

  return buildSafeFollowupQuestion(workingState);
}

async function ensureAvailabilityChecked({
  pool,
  workingState,
  context,
  runtimeContext,
  toolTrace,
  assistantMessage,
  userText = '',
  messageHistory = [],
}) {
  const slotGuard = evaluateWorkingStateSlot(workingState);
  if (!slotGuard.ok) {
    return { workingState, toolTrace, forcedReply: slotGuard.replyText };
  }

  const draftReply = String(assistantMessage?.content || '').trim();
  if (
    !shouldAutoRunAvailabilityCheck(
      workingState,
      context,
      toolTrace,
      draftReply,
      userText,
      messageHistory
    )
  ) {
    return { workingState, toolTrace, forcedReply: null };
  }

  const establishmentId = Number(
    workingState.establishment_id || context.lockedEstablishmentId
  );
  const reservationDate = String(
    workingState.reservation_date || workingState.pending_reservation_date_iso || ''
  ).slice(0, 10);
  const partySize = Number(workingState.quantidade_convidados);

  const toolResult = await executeAgentToolCall(
    pool,
    {
      id: `auto-verify-${Date.now()}`,
      function: {
        name: 'verificar_disponibilidade',
        arguments: JSON.stringify({
          estabelecimento_id: establishmentId,
          data: reservationDate,
          quantidade_pessoas: partySize,
          ...(workingState.reservation_time
            ? { horario: workingState.reservation_time }
            : {}),
        }),
      },
    },
    runtimeContext
  );

  const nextTrace = [
    ...toolTrace,
    { name: 'verificar_disponibilidade', result: toolResult, auto: true },
  ];
  const nextState = mergeWorkingState(
    workingState,
    extractWorkingStatePatchFromToolResult('verificar_disponibilidade', toolResult),
    buildAvailabilityCheckedPatch(
      mergeWorkingState(
        workingState,
        extractWorkingStatePatchFromToolResult('verificar_disponibilidade', toolResult)
      ),
      context,
      toolResult
    )
  );

  let forcedReply =
    synthesizeAvailabilityFromToolResult(toolResult) ||
    synthesizeReplyFromToolTrace(nextTrace);

  if (forcedReply && isReservationFunnelInProgress(nextState)) {
    const missing = getReservationMissingFields(nextState);
    if (missing.length > 0 && missing[0] !== 'reservation_date_confirm') {
      const nextQ = buildSalesPullQuestion(nextState) || buildNextFieldQuestion(nextState);
      if (nextQ && !forcedReply.includes(nextQ.slice(0, 24))) {
        forcedReply = `${forcedReply}\n\n${nextQ}`;
      }
    }
  }

  return { workingState: nextState, toolTrace: nextTrace, forcedReply };
}

/** Data da programação: a citada na conversa ou, sem ela, a da reserva em curso. */
function programDateIso(dayProgram, workingState = {}) {
  const state = workingState && typeof workingState === 'object' ? workingState : {};
  return (
    dayProgram?.iso ||
    String(state.reservation_date || state.pending_reservation_date_iso || '').slice(0, 10)
  );
}

async function hasWeekdayFaqCard(pool, establishmentId, isoDate) {
  const dayTopic = weekdayFaqTopicForIso(isoDate);
  if (!dayTopic) return false;
  try {
    const cards = await prefetchEstablishmentFaqs(pool, establishmentId, [dayTopic]);
    return cards.some((card) => String(card.topic) === dayTopic && String(card.answer || '').trim());
  } catch (error) {
    console.warn(
      `[agentService] ficha do dia indisponível establishment_id=${establishmentId} topic=${dayTopic}:`,
      error.message
    );
    return false;
  }
}

async function tryFaqFirstReply({
  pool,
  messageHistory,
  context = {},
  memory = {},
}) {
  const lastUser = [...(messageHistory || [])].reverse().find((m) => m.role === 'user');
  const userText = String(lastUser?.content || '').trim();
  const establishmentId = Number(context.lockedEstablishmentId);
  if (!userText || !Number.isFinite(establishmentId) || establishmentId <= 0 || !pool) {
    return null;
  }
  const informationalTurn = shouldPrioritizeFaqForCurrentTurn(userText);
  const programQuestion = looksLikeDayProgramQuestion(userText);
  if (looksLikeAreaAvailabilityQuestion(userText)) {
    return null;
  }
  if (
    !informationalTurn &&
    !programQuestion &&
    (looksLikeFreshReservationStart(userText) || looksLikeReservationPushOnly(userText))
  ) {
    return null;
  }
  if (!informationalTurn && !programQuestion) {
    return null;
  }

  const dayProgram = await resolveDayProgram({
    pool,
    establishmentId,
    establishmentName: context.lockedEstablishmentName,
    userText,
    messageHistory,
  }).catch((error) => {
    console.warn(
      `[agentService] programação do dia falhou establishment_id=${establishmentId}:`,
      error.message
    );
    return null;
  });
  // Evento fixo da semana ("Toda Sexta") não responde no lugar da ficha do dia:
  // a Base de Conhecimento vence o cadastro recorrente. Evento da data continua valendo.
  const weekdayCardWins =
    isWeeklyOnlyProgram(dayProgram) &&
    (await hasWeekdayFaqCard(pool, establishmentId, dayProgram.iso));
  const programReply = weekdayCardWins ? '' : formatEventProgramReply(dayProgram);
  const funnelState = keepFunnelState(memory.workingState || {}, establishmentId, dayProgram);
  if (programReply) {
    return {
      replyText: appendSalesPull(programReply, funnelState),
      workingState: funnelState,
      toolTrace: [
        {
          name: 'consultar_programacao_dia',
          result: { ok: true, date: dayProgram.iso, events: dayProgram.events.length },
        },
      ],
      preReservationResult: null,
      guestListLink: null,
      faqFirst: true,
    };
  }

  const detectedTopics = detectRelevantFaqTopics(userText, messageHistory, {
    funnelActive: false,
    establishmentId: context.lockedEstablishmentId,
    establishmentName: context.lockedEstablishmentName,
  });
  const programIso = programQuestion ? programDateIso(dayProgram, memory.workingState) : '';
  const weekdayTopic =
    programIso && !detectedTopics.some((topic) => topic.startsWith('programacao_'))
      ? weekdayFaqTopicForIso(programIso)
      : '';
  const topicHints =
    weekdayTopic && !detectedTopics.includes(weekdayTopic)
      ? [...detectedTopics, weekdayTopic]
      : detectedTopics;
  // Assunto de pergunta antiga não escolhe a ficha desta resposta.
  const currentTurnTopics = expandFaqTopicSeedAliases(
    detectFaqTopicsFromUserText(userText, { establishmentId: context.lockedEstablishmentId })
  );
  const selectionTopics =
    weekdayTopic && !currentTurnTopics.includes(weekdayTopic)
      ? [...currentTurnTopics, weekdayTopic]
      : currentTurnTopics;

  let faqEntries = [];
  try {
    faqEntries = await loadRelevantFaqsForEstablishment(pool, establishmentId, topicHints, {
      funnelActive: false,
      userText,
    });
  } catch (_error) {
    faqEntries = [];
  }
  if (!faqEntries.length && topicHints.length) {
    faqEntries = await prefetchEstablishmentFaqs(pool, establishmentId, topicHints);
  }

  let dateFaqs = [];
  try {
    dateFaqs = await loadFaqsMatchingDateMention(
      pool,
      establishmentId,
      userText,
      messageHistory
    );
    if (dateFaqs.length) {
      const byTopic = new Map(faqEntries.map((entry) => [entry.topic, entry]));
      for (const entry of dateFaqs) byTopic.set(entry.topic, entry);
      faqEntries = [...byTopic.values()];
    }
  } catch (_error) {
    // segue com o que já tinha
  }

  const focusDate = resolveDateFromConversation(userText, messageHistory);
  let hasDateSpecificContext = dateFaqs.length > 0;
  // NÃO injeta o bloco operacional interno em faqEntries — ele vazava no WhatsApp
  // via FAQ direta (Camada 1). O bloco já entra no prompt do agente (Camada 3).
  if (focusDate?.ok && focusDate.iso) {
    hasDateSpecificContext = true;
  }

  if (hasDateSpecificContext) {
    faqEntries = faqEntries.filter(
      (entry) =>
        entry.topic !== 'dias_horarios_funcionamento' && entry.topic !== 'horario_funcionamento'
    );
  }
  if (programIso) {
    const dayTopic = weekdayFaqTopicForIso(programIso);
    const focused = faqEntries.filter((entry) => {
      const topic = String(entry.topic || '');
      return (
        topic === dayTopic ||
        topic.startsWith('programacao_') ||
        (topic === 'reveillon' && topicHints.includes('reveillon'))
      );
    });
    if (focused.length) faqEntries = focused;
  }

  // Fallback do catálogo estático (Justino/Pracinha) quando o DB ainda não tem o tópico.
  if (!faqEntries.length && topicHints.includes('reveillon')) {
    try {
      const { SEU_JUSTINO_ESTABLISHMENT_ID, SEU_JUSTINO_FAQS } = require('./seuJustinoFaqCatalog');
      const { PRACINHA_ESTABLISHMENT_ID, PRACINHA_FAQS } = require('./pracinhaFaqCatalog');
      const catalog =
        establishmentId === SEU_JUSTINO_ESTABLISHMENT_ID
          ? SEU_JUSTINO_FAQS
          : establishmentId === PRACINHA_ESTABLISHMENT_ID
            ? PRACINHA_FAQS
            : [];
      const entry = (catalog || []).find((item) => String(item.topic) === 'reveillon');
      if (entry?.answer) {
        faqEntries = [{ topic: 'reveillon', answer: entry.answer, title: entry.label || 'Réveillon' }];
      }
    } catch (_error) {
      // catálogo opcional
    }
  }

  if (!faqEntries.length) {
    if (looksLikeEventTicketQuestion(userText)) {
      console.warn(
        `[agentService] FAQ-first ingresso/réveillon sem registros establishment_id=${establishmentId}`
      );
      return {
        replyText:
          'Boa pergunta! Vou confirmar com a equipe o valor e o link certo pra comprar o ingresso e já te retorno por aqui — sem inventar preço, tá?',
        workingState: funnelState,
        toolTrace: [],
        preReservationResult: null,
        guestListLink: null,
        faqFirst: true,
      };
    }
    if (looksLikeEventProgramQuestion(userText) || programQuestion) {
      console.warn(
        `[agentService] FAQ-first evento sem registros establishment_id=${establishmentId}`
      );
      return {
        replyText: appendSalesPull(
          'Boa! Deixa eu confirmar a programação desse dia com a equipe e já te respondo, tá?',
          funnelState,
          { skip: shouldSkipSalesPull(topicHints) }
        ),
        workingState: funnelState,
        toolTrace: [],
        preReservationResult: null,
        guestListLink: null,
        faqFirst: true,
      };
    }
    console.warn(
      `[agentService] FAQ-first sem registros establishment_id=${establishmentId} topics=${topicHints.join(',')}`
    );
    return null;
  }

  const selectedFaqs = selectDirectFaqEntries(faqEntries, userText, {
    topicHints: selectionTopics,
  });
  const focusWeekday = detectConversationWeekday({
    userText,
    history: messageHistory,
    workingState: funnelState,
    focusIso: focusDate?.iso || programIso || '',
  });
  const analyzedSelected = selectedFaqs.map((entry) => ({
    entry,
    analysis: analyzeFaqAnswer(entry.answer),
  }));
  const instructionCards = analyzedSelected
    .filter((item) => item.analysis.role === 'instruction')
    .map((item) => item.entry);
  const instructionOnly =
    analyzedSelected.length > 0 && instructionCards.length === analyzedSelected.length;
  const needsReferenceAi =
    !instructionOnly &&
    analyzedSelected.some((item) => item.analysis.needsAi);

  let composed;
  if (instructionOnly) {
    composed = await executeFaqInstruction({
      cards: instructionCards,
      userText,
      history: messageHistory,
      establishmentName: context.lockedEstablishmentName,
      workingState: funnelState,
      focusWeekday,
      pool,
      establishmentId,
    });
  } else if (needsReferenceAi) {
    const referenceCards = analyzedSelected
      .filter((item) => item.analysis.role !== 'instruction')
      .map((item) => item.entry);
    composed = await composeFaqReferenceReply({
      cards: referenceCards.length ? referenceCards : selectedFaqs,
      userText,
      history: messageHistory,
      establishmentName: context.lockedEstablishmentName,
      workingState: funnelState,
      focusWeekday,
      pool,
      establishmentId,
    });
  } else {
    composed = {
      text: analyzedSelected
        .filter((item) => item.analysis.canSendDirectly)
        .map((item) => customerFacingFaqText(item.entry.answer))
        .filter(Boolean)
        .join('\n\n'),
      usedModel: false,
    };
  }
  const replyText = String(composed.text || '').trim();
  if (!replyText) return null;

  const answeredTopic =
    topicHints.find((topic) =>
      faqEntries.some((entry) => String(entry.topic) === String(topic))
    ) || selectedFaqs[0]?.topic || faqEntries[0]?.topic;

  if (!composed.usedModel) {
    await recordZeroTokenPath(pool, {
      path: instructionOnly
        ? 'faq_instruction'
        : needsReferenceAi
          ? 'faq_reference_fallback'
          : 'faq_direct',
      meta: {
        topic: answeredTopic,
        topics: topicHints,
        establishment_id: establishmentId,
      },
    });
  }

  const skipPull =
    shouldSkipSalesPull(topicHints, funnelState) ||
    looksLikeEventTicketQuestion(userText) ||
    String(answeredTopic || '') === 'reveillon';

  return {
    replyText: appendSalesPull(replyText, funnelState, { skip: skipPull }),
    workingState: funnelState,
    toolTrace: [
      {
        name: 'consultar_faq_estabelecimento',
        result: { ok: true, topic: answeredTopic, answer: replyText },
      },
    ],
    preReservationResult: null,
    guestListLink: null,
    faqFirst: true,
    faqDirect: !instructionOnly && !needsReferenceAi && !composed.usedModel,
    faqReference: needsReferenceAi,
    faqInstruction: instructionOnly,
  };
}

async function answerHighlineAreaAvailability({
  pool,
  userText,
  messageHistory,
  workingState,
  context,
}) {
  const establishmentId = Number(context.lockedEstablishmentId);
  if (!pool || !isHighlineEstablishment(establishmentId)) return null;
  if (!looksLikeAreaAvailabilityQuestion(userText)) return null;

  const focusDate = resolveDateFromConversation(userText, messageHistory);
  const reservationDate =
    (focusDate?.ok && focusDate.iso) ||
    String(workingState.reservation_date || workingState.pending_reservation_date_iso || '').slice(
      0,
      10
    ) ||
    null;

  if (!reservationDate) {
    return {
      replyText:
        'Show! Pra eu checar quais áreas têm vaga, me confirma a data (DD/MM)? E se puder, quantas pessoas vêm com você.',
      workingState,
      toolTrace: [],
      preReservationResult: null,
      guestListLink: null,
      areaAvailabilityDirect: true,
    };
  }

  const partyFromText = extractPartySizeFromText(userText);
  const partyFromState = Number(workingState.quantidade_convidados);
  const partySize =
    (Number.isFinite(partyFromText) && partyFromText > 0 && partyFromText) ||
    (Number.isFinite(partyFromState) && partyFromState > 0 && partyFromState) ||
    null;

  const toolResult = await consultHighlineReservationAreas(pool, {
    estabelecimento_id: establishmentId,
    data: reservationDate,
    quantidade_pessoas: partySize || undefined,
    contexto_cliente: userText,
  });

  const toolTrace = [{ name: 'consultar_areas_mesa_reserva', result: toolResult, forced: true }];
  const replyText = synthesizeReplyFromToolTrace(toolTrace);
  if (!replyText) return null;

  return {
    replyText,
    workingState: mergeWorkingState(workingState, {
      establishment_id: establishmentId,
      reservation_date: reservationDate,
      ...(partySize ? { quantidade_convidados: partySize } : {}),
    }),
    toolTrace,
    preReservationResult: null,
    guestListLink: null,
    areaAvailabilityDirect: true,
  };
}

async function runAgentTurn({
  pool,
  messageHistory,
  context = {},
  memory = {},
  runtimeContext = {},
}) {
  if (!Array.isArray(messageHistory) || messageHistory.length === 0) {
    throw new Error('messageHistory deve ser um array não vazio.');
  }

  const ctxEstablishmentId = Number(context.lockedEstablishmentId);
  const turn = await runWithOpenAiUsageContext(
    {
      pool,
      establishmentId:
        Number.isFinite(ctxEstablishmentId) && ctxEstablishmentId > 0 ? ctxEstablishmentId : null,
      conversationId: runtimeContext?.conversationId ?? null,
      waId: runtimeContext?.waId ?? null,
      path: 'agent',
    },
    async () => {
  const lastUser = [...messageHistory].reverse().find((m) => m.role === 'user');
  const userText = String(lastUser?.content || '').trim();
  const referenceDateIso = getReferenceDateIso();

  // Cliente reclamou da resposta anterior (data errada, "vc errou", etc.).
  // Responde com pedido de desculpas + pergunta direta da data correta, e
  // reseta os flags de data confirmada no workingState pra forçar nova
  // interpretação no próximo turno.
  const correction = detectClientCorrectingPreviousReply(userText);
  if (correction && memory.workingState) {
    const ws = memory.workingState || {};
    const todayLabel = (() => {
      const [y, m, d] = String(referenceDateIso).split('-');
      return `${d}/${m}/${y}`;
    })();
    const resetState = {
      ...ws,
      reservation_date: null,
      reservation_date_confirmed: false,
      pending_reservation_date_iso: null,
      pending_reservation_date_label: null,
      availability_checked_for: null,
      availability_time_checked_for: null,
    };
    const msg =
      correction.kind === 'date_error'
        ? `Foi mal, escorreguei na data! Hoje é ${todayLabel}. Me confirma de novo, por favor — pra que dia e horário você quer a reserva?`
        : 'Foi mal, escorreguei. Me confirma de novo qual a data e horário corretos da sua reserva, por favor?';
    console.warn(
      `[agentService] cliente apontou erro (kind=${correction.kind}); reset de estado de data.`
    );
    return {
      replyText: msg,
      workingState: resetState,
      toolTrace: [],
      preReservationResult: null,
      guestListLink: null,
    };
  }

  // Primeira mensagem do cliente que é só cumprimento + intenção de reserva
  // (sem dados reais como data, horário, pessoas) — responda com tom humano,
  // ECOANDO a saudação do cliente ("boa noite"/"boa tarde"/"bom dia") e
  // fazendo UMA pergunta só. Esse caminho cobre tanto o "Click-to-WhatsApp"
  // padrão do tráfego pago quanto frases tipo "Boa noite, me ajude com uma
  // nova reserva no Highline".
  if (
    isFirstUserMessageInConversation(messageHistory) &&
    looksLikeAdEntryGreeting(userText) &&
    !memory.workingState?.reservation_date &&
    !memory.workingState?.pending_reservation_date_iso
  ) {
    const firstName =
      extractFirstName(runtimeContext?.contactName) ||
      extractFirstName(memory.workingState?.client_name);
    const greeting = detectOpeningGreeting(userText);
    let saudacao;
    if (greeting && firstName) {
      saudacao = `${greeting}, ${firstName}! Tudo bem?`;
    } else if (greeting) {
      saudacao = `${greeting}! Tudo bem?`;
    } else if (firstName) {
      saudacao = `Oi, ${firstName}! Tudo bem?`;
    } else {
      saudacao = 'Oi! Tudo bem?';
    }
    return {
      replyText: `${saudacao} Pra quando seria sua reserva?`,
      workingState: memory.workingState || {},
      toolTrace: [],
      preReservationResult: null,
      guestListLink: null,
    };
  }
  const dateHint = buildReservationDateHint({
    userText,
    referenceDateIso,
    workingState: memory.workingState || {},
    messageHistory,
  });
  const textFieldPatch = parseReservationFieldsFromUserText(
    userText,
    memory.workingState || {},
    messageHistory
  );
  let workingState = mergeWorkingState(
    memory.workingState || {},
    dateHint.patch || {},
    textFieldPatch,
    Number.isFinite(Number(context.lockedEstablishmentId)) && Number(context.lockedEstablishmentId) > 0
      ? { establishment_id: Number(context.lockedEstablishmentId) }
      : {}
  );
  workingState = inferAvailabilityCheckedFromHistory(workingState, messageHistory, context);
  const exclusiveGuard = evaluateWorkingStateSlot(workingState);
  if (exclusiveGuard.reason === 'exclusive_event') {
    return {
      replyText: exclusiveGuard.replyText,
      workingState,
      toolTrace: [],
      preReservationResult: null,
      guestListLink: null,
    };
  }
  if (
    looksLikeClosingThanks(userText) &&
    (reservationAlreadyCreated(workingState) || lastAssistantClosedReservation(messageHistory))
  ) {
    return {
      replyText: 'Eu que agradeço! Qualquer coisa é só chamar. Te espero lá 💛',
      workingState,
      toolTrace: [],
      preReservationResult: null,
      guestListLink: null,
    };
  }
  const funnelActive = isReservationFunnelInProgress(workingState, messageHistory);
  const currentTurnIsFaq = shouldPrioritizeFaqForCurrentTurn(userText);
  const areaAvailabilityQuestion = looksLikeAreaAvailabilityQuestion(userText);
  const informationalOnly =
    currentTurnIsFaq &&
    !hasOperationalReservationSlot(workingState) &&
    !looksLikeReservationIntent(userText) &&
    !areaAvailabilityQuestion &&
    !textFieldPatch.area_label &&
    !looksLikeIdentityPayload(userText);

  const housePhotoReply = await tryHousePhotoReply({
    pool,
    establishmentId: context.lockedEstablishmentId || workingState.establishment_id,
    userText,
    workingState,
    messageHistory,
    funnelActive,
    buildNextQuestion: buildNextFieldQuestion,
  }).catch((error) => {
    console.warn('[agentService] housePhotoFastPath falhou:', error.message);
    return null;
  });
  if (housePhotoReply?.replyText) {
    return housePhotoReply;
  }

  // "Tem disponibilidade para o dia 11/12?" é pedido de vaga: guarda a data e pede
  // horário e pessoas. Antes caía como pergunta de programação do dia.
  const availabilityAskReply = informationalOnly
    ? null
    : buildAvailabilityAskReply({ userText, workingState });
  if (availabilityAskReply) {
    return {
      replyText: availabilityAskReply,
      workingState,
      toolTrace: [],
      preReservationResult: null,
      guestListLink: null,
    };
  }

  const funnelDataReply = await maybeReplyFromFunnelData({
    pool,
    workingState,
    previousWorkingState: memory.workingState || {},
    context,
    runtimeContext,
    userText,
    messageHistory,
    textFieldPatch,
    informationalOnly,
  });
  if (funnelDataReply?.workingState) workingState = funnelDataReply.workingState;
  if (funnelDataReply?.replyText) return funnelDataReply;

  if (areaAvailabilityQuestion) {
    const areaAnswer = await answerHighlineAreaAvailability({
      pool,
      userText,
      messageHistory,
      workingState,
      context,
    }).catch((error) => {
      console.warn('[agentService] consulta de áreas Highline falhou:', error.message);
      return null;
    });
    if (areaAnswer?.replyText) {
      return areaAnswer;
    }
  }

  // Gate único FAQ-first (Camada 1/2).
  // Funil / dados de reserva (data+pessoas+horário) SEMPRE vencem FAQ informativa —
  // senão o bloco interno de agenda vaza pro WhatsApp (caso Carol / Jade).
  const skipFaq =
    areaAvailabilityQuestion ||
    looksLikeIdentityPayload(userText) ||
    Boolean(textFieldPatch.area_label) ||
    shouldSkipFaqFirst(workingState, messageHistory, userText) ||
    looksLikeBookingDataTurn(userText) ||
    isCorporateEventState(workingState) ||
    looksLikeCorporateEvent(userText);

  // FAQ-first é verbatim/DB — não depende de OpenAI.
  if (!skipFaq) {
    const faqFirst = await tryFaqFirstReply({ pool, messageHistory, context, memory }).catch(
      (error) => {
        console.warn('[agentService] FAQ-first indisponível:', error.message);
        return null;
      }
    );
    if (faqFirst) {
      return {
        ...faqFirst,
        workingState: mergeWorkingState(workingState, faqFirst.workingState || {}),
      };
    }
  }

  // Ingresso/réveillon nunca abre funil de reserva vazia (mesmo sem casa travada).
  if (looksLikeEventTicketQuestion(userText) && !looksLikeReservationIntent(userText)) {
    return {
      replyText:
        'Boa pergunta sobre o ingresso! Me confirma rapidinho em qual casa você quer — Seu Justino, Pracinha ou outra — que eu te passo o link certo e o que a equipe já liberou de valor.',
      workingState,
      toolTrace: [],
      preReservationResult: null,
      guestListLink: null,
      faqFirst: true,
    };
  }

  const funnelAdvance = tryAdvanceFunnelFromUserMessage(workingState, userText, messageHistory);
  if (funnelAdvance?.workingState) {
    workingState = funnelAdvance.workingState;
  }
  if (funnelAdvance?.replyText && !reservationFunnelIsComplete(workingState)) {
    const anti = breakRepeatedFunnelQuestion({
      nextQuestion: funnelAdvance.replyText,
      messageHistory,
      workingState,
      buildNextQuestion: buildNextFieldQuestion,
    });
    return {
      replyText: anti.replyText,
      workingState: anti.workingState,
      toolTrace: [],
      preReservationResult: null,
      guestListLink: null,
      handoffToEvents: Boolean(anti.handoff),
    };
  }

  // "Sim" / confirmação sem dados completos → pede o que falta (sem LLM caro).
  if (
    !informationalOnly &&
    !areaAvailabilityQuestion &&
    isAffirmativeConfirmation(userText) &&
    isReservationFunnelInProgress(workingState, messageHistory) &&
    !reservationFunnelIsComplete(workingState)
  ) {
    const nextQ = buildSalesPullQuestion(workingState) || buildNextFieldQuestion(workingState);
    const anti = breakRepeatedFunnelQuestion({
      nextQuestion: nextQ,
      messageHistory,
      workingState,
      buildNextQuestion: buildNextFieldQuestion,
    });
    return {
      replyText: anti.replyText,
      workingState: anti.workingState,
      toolTrace: [],
      preReservationResult: null,
      guestListLink: null,
      handoffToEvents: Boolean(anti.handoff),
    };
  }

  if (
    !informationalOnly &&
    !areaAvailabilityQuestion &&
    isCorporateEventState(workingState) &&
    (shouldAskCorporateMode(workingState) || shouldCollectCorporatePackage(workingState))
  ) {
    const corporateReply = buildCorporateEventQuestion(workingState);
    const anti = breakRepeatedFunnelQuestion({
      nextQuestion: corporateReply,
      messageHistory,
      workingState,
      buildNextQuestion: buildCorporateEventQuestion,
    });
    return {
      replyText: anti.replyText,
      workingState: anti.workingState,
      toolTrace: [],
      preReservationResult: null,
      guestListLink: null,
      handoffToEvents:
        Boolean(anti.handoff) ||
        (shouldCollectCorporatePackage(anti.workingState) &&
          Boolean(anti.workingState.company_name) &&
          Boolean(anti.workingState.event_expectations)),
    };
  }

  if (
    !informationalOnly &&
    !areaAvailabilityQuestion &&
    reservationFunnelIsComplete(workingState) &&
    shouldAskOccasion(workingState)
  ) {
    const occasionQ =
      buildSalesPullQuestion(workingState) || 'É alguma data especial, tipo aniversário?';
    const anti = breakRepeatedFunnelQuestion({
      nextQuestion: occasionQ,
      messageHistory,
      workingState,
      buildNextQuestion: () => occasionQ,
    });
    return {
      replyText: anti.replyText,
      workingState: anti.workingState,
      toolTrace: [],
      preReservationResult: null,
      guestListLink: null,
      handoffToEvents: Boolean(anti.handoff),
    };
  }

  // Funil completo → fecha no sistema sem gpt-5.5 (0 tokens + consulta real de área).
  if (
    !informationalOnly &&
    !areaAvailabilityQuestion &&
    reservationFunnelIsComplete(workingState) &&
    !reservationAlreadyCreated(workingState) &&
    shouldCreateNormalReservationForEvent(workingState)
  ) {
    const closedEarly = await forceCreatePreReservaIfReady({
      pool,
      workingState,
      context,
      runtimeContext,
      toolTrace: [],
      userText,
    });
    if (closedEarly?.toolResult?.ok || closedEarly?.replyText) {
      return {
        replyText:
          closedEarly.replyText ||
          'Pronto, fechei sua reserva! Qualquer coisa, é só chamar.',
        workingState: closedEarly.workingState,
        toolTrace: closedEarly.toolTrace,
        preReservationResult: closedEarly.toolResult?.ok ? closedEarly.toolResult : null,
        guestListLink: closedEarly.toolResult?.ok
          ? closedEarly.toolResult.guest_list_link || null
          : null,
      };
    }
  }

  if (funnelActive && looksLikeIdentityPayload(userText) && !reservationFunnelIsComplete(workingState)) {
    const nextQ = buildSalesPullQuestion(workingState) || buildNextFieldQuestion(workingState);
    const anti = breakRepeatedFunnelQuestion({
      nextQuestion: nextQ,
      messageHistory,
      workingState,
      buildNextQuestion: buildNextFieldQuestion,
    });
    return {
      replyText: anti.replyText,
      workingState: anti.workingState,
      toolTrace: [],
      preReservationResult: null,
      guestListLink: null,
      handoffToEvents: Boolean(anti.handoff),
    };
  }

  const topicHints = detectRelevantFaqTopics(userText, messageHistory, {
    funnelActive,
    establishmentId: context.lockedEstablishmentId,
    establishmentName: context.lockedEstablishmentName,
  });
  const focusedDay = workingState.reservation_date || workingState.pending_reservation_date_iso;
  const establishmentId = Number(context.lockedEstablishmentId);

  let eventProgramBlock = '';
  let programWeekdayTopic = '';
  if (pool && establishmentId > 0 && looksLikeDayProgramQuestion(userText)) {
    const dayProgram = await resolveDayProgram({
      pool,
      establishmentId,
      establishmentName: context.lockedEstablishmentName,
      userText,
      messageHistory,
    }).catch((error) => {
      console.warn(
        `[agentService] programação do dia falhou establishment_id=${establishmentId}:`,
        error.message
      );
      return null;
    });
    eventProgramBlock = formatEventProgramPromptBlock(dayProgram);
    const programIso = programDateIso(dayProgram, workingState);
    programWeekdayTopic = programIso ? weekdayFaqTopicForIso(programIso) : '';
  }

  const focusedTopicHints = [
    ...(focusedDay
      ? topicHints.filter(
          (topic) => topic !== 'dias_horarios_funcionamento' && topic !== 'horario_funcionamento'
        )
      : topicHints),
    ...(programWeekdayTopic && !topicHints.includes(programWeekdayTopic) ? [programWeekdayTopic] : []),
  ];
  let faqKnowledgeBlock = String(context.faqKnowledgeBlock || '').trim();

  if (!faqKnowledgeBlock && pool && establishmentId > 0) {
    try {
      // Funil: orçamento menor; tópicos detectados + busca livre quando o cliente pergunta.
      const relevant = await loadRelevantFaqsForEstablishment(pool, establishmentId, focusedTopicHints, {
        funnelActive,
        userText,
      });
      if (relevant.length > 0) {
        faqKnowledgeBlock = buildFaqKnowledgeBlock(
          relevant,
          context.lockedEstablishmentName || ''
        );
      } else if (focusedTopicHints.length && !funnelActive) {
        const prefetched = await prefetchEstablishmentFaqs(pool, establishmentId, focusedTopicHints);
        faqKnowledgeBlock = buildFaqKnowledgeBlock(
          prefetched,
          context.lockedEstablishmentName || ''
        );
      }
      if (!faqKnowledgeBlock && !funnelActive) {
        const houseLabel = context.lockedEstablishmentName
          ? ` "${context.lockedEstablishmentName}"`
          : '';
        console.warn(
          `[agentService] AVISO CRÍTICO — sem base de conhecimento ativa para o estabelecimento${houseLabel} (id=${establishmentId}). Cadastre as regras em Treinamento da IA → Regras da Casa no painel admin para que a IA tenha o que estudar antes de responder.`
        );
      }
    } catch (faqError) {
      console.warn('[agentService] falha ao pré-carregar base oficial:', faqError.message);
      if (focusedTopicHints.length && !funnelActive) {
        const prefetched = await prefetchEstablishmentFaqs(pool, establishmentId, focusedTopicHints).catch(
          () => []
        );
        faqKnowledgeBlock = buildFaqKnowledgeBlock(
          prefetched,
          context.lockedEstablishmentName || ''
        );
      }
    }
  }

  const reservationFunnelBlock = buildReservationFunnelPromptBlock(workingState, messageHistory);

  // Identidade/personalidade configurada por estabelecimento (aba "Configurações
  // de IA"). Usa a linha da casa mesmo com is_active=false, para a Sol obedecer
  // o que a atendente já preencheu. Sem linha, persona padrão.
  let assistantSettings = context.assistantSettings || null;
  if (!assistantSettings && pool && establishmentId > 0) {
    assistantSettings = await loadActiveAssistantSettings(pool, establishmentId).catch((error) => {
      console.warn('[agentService] falha ao carregar config da IA:', error.message);
      return null;
    });
  }

  // Links oficiais cadastrados na aba "Links externos" (independem da persona
  // customizada — a IA pode compartilhá-los sempre que existirem).
  let externalLinksBlock = String(context.externalLinksBlock || '').trim();
  if (!externalLinksBlock && pool && establishmentId > 0) {
    externalLinksBlock = await loadExternalLinksBlock(pool, establishmentId).catch(() => '');
  }

  let flyerAssetsBlock = '';
  if (pool && establishmentId > 0) {
    const flyerAssets = await loadActiveAssets(pool, establishmentId).catch(() => []);
    flyerAssetsBlock = buildFlyerPromptBlock(flyerAssets);
  }

  const staticPromptContext = promptBuilder.pickStaticPromptContext({
    assistantSettings,
    lockedEstablishmentId: context.lockedEstablishmentId,
    lockedEstablishmentName: context.lockedEstablishmentName,
  });
  const dynamicPromptContext = {
    ...context,
    assistantSettings,
    externalLinksBlock,
    faqKnowledgeBlock,
    eventProgramBlock,
    reservationDateBlock: dateHint.promptBlock,
    reservationFunnelBlock,
    flyerAssetsBlock,
    referenceDate: referenceDateIso,
  };
  const staticSystemPrompt = promptBuilder.buildStatic(staticPromptContext);
  const dynamicSystemPrompt = promptBuilder.buildDynamic(dynamicPromptContext);
  const messages = buildOpenAiMessages(messageHistory, staticSystemPrompt, dynamicSystemPrompt);
  const tools = getAgentToolDefinitions();

  const toolTrace = [];
  let preReservationResult = null;
  let guestListLink = null;

  // Quando todos os dados obrigatórios já estão no estado e ainda não houve
  // criar_pre_reserva, forçamos diretamente a chamada da função — evita o
  // modelo gerar texto solto antes ("Sua reserva foi confirmada!") sem chamar
  // a tool. Caso contrário, deixa o modelo decidir (auto).
  const initialToolChoice =
    !informationalOnly &&
    reservationFunnelIsComplete(workingState) &&
    !reservationAlreadyCreated(workingState) &&
    shouldCreateNormalReservationForEvent(workingState)
      ? { type: 'function', function: { name: 'criar_pre_reserva' } }
      : 'auto';

  let assistantMessage = await requestAssistantCompletion(
    messages,
    tools,
    initialToolChoice,
    funnelActive ? 'funnel' : 'agent'
  );
  let guard = 0;
  const maxToolRounds = getAgentToolRoundLimits(funnelActive);
  const seenToolFingerprints = new Set();

  while (assistantMessage?.tool_calls?.length && pool && guard < maxToolRounds) {
    messages.push(assistantMessage);
    let executedAnyTool = false;
    for (const toolCall of assistantMessage.tool_calls) {
      const toolName = toolCall?.function?.name || '';
      if (
        (informationalOnly || areaAvailabilityQuestion || reservationAlreadyCreated(workingState)) &&
        (toolName === 'criar_pre_reserva' ||
          (informationalOnly && toolName === 'verificar_disponibilidade'))
      ) {
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: JSON.stringify({
            ok: false,
            error: areaAvailabilityQuestion
              ? 'O cliente só perguntou quais áreas têm vaga. Liste as áreas com consultar_areas_mesa_reserva — não crie pré-reserva neste turno.'
              : 'O cliente só fez uma pergunta informativa sobre o evento. Responda com a programação/FAQ — não inicie reserva nem verifique disponibilidade.',
          }),
        });
        continue;
      }
      const fingerprint = toolCallFingerprint(toolCall);
      if (seenToolFingerprints.has(fingerprint) || toolTraceHasFingerprint(toolTrace, fingerprint)) {
        console.warn(
          `[agentService] tool duplicada ignorada: ${toolCall?.function?.name || 'unknown'}`
        );
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: JSON.stringify({
            ok: false,
            error: 'Tool já executada neste turno com os mesmos parâmetros.',
          }),
        });
        continue;
      }
      seenToolFingerprints.add(fingerprint);

      const toolResult = await executeAgentToolCall(pool, toolCall, runtimeContext);
      executedAnyTool = true;
      let parsedArgs = {};
      try {
        parsedArgs = JSON.parse(toolCall?.function?.arguments || '{}');
      } catch (_error) {
        parsedArgs = {};
      }
      toolTrace.push({
        name: toolCall?.function?.name || null,
        args: parsedArgs,
        result: toolResult,
      });
      workingState = mergeWorkingState(
        workingState,
        extractWorkingStatePatchFromToolResult(toolCall?.function?.name, toolResult)
      );
      if (toolCall?.function?.name === 'verificar_disponibilidade') {
        workingState = mergeWorkingState(
          workingState,
          buildAvailabilityCheckedPatch(workingState, context, toolResult)
        );
      }
      if (toolCall?.function?.name === 'criar_pre_reserva' && toolResult?.ok) {
        preReservationResult = toolResult;
        guestListLink = toolResult.guest_list_link || null;
      }
      if (
        toolCall?.function?.name === 'criar_pre_reserva' &&
        toolResult?.ok === false &&
        /\+18|maiores de 18/i.test(String(toolResult.error || ''))
      ) {
        const cleared = { ...workingState };
        delete cleared.data_nascimento;
        workingState = cleared;
      }
      messages.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify(sanitizeToolResultForModel(toolResult)),
      });
    }

    if (!executedAnyTool) {
      break;
    }

    assistantMessage = await requestAssistantCompletion(
      messages,
      tools,
      'auto',
      funnelActive ? 'funnel' : 'agent'
    );
    guard += 1;
  }

  const ensured = await ensureAvailabilityChecked({
    pool,
    workingState,
    context,
    runtimeContext,
    toolTrace,
    assistantMessage,
    userText,
    messageHistory,
  }).catch((error) => {
    console.warn('[agentService] auto verificar_disponibilidade falhou:', error.message);
    return { workingState, toolTrace, forcedReply: null };
  });
  workingState = ensured.workingState;
  let toolTraceFinal = ensured.toolTrace;

  const forcedCreate =
    informationalOnly || areaAvailabilityQuestion
      ? { workingState, toolTrace: toolTraceFinal, replyText: null, toolResult: null }
      : await forceCreatePreReservaIfReady({
        pool,
        workingState,
        context,
        runtimeContext,
        toolTrace: toolTraceFinal,
        userText,
      });
  workingState = forcedCreate.workingState;
  toolTraceFinal = forcedCreate.toolTrace;
  if (forcedCreate.toolResult?.ok) {
    preReservationResult = forcedCreate.toolResult;
    guestListLink = forcedCreate.toolResult.guest_list_link || null;
  }

  const funnelFallback = funnelActive ? buildNextFieldQuestion(workingState) : null;
  const modelText = String(assistantMessage?.content || '').trim();
  let candidateReply = forcedCreate.replyText || '';
  if (!candidateReply && modelText) {
    candidateReply = await finalizeAssistantReply(messages, tools, assistantMessage, toolTraceFinal, {
      funnelFallback,
      workingState,
      assistantSettings,
    });
  } else if (!candidateReply) {
    const hostSentence = await requestHostSentence(
      messages,
      tools,
      assistantMessage,
      toolTraceFinal,
      workingState
    );
    candidateReply =
      hostSentence ||
      ensured.forcedReply ||
      (await finalizeAssistantReply(messages, tools, assistantMessage, toolTraceFinal, {
        funnelFallback,
        workingState,
        assistantSettings,
      }));
  }

  const sanitized = sanitizeAssistantReply(candidateReply, {
    toolTrace: toolTraceFinal,
    workingState,
    assistantSettings,
  });
  let replyText = sanitized.text;
  let handoffToEvents = false;

  // Anti-loop final: se a resposta do LLM/fallback for a mesma pergunta do funil, quebra.
  if (
    !preReservationResult?.ok &&
    funnelActive &&
    !reservationFunnelIsComplete(workingState) &&
    replyText
  ) {
    const anti = breakRepeatedFunnelQuestion({
      nextQuestion: replyText,
      messageHistory,
      workingState,
      buildNextQuestion: buildNextFieldQuestion,
    });
    replyText = anti.replyText;
    workingState = anti.workingState;
    handoffToEvents = Boolean(anti.handoff);
  }

  return {
    replyText,
    workingState,
    toolTrace: toolTraceFinal,
    preReservationResult,
    guestListLink,
    artsToSend: collectArtsFromToolTrace(toolTraceFinal),
    handoffToEvents,
  };
    }
  );
  // Sábado no Justino e na Pracinha: a regra de assentos é explicada antes de fechar.
  return applySaturdaySeatingHeadsUp(turn, { establishmentId: context.lockedEstablishmentId });
}

module.exports = {
  runAgentTurn,
  buildOpenAiMessages,
  getReferenceDateIso,
  synthesizeReplyFromToolTrace,
  synthesizeAvailabilityFromToolResult,
  tryFaqFirstReply,
  sanitizeAssistantReply,
  looksLikeFakeReservationConfirmation,
  containsForbiddenAreaName,
  shouldPrioritizeFaqForCurrentTurn,
};
