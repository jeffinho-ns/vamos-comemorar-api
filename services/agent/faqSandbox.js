'use strict';

const { resolveDateFromConversation } = require('../../nlp/dateResolver');
const { isFaqApplicable } = require('./faqValidity');
const { isInformationalFaqTurn } = require('./faqTopicCanonical');
const {
  detectRelevantFaqTopics,
  generateFaqGroundedReply,
  invalidateFaqCache,
  loadRelevantFaqsForEstablishment,
  loadFaqsMatchingDateMention,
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
} = require('./faqAnswerRole');
const { loadActiveAssets } = require('../flyer/flyerService');
const { looksLikeHousePhotoAsk, selectAssets, mapArtForSend } = require('../flyer/flyerAssetCatalog');
const CONFIRM_LATER = /confirmar com a equipe/i;

function formatSandboxDate(isoDate) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || '').trim());
  if (!match) return '';
  return `${match[3]}/${match[2]}/${match[1]}`;
}

function formatSandboxTime(value) {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value || '').trim());
  if (!match) return '';
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return '';
  return `${match[1]}:${match[2]}`;
}

function buildSandboxQuestion(message, simulatedDate, simulatedTime) {
  const question = String(message || '').trim();
  if (!question) return '';
  const now = new Date();
  const dateLabel = formatSandboxDate(simulatedDate) || new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo' }).format(now);
  const timeLabel = formatSandboxTime(simulatedTime) || (formatSandboxDate(simulatedDate) ? '12:00' : new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now));
  if (dateLabel && timeLabel) return `Hoje é ${dateLabel}, agora são ${timeLabel}. ${question}`;
  return `Agora são ${timeLabel}. ${question}`;
}

function summarizeFaqRead(entries, focusTopic) {
  const sources = (entries || [])
    .filter((entry) => entry && !entry.fallback && entry.topic)
    .map((entry) => String(entry.topic));
  const focus = String(focusTopic || '').trim();
  return {
    sources,
    readFocus: !focus || sources.includes(focus),
  };
}

async function loadActiveFaqByTopic(pool, establishmentId, topic, targetDate) {
  const result = await pool.query(
    `SELECT *
       FROM establishment_faq
      WHERE establishment_id = $1
        AND topic = $2
        AND is_active = TRUE
        AND COALESCE(TRIM(answer), '') <> ''
      LIMIT 1`,
    [establishmentId, topic],
  );
  const row = result.rows[0];
  if (!row?.answer || !isFaqApplicable(row, targetDate)) return null;
  return {
    topic: String(row.topic),
    answer: String(row.answer).trim(),
    updatedAt: row.updated_at ? new Date(row.updated_at).getTime() : 0,
  };
}

function pinFocusedFaq(entries, focused) {
  if (!focused) return entries;
  return [focused, ...(entries || []).filter((entry) => entry.topic !== focused.topic)];
}

/**
 * Responde com o texto cadastrado da casa, sem WhatsApp e sem criar reserva.
 */
async function runFaqReadTest(pool, input = {}) {
  const establishmentId = Number(input.establishmentId);
  const question = buildSandboxQuestion(input.message, input.simulatedDate, input.simulatedTime);
  const focusTopic = String(input.focusTopic || '').trim();
  const history = (Array.isArray(input.history) ? input.history : [])
    .slice(-6)
    .map((item) => ({
      role: item?.role === 'assistant' ? 'assistant' : 'user',
      content: String(item?.content || '').trim().slice(0, 800),
    }))
    .filter((item) => item.content);

  if (!Number.isFinite(establishmentId) || establishmentId <= 0) {
    throw new Error('Estabelecimento inválido.');
  }
  if (!question) {
    throw new Error('Digite uma pergunta como se fosse o cliente.');
  }

  invalidateFaqCache(establishmentId);
  // Busca e escolha usam a pergunta crua: o prefixo de data/hora simulada não é assunto.
  const customerText = String(input.message || '').trim();
  const informational = isInformationalFaqTurn(customerText);
  const temporal = resolveDateFromConversation(customerText, history, { referenceDateIso: input.simulatedDate });
  if (temporal.reason === 'month_requires_day' && /\b(programa[cç][aã]o|atra[cç][aã]o|atra[cç][oõ]es|show|dj|m[uú]sica|banda)\b/i.test(customerText)) {
    return { reply: 'Qual dia desse mês você gostaria de consultar? Assim consigo verificar a programação da data certa.', sources: [], readFocus: false, informational: true, usedModel: false, verbatim: false };
  }

  if (!focusTopic && looksLikeHousePhotoAsk(customerText)) {
    const houseAssets = await loadActiveAssets(pool, establishmentId, 'casa').catch(() => []);
    if (houseAssets.length) {
      const picked = selectAssets({
        assets: houseAssets,
        kind: 'casa',
        query: customerText,
        limit: 3,
      }).map(mapArtForSend);
      if (picked.length) {
        const labels = picked.map((art) => art.title || art.caption || `#${art.id}`).join(', ');
        return {
          reply: `Claro! Tô te mandando ${picked.length === 1 ? 'uma foto' : `${picked.length} fotos`} agora. (No WhatsApp envia as imagens: ${labels})`,
          sources: ['ai_flyers:casa'],
          readFocus: true,
          informational: true,
          usedModel: false,
          verbatim: false,
          artsToSend: picked,
        };
      }
    }
  }
  // Mesmo caminho do WhatsApp com reserva em andamento (o mais restrito).
  const topicHints = detectRelevantFaqTopics(customerText, history, {
    establishmentId,
    funnelActive: true,
  });
  const loaded = await loadRelevantFaqsForEstablishment(pool, establishmentId, topicHints, {
    funnelActive: true,
    userText: customerText,
    extraTopics: focusTopic ? [focusTopic] : [],
    messageHistory: history,
    referenceDateIso: input.simulatedDate,
  });
  const dated = await loadFaqsMatchingDateMention(pool, establishmentId, customerText, history, { referenceDateIso: input.simulatedDate });
  // Only pin permanent/legacy cards here; dated cards must pass the date retrieval path.
  const focused = focusTopic ? (dated.find(entry => entry.topic === focusTopic) || await loadActiveFaqByTopic(pool, establishmentId, focusTopic, null)) : null;
  const entries = pinFocusedFaq([...dated, ...loaded.filter(entry => !dated.some(d => d.topic === entry.topic))], focused);
  const reading = summarizeFaqRead(entries, focusTopic);
  const grounded = focused ? [focused] : entries.filter((entry) => !entry.fallback);

  if (!grounded.length) {
    return {
      reply:
        'Não encontrei essa informação na base desta casa. No WhatsApp a Sol diria que vai confirmar com a equipe.',
      sources: [],
      readFocus: reading.readFocus,
      informational,
      usedModel: false,
      verbatim: false,
    };
  }

  const selected = selectDirectFaqEntries(grounded, customerText, { focusTopic, topicHints });
  const focusWeekday = detectConversationWeekday({
    userText: customerText,
    history,
    focusIso: String(input.simulatedDate || '').trim(),
  });
  const analyzedSelected = selected.map((entry) => ({
    entry,
    analysis: analyzeFaqAnswer(entry.answer),
  }));
  const instructionCards = analyzedSelected
    .filter((item) => item.analysis.role === 'instruction')
    .map((item) => item.entry);
  const instructionOnly =
    analyzedSelected.length > 0 && instructionCards.length === analyzedSelected.length;
  const needsReferenceAi =
    !instructionOnly && analyzedSelected.some((item) => item.analysis.needsAi);

  let composed;
  let answerRole = 'reply';
  if (instructionOnly) {
    answerRole = 'instruction';
    composed = await executeFaqInstruction({
      cards: instructionCards,
      userText: question,
      history,
      establishmentName: '',
      focusWeekday,
      pool,
      establishmentId,
    });
  } else if (needsReferenceAi) {
    answerRole = 'reference';
    const referenceCards = analyzedSelected
      .filter((item) => item.analysis.role !== 'instruction')
      .map((item) => item.entry);
    composed = await composeFaqReferenceReply({
      cards: referenceCards.length ? referenceCards : selected,
      userText: question,
      history,
      establishmentName: '',
      focusWeekday,
      pool,
      establishmentId,
    });
  } else if (selected.length) {
    answerRole = 'reply';
    composed = {
      text: analyzedSelected
        .filter((item) => item.analysis.canSendDirectly)
        .map((item) => customerFacingFaqText(item.entry.answer))
        .filter(Boolean)
        .join('\n\n'),
      usedModel: false,
    };
  } else {
    answerRole = 'reference';
    // Assunto só no corpo da ficha (ex.: feijoada dentro de "Informações de domingo"):
    // no WhatsApp a Sol monta a frase com a IA a partir dessas fichas.
    composed = await composeFromFaqBody({ question, grounded, history, pool, establishmentId });
  }
  const reply = String(composed.text || '').trim();
  if (!reply) {
    return {
      reply:
        'Não encontrei essa informação na base desta casa. No WhatsApp a Sol diria que vai confirmar com a equipe.',
      sources: reading.sources,
      readFocus: false,
      informational,
      usedModel: false,
      verbatim: false,
      instruction: false,
      role: answerRole,
    };
  }

  return {
    reply,
    sources: reading.sources,
    readFocus: reading.readFocus && !CONFIRM_LATER.test(reply),
    informational,
    usedModel: composed.usedModel,
    verbatim: answerRole === 'reply' && !composed.usedModel,
    instruction: instructionOnly,
    reference: answerRole === 'reference',
    role: answerRole,
  };
}

async function composeFromFaqBody({ question, grounded, history, pool, establishmentId }) {
  try {
    const text = await generateFaqGroundedReply({
      userQuestion: question,
      faqEntries: grounded,
      messageHistory: history,
      pool,
      establishmentId,
    });
    return { text, usedModel: true };
  } catch (error) {
    console.warn('[faqSandbox] resposta pelo corpo da ficha indisponível:', error.message);
    return { text: '', usedModel: false };
  }
}

module.exports = {
  formatSandboxTime,
  buildSandboxQuestion,
  pinFocusedFaq,
  summarizeFaqRead,
  runFaqReadTest,
};
