'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseBirthDate,
  mapZigClienteRow,
  mapZigClientesPayload,
} = require('../../services/birthday/birthdayContactMapper');

test('parseBirthDate aceita ISO e BR', () => {
  assert.equal(parseBirthDate('1990-12-05'), '1990-12-05');
  assert.equal(parseBirthDate('05/12/1990'), '1990-12-05');
  assert.equal(parseBirthDate(''), null);
});

test('mapZigClienteRow normaliza telefone BR e tags', () => {
  const mapped = mapZigClienteRow({
    nome: 'Ana',
    telefone: '(11) 98888-7777',
    data_nascimento: '15/12/1992',
  });
  assert.equal(mapped.ok, true);
  assert.equal(mapped.waId, '5511988887777');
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
