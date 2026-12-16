'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { runWithHouseOutbound } = require('../../services/whatsapp/houseOutboundContext');
const { shouldSendViaWame } = require('../../services/whatsappService');
const { currentWhatsappLine } = require('../../services/whatsapp/whatsappLineContext');

function poolWithLine(row) {
  return { query: async () => ({ rows: row ? [row] : [] }) };
}

describe('runWithHouseOutbound', () => {
  it('casa com linha Meta sai pela Cloud API mesmo com Wame forçada', async () => {
    const prev = process.env.WHATSAPP_OUTBOUND_PROVIDER;
    process.env.WHATSAPP_OUTBOUND_PROVIDER = 'wame';
    try {
      const pool = poolWithLine({
        establishment_id: 1,
        phone_number_id: '486130101248360',
        access_token: 'tok',
        is_active: true,
      });
      const seen = await runWithHouseOutbound(pool, 1, { enabled: true, instanceId: 'justinoKey' }, () => ({
        viaWame: shouldSendViaWame(),
        line: currentWhatsappLine(),
      }));
      assert.equal(seen.viaWame, false);
      assert.equal(seen.line.phoneNumberId, '486130101248360');
      assert.equal(seen.line.accessToken, 'tok');
    } finally {
      if (prev == null) delete process.env.WHATSAPP_OUTBOUND_PROVIDER;
      else process.env.WHATSAPP_OUTBOUND_PROVIDER = prev;
    }
  });

  it('casa sem linha Meta continua na Wame', async () => {
    const seen = await runWithHouseOutbound(poolWithLine(null), 7, { enabled: true, instanceId: 'highlineKey' }, () =>
      shouldSendViaWame()
    );
    assert.equal(seen, true);
  });

  it('linha inativa não conta como Meta', async () => {
    const pool = poolWithLine({ establishment_id: 8, phone_number_id: '123', is_active: false });
    const seen = await runWithHouseOutbound(pool, 8, { enabled: true, instanceId: 'pracinhaKey' }, () =>
      shouldSendViaWame()
    );
    assert.equal(seen, true);
  });

  it('falha no banco não derruba o envio', async () => {
    const pool = { query: async () => { throw new Error('db down'); } };
    const seen = await runWithHouseOutbound(pool, 9, null, () => 'ok');
    assert.equal(seen, 'ok');
  });
});
