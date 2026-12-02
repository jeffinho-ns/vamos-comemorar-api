'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseBirthDate,
  mapZigClienteRow,
  mapZigClientesPayload,
} = require('../../services/birthday/birthdayContactMapper');
const { ingestZigClientesItems } = require('../../services/birthday/zigClientesSync');
const { isValidZigSyncToken } = require('../../routes/birthdayCampaignsAdmin');

test('parseBirthDate aceita ISO e BR e rejeita datas inválidas', () => {
  assert.equal(parseBirthDate('1990-12-05'), '1990-12-05');
  assert.equal(parseBirthDate('05/12/1990'), '1990-12-05');
  assert.equal(parseBirthDate(''), null);
  assert.equal(parseBirthDate('1899-01-01'), null);
  assert.equal(parseBirthDate('2099-12-01'), null);
  assert.equal(parseBirthDate('1990-13-01'), null);
});

test('mapZigClienteRow normaliza telefone BR, aliases da Zig e tags', () => {
  const mapped = mapZigClienteRow({
    fullName: 'Ana Paula',
    celular: '(11) 98888-7777',
    birthDate: '15/12/1992',
    email: 'ana@example.com',
  });
  assert.equal(mapped.ok, true);
  assert.equal(mapped.waId, '5511988887777');
  assert.equal(mapped.contactName, 'Ana Paula');
  assert.equal(mapped.birthDate, '1992-12-15');
  assert.ok(mapped.tags.includes('zig'));
  assert.ok(mapped.tags.includes('aniversario'));
  assert.ok(mapped.tags.includes('aniversario-12'));
  assert.equal(mapped.lastEstablishmentId, 1);
});

test('mapZigClientesPayload agrega items e skipped', () => {
  const { mapped, skipped } = mapZigClientesPayload({
    items: [
      { nome: 'A', telefone: '11999998888', data_nascimento: '1990-01-01' },
      { nome: 'B', telefone: '123' },
    ],
  });
  assert.equal(mapped.length, 1);
  assert.equal(skipped.length, 1);
});

test('ingestZigClientesItems deduplica wa_id no mesmo lote e executa upsert', async () => {
  const upserted = [];
  const fakePool = {
    async query(sql, params) {
      if (sql.includes('meu_backup_db.establishments')) {
        return { rows: [{ organization_id: 1 }] };
      }
      if (sql.includes('INSERT INTO whatsapp_contacts')) {
        upserted.push({
          waId: params[0],
          name: params[1],
          birthDate: params[3],
          tags: params[5],
        });
        return { rows: [{ id: upserted.length, inserted: true }] };
      }
      return { rows: [] };
    },
  };

  const result = await ingestZigClientesItems(
    fakePool,
    {
      items: [
        { nome: 'Maria', telefone: '(11) 97777-6666' },
        { nome: 'Maria Silva', telefone: '5511977776666', data_nascimento: '10/12/1994' },
        { nome: 'Inválido', telefone: '123' },
      ],
    },
    { establishmentId: 1, saveSnapshot: false }
  );

  assert.equal(result.ok, true);
  assert.equal(result.totalReceived, 3);
  assert.equal(result.totalMapped, 1);
  assert.equal(result.withBirthDate, 1);
  assert.equal(result.imported, 1);
  assert.equal(result.skipped, 1);
  assert.equal(upserted.length, 1);
  assert.equal(upserted[0].name, 'Maria Silva');
  assert.equal(upserted[0].birthDate, '1994-12-10');
});

test('isValidZigSyncToken valida token forte com timingSafeEqual', () => {
  const env = { ZIG_SYNC_TOKEN: 'segredo-zig-sync-2026-prod' };
  assert.equal(
    isValidZigSyncToken({ headers: { 'x-zig-sync-token': 'segredo-zig-sync-2026-prod' } }, env),
    true
  );
  assert.equal(
    isValidZigSyncToken({ headers: { 'x-zig-sync-token': 'errado' } }, env),
    false
  );
  assert.equal(
    isValidZigSyncToken({ headers: { 'x-zig-sync-token': 'curto' } }, { ZIG_SYNC_TOKEN: 'curto' }),
    false
  );
});
