const express = require('express');
const { withConversationLock } = require('../services/conversationLock');
const messageDedup = require('../services/whatsappMessageDedupRepository');
const { processInboundTurn } = require('../services/conversationEngine/processInboundTurn');
const { enqueueInboundTurn } = require('../infrastructure/queue/producers');
const { isQueueEnabled } = require('../infrastructure/queue/redisConnection');
const {
  extractInboundMedia,
  handleInboundMedia,
} = require('../services/whatsappInboundMediaService');

function extractMessageText(payload) {
  const entry = payload?.entry?.[0];
  const change = entry?.changes?.[0];
  const value = change?.value;
  const firstMessage = value?.messages?.[0];

  if (!firstMessage) return null;
  if (firstMessage?.text?.body) return firstMessage.text.body;
  if (firstMessage?.button?.text) return firstMessage.button.text;
  if (firstMessage?.interactive?.button_reply?.title) {
    return firstMessage.interactive.button_reply.title;
  }
  if (firstMessage?.interactive?.list_reply?.title) {
    return firstMessage.interactive.list_reply.title;
  }
  return null;
}

function extractSenderNumber(payload) {
  const entry = payload?.entry?.[0];
  const change = entry?.changes?.[0];
  const value = change?.value;
  const firstMessage = value?.messages?.[0];
  const firstContact = value?.contacts?.[0];
  return firstMessage?.from || firstContact?.wa_id || null;
}

function extractPhoneNumberId(payload) {
  const entry = payload?.entry?.[0];
  const change = entry?.changes?.[0];
  return change?.value?.metadata?.phone_number_id || null;
}

function extractMessageId(payload) {
  const entry = payload?.entry?.[0];
  const change = entry?.changes?.[0];
  const value = change?.value;
  const firstMessage = value?.messages?.[0];
  return firstMessage?.id ? String(firstMessage.id) : null;
}

function extractDeliveryStatus(payload) {
  const entry = payload?.entry?.[0];
  const change = entry?.changes?.[0];
  const value = change?.value;
  const firstStatus = value?.statuses?.[0];
  if (!firstStatus) return null;
  return {
    id: firstStatus.id || null,
    status: firstStatus.status || null,
    recipient_id: firstStatus.recipient_id || null,
    timestamp: firstStatus.timestamp || null,
    conversation_id: firstStatus?.conversation?.id || null,
    pricing_category: firstStatus?.pricing?.category || null,
    errors: Array.isArray(firstStatus.errors) ? firstStatus.errors : [],
  };
}

module.exports = (pool, app) => {
  const router = express.Router();

  router.get('/', (req, res) => {
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN;

    if (!verifyToken) {
      console.error('[WhatsApp webhook] WHATSAPP_VERIFY_TOKEN não definido no ambiente.');
      return res.status(500).send('Internal configuration error');
    }

    if (token === verifyToken && challenge) {
      return res.status(200).type('text/plain').send(challenge);
    }

    return res.status(403).send('Forbidden');
  });

  router.post('/', async (req, res) => {
    const payload = req.body;
    if (!payload || (typeof payload === 'object' && Object.keys(payload).length === 0)) {
      return res.sendStatus(200);
    }

    const { isInstagramPayload } = require('../services/instagram/instagramWebhookParse');
    if (isInstagramPayload(payload)) {
      try {
        const { processInstagramWebhook } = require('../services/instagram/processInstagramInbound');
        await processInstagramWebhook({ pool, app, payload });
      } catch (igError) {
        console.error('[WhatsApp webhook] falha no Direct do Instagram:', igError.message);
      }
      return res.sendStatus(200);
    }

    const webhookField = String(payload?.entry?.[0]?.changes?.[0]?.field || '');
    const { isPhoneReply, persistPhoneReply } = require('../services/wame/wamePhoneReply');
    if (webhookField === 'smb_message_echoes' || isPhoneReply(payload)) {
      try {
        await persistPhoneReply(pool, app, payload);
        console.log('[WhatsApp webhook] resposta do celular gravada no inbox');
      } catch (echoError) {
        console.error('[WhatsApp webhook] resposta do celular não gravada:', echoError.message);
      }
      return res.sendStatus(200);
    }
    if (webhookField === 'history') {
      try {
        const { persistHistoryPayload } = require('../services/wame/wameCoexistenceHistory');
        await persistHistoryPayload(pool, payload);
      } catch (historyError) {
        console.error('[WhatsApp webhook] histórico de coexistência não gravado:', historyError.message);
      }
      return res.sendStatus(200);
    }

    const incomingMessageText = extractMessageText(payload);
    const customerWaId = extractSenderNumber(payload);
    const metaPhoneNumberId = extractPhoneNumberId(payload);
    let phoneLine = null;
    if (metaPhoneNumberId) {
      try {
        const { findActiveByPhoneNumberId } = require('../services/whatsapp/whatsappPhoneLineService');
        phoneLine = await findActiveByPhoneNumberId(pool, metaPhoneNumberId);
      } catch (lineError) {
        console.warn('[WhatsApp webhook] linha da casa indisponível:', lineError.message);
      }
    }
    const { scopeCustomerWaId, toLineContext } = require('../services/whatsapp/whatsappPhoneLineService');
    const { runWithWhatsappLine } = require('../services/whatsapp/whatsappLineContext');
    const lineContext = toLineContext(phoneLine);
    // Linha Meta da casa: mantém wa_id simples (igual histórico/eco do celular).
    // Prefixo waba: só quando não há establishment_id na linha.
    const customerDigits = customerWaId
      ? String(customerWaId).replace(/\D/g, '')
      : '';
    const waId = customerDigits
      ? lineContext?.establishmentId
        ? customerDigits
        : scopeCustomerWaId(
            customerDigits,
            lineContext?.phoneNumberId || null,
            process.env.WHATSAPP_PHONE_NUMBER_ID,
          )
      : null;
    const pinnedEstablishmentId = lineContext?.establishmentId || null;
    if (pinnedEstablishmentId) {
      console.log(
        `[WhatsApp webhook] número da casa establishment_id=${pinnedEstablishmentId} phone_number_id=${lineContext.phoneNumberId}`,
      );
    }
    const wamid = extractMessageId(payload);
    const statusEvent = extractDeliveryStatus(payload);

    if (statusEvent) {
      const base =
        `[WhatsApp webhook] delivery status=${statusEvent.status || 'unknown'} ` +
        `wamid=${statusEvent.id || 'sem-id'} recipient=${statusEvent.recipient_id || 'desconhecido'} ` +
        `conversation=${statusEvent.conversation_id || 'n/a'} pricing=${statusEvent.pricing_category || 'n/a'}`;
      if (statusEvent.errors.length > 0 || statusEvent.status === 'failed') {
        console.warn(`${base} errors=${JSON.stringify(statusEvent.errors)}`);
      } else {
        console.log(base);
      }
    }

    // Imagem recebida: baixa da Meta, hospeda e salva no box (não aciona a IA).
    // A mídia é expurgada após 24h por um worker de manutenção.
    const inboundMedia = extractInboundMedia(payload);
    if (inboundMedia && waId) {
      try {
        const dedupResult = await messageDedup.claimInboundMessage(pool, wamid, waId);
        if (dedupResult.duplicate) {
          console.log('[WhatsApp webhook] mídia duplicada ignorada:', wamid);
          return res.sendStatus(200);
        }
      } catch (dedupError) {
        console.warn('[WhatsApp webhook] deduplicação (mídia) indisponível:', dedupError.message);
      }
      try {
        await runWithWhatsappLine(lineContext, () =>
          handleInboundMedia(pool, app, { waId, payload, media: inboundMedia }),
        );
        console.log(`[WhatsApp webhook] imagem recebida salva waId=${waId} wamid=${wamid || 'sem-id'}`);
      } catch (mediaError) {
        console.error('[WhatsApp webhook] falha ao processar imagem recebida:', mediaError.message);
      }
      return res.sendStatus(200);
    }

    if (!incomingMessageText || !waId) {
      return res.sendStatus(200);
    }

    try {
      const dedupResult = await messageDedup.claimInboundMessage(pool, wamid, waId);
      if (dedupResult.duplicate) {
        console.log('[WhatsApp webhook] wamid duplicado ignorado:', wamid);
        return res.sendStatus(200);
      }
    } catch (dedupError) {
      console.warn('[WhatsApp webhook] deduplicação indisponível:', dedupError.message);
    }

    try {
      if (isQueueEnabled() && process.env.BULLMQ_WEBHOOK_INLINE !== 'true') {
        const enqueueResult = await enqueueInboundTurn({
          waId,
          wamid,
          payload,
          incomingMessageText,
          hintedEstablishmentId: pinnedEstablishmentId,
          pinnedEstablishmentId,
          phoneNumberId: lineContext?.phoneNumberId || null,
        });
        if (enqueueResult.enqueued) {
          console.log(
            `[WhatsApp webhook] turno enfileirado waId=${waId} wamid=${wamid || 'sem-id'} job=${enqueueResult.jobId}`
          );
          return res.sendStatus(200);
        }
        console.warn(
          `[WhatsApp webhook] fila indisponível; processando inline waId=${waId} wamid=${wamid || 'sem-id'} motivo=${enqueueResult.reason || 'desconhecido'}`
        );
      }

      const startedAt = Date.now();
      await runWithWhatsappLine(lineContext, () =>
        withConversationLock(pool, waId, async () => {
          await processInboundTurn({
            pool,
            app,
            payload,
            incomingMessageText,
            waId,
            hintedEstablishmentId: pinnedEstablishmentId,
            pinnedEstablishmentId,
          });
        }),
      );
      console.log(
        `[WhatsApp webhook] turno inline concluído waId=${waId} wamid=${wamid || 'sem-id'} ms=${Date.now() - startedAt}`
      );
    } catch (lockError) {
      console.error('[WhatsApp webhook] erro no lock/fila da conversa:', lockError.message);
    }

    return res.sendStatus(200);
  });

  return router;
};
