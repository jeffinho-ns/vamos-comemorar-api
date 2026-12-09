const express = require('express');
const auth = require('../middleware/auth');
const authorize = require('../middleware/authorize');
const { queryWithRlsContext } = require('../tenancy/scopedQuery');
const { resolveOrganizationIdForEstablishment, resolveOrganizationIdForUser } = require('../tenancy/resolveOrganizationId');
const { rlsContextFromRequest } = require('../tenancy/rlsRequestContext');
const { loadUserScope, canAccessEstablishment } = require('../tenancy/tenantScope');

const ADMIN_ROLES = ['admin', 'gerente', 'administrador', 'recepção'];
const { canonicalizeAdminFaqTopic } = require('../services/agent/faqTopicCanonical');
const { invalidateFaqCache } = require('../services/agent/faqPrefetchService');
const { runFaqReadTest } = require('../services/agent/faqSandbox');

const { normalizeValidity } = require('../services/agent/faqValidity');
const VALIDITY_KEYS = ['validity_type','valid_from','valid_until','weekdays','priority','start_time','end_time'];
function hasValidity(body) { return VALIDITY_KEYS.some(k => Object.prototype.hasOwnProperty.call(body || {}, k)); }
function validateValidity(body, existing = {}) {
  const merged = {};
  for (const k of VALIDITY_KEYS) {
    const v = Object.prototype.hasOwnProperty.call(body || {}, k) ? body[k] : existing[k];
    if (v !== undefined) merged[k] = v instanceof Date ? v.toISOString().slice(0,10) : v;
  }
  return normalizeValidity(merged);
}
function normalizeTopic(topic) {
  const raw = String(topic || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, '_');
  return canonicalizeAdminFaqTopic(raw);
}

function parseEstablishmentId(value) {
  const id = Number(value);
  if (!Number.isFinite(id) || id <= 0) return null;
  return id;
}

const FAQ_CATEGORIES = ['geral', 'evento', 'reserva', 'cardapio', 'fila'];

function normalizeCategory(value) {
  const raw = String(value || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  return FAQ_CATEGORIES.includes(raw) ? raw : 'geral';
}

function mapFaqRow(row) {
  return {
    id: row.id,
    establishment_id: row.establishment_id,
    topic: row.topic,
    answer: row.answer,
    category: row.category || 'geral',
    is_active: Boolean(row.is_active),
    updated_at: row.updated_at,
    created_at: row.created_at,
    ...Object.fromEntries(VALIDITY_KEYS.map(k => [k, row[k]])),
  };
}

async function establishmentExists(pool, establishmentId) {
  const result = await pool.query(
    `SELECT id FROM places WHERE id = $1
      UNION ALL
     SELECT legacy_place_id AS id FROM establishments
      WHERE legacy_place_id = $1 OR id = $1
     LIMIT 1`,
    [establishmentId],
  );
  return Boolean(result.rows[0]);
}

async function resolveOrgForEstablishment(pool, establishmentId) {
  const fromEst = await resolveOrganizationIdForEstablishment(pool, establishmentId);
  return fromEst;
}

/**
 * Depois de validar acesso à casa, lista/edita FAQs com bypass de RLS.
 * Evita esconder linhas com organization_id NULL (legado) das contas da casa.
 */
async function assertCanAccessFaqEstablishment(pool, req, establishmentId) {
  if (req.user?.is_super_admin === true || req.tenant?.isAdmin === true) {
    return { ok: true, isAdmin: true };
  }
  const scope = await loadUserScope(pool, req.user);
  if (scope.isAdmin || canAccessEstablishment(scope, establishmentId)) {
    return { ok: true, isAdmin: Boolean(scope.isAdmin) };
  }
  return { ok: false, isAdmin: false };
}

function faqReadRlsContext(access) {
  // Acesso à casa já validado: lê todas as FAQs daquele establishment_id.
  return { isAdmin: true, grantedByEstablishmentAccess: !access.isAdmin };
}

module.exports = (pool) => {
  const router = express.Router({ mergeParams: true });

  router.get(
    '/establishments/:id/faqs',
    auth,
    authorize(...ADMIN_ROLES),
    async (req, res) => {
      try {
        const establishmentId = parseEstablishmentId(req.params.id);
        if (!establishmentId) {
          return res.status(400).json({ success: false, message: 'ID de estabelecimento inválido.' });
        }
        if (!(await establishmentExists(pool, establishmentId))) {
          return res.status(404).json({ success: false, message: 'Estabelecimento não encontrado.' });
        }

        const access = await assertCanAccessFaqEstablishment(pool, req, establishmentId);
        if (!access.ok) {
          return res.status(403).json({ success: false, message: 'Acesso negado a este estabelecimento.' });
        }

        const includeInactive = String(req.query?.include_inactive || '').toLowerCase() === 'true';
        const result = await queryWithRlsContext(
          pool,
          faqReadRlsContext(access),
          `SELECT *
             FROM establishment_faq
            WHERE establishment_id = $1
              ${includeInactive ? '' : 'AND is_active = TRUE'}
            ORDER BY topic ASC`,
          [establishmentId]
        );

        return res.json({ success: true, data: result.rows.map(mapFaqRow) });
      } catch (error) {
        console.error('[establishment-faqs] list:', error.message);
        return res.status(500).json({ success: false, message: 'Falha ao listar FAQs.' });
      }
    }
  );

  router.post(
    '/establishments/:id/faqs/test',
    auth,
    authorize(...ADMIN_ROLES),
    async (req, res) => {
      try {
        const establishmentId = parseEstablishmentId(req.params.id);
        if (!establishmentId) {
          return res.status(400).json({ success: false, message: 'ID de estabelecimento inválido.' });
        }
        if (!(await establishmentExists(pool, establishmentId))) {
          return res.status(404).json({ success: false, message: 'Estabelecimento não encontrado.' });
        }
        const access = await assertCanAccessFaqEstablishment(pool, req, establishmentId);
        if (!access.ok) return res.status(403).json({ success: false, message: 'Acesso negado a este estabelecimento.' });
        const message = String(req.body?.message || '').trim();
        if (!message || message.length > 500) {
          return res.status(400).json({
            success: false,
            message: 'Escreva uma pergunta de até 500 caracteres.',
          });
        }
        const data = await runFaqReadTest(pool, {
          establishmentId,
          message,
          simulatedDate: req.body?.simulated_date,
          simulatedTime: req.body?.simulated_time,
          focusTopic: req.body?.focus_topic,
          history: req.body?.history,
        });
        return res.json({ success: true, data });
      } catch (error) {
        console.error('[establishment-faqs] test:', error.message);
        const missingKey = /OPENAI_API_KEY/.test(String(error.message || ''));
        return res.status(missingKey ? 503 : 500).json({
          success: false,
          message: missingKey
            ? 'A IA de teste não está configurada neste ambiente.'
            : 'Não foi possível testar a informação agora.',
        });
      }
    }
  );

  router.post(
    '/establishments/:id/faqs',
    auth,
    authorize(...ADMIN_ROLES),
    async (req, res) => {
      try {
        const establishmentId = parseEstablishmentId(req.params.id);
        const topic = normalizeTopic(req.body?.topic);
        const answer = String(req.body?.answer || '').trim();
        const category = normalizeCategory(req.body?.category);

        if (!establishmentId) {
          return res.status(400).json({ success: false, message: 'ID de estabelecimento inválido.' });
        }
        if (!topic) {
          return res.status(400).json({ success: false, message: 'Tópico inválido.' });
        }
        if (!answer) {
          return res.status(400).json({ success: false, message: 'Resposta inválida.' });
        }
        if (!(await establishmentExists(pool, establishmentId))) {
          return res.status(404).json({ success: false, message: 'Estabelecimento não encontrado.' });
        }

        const access = await assertCanAccessFaqEstablishment(pool, req, establishmentId);
        if (!access.ok) return res.status(403).json({ success: false, message: 'Acesso negado a este estabelecimento.' });
        let organizationId = await resolveOrgForEstablishment(pool, establishmentId);
        if (!organizationId) {
          organizationId = await resolveOrganizationIdForUser(pool, req.user);
        }
        const rlsCtx = rlsContextFromRequest(req, organizationId);
        if (!rlsCtx) {
          return res.status(503).json({
            success: false,
            message: 'Organização indisponível para criar FAQ.',
          });
        }

        let validity;
        try { if (hasValidity(req.body)) validity = validateValidity(req.body); }
        catch (e) { return res.status(400).json({success:false,message:e.message}); }
        const result = await queryWithRlsContext(
          pool,
          rlsCtx,
          validity ? `INSERT INTO establishment_faq (establishment_id, topic, answer, category, organization_id, is_active, validity_type, valid_from, valid_until, weekdays, priority, start_time, end_time, updated_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW()) RETURNING *` :
          `INSERT INTO establishment_faq (establishment_id, topic, answer, category, is_active, organization_id, updated_at)
           VALUES ($1, $2, $3, $4, TRUE, $5, NOW())
           RETURNING *`,
          validity ? [establishmentId, topic, answer, category, organizationId, req.body.is_active !== false, ...VALIDITY_KEYS.map(k => validity[k])] : [establishmentId, topic, answer, category, organizationId],
        );

        invalidateFaqCache(establishmentId);
        return res.status(201).json({ success: true, data: mapFaqRow(result.rows[0]) });
      } catch (error) {
        if (String(error.message || '').includes('uq_establishment_faq_topic')) {
          return res.status(409).json({ success: false, message: 'Já existe uma FAQ para este tópico.' });
        }
        console.error('[establishment-faqs] create:', error.message);
        return res.status(500).json({ success: false, message: 'Falha ao criar FAQ.' });
      }
    }
  );

  router.put(
    '/establishments/:id/faqs/:faq_id',
    auth,
    authorize(...ADMIN_ROLES),
    async (req, res) => {
      try {
        const establishmentId = parseEstablishmentId(req.params.id);
        const faqId = Number(req.params.faq_id);
        const topic = req.body?.topic !== undefined ? normalizeTopic(req.body.topic) : null;
        const answer =
          req.body?.answer !== undefined ? String(req.body.answer || '').trim() : null;
        const category =
          req.body?.category !== undefined ? normalizeCategory(req.body.category) : null;
        const isActive =
          req.body?.is_active !== undefined ? Boolean(req.body.is_active) : undefined;

        if (!establishmentId || !Number.isFinite(faqId) || faqId <= 0) {
          return res.status(400).json({ success: false, message: 'Parâmetros inválidos.' });
        }
        if (topic !== null && !topic) {
          return res.status(400).json({ success: false, message: 'Tópico inválido.' });
        }
        if (answer !== null && !answer) {
          return res.status(400).json({ success: false, message: 'Resposta inválida.' });
        }

        const access = await assertCanAccessFaqEstablishment(pool, req, establishmentId);
        if (!access.ok) {
          return res.status(403).json({ success: false, message: 'Acesso negado a este estabelecimento.' });
        }

        const existing = await queryWithRlsContext(
          pool,
          faqReadRlsContext(access),
          `SELECT *
             FROM establishment_faq
            WHERE id = $1 AND establishment_id = $2
            LIMIT 1`,
          [faqId, establishmentId]
        );
        if (!existing.rows[0]) {
          return res.status(404).json({ success: false, message: 'FAQ não encontrada.' });
        }

        const nextTopic = topic !== null ? topic : existing.rows[0].topic;
        const nextAnswer = answer !== null ? answer : existing.rows[0].answer;
        const nextCategory =
          category !== null ? category : existing.rows[0].category || 'geral';
        const nextActive = isActive !== undefined ? isActive : existing.rows[0].is_active;

        const organizationId =
          existing.rows[0].organization_id ??
          (await resolveOrgForEstablishment(pool, establishmentId));
        const rlsCtx = rlsContextFromRequest(req, organizationId) || faqReadRlsContext(access);

        let validity;
        try { if (hasValidity(req.body)) validity = validateValidity(req.body, existing.rows[0]); }
        catch (e) { return res.status(400).json({success:false,message:e.message}); }
        const result = await queryWithRlsContext(
          pool,
          rlsCtx,
          validity ? `UPDATE establishment_faq SET topic=$1, answer=$2, category=$3, is_active=$4, organization_id=COALESCE(organization_id,$7), validity_type=$8, valid_from=$9, valid_until=$10, weekdays=$11, priority=$12, start_time=$13, end_time=$14, updated_at=NOW() WHERE id=$5 AND establishment_id=$6 RETURNING *` :
          `UPDATE establishment_faq
              SET topic = $1,
                  answer = $2,
                  category = $3,
                  is_active = $4,
                  organization_id = COALESCE(organization_id, $7),
                  updated_at = NOW()
            WHERE id = $5 AND establishment_id = $6
            RETURNING *`,
          [nextTopic, nextAnswer, nextCategory, nextActive, faqId, establishmentId, organizationId, ...(validity ? VALIDITY_KEYS.map(k => validity[k]) : [])],
        );

        invalidateFaqCache(establishmentId);
        return res.json({ success: true, data: mapFaqRow(result.rows[0]) });
      } catch (error) {
        if (String(error.message || '').includes('uq_establishment_faq_topic')) {
          return res.status(409).json({ success: false, message: 'Já existe uma FAQ para este tópico.' });
        }
        console.error('[establishment-faqs] update:', error.message);
        return res.status(500).json({ success: false, message: 'Falha ao atualizar FAQ.' });
      }
    }
  );

  router.delete(
    '/establishments/:id/faqs/:faq_id',
    auth,
    authorize(...ADMIN_ROLES),
    async (req, res) => {
      try {
        const establishmentId = parseEstablishmentId(req.params.id);
        const faqId = Number(req.params.faq_id);
        if (!establishmentId || !Number.isFinite(faqId) || faqId <= 0) {
          return res.status(400).json({ success: false, message: 'Parâmetros inválidos.' });
        }

        const access = await assertCanAccessFaqEstablishment(pool, req, establishmentId);
        if (!access.ok) {
          return res.status(403).json({ success: false, message: 'Acesso negado a este estabelecimento.' });
        }

        const result = await queryWithRlsContext(
          pool,
          faqReadRlsContext(access),
          `DELETE FROM establishment_faq
            WHERE id = $1 AND establishment_id = $2
            RETURNING id`,
          [faqId, establishmentId]
        );
        if (!result.rows[0]) {
          return res.status(404).json({ success: false, message: 'FAQ não encontrada.' });
        }
        invalidateFaqCache(establishmentId);
        return res.json({ success: true, data: { id: result.rows[0].id } });
      } catch (error) {
        console.error('[establishment-faqs] delete:', error.message);
        return res.status(500).json({ success: false, message: 'Falha ao remover FAQ.' });
      }
    }
  );

  return router;
};
