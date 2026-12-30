'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  authorizeMediaHouse,
  listAuthorizedMediaEstablishments,
} = require('../../services/establishmentMediaAccess');
const { actorCanWriteLegacyMedia } = require('../../services/establishmentMediaLegacyGuard');

const HOUSE = {
  id: 100,
  name: 'Sitio Ilha',
  organization_id: 1,
  legacy_place_id: 10,
  legacy_bar_id: 15,
};

function usesQualifiedMediaSchemaUep(sql) {
  return /meu_backup_db\.user_establishment_permissions/i.test(sql);
}

function productionLikePool() {
  return {
    query: async (sql) => {
      const text = String(sql);
      if (usesQualifiedMediaSchemaUep(text)) {
        const err = new Error('relation "meu_backup_db.user_establishment_permissions" does not exist');
        err.code = '42P01';
        throw err;
      }
      if (/AS allowed/i.test(text) && /FROM user_establishment_permissions/i.test(text)) {
        return { rows: [{ allowed: true }] };
      }
      if (/meu_backup_db\.establishment_modules/i.test(text) && /BOOL_OR/i.test(text)) {
        return { rows: [{ key: 'cardapio', is_enabled: true }, { key: 'eventos', is_enabled: true }] };
      }
      if (/FROM meu_backup_db\.establishments/i.test(text)) {
        return { rows: [HOUSE] };
      }
      if (/FROM user_establishment_permissions/i.test(text)) {
        return {
          rows: [{
            establishment_id: 15,
            can_view_cardapio: true,
            can_create_cardapio: true,
            can_edit_cardapio: true,
            can_access_gallery: true,
            can_view_os: true,
            can_create_os: false,
            can_edit_os: true,
          }],
        };
      }
      if (/FROM meu_backup_db\.memberships/i.test(text)) {
        return { rows: [] };
      }
      if (/FROM meu_backup_db\.establishment_modules/i.test(text)) {
        return { rows: [] };
      }
      if (/FROM meu_backup_db\.organization_modules/i.test(text)) {
        return { rows: [{ key: 'cardapio' }, { key: 'eventos' }] };
      }
      if (/FROM meu_backup_db\.subscriptions/i.test(text)) {
        return { rows: [] };
      }
      if (/FROM users WHERE id/i.test(text)) {
        return { rows: [{ email: 'reader-sitio@example.test', organization_id: 1 }] };
      }
      return { rows: [] };
    },
  };
}

function collaboratorReq() {
  return {
    user: {
      id: 9,
      email: 'reader-sitio@example.test',
      role: 'staff',
      organization_id: 1,
      is_super_admin: false,
    },
    tenant: {
      isAdmin: false,
      organizationIds: [1],
      primaryOrganizationId: 1,
      establishmentIds: [10, 15],
    },
    query: { module: 'cardapio' },
  };
}

test('colaborador lista a casa quando UEP existe fora de meu_backup_db', async () => {
  const previousFlag = process.env.ESTABLISHMENT_MEDIA_ENABLED;
  const previousAllow = process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
  const previousSaas = process.env.SAAS_MODE;
  process.env.ESTABLISHMENT_MEDIA_ENABLED = 'true';
  process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = '100';
  process.env.SAAS_MODE = 'off';
  try {
    const result = await listAuthorizedMediaEstablishments(productionLikePool(), collaboratorReq(), 'cardapio');
    assert.equal(result.status, 200);
    assert.deepEqual(result.establishments, [{ id: 100, name: 'Sitio Ilha' }]);
  } finally {
    if (previousFlag === undefined) delete process.env.ESTABLISHMENT_MEDIA_ENABLED;
    else process.env.ESTABLISHMENT_MEDIA_ENABLED = previousFlag;
    if (previousAllow === undefined) delete process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
    else process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = previousAllow;
    if (previousSaas === undefined) delete process.env.SAAS_MODE;
    else process.env.SAAS_MODE = previousSaas;
  }
});

test('colaborador autoriza leitura da casa quando UEP existe fora de meu_backup_db', async () => {
  const previousFlag = process.env.ESTABLISHMENT_MEDIA_ENABLED;
  const previousAllow = process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
  const previousSaas = process.env.SAAS_MODE;
  process.env.ESTABLISHMENT_MEDIA_ENABLED = 'true';
  process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = '100';
  process.env.SAAS_MODE = 'off';
  try {
    const result = await authorizeMediaHouse(productionLikePool(), collaboratorReq(), 100, {
      write: false,
      moduleKey: 'cardapio',
    });
    assert.equal(result.status, 200);
    assert.equal(result.house.id, 100);
  } finally {
    if (previousFlag === undefined) delete process.env.ESTABLISHMENT_MEDIA_ENABLED;
    else process.env.ESTABLISHMENT_MEDIA_ENABLED = previousFlag;
    if (previousAllow === undefined) delete process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
    else process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = previousAllow;
    if (previousSaas === undefined) delete process.env.SAAS_MODE;
    else process.env.SAAS_MODE = previousSaas;
  }
});

test('escrita legado reconhece UEP fora de meu_backup_db', async () => {
  const allowed = await actorCanWriteLegacyMedia(productionLikePool(), collaboratorReq());
  assert.equal(allowed, true);
});

test('SQL de autorização aplica o filtro de galeria depois de membership ou UEP', async () => {
  const previousFlag = process.env.ESTABLISHMENT_MEDIA_ENABLED;
  const previousAllow = process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
  const previousSaas = process.env.SAAS_MODE;
  process.env.ESTABLISHMENT_MEDIA_ENABLED = 'true';
  process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = '100';
  process.env.SAAS_MODE = 'off';
  const pool = productionLikePool();
  const originalQuery = pool.query;
  let allowedSql = '';
  pool.query = async (sql, params) => {
    const text = String(sql);
    if (/AS allowed/i.test(text)) allowedSql = text;
    return originalQuery(sql, params);
  };
  try {
    await authorizeMediaHouse(pool, collaboratorReq(), 100, {
      write: false,
      moduleKey: 'cardapio',
    });
    assert.match(
      allowedSql.replace(/\s+/g, ' '),
      /\(\s*EXISTS[\s\S]*OR EXISTS[\s\S]*\)\s*AND\s*\(/i,
    );
    assert.match(allowedSql, /can_access_gallery IS FALSE/i);
  } finally {
    if (previousFlag === undefined) delete process.env.ESTABLISHMENT_MEDIA_ENABLED;
    else process.env.ESTABLISHMENT_MEDIA_ENABLED = previousFlag;
    if (previousAllow === undefined) delete process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
    else process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = previousAllow;
    if (previousSaas === undefined) delete process.env.SAAS_MODE;
    else process.env.SAAS_MODE = previousSaas;
  }
});

test('colaborador sem Acessar galeria não lista nem abre a casa', async () => {
  const previousFlag = process.env.ESTABLISHMENT_MEDIA_ENABLED;
  const previousAllow = process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
  const previousSaas = process.env.SAAS_MODE;
  process.env.ESTABLISHMENT_MEDIA_ENABLED = 'true';
  process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = '100';
  process.env.SAAS_MODE = 'off';
  const pool = productionLikePool();
  const originalQuery = pool.query;
  pool.query = async (sql, params) => {
    const text = String(sql);
    if (/FROM user_establishment_permissions/i.test(text) && !/AS allowed/i.test(text)) {
      return {
        rows: [{
          establishment_id: 15,
          can_view_cardapio: true,
          can_create_cardapio: true,
          can_edit_cardapio: true,
          can_access_gallery: false,
          can_view_os: true,
          can_create_os: false,
          can_edit_os: true,
        }],
      };
    }
    if (/AS allowed/i.test(text) && /FROM user_establishment_permissions/i.test(text)) {
      return { rows: [{ allowed: /can_access_gallery/i.test(text) ? false : true }] };
    }
    return originalQuery(sql, params);
  };
  try {
    const listed = await listAuthorizedMediaEstablishments(pool, collaboratorReq(), 'cardapio');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.establishments, []);
    const authorized = await authorizeMediaHouse(pool, collaboratorReq(), 100, {
      write: false,
      moduleKey: 'cardapio',
    });
    assert.equal(authorized.status, 403);
  } finally {
    if (previousFlag === undefined) delete process.env.ESTABLISHMENT_MEDIA_ENABLED;
    else process.env.ESTABLISHMENT_MEDIA_ENABLED = previousFlag;
    if (previousAllow === undefined) delete process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS;
    else process.env.ESTABLISHMENT_MEDIA_ESTABLISHMENT_IDS = previousAllow;
    if (previousSaas === undefined) delete process.env.SAAS_MODE;
    else process.env.SAAS_MODE = previousSaas;
  }
});
