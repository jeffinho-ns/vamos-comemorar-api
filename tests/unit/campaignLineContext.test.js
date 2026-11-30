'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { withCampaignLine } = require('../../services/campaigns/campaignLineContext');
const { currentWhatsappLine } = require('../../services/whatsapp/whatsappLineContext');

test('withCampaignLine exige establishment_id', async () => {
  await assert.rejects(
    () => withCampaignLine({}, {}, async () => {}),
    /establishment_id/
  );
});

test('withCampaignLine exige linha ativa', async () => {
  const pool = {
    async query() {
      return { rows: [] };
    },
  };
  await assert.rejects(
    () => withCampaignLine(pool, { establishment_id: 1 }, async () => {}),
    /whatsapp_phone_lines/
  );
});

test('withCampaignLine injeta phoneNumberId no AsyncLocalStorage', async () => {
  const pool = {
    async query() {
      return {
        rows: [
          {
            establishment_id: 1,
            phone_number_id: '999888777',
            access_token: 'tok',
            is_active: true,
          },
        ],
      };
    },
  };

  let seen = null;
  await withCampaignLine(pool, { establishment_id: 1 }, async () => {
    seen = currentWhatsappLine();
  });

  assert.equal(seen.phoneNumberId, '999888777');
  assert.equal(seen.accessToken, 'tok');
});
