'use strict';

const crypto = require('crypto');
const express = require('express');
const auth = require('../middleware/auth');
const authorize = require('../middleware/authorize');
const tenantMiddleware = require('../tenancy/tenantMiddleware');
const requireModule = require('../tenancy/requireModule');
const requirePermission = require('../tenancy/requirePermission');
const {
  loadUserScope: loadTenantScope,
  isAdminRole,
} = require('../tenancy/tenantScope');
const { isSaasEnforced, isSaasObserving } = require('../tenancy/featureFlags');
const { getWhatsappHighlineOnlyEstablishmentIds } = require('../config/whatsappHighlineAccess');
const { JUSTINO_ESTABLISHMENT_ID } = require('../services/birthday/birthdayContactMapper');
const {
  syncZigClientesToContacts,
  ingestZigClientesItems,
} = require('../services/birthday/zigClientesSync');
const {
  syncReservasAniversarioToContacts,
} = require('../services/birthday/reservasAniversarioSync');
const {
  prepareBirthdayCampaign,
  previewBirthdayAudience,
} = require('../services/birthday/prepareBirthdayCampaign');
const { runMonthlyBirthdayPrepare } = require('../services/campaigns/monthlyBirthdayAuto');

function isValidZigSyncToken(req, env = process.env) {
  const expected = String(env?.ZIG_SYNC_TOKEN || '').trim();
  if (expected.length < 16) return false;
  const headerToken = String(req?.headers?.['x-zig-sync-token'] || '').trim();
  if (!headerToken) return false;
  const a = Buffer.from(headerToken, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

module.exports = (pool) => {
  const router = express.Router();
  const allowedRoles = ['admin', 'gerente', 'hostess', 'promoter', 'recepção', 'recepcao', 'atendente'];

  // Ingestão direta do robô da Zig (sem Google Apps Script) via x-zig-sync-token.
  // Sem token de serviço, cai para o fluxo autenticado JWT admin abaixo.
  router.post('/ingest-zig', async (req, res, next) => {
    if (!isValidZigSyncToken(req)) return next();
    try {
      const establishmentId = Number(req.body?.establishment_id) || JUSTINO_ESTABLISHMENT_ID;
      if (!Number.isFinite(establishmentId) || establishmentId <= 0) {
        return res.status(400).json({ message: 'establishment_id inválido.' });
      }
      const result = await ingestZigClientesItems(pool, req.body, {
        establishmentId,
        source: req.body?.source || 'robo-zigpay-direct',
      });
      console.log(
        `[birthdayCampaigns] ingest-zig (service token) establishment_id=${establishmentId} mapped=${result.totalMapped} imported=${result.imported} updated=${result.updated} skipped=${result.skipped}`
      );
      return res.json(result);
    } catch (e) {
      console.error('[birthdayCampaigns] ingest-zig (service token):', e);
      return res.status(e.statusCode || 500).json({
        message: e.message || 'Erro ao ingerir contatos da Zig',
      });
    }
  });

  router.use(auth);
  router.use(authorize(...allowedRoles));
  router.use(tenantMiddleware({ ignoreQueryEstablishmentId: true }));
  router.use(requireModule('whatsapp'));
  router.use((req, res, next) => {
    const perm = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)
      ? 'whatsapp:update'
      : 'whatsapp:read';
    return requirePermission(perm)(req, res, next);
  });

  async function loadUepWhatsappEstablishmentIds(userId) {
    const result = await pool.query(
      `SELECT DISTINCT establishment_id
         FROM user_establishment_permissions
        WHERE user_id = $1
          AND is_active = TRUE
          AND (can_manage_whatsapp = TRUE OR can_manage_reservations = TRUE)`,
      [userId]
    );
    return result.rows
      .map((r) => Number(r.establishment_id))
      .filter((v) => Number.isFinite(v) && v > 0);
  }

  async function resolveScope(user) {
    const highlineOnlyIds = getWhatsappHighlineOnlyEstablishmentIds(user);
    if (highlineOnlyIds) {
      return { isAdmin: false, allowedEstablishmentIds: highlineOnlyIds };
    }
    if (user?.is_super_admin === true) {
      return { isAdmin: true, allowedEstablishmentIds: [] };
    }

    let allowedEstablishmentIds = [];
    if (isSaasEnforced() || isSaasObserving()) {
      const scope = await loadTenantScope(pool, user);
      if (scope.isAdmin) {
        return { isAdmin: true, allowedEstablishmentIds: [] };
      }
      allowedEstablishmentIds = [...(scope.establishmentIds || [])];
    }

    const uepIds = await loadUepWhatsappEstablishmentIds(user.id);
    allowedEstablishmentIds = [...new Set([...allowedEstablishmentIds, ...uepIds])];

    if (allowedEstablishmentIds.length === 0 && isAdminRole(user)) {
      return { isAdmin: true, allowedEstablishmentIds: [] };
    }

    return { isAdmin: false, allowedEstablishmentIds };
  }

  function canAccessEstablishment(scope, establishmentId) {
    if (scope?.isAdmin) return true;
    const id = Number(establishmentId);
    return Array.isArray(scope?.allowedEstablishmentIds)
      && scope.allowedEstablishmentIds.includes(id);
  }

  router.post('/ingest-zig', async (req, res) => {
    try {
      const scope = await resolveScope(req.user);
      const establishmentId = Number(req.body?.establishment_id) || JUSTINO_ESTABLISHMENT_ID;
      if (!canAccessEstablishment(scope, establishmentId)) {
        return res.status(403).json({ message: 'Acesso negado para este estabelecimento' });
      }
      const result = await ingestZigClientesItems(pool, req.body, {
        establishmentId,
        source: req.body?.source || 'admin-zig-upload',
      });
      console.log(
        `[birthdayCampaigns] ingest-zig (admin) establishment_id=${establishmentId} user_id=${req.user?.id} mapped=${result.totalMapped} imported=${result.imported} updated=${result.updated}`
      );
      return res.json(result);
    } catch (e) {
      console.error('[birthdayCampaigns] ingest-zig:', e);
      return res.status(e.statusCode || 500).json({
        message: e.message || 'Erro ao importar contatos da Zig',
      });
    }
  });

  router.post('/sync-zig', async (req, res) => {
    try {
      const scope = await resolveScope(req.user);
      const establishmentId = Number(req.body?.establishment_id) || JUSTINO_ESTABLISHMENT_ID;
      if (!canAccessEstablishment(scope, establishmentId)) {
        return res.status(403).json({ message: 'Acesso negado para este estabelecimento' });
      }
      if (establishmentId !== JUSTINO_ESTABLISHMENT_ID) {
        return res.status(400).json({
          message: 'Sync Zig de aniversário liberado só para o Seu Justino nesta fase.',
        });
      }

      const result = await syncZigClientesToContacts(pool, {
        establishmentId,
        refreshFromAppsScript: req.body?.refresh !== false,
      });
      return res.json(result);
    } catch (e) {
      console.error('[birthdayCampaigns] sync-zig:', e);
      return res.status(e.statusCode || 500).json({
        message: e.message || 'Erro ao sincronizar aniversariantes da Zig',
      });
    }
  });

  router.post('/sync-reservas', async (req, res) => {
    try {
      const scope = await resolveScope(req.user);
      const establishmentId = Number(req.body?.establishment_id) || JUSTINO_ESTABLISHMENT_ID;
      if (!canAccessEstablishment(scope, establishmentId)) {
        return res.status(403).json({ message: 'Acesso negado para este estabelecimento' });
      }
      if (establishmentId !== JUSTINO_ESTABLISHMENT_ID) {
        return res.status(400).json({
          message: 'Sync de reservas liberado só para o Seu Justino nesta fase.',
        });
      }

      const result = await syncReservasAniversarioToContacts(pool, {
        establishmentId,
        month: req.body?.month,
      });
      return res.json(result);
    } catch (e) {
      console.error('[birthdayCampaigns] sync-reservas:', e);
      return res.status(e.statusCode || 500).json({
        message: e.message || 'Erro ao sincronizar aniversariantes das reservas',
      });
    }
  });

  router.get('/audience-preview', async (req, res) => {
    try {
      const scope = await resolveScope(req.user);
      const establishmentId = Number(req.query?.establishment_id) || JUSTINO_ESTABLISHMENT_ID;
      if (!canAccessEstablishment(scope, establishmentId)) {
        return res.status(403).json({ message: 'Acesso negado para este estabelecimento' });
      }

      const requireOptIn = String(req.query?.require_opt_in || 'true').toLowerCase() !== 'false';
      const preview = await previewBirthdayAudience(pool, {
        establishmentId,
        month: req.query?.month,
        requireOptIn,
        limit: Number(req.query?.limit) || 200,
      });

      return res.json({
        ok: true,
        birth_month: preview.birthMonth,
        establishment_id: preview.establishmentId,
        require_opt_in: preview.requireOptIn,
        count: preview.count,
        contacts: preview.contacts.map((c) => ({
          id: c.id,
          wa_id: c.wa_id,
          contact_name: c.contact_name,
          birth_date: c.birth_date,
          marketing_opt_in: c.marketing_opt_in,
          tags: c.tags,
        })),
      });
    } catch (e) {
      console.error('[birthdayCampaigns] audience-preview:', e);
      return res.status(500).json({ message: e.message || 'Erro ao pré-visualizar audiência' });
    }
  });

  router.post('/prepare-campaign', async (req, res) => {
    try {
      const scope = await resolveScope(req.user);
      const establishmentId = Number(req.body?.establishment_id) || JUSTINO_ESTABLISHMENT_ID;
      if (!canAccessEstablishment(scope, establishmentId)) {
        return res.status(403).json({ message: 'Acesso negado para este estabelecimento' });
      }
      if (establishmentId !== JUSTINO_ESTABLISHMENT_ID) {
        return res.status(400).json({
          message: 'Campanha de aniversário liberada só para o Seu Justino nesta fase.',
        });
      }

      const imageUrl = String(req.body?.image_url || '').trim();
      if (!imageUrl.startsWith('https://')) {
        return res.status(400).json({
          message: 'image_url HTTPS é obrigatório (template Meta com header IMAGE).',
        });
      }

      const prepared = await prepareBirthdayCampaign(pool, {
        establishmentId,
        month: req.body?.month,
        year: req.body?.year,
        userId: req.user?.id || null,
        imageUrl,
        metaTemplateName: req.body?.meta_template_name || null,
        chunkSize: req.body?.chunk_size,
        delayMs: req.body?.delay_ms,
        copy: {
          name: req.body?.name,
          headline: req.body?.headline,
          messageTemplate: req.body?.message_template,
        },
      });

      return res.json(prepared);
    } catch (e) {
      console.error('[birthdayCampaigns] prepare-campaign:', e);
      return res.status(e.statusCode || 500).json({
        message: e.message || 'Erro ao preparar campanha de aniversário',
      });
    }
  });

  /** Esqueleto cenário 2: sync + prepare; não processa envios. */
  router.post('/monthly-prepare', async (req, res) => {
    try {
      const scope = await resolveScope(req.user);
      if (!scope.isAdmin && String(req.user?.role || '').toLowerCase() !== 'admin') {
        return res.status(403).json({ message: 'Somente admin pode rodar o prepare mensal.' });
      }
      const result = await runMonthlyBirthdayPrepare(pool, {
        establishmentId: JUSTINO_ESTABLISHMENT_ID,
        month: req.body?.month,
        year: req.body?.year,
        userId: req.user?.id || null,
        refreshFromAppsScript: req.body?.refresh !== false,
      });
      return res.json(result);
    } catch (e) {
      console.error('[birthdayCampaigns] monthly-prepare:', e);
      return res.status(e.statusCode || 500).json({
        message: e.message || 'Erro no prepare mensal',
      });
    }
  });

  return router;
};

module.exports.isValidZigSyncToken = isValidZigSyncToken;
