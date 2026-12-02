'use strict';

const inbox = require('../whatsappInboxRepository');
const { sanitizeTemplateParameterText } = require('../campaignDeliveryService');
const { countBirthdayAudience, listBirthdayAudience, resolveBirthMonth } = require('./birthdayAudience');
const { JUSTINO_ESTABLISHMENT_ID } = require('./birthdayContactMapper');

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function yearMonthFor(month, year) {
  const m = resolveBirthMonth(month);
  const y = Number(year) || Number(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
    }).format(new Date())
  );
  return `${y}-${String(m).padStart(2, '0')}`;
}

function defaultBirthdayCopy(month) {
  const m = resolveBirthMonth(month);
  const nomes = [
    '', 'janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho',
    'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro',
  ];
  const mesNome = nomes[m] || 'este mês';
  return {
    name: `Aniversariantes ${mesNome} — Seu Justino`,
    headline: 'Aniversário no Seu Justino',
    messageTemplate:
      `Oi! Vi que seu aniversário é em ${mesNome} e preparei uma mesa especial pra você celebrar com a gente. Quer que eu te ajude a reservar?`,
  };
}

/**
 * Cria campanha + batch (queued) sem processar envios.
 * send_mode=template; audiência só opt-in + tag aniversario.
 */
async function prepareBirthdayCampaign(pool, options = {}) {
  const establishmentId = Number(options.establishmentId) || JUSTINO_ESTABLISHMENT_ID;
  const month = resolveBirthMonth(options.month);
  const yearMonth = yearMonthFor(month, options.year);
  const defaults = defaultBirthdayCopy(month);
  const rawCopy = options.copy || {};
  const imageUrl = String(options.imageUrl || '').trim();
  if (!imageUrl.startsWith('https://')) {
    throw httpError(
      400,
      'image_url HTTPS é obrigatório (template Meta com header IMAGE).'
    );
  }

  const copy = {
    name: sanitizeTemplateParameterText(rawCopy.name || '') || defaults.name,
    headline:
      sanitizeTemplateParameterText(rawCopy.headline || '') || defaults.headline,
    messageTemplate:
      sanitizeTemplateParameterText(rawCopy.messageTemplate || '')
      || defaults.messageTemplate,
  };

  const metaTemplateName = String(
    options.metaTemplateName
      || process.env.WHATSAPP_BIRTHDAY_TEMPLATE_NAME
      || process.env.WHATSAPP_CAMPAIGN_TEMPLATE_NAME
      || 'agilizai_campanha_marketing'
  ).trim();

  const monthTag = `aniversario-${String(month).padStart(2, '0')}`;

  const audienceCount = await countBirthdayAudience(pool, {
    establishmentId,
    month,
    requireOptIn: true,
    tagsAny: [monthTag],
  });

  const campaign = await inbox.createCampaign(pool, {
    establishmentId,
    name: copy.name,
    headline: copy.headline,
    messageTemplate: copy.messageTemplate,
    imageUrl,
    sendMode: 'template',
    metaTemplateName,
    metaTemplateLanguage: options.metaTemplateLanguage || 'pt_BR',
    targetFilters: {
      marketing_opt_in: true,
      // Tag do mês garante que o batch (buildCampaignAudience) não pegue outros meses.
      tags: [monthTag],
      birth_month: month,
    },
    userId: options.userId || null,
  });

  const chunkSize = Math.min(Math.max(Number(options.chunkSize) || 25, 1), 25);
  const delayMs = Math.min(Math.max(Number(options.delayMs) || 1000, 800), 15000);

  const batch = await inbox.createCampaignBatch(pool, {
    campaignId: campaign.id,
    totalPlanned: audienceCount.count,
    chunkSize,
    delayMs,
    startedBy: options.userId || null,
  });

  await pool.query(
    `INSERT INTO birthday_campaign_runs (
       establishment_id, year_month, campaign_id, batch_id, status, audience_count, meta, updated_at
     ) VALUES ($1, $2, $3, $4, 'prepared', $5, $6::jsonb, NOW())
     ON CONFLICT (establishment_id, year_month) DO UPDATE SET
       campaign_id = EXCLUDED.campaign_id,
       batch_id = EXCLUDED.batch_id,
       status = 'prepared',
       audience_count = EXCLUDED.audience_count,
       meta = EXCLUDED.meta,
       updated_at = NOW()
     RETURNING *`,
    [
      establishmentId,
      yearMonth,
      campaign.id,
      batch.id,
      audienceCount.count,
      JSON.stringify({
        month,
        meta_template_name: metaTemplateName,
        image_url: imageUrl,
        note: 'Batch criado em queued — painel Aniversário processa automaticamente.',
      }),
    ]
  );

  return {
    ok: true,
    yearMonth,
    birthMonth: month,
    audience: audienceCount,
    campaign,
    batch,
  };
}

async function previewBirthdayAudience(pool, options = {}) {
  return listBirthdayAudience(pool, {
    establishmentId: options.establishmentId || JUSTINO_ESTABLISHMENT_ID,
    month: options.month,
    requireOptIn: options.requireOptIn !== false,
    tagsAny: options.tagsAny || ['aniversario'],
    limit: options.limit || 200,
  });
}

module.exports = {
  yearMonthFor,
  defaultBirthdayCopy,
  prepareBirthdayCampaign,
  previewBirthdayAudience,
};
