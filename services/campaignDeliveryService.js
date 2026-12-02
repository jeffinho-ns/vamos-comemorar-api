'use strict';

/**
 * Entrega de campanhas WhatsApp estilo "email marketing" (título + imagem + texto).
 *
 * Modos (campaign.send_mode):
 *   - session  : imagem + texto livre (só funciona na janela de 24h após inbound do cliente).
 *   - template : template Meta aprovado (marketing fora da janela / bases importadas).
 *   - auto     : session se estiver na janela; senão template (se meta_template_name configurado).
 *
 * Template Meta esperado (criar no WhatsApp Manager):
 *   Nome: WHATSAPP_CAMPAIGN_TEMPLATE_NAME (default agilizai_campanha_marketing)
 *   Categoria: MARKETING
 *   Header: IMAGE (dinâmico)
 *   Body: {{1}}  (título)  newline  {{2}}  (texto principal)
 *   Idioma: pt_BR
 */

const { sendMessage, sendImage, sendTemplateMessage } = require('./whatsappService');

const SESSION_WINDOW_HOURS = 24;

function defaultTemplateName() {
  return String(process.env.WHATSAPP_CAMPAIGN_TEMPLATE_NAME || 'agilizai_campanha_marketing').trim();
}

function defaultTemplateLanguage() {
  return String(process.env.WHATSAPP_CAMPAIGN_TEMPLATE_LANGUAGE || 'pt_BR').trim();
}

function campaignBodyText(campaign) {
  return String(campaign?.message_template || '').trim();
}

function campaignHeadline(campaign) {
  return String(campaign?.headline || campaign?.name || '').trim();
}

function campaignImageUrl(campaign) {
  const url = String(campaign?.image_url || '').trim();
  return url.startsWith('http') ? url : null;
}

function resolveSendMode(campaign) {
  const mode = String(campaign?.send_mode || 'auto').toLowerCase();
  if (mode === 'session' || mode === 'template') return mode;
  return 'auto';
}

function resolveTemplateName(campaign) {
  const fromCampaign = String(campaign?.meta_template_name || '').trim();
  return fromCampaign || defaultTemplateName();
}

function resolveTemplateLanguage(campaign) {
  return String(campaign?.meta_template_language || defaultTemplateLanguage()).trim() || 'pt_BR';
}

/** Legenda curta para imagem em modo session (limite Meta ~1024). */
function buildImageCaption(campaign) {
  const headline = campaignHeadline(campaign);
  const body = campaignBodyText(campaign);
  if (headline && body) return `${headline}\n\n${body}`.slice(0, 1024);
  return (headline || body).slice(0, 1024);
}

/**
 * Parâmetros {{1}}/{{2}} do template Meta não podem ter quebra de linha, tab
 * nem mais de 4 espaços seguidos (erro #132018).
 */
function sanitizeTemplateParameterText(value) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {5,}/g, '    ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Inbound importado (Wame/histórico Meta) não abre janela Cloud API. */
const SESSION_WINDOW_INBOUND_SQL = `
  m.direction = 'inbound'
  AND m.created_at > NOW() - INTERVAL '${SESSION_WINDOW_HOURS} hours'
  AND COALESCE(m.intent, '') <> 'WAME_HISTORY'
  AND COALESCE(m.raw_payload->>'source', '') NOT IN (
    'wame_coexistence_history',
    'wame_history'
  )
`;

async function isWithinSessionWindow(pool, waId, options = {}) {
  if (!pool) return false;

  const conversationId = Number(options.conversationId);
  if (Number.isFinite(conversationId) && conversationId > 0) {
    const byConversation = await pool.query(
      `SELECT 1
         FROM whatsapp_messages m
        WHERE m.conversation_id = $1
          AND ${SESSION_WINDOW_INBOUND_SQL}
        LIMIT 1`,
      [conversationId]
    );
    if (byConversation.rows.length > 0) return true;
  }

  const candidates = [
    ...new Set(
      [waId, options.alternateWaId, options.normalizedWaId]
        .map((value) => String(value || '').replace(/\D/g, ''))
        .filter((digits) => digits.length >= 12)
    ),
  ];
  if (candidates.length === 0) return false;

  const r = await pool.query(
    `SELECT 1
       FROM whatsapp_conversations cv
       JOIN whatsapp_messages m ON m.conversation_id = cv.id
      WHERE cv.wa_id = ANY($1::text[])
        AND ${SESSION_WINDOW_INBOUND_SQL}
      LIMIT 1`,
    [candidates]
  );
  return r.rows.length > 0;
}

function formatSaoPauloShort(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

async function closedWindowMessage(pool, conversationId) {
  const id = Number(conversationId);
  const tip =
    'Histórico antigo e mensagens mandadas pelo celular da casa não abrem essa janela. ' +
    'Peça um "oi" novo do cliente e responda em seguida pelo painel, ou continue pelo WhatsApp Business no celular.';
  if (!pool || !Number.isFinite(id) || id <= 0) {
    return `O cliente não falou nas últimas 24 horas. A Meta só libera texto livre no painel dentro desse prazo. ${tip}`;
  }
  const result = await pool.query(
    `SELECT created_at
       FROM whatsapp_messages
      WHERE conversation_id = $1
        AND direction = 'inbound'
        AND COALESCE(intent, '') <> 'WAME_HISTORY'
        AND COALESCE(raw_payload->>'source', '') NOT IN (
          'wame_coexistence_history',
          'wame_history'
        )
      ORDER BY created_at DESC
      LIMIT 1`,
    [id]
  );
  const when = formatSaoPauloShort(result.rows[0]?.created_at);
  if (!when) {
    return `Ainda não há mensagem nova deste cliente depois da conexão com a Meta. ${tip}`;
  }
  return `O cliente falou pela última vez em ${when}. Já passou de 24 horas, então a Meta bloqueia texto livre no painel. ${tip}`;
}

/**
 * Define session vs template. Bases importadas / sem conversa recente exigem template Meta.
 * @returns {Promise<'session'|'template'>}
 */
async function resolveEffectiveDeliveryMode(pool, campaign, waId) {
  const configuredMode = resolveSendMode(campaign);
  const templateName = resolveTemplateName(campaign);
  const inWindow = await isWithinSessionWindow(pool, waId);

  if (configuredMode === 'template') {
    if (!templateName) {
      throw new Error(
        'Campanha em modo template, mas meta_template_name não está configurado.'
      );
    }
    return 'template';
  }

  if (configuredMode === 'session') {
    if (inWindow) return 'session';
    if (templateName) return 'template';
    throw new Error(
      'Contato fora da janela de 24h (sem mensagem recente do cliente). ' +
        'Para marketing em massa, use modo Automático ou Template Meta com template aprovado na Meta.'
    );
  }

  // auto
  if (inWindow) return 'session';
  if (templateName) return 'template';
  throw new Error(
    'Contato fora da janela de 24h. Configure um template Meta aprovado ' +
      `(ex.: ${defaultTemplateName()}) e use send_mode=auto ou template.`
  );
}

/** Mensagem amigável a partir de erros da Graph API (Meta). */
function formatCampaignDeliveryError(error) {
  const responseBody = error?.responseBody;
  const metaError = responseBody?.error;
  const code = Number(metaError?.code);
  const detail = String(metaError?.message || error?.message || 'Erro ao enviar campanha').trim();

  if (code === 132001) {
    return `Template Meta não encontrado ou não aprovado. Verifique o nome "${defaultTemplateName()}" no WhatsApp Manager. Detalhe: ${detail}`;
  }
  if (code === 132000) {
    return `Template Meta com parâmetros incompatíveis (título/corpo/imagem). Confira se o template tem header IMAGE + body {{1}} e {{2}}. Detalhe: ${detail}`;
  }
  if (code === 132018) {
    return (
      'Texto da campanha inválido para template Meta: remova quebras de linha no título e no corpo ' +
      '(use um parágrafo contínuo; a formatação visual fica no template). Detalhe: ' +
      detail
    );
  }
  if (/janela de atendimento de 24h/i.test(detail)) {
    return (
      'A Wame não entregou: a janela de 24h está fechada neste número. ' +
      'Se o cliente acabou de escrever, tente de novo. Se a conversa for antiga, responda pelo celular do estabelecimento.'
    );
  }
  if (code === 131047 || code === 131026) {
    return (
      'A Meta bloqueou o envio: contato fora da janela de 24h ou número inválido. ' +
      'Use modo Template Meta para bases importadas. Detalhe: ' +
      detail
    );
  }
  if (code === 133010) {
    return `Número não autorizado no ambiente de testes da Meta. Detalhe: ${detail}`;
  }
  if (detail.includes('Falha ao enviar template')) {
    return `Falha no template Meta: ${detail}`;
  }
  if (detail.includes('Falha ao enviar imagem') || detail.includes('Falha ao enviar mensagem')) {
    return `Falha no envio livre (janela 24h): ${detail}`;
  }
  return detail;
}

function buildMetaTemplatePayload(campaign) {
  const templateName = resolveTemplateName(campaign);
  const language = resolveTemplateLanguage(campaign);
  const headline = sanitizeTemplateParameterText(campaignHeadline(campaign)) || ' ';
  const body = sanitizeTemplateParameterText(campaignBodyText(campaign)) || ' ';
  const imageUrl = campaignImageUrl(campaign);

  const components = [];

  if (imageUrl) {
    components.push({
      type: 'header',
      parameters: [{ type: 'image', image: { link: imageUrl } }],
    });
  }

  components.push({
    type: 'body',
    parameters: [
      { type: 'text', text: headline.slice(0, 1024) },
      { type: 'text', text: body.slice(0, 1024) },
    ],
  });

  return {
    name: templateName,
    language: { code: language },
    components,
  };
}

/**
 * Envia campanha rica para um contato.
 * @returns {{ mode: 'session'|'template', results: object[] }}
 */
async function deliverCampaignToContact(pool, campaign, contact) {
  const waId = String(contact?.wa_id || '').trim();
  if (!waId) throw new Error('Contato sem wa_id');

  const body = campaignBodyText(campaign);
  const imageUrl = campaignImageUrl(campaign);
  const headline = campaignHeadline(campaign);

  if (!body && !imageUrl) {
    throw new Error('Campanha sem texto nem imagem');
  }

  const mode = await resolveEffectiveDeliveryMode(pool, campaign, waId);

  const results = [];

  if (mode === 'session') {
    if (imageUrl) {
      const caption = buildImageCaption(campaign);
      const imgResult = await sendImage(waId, {
        link: imageUrl,
        caption: caption || undefined,
      });
      results.push({ type: 'image', response: imgResult });

      // Corpo longo: se caption truncou ou só título na imagem, manda texto separado quando couber.
      const fullText = [headline, body].filter(Boolean).join('\n\n');
      if (fullText.length > 1024 && body) {
        const textResult = await sendMessage(waId, body);
        results.push({ type: 'text', response: textResult });
      }
    } else if (body) {
      const text = headline ? `${headline}\n\n${body}` : body;
      const textResult = await sendMessage(waId, text);
      results.push({ type: 'text', response: textResult });
    }
    return { mode: 'session', results };
  }

  if (mode === 'template') {
    const template = buildMetaTemplatePayload(campaign);
    const tplResult = await sendTemplateMessage(waId, template);
    results.push({ type: 'template', response: tplResult, template_name: template.name });
    return { mode: 'template', results };
  }

  throw new Error(`Modo de envio inválido: ${resolveSendMode(campaign)}`);
}

/** Texto armazenado no histórico da conversa (preview no inbox). */
function campaignPreviewText(campaign) {
  const headline = campaignHeadline(campaign);
  const body = campaignBodyText(campaign);
  const imageUrl = campaignImageUrl(campaign);
  const parts = [];
  if (headline) parts.push(`[${headline}]`);
  if (imageUrl) parts.push('[imagem]');
  if (body) parts.push(body);
  return parts.join('\n') || '(campanha vazia)';
}

module.exports = {
  SESSION_WINDOW_HOURS,
  deliverCampaignToContact,
  resolveEffectiveDeliveryMode,
  formatCampaignDeliveryError,
  isWithinSessionWindow,
  closedWindowMessage,
  campaignPreviewText,
  buildMetaTemplatePayload,
  sanitizeTemplateParameterText,
  defaultTemplateName,
  defaultTemplateLanguage,
};
