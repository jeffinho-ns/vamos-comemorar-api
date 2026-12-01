'use strict';

const { loadActiveAssets } = require('../flyer/flyerService');
const {
  fold,
  looksLikeHousePhotoAsk,
  selectAssets,
  mapArtForSend,
} = require('../flyer/flyerAssetCatalog');
const {
  sameFunnelQuestion,
  lastAssistantText,
} = require('./funnelAntiLoop');

function detectPhotoSubjectLabel(userText) {
  const t = fold(userText);
  if (/\b(lounge|lounges)\b/.test(t)) return 'do lounge';
  if (/\b(quintal|descoberta|externa|ar livre)\b/.test(t)) return 'da área descoberta';
  if (/\b(coberta|interna)\b/.test(t)) return 'da área coberta';
  if (/\b(ape)\b/.test(t)) return 'do Apê';
  if (/\b(praca|pracinha)\b/.test(t)) return 'da Praça';
  if (/\b(salao|bistro|club|bar)\b/.test(t)) return 'do espaço';
  return 'da casa';
}

function buildHousePhotoReplyText({
  userText,
  arts,
  funnelActive = false,
  workingState = {},
  messageHistory = [],
  buildNextQuestion = null,
}) {
  const subject = detectPhotoSubjectLabel(userText);
  const count = Array.isArray(arts) ? arts.length : 0;
  const intro =
    count === 1
      ? `Claro! Tô te mandando uma foto ${subject} agora.`
      : `Claro! Tô te mandando algumas fotos ${subject} agora.`;

  if (!funnelActive || typeof buildNextQuestion !== 'function') {
    return intro;
  }

  const nextQ = String(buildNextQuestion(workingState) || '').trim();
  const lastAssistant = lastAssistantText(messageHistory);
  if (!nextQ || sameFunnelQuestion(nextQ, lastAssistant)) {
    return `${intro} Dá uma olhada e me fala o que achou pra eu seguir com a sua reserva.`;
  }

  return `${intro} Assim que der uma olhada, ${nextQ.charAt(0).toLowerCase()}${nextQ.slice(1)}`;
}

/**
 * Responde pedido explícito de foto/imagem da casa com as artes cadastradas
 * em `ai_flyers` (asset_kind = 'casa'), evitando que o funil engula o pedido
 * ou entre em loop repetindo a pergunta anterior.
 */
async function tryHousePhotoReply({
  pool,
  establishmentId,
  userText,
  workingState = {},
  messageHistory = [],
  funnelActive = false,
  buildNextQuestion = null,
}) {
  const estId = Number(establishmentId);
  if (!pool || !Number.isFinite(estId) || estId <= 0) return null;
  if (!looksLikeHousePhotoAsk(userText)) return null;

  let assets = [];
  try {
    assets = await loadActiveAssets(pool, estId, 'casa');
  } catch (error) {
    console.warn('[housePhotoFastPath] falha ao carregar imagens da casa:', error.message);
    return null;
  }

  if (!assets.length) return null;

  const picked = selectAssets({
    assets,
    kind: 'casa',
    query: userText,
    limit: 3,
  }).map(mapArtForSend);

  if (!picked.length) return null;

  const replyText = buildHousePhotoReplyText({
    userText,
    arts: picked,
    funnelActive,
    workingState,
    messageHistory,
    buildNextQuestion,
  });

  return {
    replyText,
    workingState,
    toolTrace: [
      {
        name: 'enviar_arte',
        args: { estabelecimento_id: estId, tipo: 'casa', consulta: userText },
        result: {
          ok: true,
          quantidade: picked.length,
          artes_para_enviar: picked,
        },
        auto: true,
      },
    ],
    artsToSend: picked,
    preReservationResult: null,
    guestListLink: null,
    housePhotoDirect: true,
  };
}

module.exports = {
  detectPhotoSubjectLabel,
  buildHousePhotoReplyText,
  tryHousePhotoReply,
};
