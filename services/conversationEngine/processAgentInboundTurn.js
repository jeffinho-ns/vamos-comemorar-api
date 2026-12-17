const outboundGateway = require('../messaging/outboundGateway');
const inbox = require('../whatsappInboxRepository');
const { runAgentTurn, getReferenceDateIso } = require('../agent/agentService');
const { buildReservationDateHint } = require('../agent/reservationDateHint');
  const {
    parseReservationFieldsFromUserText,
    mergeContactHintsIntoWorkingState,
    prefixReplyWithContactName,
    resetReservationSlotOnHouseChange,
    dropAvailabilityIfSlotChanged,
    shouldHandoffLargeGroup,
    LARGE_GROUP_HANDOFF_REPLY,
  } = require('../agent/reservationFunnel');
const { looksLikeReservationIntent } = require('../agent/reservationDateHint');
const { isInformationalFaqTurn } = require('../agent/faqTopicCanonical');
const { evaluateWorkingStateSlot } = require('../agent/reservationSlotGuard');
const {
  shouldRefuseSecondCreate,
  secondCreateRefuseReply,
} = require('../agent/deterministicReservationClose');
const { buildAgentReservationOperatingBlock } = require('../agent/reservationOperatingContext');
const { resolveDateFromConversation } = require('../../nlp/dateResolver');
const { mergeWorkingState } = require('../agent/agentMemoryService');
const {
  getMemory,
  persistMemory,
  buildSummaryFromWorkingState,
} = require('../agent/agentMemoryService');
const { loadAiCatalogLight } = require('../whatsappReservationService');
const { prepareMessageHistoryForTurn } = require('../agent/contextWindow');
const { getMaxContextMessages } = require('../agent/openAiConfig');
const { buildGuestListSecondMessage } = require('../whatsappReservationService');
const {
  getProfileForPrompt,
  refreshProfileFromSources,
} = require('../operationalMemory/customerOperationalProfileService');
const {
  analyzeSentimentLead,
  buildPromptToneInstructions,
} = require('../sentimentEngine/sentimentLeadEngine');
const {
  mapRowsToOpenAIHistory,
  resolveEstablishmentForTurn,
  detectEstablishmentFromText,
  listMentionedEstablishments,
  buildHouseChoiceQuestion,
} = require('../conversationEngine/helpers');
const {
  classifyAgentRuntimeError,
  buildAgentRuntimeErrorMeta,
  shouldImmediateHumanHandoffOnAgentError,
} = require('./agentErrorPolicy');
const {
  getWhatsappDefaultEstablishmentId,
  resolveConversationHouseId,
} = require('./whatsappEstablishmentContext');
const {
  loadInboundAccessGate,
  loadActiveSettings: loadActiveAssistantSettings,
  pickStickerForText,
} = require('../agent/assistantSettingsService');
const {
  evaluateAssistantBehavior,
  shouldSendStickers,
  shouldIgnoreInstagramComments,
  handoffMessage,
} = require('../agent/assistantBehaviorRuntime');
const { loadIceBreakers, shouldOfferIceBreakers, appendIceBreakers } = require('../agent/iceBreakerService');
const { isHouseOpenNow } = require('../agent/reservationOperatingContext');
const { channelFromWaId, isInstagramWaId } = require('../instagram/instagramIdentity');
const { extractInstagramInbound } = require('../instagram/instagramWebhookParse');
const { sendFlyersForEvent, sendSelectedFlyers, loadActiveAssets } = require('../flyer/flyerService');
const {
  collectArtsFromToolTrace,
  looksLikeHousePhotoAsk,
  looksLikeDateFlyerAsk,
  selectAssets,
  mapArtForSend,
} = require('../flyer/flyerAssetCatalog');
const { isExplicitHumanRequest } = require('../aiService');
const { isOpenAiCircuitOpen, tripOpenAiCircuit } = require('../agent/openaiCircuitBreaker');
const { tryOfflineKnowledgeReply } = require('../agent/offlineKnowledgeService');
const {
  buildTimeoutFallbackReply,
  shouldUseTimeoutFallback,
} = require('../agent/solTimeoutFallback');
const B2B_THRESHOLD_PEOPLE = 60;
const NEUTRAL_HANDOFF_REPLY =
  'Recebi sua mensagem! Já passei seu atendimento para alguém da nossa equipe e em instantes você recebe a resposta por aqui.';
const B2B_KEYWORDS = /\b(locac[aã]o|loca[cç][aã]o|exclusiv[ao]|privativ[ao]|formatura|formaturas|evento\s+corporativo|corporativ[ao]|empresa|empresarial|confraterniza[cç][aã]o|workshop|congresso|festa\s+de\s+formatura)\b/i;

function isInstagramCommentPayload(payload) {
  const object = String(payload?.object || '').toLowerCase();
  const change = payload?.entry?.[0]?.changes?.[0] || {};
  const field = String(change.field || '').toLowerCase();
  if (object === 'instagram' && field.includes('comment')) return true;
  const value = change.value && typeof change.value === 'object' ? change.value : {};
  return Boolean(object === 'instagram' && (value.comment_id || value.comment));
}

function detectB2BIntent(text) {
  if (!text) return null;
  const normalized = String(text).toLowerCase();
  if (B2B_KEYWORDS.test(normalized)) return 'keyword';
  const partyMatch =
    normalized.match(/(\d{2,3})\s*(?:pessoas|convidados|gente|pax|hospedes|h[oó]spedes)/) ||
    normalized.match(/(?:para|pra|com)\s*~?\s*(\d{2,3})\s*pessoas/);
  if (partyMatch) {
    const n = Number(partyMatch[1]);
    if (Number.isFinite(n) && n > B2B_THRESHOLD_PEOPLE) return 'group_size';
  }
  return null;
}

function extractContactName(payload) {
  const instagram = extractInstagramInbound(payload);
  if (instagram?.contactName) return instagram.contactName;
  const entry = payload?.entry?.[0];
  const change = entry?.changes?.[0];
  const value = change?.value;
  return value?.contacts?.[0]?.profile?.name || null;
}

function emitInbox(app, payload) {
  const { emitInboxUpdate } = require('../../security/inboxRealtime');
  emitInboxUpdate(app?.get?.('socketio'), {
    type: payload?.type || 'refresh',
    establishmentId: payload?.conversation?.establishment_id || payload?.establishmentId,
  });
}

async function activateHumanTakeover(pool, waId, hours = 48, conversationId = null) {
  const safeHours = Number.isFinite(Number(hours)) && Number(hours) > 0 ? Number(hours) : 48;
  if (conversationId) {
    await pool.query(
      `UPDATE whatsapp_conversations
          SET human_takeover_until = NOW() + (($2::text || ' hours')::interval),
              updated_at = NOW()
        WHERE id = $1`,
      [conversationId, String(safeHours)]
    );
    return;
  }
  await pool.query(
    `UPDATE whatsapp_conversations
        SET human_takeover_until = NOW() + (($2::text || ' hours')::interval),
            updated_at = NOW()
      WHERE wa_id = $1`,
    [waId, String(safeHours)]
  );
}

async function sendOfflineKnowledgeFallback({
  pool,
  waId,
  persistOutbound,
  establishmentId,
  establishmentName,
  userText,
  messageHistory,
  meta = {},
  takeoverOnSuccess = false,
  handoffOnFailure = true,
  conversationId = null,
}) {
  const offlineResult = await tryOfflineKnowledgeReply(pool, {
    establishmentId,
    establishmentName,
    userText,
    messageHistory,
  });

  if (offlineResult.ok) {
    await outboundGateway.sendText(waId, offlineResult.text);
    if (takeoverOnSuccess) {
      await activateHumanTakeover(pool, waId, 48, conversationId);
    }
    await persistOutbound(offlineResult.text, 'OFFLINE_KNOWLEDGE', {
      source: 'offline_knowledge',
      topic: offlineResult.topic,
      packSource: offlineResult.source,
      usedSettings: offlineResult.usedSettings,
      ...meta,
    });
    console.log(
      `[agentEngine] resposta offline enviada waId=${waId} topic=${offlineResult.topic} source=${offlineResult.source} usedSettings=${Boolean(offlineResult.usedSettings)}`
    );
    return offlineResult;
  }

  if (handoffOnFailure) {
    await outboundGateway.sendText(waId, NEUTRAL_HANDOFF_REPLY);
    await activateHumanTakeover(pool, waId, 48, conversationId);
    await persistOutbound(NEUTRAL_HANDOFF_REPLY, 'HUMAN_REQUESTED', {
      source: 'offline_handoff',
      offlineReason: offlineResult.reason,
      ...meta,
    });
    console.warn(`[agentEngine] handoff offline waId=${waId} reason=${offlineResult.reason}`);
  }

  return offlineResult;
}

async function processAgentInboundTurn({
  pool,
  app,
  payload,
  incomingMessageText,
  waId,
  hintedEstablishmentId = null,
  pinnedEstablishmentId = null,
  skipInboundPersist = false,
}) {
  const incomingText = String(incomingMessageText || '').trim();
  if (!incomingText) {
    return;
  }

  let conversation = null;
  let inboundRow = null;

  try {
    const contactName = extractContactName(payload);
    conversation = await inbox.upsertConversation(pool, {
      waId,
      contactName,
      establishmentId: Number(hintedEstablishmentId) || null,
    });
    if (!skipInboundPersist) {
      inboundRow = await inbox.insertMessage(pool, {
        conversationId: conversation.id,
        direction: 'inbound',
        body: incomingText,
        rawPayload: payload,
      });
    }
    await inbox.upsertContact(pool, {
      waId,
      contactName,
      grantMarketingOptIn: true,
      sourceChannel: channelFromWaId(waId) === 'instagram' ? 'INSTAGRAM' : 'WHATSAPP',
    });
  } catch (persistError) {
    console.error('[agentEngine] persistência indisponível:', persistError.message);
    return;
  }

  const persistOutbound = async (bodyText, intentLabel, rawPayload = null) => {
    const saved = await inbox.insertMessage(pool, {
      conversationId: conversation.id,
      direction: 'outbound',
      body: bodyText,
      intent: intentLabel || 'AGENT_REPLY',
      suggestedReply: null,
      rawPayload,
    });
    emitInbox(app, {
      type: 'outbound',
      wa_id: waId,
      conversation: await inbox.getConversationByWaId(pool, waId),
      message: saved,
    });
  };

  emitInbox(app, {
    type: 'inbound',
    wa_id: waId,
    conversation,
    message: inboundRow,
    body: incomingText,
  });

  if (
    conversation?.human_takeover_until &&
    new Date(conversation.human_takeover_until) > new Date()
  ) {
    console.log('[agentEngine] Atendimento humano ativo — IA não responde até "Retornar para IA".');
    return;
  }

  // P1-D: cliente pediu humano explicitamente → ativa takeover ANTES de chamar
  // o LLM. Sem isso, a IA promete "vou te passar pro atendimento" e continua
  // respondendo no próximo turno (bug do Luccas, conv=716).
  if (isExplicitHumanRequest(incomingText)) {
    try {
      const handoffReply =
        'Claro! Já chamei alguém da equipe pra continuar com você por aqui. Em instantes você vai ser atendido por uma pessoa, beleza?';
      await outboundGateway.sendText(waId, handoffReply);
      const result = await pool.query(
        `UPDATE whatsapp_conversations
            SET human_takeover_until = NOW() + interval '48 hours',
                updated_at = NOW()
          WHERE id = $1
          RETURNING id`,
        [conversation.id]
      );
      console.log(
        `[agentEngine] takeover humano ativado por pedido explícito waId=${waId} conv=${result.rows[0]?.id || '?'}`
      );
      await persistOutbound(handoffReply, 'HUMAN_REQUESTED');
    } catch (handoffError) {
      console.error('[agentEngine] falha ao ativar takeover humano:', handoffError.message);
    }
    return;
  }

  // Eventos grandes/privativos agora seguem com a IA. Handoff só acontece
  // quando o cliente pede humano ou quando o operador assume no painel.
  const b2bReason = detectB2BIntent(incomingText);
  if (b2bReason) {
    console.log(`[agentEngine] intenção B2B detectada sem handoff automático (${b2bReason}) waId=${waId}`);
  }

  const memory = await getMemory(pool, conversation.id);
  let messageHistory = [{ role: 'user', content: incomingText }];
  try {
    const recent = await inbox.getRecentMessagesForContext(
      pool,
      conversation.id,
      getMaxContextMessages()
    );
    messageHistory = mapRowsToOpenAIHistory(recent);
    const lastMessage = messageHistory[messageHistory.length - 1];
    if (!lastMessage || lastMessage.role !== 'user' || lastMessage.content !== incomingText) {
      messageHistory.push({ role: 'user', content: incomingText });
    }
  } catch (_error) {
    messageHistory = [{ role: 'user', content: incomingText }];
  }

  let catalog = { establishmentsBlock: '', areasBlock: '', establishments: [] };
  try {
    catalog = await loadAiCatalogLight(pool);
  } catch (_error) {
    // ignore
  }

  const operationalProfile = await getProfileForPrompt(pool, waId);
  const sentiment = analyzeSentimentLead(incomingText, { collectedFields: memory.workingState });

  let contactLastEstablishmentId = null;
  let whatsappContact = null;
  try {
    whatsappContact = await inbox.getContactByWaId(pool, waId);
    const raw = Number(whatsappContact?.last_establishment_id);
    if (Number.isFinite(raw) && raw > 0) contactLastEstablishmentId = raw;
  } catch (_error) {
    // ignore
  }

  const historyPlainText = messageHistory.map((m) => m?.content || '').join(' ');
  const defaultWhatsappEstablishmentId = getWhatsappDefaultEstablishmentId();
  const phonePinned = Number(pinnedEstablishmentId);
  const housePinnedByLine = Number.isFinite(phonePinned) && phonePinned > 0;

  const mentionedHouses = listMentionedEstablishments(
    incomingText,
    catalog.establishments || []
  );
  const conversationEstablishmentId = resolveConversationHouseId({
    conversationEstablishmentId: conversation?.establishment_id || hintedEstablishmentId,
    contactLastEstablishmentId,
    mentionedId: mentionedHouses.length === 1 ? mentionedHouses[0] : null,
  });

  if (!housePinnedByLine && mentionedHouses.length > 1) {
    const choiceReply = buildHouseChoiceQuestion(incomingText, catalog.establishments || []);
    const nextState = { ...(memory.workingState || {}) };
    delete nextState.establishment_id;
    await persistMemory(pool, conversation.id, {
      workingState: nextState,
      contextSummary: memory.contextSummary || null,
    }).catch(() => {});
    await outboundGateway.sendText(waId, choiceReply);
    await persistOutbound(choiceReply, 'HOUSE_CHOICE');
    console.log(
      `[agentEngine] duas casas na mesma fala waId=${waId} mentioned=${mentionedHouses.join(',')}`
    );
    return;
  }

  const resolvedEstablishmentId = resolveEstablishmentForTurn({
    messageText: incomingText,
    messageHistory,
    establishments: catalog.establishments || [],
    lockedEstablishmentId: memory.workingState?.establishment_id || null,
    conversationEstablishmentId,
    collectedFields: memory.workingState || {},
  });
  const lockedEstablishmentId = housePinnedByLine
    ? phonePinned
    : resolvedEstablishmentId ||
    detectEstablishmentFromText(incomingText, catalog.establishments || []) ||
    detectEstablishmentFromText(historyPlainText, catalog.establishments || []) ||
    Number(memory.workingState?.establishment_id) ||
    conversationEstablishmentId ||
    (isInstagramWaId(waId) ? Number(hintedEstablishmentId) || null : defaultWhatsappEstablishmentId) ||
    null;

  const resolvedEstablishment = (catalog.establishments || []).find(
    (item) => Number(item.id) === Number(lockedEstablishmentId)
  );
  const lockedEstablishmentName = resolvedEstablishment?.name || 'HighLine';

  let assistantSettings = null;
  if (lockedEstablishmentId) {
    assistantSettings = await loadActiveAssistantSettings(pool, lockedEstablishmentId).catch(() => null);
    if (
      assistantSettings &&
      shouldIgnoreInstagramComments(assistantSettings) &&
      isInstagramCommentPayload(payload)
    ) {
      console.log(
        `[agentEngine] comentário Instagram ignorado establishment_id=${lockedEstablishmentId} waId=${waId}`
      );
      return;
    }
  }

  if (lockedEstablishmentId && waId) {
    try {
      await inbox.setConversationEstablishment(pool, waId, lockedEstablishmentId);
      await inbox.upsertContact(pool, {
        waId,
        lastEstablishmentId: lockedEstablishmentId,
        grantMarketingOptIn: true,
        sourceChannel: channelFromWaId(waId) === 'instagram' ? 'INSTAGRAM' : 'WHATSAPP',
      });
    } catch (_error) {
      // ignore
    }
  }

  // Kill-switch / modo piloto por casa (Configurações de IA).
  // Desligada = ninguém. Ligada + allow-list = só esses números. Ligada sem lista = todos.
  if (lockedEstablishmentId) {
    try {
      const accessGate = await loadInboundAccessGate(pool, lockedEstablishmentId);
      const senderDigits = String(waId || '').replace(/\D/g, '');
      if (accessGate && accessGate.aiGloballyEnabled === false) {
        console.log(
          `[agentEngine] IA desligada para establishment_id=${lockedEstablishmentId}; waId=${senderDigits} — sem resposta automática.`
        );
        return;
      }
      if (
        accessGate &&
        accessGate.aiGloballyEnabled !== false &&
        accessGate.allowedNumbers instanceof Set &&
        accessGate.allowedNumbers.size > 0 &&
        !isInstagramWaId(waId) &&
        !accessGate.allowedNumbers.has(senderDigits)
      ) {
        console.log(
          `[agentEngine] modo piloto ativo establishment_id=${lockedEstablishmentId}; número ${senderDigits} fora da allow-list — IA não responde.`
        );
        return;
      }
      const { shouldSilenceParkedCustomer } = require('../whatsapp/newCustomerAiGate');
      if (
        await shouldSilenceParkedCustomer(pool, {
          establishmentId: lockedEstablishmentId,
          conversationId: conversation?.id,
        })
      ) {
        console.log(
          `[agentEngine] conversa anterior ao corte establishment_id=${lockedEstablishmentId} waId=${senderDigits} — IA só atende número novo.`
        );
        return;
      }
    } catch (gateError) {
      console.warn('[agentEngine] falha ao avaliar gate de IA:', gateError.message);
    }
  }

  const stateAfterHouse = lockedEstablishmentId
    ? resetReservationSlotOnHouseChange(memory.workingState || {}, lockedEstablishmentId)
    : memory.workingState || {};
  const dateHint = buildReservationDateHint({
    userText: incomingText,
    referenceDateIso: getReferenceDateIso(),
    workingState: stateAfterHouse,
    messageHistory,
  });
  const textFieldPatch = parseReservationFieldsFromUserText(
    incomingText,
    stateAfterHouse,
    messageHistory
  );
  let workingStateForTurn = mergeContactHintsIntoWorkingState(
    mergeWorkingState(stateAfterHouse, dateHint.patch || {}, textFieldPatch),
    whatsappContact || {}
  );
  if (lockedEstablishmentId) {
    workingStateForTurn = mergeWorkingState(workingStateForTurn, {
      establishment_id: lockedEstablishmentId,
    });
  }
  workingStateForTurn = mergeWorkingState(workingStateForTurn, {
    source_channel: channelFromWaId(waId),
    wa_id: waId,
  });
  workingStateForTurn = dropAvailabilityIfSlotChanged(
    memory.workingState || {},
    workingStateForTurn
  );
  const memoryForTurn = {
    ...memory,
    workingState: workingStateForTurn,
  };

  const informationalSlotSkip =
    isInformationalFaqTurn(incomingText) && !looksLikeReservationIntent(incomingText) &&
    !(Number(lockedEstablishmentId) === 8 && textFieldPatch.reservation_time);
  const slotGuard = informationalSlotSkip
    ? { ok: true, skipped: true }
    : evaluateWorkingStateSlot(workingStateForTurn);
  if (!slotGuard.ok) {
    await persistMemory(pool, conversation.id, {
      workingState: workingStateForTurn,
      contextSummary: memory.contextSummary || null,
    }).catch(() => {});
    await outboundGateway.sendText(waId, slotGuard.replyText);
    await persistOutbound(slotGuard.replyText, 'SLOT_GUARD');
    console.log(
      `[agentEngine] slot recusado waId=${waId} reason=${slotGuard.reason} establishment_id=${workingStateForTurn.establishment_id}`
    );
    return;
  }

  if (shouldRefuseSecondCreate(workingStateForTurn, incomingText)) {
    const refuseReply = secondCreateRefuseReply(incomingText);
    await persistMemory(pool, conversation.id, {
      workingState: workingStateForTurn,
      contextSummary: memory.contextSummary || null,
    }).catch(() => {});
    await outboundGateway.sendText(waId, refuseReply);
    await persistOutbound(refuseReply, 'SECOND_CREATE_REFUSED');
    console.log(`[agentEngine] segunda reserva recusada waId=${waId}`);
    return;
  }

  if (shouldHandoffLargeGroup(incomingText, workingStateForTurn)) {
    try {
      await persistMemory(pool, conversation.id, {
        workingState: workingStateForTurn,
        contextSummary: memory.contextSummary || null,
      }).catch(() => {});
      await outboundGateway.sendText(waId, LARGE_GROUP_HANDOFF_REPLY);
      await activateHumanTakeover(pool, waId, 48, conversation.id);
      await persistOutbound(LARGE_GROUP_HANDOFF_REPLY, 'LARGE_GROUP_HANDOFF');
      console.log(
        `[agentEngine] handoff grupo grande waId=${waId} qty=${workingStateForTurn.quantidade_convidados}`
      );
    } catch (largeGroupError) {
      console.error('[agentEngine] falha no handoff de grupo grande:', largeGroupError.message);
    }
    return;
  }

  if (assistantSettings) {
    const afterHours = String(
      assistantSettings.behavior_config?.fora_horario_comportamento || 'padrao'
    ).trim();
    let houseIsOpen = true;
    if (afterHours && afterHours !== 'padrao') {
      houseIsOpen = await isHouseOpenNow(
        pool,
        lockedEstablishmentId,
        lockedEstablishmentName
      ).catch(() => true);
    }
    const behavior = evaluateAssistantBehavior({
      settings: assistantSettings,
      userText: incomingText,
      houseIsOpen,
    });
    if (behavior.action === 'silence') {
      console.log(
        `[agentEngine] silêncio fora de horário waId=${waId} establishment_id=${lockedEstablishmentId}`
      );
      return;
    }
    if (behavior.action === 'handoff' || (behavior.action === 'reply' && behavior.replyText)) {
      await persistMemory(pool, conversation.id, {
        workingState: workingStateForTurn,
        contextSummary: memory.contextSummary || null,
      }).catch(() => {});
      await outboundGateway.sendText(waId, behavior.replyText);
      if (behavior.action === 'handoff') {
        await activateHumanTakeover(pool, waId, 48, conversation.id);
      }
      await persistOutbound(
        behavior.replyText,
        behavior.action === 'handoff' ? 'HUMAN_REQUESTED' : 'AGENT_BEHAVIOR',
        { source: 'assistant_behavior', reason: behavior.reason }
      );
      console.log(
        `[agentEngine] comportamento ${behavior.reason} waId=${waId} action=${behavior.action}`
      );
      return;
    }
  }

  const temporalRequest = resolveDateFromConversation(incomingText, messageHistory);
  const focusDateIso = temporalRequest?.ok ? temporalRequest.iso :
    temporalRequest?.reason === 'month_requires_day' ? null :
    (memoryForTurn.workingState?.reservation_date || memoryForTurn.workingState?.pending_reservation_date_iso || null);

  const programQuestion = /\b(programa[cç][aã]o|atra[cç][aã]o|atra[cç][oõ]es|show|dj|m[uú]sica|banda)\b/i.test(incomingText);
  if (lockedEstablishmentId && programQuestion && temporalRequest?.reason === 'month_requires_day') {
    const reply = 'Qual dia desse mês você gostaria de consultar? Assim consigo verificar a programação da data certa.';
    await outboundGateway.sendText(waId, reply);
    await persistOutbound(reply, 'PROGRAM_DATE_CLARIFICATION');
    return;
  }
  // Preserve the legacy December guard until the hardcoded catalog is retired.
  if (Number(lockedEstablishmentId) === 8 && programQuestion &&
      /^\d{4}-\d{2}-\d{2}$/.test(String(focusDateIso || '')) &&
      !String(focusDateIso).startsWith('2026-12-')) {
    const { isFaqApplicable } = require('../agent/faqValidity');
    const [year, month, day] = String(focusDateIso).split('-');
    const result = await pool.query(
      "SELECT * FROM establishment_faq WHERE establishment_id = $1 AND is_active = TRUE AND (category = 'evento' OR topic ~* '(programa|musica|atra)')",
      [lockedEstablishmentId]
    ).catch(() => ({ rows: [] }));
    const confirmed = result.rows.some(row => {
      if (!String(row.answer || '').trim() || !isFaqApplicable(row, focusDateIso)) return false;
      if (row.validity_type && row.validity_type !== 'legacy') return true;
      const content = String(row.topic || '') + ' ' + String(row.answer || '');
      return content.includes(focusDateIso) || content.includes(day+'/'+month+'/'+year);
    });
    if (!confirmed) {
      const reply = 'Ainda não tenho a programação confirmada para ' + day + '/' + month + '/' + year + '. A confirmação precisa vir da equipe da casa.';
      await persistMemory(pool, conversation.id, {
        workingState: workingStateForTurn,
        contextSummary: memory.contextSummary || null,
      }).catch(() => {});
      await outboundGateway.sendText(waId, reply);
      await persistOutbound(reply, 'PROGRAM_CONFIRMATION_PENDING');
      return;
    }
  }

  let reservationOperatingBlock = '';
  if (lockedEstablishmentId && pool) {
    try {
      reservationOperatingBlock = await buildAgentReservationOperatingBlock(
        pool,
        lockedEstablishmentId,
        lockedEstablishmentName,
        focusDateIso
      );
    } catch (error) {
      console.warn('[agentEngine] regras operacionais indisponíveis:', error.message);
    }
  }

  if (isOpenAiCircuitOpen()) {
    try {
      await sendOfflineKnowledgeFallback({
        pool,
        waId,
        persistOutbound,
        establishmentId: lockedEstablishmentId,
        establishmentName: lockedEstablishmentName,
        userText: incomingText,
        messageHistory,
        meta: { circuitOpen: true },
        takeoverOnSuccess: false,
        handoffOnFailure: true,
        conversationId: conversation.id,
      });
    } catch (circuitFallbackError) {
      console.error('[agentEngine] falha no fallback offline (circuit open):', circuitFallbackError.message);
    }
    return;
  }

  let contextSummaryForTurn = memory.contextSummary || '';
  try {
    const prepared = await prepareMessageHistoryForTurn(messageHistory, contextSummaryForTurn, {
      pool,
    });
    messageHistory = prepared.messageHistory;
    contextSummaryForTurn = prepared.contextSummary;
    if (prepared.summarized) {
      await persistMemory(pool, conversation.id, {
        workingState: memoryForTurn.workingState,
        contextSummary: contextSummaryForTurn,
      }).catch(() => {});
    }
  } catch (prepError) {
    console.warn('[agentEngine] falha ao preparar janela de contexto:', prepError.message);
  }

  try {
    const agentResult = await runAgentTurn({
      pool,
      messageHistory,
      memory: memoryForTurn,
      context: {
        establishmentsBlock: catalog.establishmentsBlock,
        establishmentRulesBlock: catalog.establishmentRulesBlock,
        dateOverridesBlock: catalog.dateOverridesBlock,
        reservationOperatingBlock,
        assistantSettings,
        lockedEstablishmentId,
        lockedEstablishmentName,
        contextSummary: contextSummaryForTurn,
        workingStateSummary: buildSummaryFromWorkingState(memoryForTurn.workingState),
        reservationDateBlock: dateHint.promptBlock,
        emotionalState: sentiment.emotionalState,
        leadTemperature: sentiment.leadTemperature,
        toneInstructions: buildPromptToneInstructions(sentiment),
        operationalProfileSummary: operationalProfile.summary,
      },
      runtimeContext: {
        waId,
        conversationId: conversation.id,
        lockedEstablishmentId,
        contactName:
          whatsappContact?.contact_name ||
          conversation?.contact_name ||
          extractContactName(payload) ||
          null,
      },
    });

    await persistMemory(pool, conversation.id, {
      workingState: agentResult.workingState,
      contextSummary: contextSummaryForTurn,
    }).catch((memoryError) => {
      console.error('[agentEngine] falha ao persistir memória:', memoryError.message);
    });

    let replyText = prefixReplyWithContactName(agentResult.replyText, {
      messageHistory,
      contactName:
        whatsappContact?.contact_name ||
        conversation?.contact_name ||
        extractContactName(payload) ||
        '',
    });
    if (
      shouldOfferIceBreakers({
        settings: assistantSettings,
        userText: incomingText,
        messageHistory,
        channel: channelFromWaId(waId),
      })
    ) {
      const iceBreakers = await loadIceBreakers(pool, lockedEstablishmentId, channelFromWaId(waId)).catch(
        () => []
      );
      replyText = appendIceBreakers(replyText, iceBreakers);
    }
    agentResult.replyText = replyText;

    if (inboundRow?.id) {
      await inbox.updateInboundAiFields(pool, inboundRow.id, {
        intent: agentResult.preReservationResult ? 'PROCESS_RESERVATION' : 'AGENT_REPLY',
        suggestedReply: agentResult.replyText,
      });
    }

    await outboundGateway.sendText(waId, agentResult.replyText);

    let artsToSend = agentResult.artsToSend || collectArtsFromToolTrace(agentResult.toolTrace);
    if (!artsToSend.length && lockedEstablishmentId && !isInstagramWaId(waId)) {
      try {
        const assets = await loadActiveAssets(pool, lockedEstablishmentId);
        if (looksLikeHousePhotoAsk(incomingText)) {
          artsToSend = selectAssets({
            assets,
            kind: 'casa',
            query: incomingText,
            limit: 3,
          }).map(mapArtForSend);
        } else if (looksLikeDateFlyerAsk(incomingText)) {
          artsToSend = selectAssets({
            assets,
            kind: 'datas',
            query: incomingText,
            limit: 2,
          }).map(mapArtForSend);
        }
      } catch (artPickError) {
        console.warn('[agentEngine] seleção de artes falhou:', artPickError.message);
      }
    }
    if (artsToSend.length) {
      try {
        await sendSelectedFlyers(pool, app, {
          flyers: artsToSend,
          waId,
          conversation,
          event: 'sob_demanda',
        });
      } catch (artSendError) {
        console.warn('[agentEngine] envio de artes falhou:', artSendError.message);
      }
    }

    if (agentResult.handoffToEvents || agentResult.workingState?.needs_human_handoff) {
      await activateHumanTakeover(pool, waId, 48, conversation.id);
    }
    await persistOutbound(
      agentResult.replyText,
      agentResult.preReservationResult ? 'PROCESS_RESERVATION' : 'AGENT_REPLY'
    );
    console.log(
      `[agentEngine] resposta enviada waId=${waId} establishment_id=${lockedEstablishmentId || 'n/a'} faqFirst=${Boolean(agentResult.faqFirst)} intent=${agentResult.preReservationResult ? 'PROCESS_RESERVATION' : 'AGENT_REPLY'} chars=${agentResult.replyText.length} tools=${agentResult.toolTrace?.length || 0}`
    );

    // Figurinha opcional: enviada quando o gatilho cadastrado (aba Figurinhas)
    // bate com a mensagem do cliente ou a resposta da IA. Falha não interrompe.
    if (lockedEstablishmentId && shouldSendStickers(assistantSettings) && !isInstagramWaId(waId)) {
      try {
        const sticker = await pickStickerForText(
          pool,
          lockedEstablishmentId,
          `${incomingText} ${agentResult.replyText}`
        );
        if (sticker && (sticker.mediaId || sticker.link)) {
          await outboundGateway.sendSticker(waId, sticker);
          await persistOutbound('[figurinha]', 'STICKER');
        }
      } catch (stickerError) {
        console.warn('[agentEngine] falha ao enviar figurinha:', stickerError.message);
      }
    }

    // Flyer automático de reserva criada (aba Flyers). Best-effort.
    if (lockedEstablishmentId && agentResult.preReservationResult?.reservation) {
      try {
        await sendFlyersForEvent(pool, app, {
          establishmentId: lockedEstablishmentId,
          waId,
          event: 'reserva_criada',
          reservationId: agentResult.preReservationResult.reservation.id || null,
        });
      } catch (flyerError) {
        console.warn('[agentEngine] flyer reserva_criada falhou:', flyerError.message);
      }
    }

    if (
      agentResult.guestListLink &&
      agentResult.preReservationResult &&
      !String(agentResult.replyText || '').includes(agentResult.guestListLink)
    ) {
      const partySize = Number(
        agentResult.workingState?.quantidade_convidados ||
          agentResult.preReservationResult?.pre_reserva?.quantidade_pessoas ||
          0
      );
      const isBirthday =
        agentResult.workingState?.event_type === 'aniversario' ||
        agentResult.workingState?.is_birthday === true;
      const linkMsg = buildGuestListSecondMessage(agentResult.guestListLink, {
        birthdayDrink: isBirthday && partySize > 5,
      });
      await outboundGateway.sendText(waId, linkMsg);
      await persistOutbound(linkMsg, 'GUEST_LIST_LINK');
    } else if (agentResult.preReservationResult?.reservation) {
      console.warn(`[agentEngine] pré-reserva sem guest_list_link waId=${waId}`);
    }

    if (agentResult.preReservationResult?.reservation) {
      try {
        await refreshProfileFromSources(pool, waId);
      } catch (_error) {
        // ignore
      }
    }
  } catch (error) {
    const errorCode = classifyAgentRuntimeError(error);
    const errorMeta = buildAgentRuntimeErrorMeta(error, errorCode);
    console.error('[agentEngine] erro no turno do agente:', {
      waId,
      conversationId: conversation?.id || null,
      ...errorMeta,
      stack: error?.stack ? String(error.stack).slice(0, 500) : null,
    });
    let recentAgentErrors = 0;
    let lastOutboundIntent = null;

    try {
      const errCount = await pool.query(
        `SELECT COUNT(*)::int AS qtd
           FROM whatsapp_messages
          WHERE conversation_id = $1
            AND direction = 'outbound'
            AND intent = 'AGENT_ERROR'
            AND created_at > NOW() - interval '10 minutes'`,
        [conversation.id]
      );
      recentAgentErrors = Number(errCount.rows[0]?.qtd || 0);

      const lastOut = await pool.query(
        `SELECT intent
           FROM whatsapp_messages
          WHERE conversation_id = $1
            AND direction = 'outbound'
          ORDER BY created_at DESC
          LIMIT 1`,
        [conversation.id]
      );
      lastOutboundIntent = String(lastOut.rows[0]?.intent || '');
    } catch (obsError) {
      console.warn('[agentEngine] falha ao medir AGENT_ERROR recente:', obsError.message);
    }

    if (['OPENAI_QUOTA_EXCEEDED', 'OPENAI_MISSING_CREDENTIALS', 'OPENAI_AUTH'].includes(errorCode)) {
      tripOpenAiCircuit(errorCode);
    }

    const shouldEscalateToHuman =
      shouldImmediateHumanHandoffOnAgentError(errorCode) || errorCode === 'OPENAI_QUOTA_EXCEEDED';

    if (shouldUseTimeoutFallback(error)) {
      const timeoutReply = buildTimeoutFallbackReply(memoryForTurn?.workingState || {}, {});
      try {
        await persistMemory(pool, conversation.id, {
          workingState: memoryForTurn?.workingState || {},
          contextSummary: contextSummaryForTurn,
        }).catch(() => {});
        await outboundGateway.sendText(waId, timeoutReply);
        await persistOutbound(timeoutReply, 'AGENT_TIMEOUT_FALLBACK', {
          source: 'sol_timeout_fallback',
          ...errorMeta,
        });
        console.warn(`[agentEngine] fallback de timeout da Sol waId=${waId}`);
      } catch (timeoutSendError) {
        console.error('[agentEngine] falha ao enviar fallback de timeout:', timeoutSendError.message);
      }
      return;
    }

    // Mensagens neutras de propósito: o cliente não deve perceber falha técnica.
    const customHandoff =
      assistantSettings?.behavior_config?.chamar_humano_erro === true
        ? handoffMessage(assistantSettings)
        : null;
    const fallback =
      customHandoff ||
      'Recebi sua mensagem! Só um instante que um atendente da nossa equipe já continua seu atendimento por aqui.';

    try {
      const errorHandoffOnFailure = shouldEscalateToHuman;
      const offlineResult = await sendOfflineKnowledgeFallback({
        pool,
        waId,
        persistOutbound,
        establishmentId: lockedEstablishmentId,
        establishmentName: lockedEstablishmentName,
        userText: incomingText,
        messageHistory,
        meta: {
          source: 'agent_error_offline',
          recentAgentErrors,
          ...errorMeta,
        },
        takeoverOnSuccess: true,
        handoffOnFailure: errorHandoffOnFailure,
        conversationId: conversation.id,
      });

      if (offlineResult.ok) {
        console.warn(
          `[agentEngine] FAQ offline após erro waId=${waId} errCode=${errorCode} topic=${offlineResult.topic}`
        );
        return;
      }

      if (errorHandoffOnFailure) {
        console.warn(
          `[agentEngine] handoff após falha offline waId=${waId} errCode=${errorCode} reason=${offlineResult.reason}`
        );
        return;
      }

      if (shouldEscalateToHuman) {
        await outboundGateway.sendText(waId, customHandoff || NEUTRAL_HANDOFF_REPLY);
        await activateHumanTakeover(pool, waId, 48, conversation.id);
        await persistOutbound(customHandoff || NEUTRAL_HANDOFF_REPLY, 'HUMAN_REQUESTED', {
          source: 'agent_error_guard',
          recentAgentErrors,
          offlineReason: offlineResult.reason,
          ...errorMeta,
        });
        console.warn(
          `[agentEngine] takeover por AGENT_ERROR waId=${waId} errCode=${errorCode} recent=${recentAgentErrors}`
        );
        return;
      }

      await outboundGateway.sendText(waId, fallback);
      await persistOutbound(fallback, 'AGENT_ERROR', {
        source: 'agent_turn_catch',
        ...errorMeta,
      });
      console.warn(`[agentEngine] fallback enviado waId=${waId} errCode=${errorCode}`);
    } catch (_sendError) {
      console.error('[agentEngine] falha ao enviar fallback:', _sendError.message);
    }
  }
}

module.exports = {
  processAgentInboundTurn,
};
