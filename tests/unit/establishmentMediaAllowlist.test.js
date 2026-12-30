'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isEstablishmentMediaEnabled,
  isEstablishmentMediaEnabledFor,
  parseEstablishmentMediaAllowlist,
} = require('../../services/establishmentMediaFlags');

function withEnv(flag, allow, fn) {
  const previousFlag = process.env.ESTABLISHMENT_MEDIA_ENABLED;
  const previousAllow = process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
  if (flag === undefined) delete process.env.ESTABLISHMENT_MEDIA_ENABLED;
  else process.env.ESTABLISHMENT_MEDIA_ENABLED = flag;
  if (allow === undefined) delete process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
  else process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = allow;
  try {
    return fn();
  } finally {
    if (previousFlag === undefined) delete process.env.ESTABLISHMENT_MEDIA_ENABLED;
    else process.env.ESTABLISHMENT_MEDIA_ENABLED = previousFlag;
    if (previousAllow === undefined) delete process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
    else process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = previousAllow;
  }
}

test('flag global desligada desativa qualquer casa mesmo com allowlist', () => {
  withEnv('false', '100', () => {
    assert.equal(isEstablishmentMediaEnabled(), false);
    assert.equal(isEstablishmentMediaEnabledFor(100), false);
  });
});

test('flag ligada e allowlist ausente nao habilita nenhum estabelecimento', () => {
  withEnv('true', undefined, () => {
    assert.deepEqual([...parseEstablishmentMediaAllowlist(undefined)], []);
    assert.equal(isEstablishmentMediaEnabledFor(7), false);
    assert.equal(isEstablishmentMediaEnabledFor(100), false);
  });
});

test('flag ligada e allowlist vazia nao habilita nenhum estabelecimento', () => {
  withEnv('true', '   ', () => {
    assert.equal(isEstablishmentMediaEnabledFor(100), false);
    assert.equal(isEstablishmentMediaEnabledFor(15), false);
  });
});

test('allowlist invalida falha fechada e ninguem fica habilitado', () => {
  for (const raw of ['abc', '100,xyz', '0', '-1', '10.5', '100,', ',100', '1e2', '15;16', '100 101']) {
    withEnv('true', raw, () => {
      assert.equal(parseEstablishmentMediaAllowlist(raw).size, 0, raw);
      assert.equal(isEstablishmentMediaEnabledFor(100), false, raw);
      assert.equal(isEstablishmentMediaEnabledFor(15), false, raw);
    });
  }
});

test('allowlist preenchida habilita somente IDs canonicos listados', () => {
  withEnv('true', '100, 202', () => {
    assert.equal(isEstablishmentMediaEnabledFor(100), true);
    assert.equal(isEstablishmentMediaEnabledFor(202), true);
    assert.equal(isEstablishmentMediaEnabledFor(101), false);
    assert.equal(isEstablishmentMediaEnabledFor(15), false);
    assert.equal(isEstablishmentMediaEnabledFor(10), false);
  });
});

test('allowlist nao aceita alias de place ou bar como se fosse ID canonico', () => {
  withEnv('true', '15', () => {
    assert.equal(isEstablishmentMediaEnabledFor(100), false);
    assert.equal(isEstablishmentMediaEnabledFor(15), true);
  });
});
