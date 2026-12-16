class WhatsAppApiError extends Error {
  constructor(message, { status, responseBody, isTransient, code } = {}) {
    super(message);
    this.name = 'WhatsAppApiError';
    this.status = status;
    this.responseBody = responseBody;
    this.isTransient = Boolean(isTransient);
    if (code !== undefined && code !== null) {
      this.code = code;
    } else if (responseBody?.error?.code !== undefined) {
      this.code = responseBody.error.code;
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientWhatsAppFailure(status, responseBody) {
  if ([429, 500, 502, 503, 504].includes(Number(status))) return true;
  const error = responseBody?.error;
  if (error?.is_transient === true) return true;
  return [1, 2, 4, 17, 32, 341].includes(Number(error?.code));
}

async function postGraphMessage(payload, failureLabel, line = {}) {
  const accessToken = line.accessToken || process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = line.phoneNumberId || process.env.WHATSAPP_PHONE_NUMBER_ID;

  if (!accessToken) {
    throw new Error('WHATSAPP_ACCESS_TOKEN não definido no ambiente.');
  }

  if (!phoneNumberId) {
    throw new Error('WHATSAPP_PHONE_NUMBER_ID não definido no ambiente.');
  }

  const url = `https://graph.facebook.com/v20.0/${phoneNumberId}/messages`;
  const delaysMs = [0, 750, 2000];
  let lastError = null;

  for (let attempt = 0; attempt < delaysMs.length; attempt += 1) {
    if (delaysMs[attempt] > 0) {
      await sleep(delaysMs[attempt]);
    }

    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
    } catch (fetchError) {
      lastError = new WhatsAppApiError(`${failureLabel}: ${fetchError.message || fetchError}`, {
        status: 0,
        responseBody: null,
        isTransient: true,
      });

      if (attempt === delaysMs.length - 1) {
        throw lastError;
      }

      console.warn(
        `[whatsappService] ${failureLabel} falhou por rede; retry ${attempt + 1}/${delaysMs.length - 1}`,
        { error: fetchError.message || String(fetchError) }
      );
      continue;
    }

    const responseBody = await response.json().catch(() => ({}));

    if (response.ok) {
      return responseBody;
    }

    const isTransient = isTransientWhatsAppFailure(response.status, responseBody);
    lastError = new WhatsAppApiError(
      `${failureLabel}: ${response.status} ${JSON.stringify(responseBody)}`,
      {
        status: response.status,
        responseBody,
        isTransient,
      }
    );

    if (!isTransient || attempt === delaysMs.length - 1) {
      throw lastError;
    }

    console.warn(
      `[whatsappService] ${failureLabel} transitória; retry ${attempt + 1}/${delaysMs.length - 1}`,
      {
        status: response.status,
        code: responseBody?.error?.code,
        fbtrace_id: responseBody?.error?.fbtrace_id,
      }
    );
  }

  throw lastError || new Error(failureLabel);
}

function buildPublicWhatsAppErrorMessage(error) {
  if (error instanceof WhatsAppApiError && error.isTransient) {
    return 'WhatsApp temporariamente indisponível pela Meta. Tente enviar novamente em alguns segundos; este erro não pausa a IA automaticamente.';
  }
  return error?.message || 'Erro ao enviar mensagem no WhatsApp';
}

function isWhatsAppTransientError(error) {
  return error instanceof WhatsAppApiError && error.isTransient;
}

function outboundLineFor(to) {
  const { parseScopedWaId } = require('./whatsapp/whatsappPhoneLineService');
  const { currentWhatsappLine } = require('./whatsapp/whatsappLineContext');
  const scoped = parseScopedWaId(to);
  const current = currentWhatsappLine();
  return {
    to: scoped?.customer || to,
    phoneNumberId: current?.phoneNumberId || scoped?.phoneNumberId || null,
    accessToken: current?.accessToken || null,
  };
}

/**
 * Wame só quando o turno veio da Wame, ou quando o provider global é Wame
 * e esta casa ainda não tem linha Meta no contexto.
 * Linha Meta ativa (Cloud API / Embedded Signup) ganha do flag global,
 * para migrar uma casa sem derrubar as outras.
 */
function shouldSendViaWame() {
  const { isWameRequestActive } = require('./wame/wameContext');
  if (isWameRequestActive()) return true;
  const { currentWhatsappLine } = require('./whatsapp/whatsappLineContext');
  if (currentWhatsappLine()?.phoneNumberId) return false;
  const { isWameOutboundEnabled } = require('./wame/wameConfig');
  return isWameOutboundEnabled();
}

async function sendMessage(to, text, options = {}) {
  if (!to || typeof to !== 'string') {
    throw new Error('Parâmetro "to" inválido para envio de mensagem.');
  }

  if (!text || typeof text !== 'string') {
    throw new Error('Parâmetro "text" inválido para envio de mensagem.');
  }

  const { isInstagramWaId } = require('./instagram/instagramIdentity');
  if (isInstagramWaId(to)) {
    const { sendInstagramMessage } = require('./instagram/instagramService');
    return sendInstagramMessage(to, text);
  }

  if (shouldSendViaWame()) {
    const { sendText: sendWameText } = require('./wame/wameService');
    return sendWameText(to, text, options);
  }

  const line = outboundLineFor(to);
  return postGraphMessage(
    {
      messaging_product: 'whatsapp',
      to: line.to,
      type: 'text',
      text: {
        body: text,
      },
    },
    'Falha ao enviar mensagem no WhatsApp',
    line,
  );
}

async function sendTemplateMessage(to, template) {
  if (!to || typeof to !== 'string') {
    throw new Error('Parâmetro "to" inválido para envio de template.');
  }

  if (!template || typeof template !== 'object') {
    throw new Error('Parâmetro "template" inválido para envio de template.');
  }

  const line = outboundLineFor(to);
  return postGraphMessage(
    {
      messaging_product: 'whatsapp',
      to: line.to,
      type: 'template',
      template,
    },
    'Falha ao enviar template no WhatsApp',
    line,
  );
}

async function sendSticker(to, { mediaId, link } = {}) {
  if (!to || typeof to !== 'string') {
    throw new Error('Parâmetro "to" inválido para envio de figurinha.');
  }
  const sticker = mediaId ? { id: String(mediaId) } : link ? { link: String(link) } : null;
  if (!sticker) {
    throw new Error('Figurinha sem media_id nem URL.');
  }

  const line = outboundLineFor(to);
  return postGraphMessage(
    {
      messaging_product: 'whatsapp',
      to: line.to,
      type: 'sticker',
      sticker,
    },
    'Falha ao enviar figurinha no WhatsApp',
    line,
  );
}

async function sendImage(to, { mediaId, link, caption } = {}) {
  if (!to || typeof to !== 'string') {
    throw new Error('Parâmetro "to" inválido para envio de imagem.');
  }
  const image = mediaId ? { id: String(mediaId) } : link ? { link: String(link) } : null;
  if (!image) {
    throw new Error('Imagem sem media_id nem URL.');
  }
  if (caption && String(caption).trim()) {
    image.caption = String(caption).trim();
  }

  if (shouldSendViaWame() && link) {
    const { sendImage: sendWameImage } = require('./wame/wameService');
    return sendWameImage(to, { link, caption: image.caption || '' });
  }

  const line = outboundLineFor(to);
  return postGraphMessage(
    {
      messaging_product: 'whatsapp',
      to: line.to,
      type: 'image',
      image,
    },
    'Falha ao enviar imagem no WhatsApp',
    line,
  );
}

const META_MEDIA_UNAVAILABLE_CODE = 131052;

function parseMetaErrorBody(errBody) {
  try {
    const parsed = JSON.parse(errBody);
    return parsed?.error || null;
  } catch (_e) {
    return null;
  }
}

function isMediaUnavailableError(status, metaErr) {
  const code = Number(metaErr?.code);
  if (code === META_MEDIA_UNAVAILABLE_CODE) return true;
  if (status === 404 || status === 410) return true;
  return false;
}

function isTransientMediaFetchError(status, err) {
  if (err && (err.name === 'AbortError' || err.name === 'TimeoutError' || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT')) {
    return true;
  }
  if (status === 429 || (typeof status === 'number' && status >= 500)) {
    return true;
  }
  return false;
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Baixa uma mídia recebida via WhatsApp Cloud API.
 * Passo 1: GET /{mediaId} -> retorna URL temporária + mime_type.
 * Passo 2: GET dessa URL (com Bearer) -> binário.
 * Retorna { buffer, mimeType }.
 * Trata timeout, retry em falhas transitórias e classifica erro Meta 131052 (mídia indisponível).
 */
async function downloadMedia(mediaId, options = {}) {
  const { currentWhatsappLine } = require('./whatsapp/whatsappLineContext');
  const accessToken =
    options.accessToken ||
    currentWhatsappLine()?.accessToken ||
    process.env.WHATSAPP_ACCESS_TOKEN;
  if (!accessToken) {
    throw new Error('WHATSAPP_ACCESS_TOKEN não definido no ambiente.');
  }
  if (!mediaId) {
    throw new Error('mediaId é obrigatório para baixar mídia.');
  }

  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 15000;
  const maxRetries = Number.isInteger(options.maxRetries) ? Math.max(0, options.maxRetries) : 2;
  const retryDelayMs = Number(options.retryDelayMs) >= 0 ? Number(options.retryDelayMs) : 400;

  let lastError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const metaRes = await fetchWithTimeout(
        fetchImpl,
        `https://graph.facebook.com/v20.0/${mediaId}`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
        timeoutMs,
      );
      if (!metaRes.ok) {
        const errBody = await metaRes.text().catch(() => '');
        const metaErr = parseMetaErrorBody(errBody);
        const unavailable = isMediaUnavailableError(metaRes.status, metaErr);
        const err = new WhatsAppApiError(
          `Falha ao obter metadados da mídia: ${metaRes.status} ${errBody}`,
          {
            status: metaRes.status,
            code: metaErr?.code ?? null,
            raw: metaErr || errBody,
          },
        );
        err.mediaUnavailable = unavailable;
        if (!unavailable && isTransientMediaFetchError(metaRes.status, null) && attempt < maxRetries) {
          lastError = err;
          if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
          continue;
        }
        throw err;
      }

      const meta = await metaRes.json();
      if (!meta?.url) {
        const err = new WhatsAppApiError('Mídia sem URL retornada pela Meta.', { status: 404, code: META_MEDIA_UNAVAILABLE_CODE });
        err.mediaUnavailable = true;
        throw err;
      }

      const binRes = await fetchWithTimeout(
        fetchImpl,
        meta.url,
        { headers: { Authorization: `Bearer ${accessToken}` } },
        timeoutMs,
      );
      if (!binRes.ok) {
        const errBody = await binRes.text().catch(() => '');
        const metaErr = parseMetaErrorBody(errBody);
        const unavailable = isMediaUnavailableError(binRes.status, metaErr);
        const err = new WhatsAppApiError(
          `Falha ao baixar binário da mídia: ${binRes.status} ${errBody}`,
          {
            status: binRes.status,
            code: metaErr?.code ?? null,
            raw: metaErr || errBody,
          },
        );
        err.mediaUnavailable = unavailable;
        if (!unavailable && isTransientMediaFetchError(binRes.status, null) && attempt < maxRetries) {
          lastError = err;
          if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
          continue;
        }
        throw err;
      }

      const arrayBuffer = await binRes.arrayBuffer();
      return {
        buffer: Buffer.from(arrayBuffer),
        mimeType: meta.mime_type || binRes.headers.get('content-type') || 'application/octet-stream',
      };
    } catch (err) {
      if (err?.mediaUnavailable) throw err;
      if (isTransientMediaFetchError(err?.status, err) && attempt < maxRetries) {
        lastError = err;
        if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastError || new Error('Falha desconhecida ao baixar mídia da Meta.');
}

module.exports = {
  buildPublicWhatsAppErrorMessage,
  isWhatsAppTransientError,
  shouldSendViaWame,
  sendMessage,
  sendTemplateMessage,
  sendSticker,
  sendImage,
  downloadMedia,
  WhatsAppApiError,
};
