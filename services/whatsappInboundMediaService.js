/**
 * Captura de mídia (imagem) recebida no WhatsApp.
 * Baixa o binário da Graph API, hospeda no Cloudinary (pasta whatsapp-inbound)
 * e persiste como mensagem inbound para aparecer no box da conversa.
 * As mídias de conversa são expurgadas após 24h por um worker (economia de espaço).
 */
const inbox = require('./whatsappInboxRepository');
const cloudinaryService = require('./cloudinaryService');
const { downloadMedia } = require('./whatsappService');

function emitInbox(app, payload) {
  const { emitInboxUpdate } = require('../security/inboxRealtime');
  emitInboxUpdate(app?.get?.('socketio'), {
    type: payload?.type || 'refresh',
    establishmentId: payload?.establishmentId || payload?.establishment_id,
  });
}

function extractContactName(payload) {
  return payload?.entry?.[0]?.changes?.[0]?.value?.contacts?.[0]?.profile?.name || null;
}

/**
 * Lê o objeto de mídia da mensagem recebida. Hoje cobre imagem; outros tipos
 * podem ser adicionados depois (sticker/audio/document).
 */
function extractInboundMedia(payload) {
  const firstMessage = payload?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
  if (!firstMessage) return null;
  const img = firstMessage.image;
  if (img?.id) {
    return {
      kind: 'image',
      mediaId: String(img.id),
      mimeType: img.mime_type || 'image/jpeg',
      caption: typeof img.caption === 'string' ? img.caption : '',
    };
  }
  return null;
}

async function handleInboundMedia(pool, app, { waId, payload, media, deps = {} }) {
  if (!waId || !media?.mediaId) return null;

  const inboxRepo = deps.inbox || inbox;
  const downloader = deps.downloadMedia || downloadMedia;
  const uploader = deps.cloudinaryService || cloudinaryService;

  const contactName = extractContactName(payload);
  const conversation = await inboxRepo.upsertConversation(pool, { waId, contactName });

  let mediaUrl = null;
  let mediaMime = media.mimeType || null;
  let mediaPublicId = null;
  let mediaFailed = false;

  try {
    const { buffer, mimeType } = await downloader(media.mediaId);
    mediaMime = mimeType || media.mimeType || null;
    const ext = ((mediaMime || 'image/jpeg').split('/')[1] || 'jpg').split(';')[0];
    const fileName = `wpp_in_${waId}_${Date.now()}.${ext}`;

    const uploaded = await uploader.uploadFile(fileName, buffer, {
      folder: 'whatsapp-inbound',
    });
    mediaUrl = uploaded?.secureUrl || null;
    mediaPublicId = uploaded?.publicId || null;
  } catch (mediaErr) {
    mediaFailed = true;
    console.warn(
      `[inboundMedia] mídia indisponível/falha no download waId=${waId} mediaId=${media.mediaId} code=${mediaErr?.code ?? 'n/a'} status=${mediaErr?.status ?? 'n/a'} unavailable=${Boolean(mediaErr?.mediaUnavailable)}: ${mediaErr?.message}`,
    );
  }

  const fallbackBody = media.caption
    ? media.caption
    : mediaFailed
      ? '[Mídia indisponível na Meta]'
      : '';

  const saved = await inboxRepo.insertMessage(pool, {
    conversationId: conversation.id,
    direction: 'inbound',
    body: fallbackBody,
    messageType: mediaFailed ? 'text' : 'image',
    mediaUrl,
    mediaMime: mediaFailed ? null : mediaMime,
    mediaPublicId,
    rawPayload: payload,
  });

  try {
    await inboxRepo.upsertContact(pool, { waId, contactName, grantMarketingOptIn: true });
  } catch (e) {
    console.warn('[inboundMedia] upsertContact falhou:', e.message);
  }

  emitInbox(app, { type: 'inbound', establishmentId: conversation?.establishment_id });
  return saved;
}

module.exports = {
  extractInboundMedia,
  handleInboundMedia,
};
