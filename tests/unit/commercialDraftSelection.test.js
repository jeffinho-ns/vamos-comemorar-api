'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeDraftSelection, isVersionedSelection } = require('../../commercial/draftSelection');

test('seleção legado continua array de keys', () => {
  const keys = normalizeDraftSelection({ keys: ['cardapio', 'reservas'] }, { versioned: false });
  assert.deepEqual(keys, ['cardapio', 'reservas']);
  assert.equal(isVersionedSelection(keys), false);
});

test('jornada nova exige establishments e ignora total do cliente', () => {
  const selection = normalizeDraftSelection({
    establishments: [
      { reference: 'Casa Centro', packageKey: 'essencial', totalCents: 1 },
      { reference: 'Casa Sul', modules: ['cardapio', 'reservas'] },
    ],
    totalCents: 1,
  }, { versioned: true });
  assert.equal(isVersionedSelection(selection), true);
  assert.equal(selection.establishments.length, 2);
  assert.equal(selection.establishments[0].packageKey, 'essencial');
  assert.deepEqual(selection.establishments[1].modules, ['cardapio', 'reservas']);
  assert.equal(Object.hasOwn(selection, 'totalCents'), false);
});

test('jornada nova recusa keys legado e casas inválidas', () => {
  assert.throws(() => normalizeDraftSelection({ keys: ['cardapio'] }, { versioned: true }));
  assert.throws(() => normalizeDraftSelection({
    establishments: [{ reference: 'A', packageKey: 'essencial' }, { reference: 'A', packageKey: 'gestao' }],
  }, { versioned: true }));
});
