'use strict';

const {
  findActiveByEstablishmentId,
  toLineContext,
} = require('../whatsapp/whatsappPhoneLineService');
const { runWithWhatsappLine } = require('../whatsapp/whatsappLineContext');

/**
 * Roda o envio de campanha no contexto da linha Meta da casa.
 * Sem isso, sendTemplate/sendImage caem no WHATSAPP_PHONE_NUMBER_ID global.
 */
async function withCampaignLine(pool, campaign, fn) {
  const establishmentId = Number(campaign?.establishment_id);
  if (!Number.isFinite(establishmentId) || establishmentId <= 0) {
    const error = new Error('Campanha sem establishment_id — não dá para escolher o número remetente.');
    error.statusCode = 400;
    throw error;
  }

  const row = await findActiveByEstablishmentId(pool, establishmentId);
  const lineContext = toLineContext(row);
  if (!lineContext?.phoneNumberId) {
    const error = new Error(
      `Casa ${establishmentId} sem linha WhatsApp ativa em whatsapp_phone_lines. Cadastre o Phone number ID no admin antes de disparar.`
    );
    error.statusCode = 400;
    throw error;
  }

  return runWithWhatsappLine(lineContext, () => fn(lineContext));
}

module.exports = {
  withCampaignLine,
};
