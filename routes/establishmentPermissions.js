const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const {
  resolveActorScope,
  canAccessOperationalEstablishment,
  sqlEstablishmentInScope,
} = require('../tenancy/orgIsolation');
const { invalidateScopeCaches } = require('../tenancy/scopeCache');

/** Mesmas regras que `app/utils/establishmentAccessRules.ts` no frontend. */
function normalizeDiacritics(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function isHighlineOrSeuJustinoGroupName(name) {
  if (!name) return false;
  const n = normalizeDiacritics(name);
  if (n.includes('sitio') && n.includes('ilha')) return false;
  if (n.includes('high')) return true;
  if (n.includes('seu justino')) return true;
  if (n.includes('pracinha')) return true;
  return false;
}

const REGIANE_RESTRICTED_EMAIL = 'regianebrunno@gmail.com';

const {
  isCoordinatorEmail,
  loadCoordinatorPlaces,
} = require('../tenancy/coordinatorEstablishments');
const { applyDerivedMenuFlags, sanitizeMenuAccess } = require('../tenancy/menuAccess');
const {
  sanitizeBiMenuAccess,
  resolveStoredBiMenuAccess,
  stripBiOutsideSeuJustino,
} = require('../tenancy/biMenuAccess');

function withMenuAccess(row) {
  if (!row) return row;
  const menu_access = sanitizeMenuAccess(row.menu_access);
  const bi_menu_access = menu_access.includes('bi-justino')
    ? sanitizeBiMenuAccess(row.bi_menu_access)
    : [];
  return { ...row, menu_access, bi_menu_access };
}

function filterEstablishmentPermissionsByEmail(email, rows) {
  const e = String(email || '').trim().toLowerCase();
  if (e !== REGIANE_RESTRICTED_EMAIL) return rows;
  return rows.filter((r) => isHighlineOrSeuJustinoGroupName(r.establishment_name));
}

async function ensureCoordinatorPermissions(pool, userId, email, rows) {
  if (!isCoordinatorEmail(email)) return rows;
  const places = await loadCoordinatorPlaces(pool);
  const present = new Set(rows.map((row) => Number(row.establishment_id)));
  const missing = places
    .filter((place) => !present.has(place.id))
    .map((place) => ({
      user_id: userId,
      user_email: email,
      establishment_id: place.id,
      establishment_name: place.name,
      is_active: true,
      can_manage_reservations: true,
      can_create_edit_reservations: true,
      can_manage_checkins: true,
      can_view_reports: true,
      can_view_os: true,
      can_download_os: true,
      can_view_operational_detail: true,
      menu_access: [],
      bi_menu_access: [],
    }));
  return [...rows, ...missing];
}

module.exports = (pool) => {
  /**
   * @route   GET /api/establishment-permissions
   * @desc    Lista todas as permissões (com filtros opcionais)
   * @access  Private (Admin)
   */
  router.get('/', auth, async (req, res) => {
    try {
      const { user_id, establishment_id, user_email, is_active } = req.query;
      const actor = await resolveActorScope(pool, req.user);

      if (establishment_id && !canAccessOperationalEstablishment(actor, establishment_id)) {
        return res.status(404).json({ success: false, error: 'Não encontrado' });
      }
      
      let query = `
        SELECT 
          uep.*,
          u.name as user_name,
          p.name as establishment_name
        FROM user_establishment_permissions uep
        LEFT JOIN users u ON uep.user_id = u.id
        LEFT JOIN places p ON uep.establishment_id = p.id
        WHERE 1=1
      `;
      
      const params = [];
      let paramIndex = 1;

      const scopeSql = sqlEstablishmentInScope(actor, 'uep.establishment_id', paramIndex);
      query += scopeSql.sql;
      params.push(...scopeSql.params);
      paramIndex = scopeSql.nextIndex;
      
      if (user_id) {
        query += ` AND uep.user_id = $${paramIndex++}`;
        params.push(user_id);
      }
      
      if (establishment_id) {
        query += ` AND uep.establishment_id = $${paramIndex++}`;
        params.push(establishment_id);
      }
      
      if (user_email) {
        query += ` AND uep.user_email ILIKE $${paramIndex++}`;
        params.push(`%${user_email}%`);
      }
      
      if (is_active !== undefined) {
        query += ` AND uep.is_active = $${paramIndex++}`;
        params.push(is_active === 'true');
      }
      
      query += ` ORDER BY uep.user_email, uep.establishment_id`;
      
      const result = await pool.query(query, params);
      
      res.json({
        success: true,
        data: result.rows.map(withMenuAccess),
        count: result.rows.length
      });
    } catch (error) {
      console.error('❌ Erro ao buscar permissões:', error);
      res.status(500).json({
        success: false,
        error: 'Erro ao buscar permissões',
        details: error.message
      });
    }
  });

  /**
   * @route   GET /api/establishment-permissions/my-permissions
   * @desc    Busca permissões do usuário logado
   * @access  Private
   */
  router.get('/my-permissions', auth, async (req, res) => {
    try {
      const userId = req.user?.id;
      const userEmail = (req.user?.email || req.user?.userEmail || '').trim().toLowerCase();

      if (!userId) {
        return res.status(401).json({
          success: false,
          error: 'Usuário não identificado',
          details: 'Token inválido ou expirado'
        });
      }

      const query = `
        SELECT 
          uep.*,
          p.name as establishment_name
        FROM user_establishment_permissions uep
        LEFT JOIN places p ON uep.establishment_id = p.id
        WHERE uep.user_id = $1 AND uep.is_active = TRUE
        ORDER BY p.name NULLS LAST, uep.establishment_id
      `;

      const result = await pool.query(query, [userId]);
      const rows = await ensureCoordinatorPermissions(
        pool,
        userId,
        userEmail,
        filterEstablishmentPermissionsByEmail(userEmail, result.rows),
      );

      res.json({
        success: true,
        data: rows.map(withMenuAccess),
        userEmail: userEmail || null
      });
    } catch (error) {
      console.error('❌ Erro ao buscar permissões do usuário:', error);
      res.status(500).json({
        success: false,
        error: 'Erro ao buscar permissões',
        details: error.message
      });
    }
  });

  /**
   * @route   GET /api/establishment-permissions/:id
   * @desc    Busca uma permissão específica
   * @access  Private (Admin)
   */
  router.get('/:id', auth, async (req, res) => {
    try {
      const { id } = req.params;
      
      const query = `
        SELECT 
          uep.*,
          u.name as user_name,
          p.name as establishment_name
        FROM user_establishment_permissions uep
        LEFT JOIN users u ON uep.user_id = u.id
        LEFT JOIN places p ON uep.establishment_id = p.id
        WHERE uep.id = $1
      `;
      
      const result = await pool.query(query, [id]);
      
      if (result.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Permissão não encontrada'
        });
      }

      const actor = await resolveActorScope(pool, req.user);
      if (!canAccessOperationalEstablishment(actor, result.rows[0].establishment_id)) {
        return res.status(404).json({
          success: false,
          error: 'Não encontrado'
        });
      }
      
      res.json({
        success: true,
        data: withMenuAccess(result.rows[0])
      });
    } catch (error) {
      console.error('❌ Erro ao buscar permissão:', error);
      res.status(500).json({
        success: false,
        error: 'Erro ao buscar permissão',
        details: error.message
      });
    }
  });

  /**
   * @route   POST /api/establishment-permissions
   * @desc    Cria uma nova permissão
   * @access  Private (Admin)
   */
  router.post('/', auth, async (req, res) => {
    try {
      const {
        user_id,
        user_email,
        establishment_id,
        can_edit_os,
        can_edit_operational_detail,
        can_view_os,
        can_download_os,
        can_view_operational_detail,
        can_create_os,
        can_create_operational_detail,
        can_manage_reservations,
        can_manage_checkins,
        can_view_reports,
        can_create_edit_reservations,
        can_manage_whatsapp,
        can_configure_ia,
        can_view_cardapio,
        can_create_cardapio,
        can_edit_cardapio,
        can_delete_cardapio,
        can_access_gallery,
        can_access_justino360,
        can_manage_justino360,
        can_validate_justino360,
        can_access_rh_ideia,
        menu_access,
        bi_menu_access,
        is_active
      } = req.body;

      const actor = await resolveActorScope(pool, req.user);
      if (!canAccessOperationalEstablishment(actor, establishment_id)) {
        return res.status(404).json({ success: false, error: 'Não encontrado' });
      }
      
      // Validar campos obrigatórios
      if (!user_id || !user_email || !establishment_id) {
        return res.status(400).json({
          success: false,
          error: 'user_id, user_email e establishment_id são obrigatórios'
        });
      }
      
      // Verificar se já existe permissão para este usuário e estabelecimento
      const checkQuery = `
        SELECT id FROM user_establishment_permissions
        WHERE user_id = $1 AND establishment_id = $2
      `;
      const checkResult = await pool.query(checkQuery, [user_id, establishment_id]);
      
      if (checkResult.rows.length > 0) {
        return res.status(409).json({
          success: false,
          error: 'Permissão já existe para este usuário e estabelecimento'
        });
      }
      
      const { flags, menuAccess } = applyDerivedMenuFlags(
        {
          can_manage_reservations: can_manage_reservations || false,
          can_create_edit_reservations:
            can_create_edit_reservations !== undefined ? can_create_edit_reservations : true,
          can_manage_checkins: can_manage_checkins || false,
          can_manage_whatsapp:
            can_manage_whatsapp != null
              ? !!can_manage_whatsapp
              : !!(can_manage_reservations || false),
          can_view_cardapio: can_view_cardapio !== undefined ? can_view_cardapio : true,
          can_create_cardapio: can_create_cardapio !== undefined ? can_create_cardapio : true,
          can_edit_cardapio: can_edit_cardapio !== undefined ? can_edit_cardapio : true,
          can_view_operational_detail:
            can_view_operational_detail !== undefined ? can_view_operational_detail : true,
          can_access_justino360: !!can_access_justino360,
          can_access_rh_ideia: !!can_access_rh_ideia,
        },
        menu_access,
      );

      const exclusive = stripBiOutsideSeuJustino(
        establishment_id,
        menuAccess || [],
        resolveStoredBiMenuAccess(menuAccess || [], bi_menu_access) || [],
      );
      const storedMenuAccess = exclusive.menuAccess;
      const storedBiMenuAccess = exclusive.biMenuAccess;

      const insertQuery = `
        INSERT INTO user_establishment_permissions (
          user_id, user_email, establishment_id,
          can_edit_os, can_edit_operational_detail,
          can_view_os, can_download_os, can_view_operational_detail,
          can_create_os, can_create_operational_detail,
          can_manage_reservations, can_manage_checkins, can_view_reports,
          can_create_edit_reservations,
          can_manage_whatsapp, can_configure_ia,
          can_view_cardapio, can_create_cardapio, can_edit_cardapio, can_delete_cardapio,
          can_access_gallery,
          can_access_justino360, can_manage_justino360, can_validate_justino360,
          can_access_rh_ideia,
          menu_access, bi_menu_access,
          is_active, created_by
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26::jsonb, $27::jsonb, $28, $29
        ) RETURNING *
      `;
      
      const values = [
        user_id,
        user_email,
        establishment_id,
        can_edit_os || false,
        can_edit_operational_detail || false,
        can_view_os !== undefined ? can_view_os : true,
        can_download_os !== undefined ? can_download_os : true,
        flags.can_view_operational_detail,
        can_create_os || false,
        can_create_operational_detail || false,
        flags.can_manage_reservations,
        flags.can_manage_checkins,
        can_view_reports || false,
        flags.can_create_edit_reservations,
        flags.can_manage_whatsapp,
        !!can_configure_ia,
        flags.can_view_cardapio,
        flags.can_create_cardapio,
        flags.can_edit_cardapio,
        can_delete_cardapio !== undefined ? can_delete_cardapio : true,
        can_access_gallery !== undefined ? can_access_gallery : true,
        flags.can_access_justino360,
        !!can_manage_justino360,
        !!can_validate_justino360,
        flags.can_access_rh_ideia,
        JSON.stringify(storedMenuAccess),
        JSON.stringify(storedBiMenuAccess),
        is_active !== undefined ? is_active : true,
        req.user.id
      ];
      
      const result = await pool.query(insertQuery, values);
      
      // Log de auditoria
      await pool.query(
        `INSERT INTO permission_audit_logs (
          user_id, user_email, action_type, permission_id,
          target_user_id, target_user_email, establishment_id,
          permission_changes, ip_address, user_agent
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          req.user.id,
          req.user.email || req.user.userEmail,
          'CREATE',
          result.rows[0].id,
          user_id,
          user_email,
          establishment_id,
          JSON.stringify(req.body),
          req.ip,
          req.get('user-agent')
        ]
      );
      
      invalidateScopeCaches();
      res.status(201).json({
        success: true,
        data: withMenuAccess(result.rows[0]),
        message: 'Permissão criada com sucesso'
      });
    } catch (error) {
      console.error('❌ Erro ao criar permissão:', {
        user_id: req.body && req.body.user_id,
        establishment_id: req.body && req.body.establishment_id,
        message: error.message,
      });
      res.status(500).json({
        success: false,
        error: 'Erro ao criar permissão',
        details: error.message
      });
    }
  });

  /**
   * @route   PUT /api/establishment-permissions/:id
   * @desc    Atualiza uma permissão
   * @access  Private (Admin)
   */
  router.put('/:id', auth, async (req, res) => {
    try {
      const { id } = req.params;
      
      // Buscar permissão atual para comparar mudanças
      const currentQuery = `SELECT * FROM user_establishment_permissions WHERE id = $1`;
      const currentResult = await pool.query(currentQuery, [id]);
      
      if (currentResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Permissão não encontrada'
        });
      }
      
      const current = currentResult.rows[0];
      const actor = await resolveActorScope(pool, req.user);
      if (!canAccessOperationalEstablishment(actor, current.establishment_id)) {
        return res.status(404).json({ success: false, error: 'Permissão não encontrada' });
      }
      
      const {
        can_edit_os,
        can_edit_operational_detail,
        can_view_os,
        can_download_os,
        can_view_operational_detail,
        can_create_os,
        can_create_operational_detail,
        can_manage_reservations,
        can_manage_checkins,
        can_view_reports,
        can_create_edit_reservations,
        can_manage_whatsapp,
        can_configure_ia,
        can_view_cardapio,
        can_create_cardapio,
        can_edit_cardapio,
        can_delete_cardapio,
        can_access_gallery,
        can_access_justino360,
        can_manage_justino360,
        can_validate_justino360,
        can_access_rh_ideia,
        menu_access,
        bi_menu_access,
        is_active
      } = req.body;

      const { flags, menuAccess } = applyDerivedMenuFlags(
        {
          can_manage_reservations,
          can_create_edit_reservations,
          can_manage_checkins,
          can_manage_whatsapp,
          can_view_cardapio,
          can_create_cardapio,
          can_edit_cardapio,
          can_view_operational_detail,
          can_access_justino360,
          can_access_rh_ideia,
        },
        menu_access,
      );

      const rawMenuAccess =
        menuAccess !== undefined ? menuAccess : sanitizeMenuAccess(current.menu_access);
      const exclusive = stripBiOutsideSeuJustino(
        current.establishment_id,
        rawMenuAccess,
        bi_menu_access !== undefined ? bi_menu_access : current.bi_menu_access,
      );
      const effectiveMenuAccess = exclusive.menuAccess;
      const biMenuAccessForUpdate = exclusive.biMenuAccess;
      
      // Detectar mudanças
      const changes = {};
      if (can_edit_os !== undefined && can_edit_os !== current.can_edit_os) {
        changes.can_edit_os = { from: current.can_edit_os, to: can_edit_os };
      }
      if (can_edit_operational_detail !== undefined && can_edit_operational_detail !== current.can_edit_operational_detail) {
        changes.can_edit_operational_detail = { from: current.can_edit_operational_detail, to: can_edit_operational_detail };
      }
      if (can_view_cardapio !== undefined && can_view_cardapio !== current.can_view_cardapio) {
        changes.can_view_cardapio = { from: current.can_view_cardapio, to: can_view_cardapio };
      }
      if (can_create_cardapio !== undefined && can_create_cardapio !== current.can_create_cardapio) {
        changes.can_create_cardapio = { from: current.can_create_cardapio, to: can_create_cardapio };
      }
      if (can_edit_cardapio !== undefined && can_edit_cardapio !== current.can_edit_cardapio) {
        changes.can_edit_cardapio = { from: current.can_edit_cardapio, to: can_edit_cardapio };
      }
      if (can_delete_cardapio !== undefined && can_delete_cardapio !== current.can_delete_cardapio) {
        changes.can_delete_cardapio = { from: current.can_delete_cardapio, to: can_delete_cardapio };
      }
      if (can_access_gallery !== undefined && can_access_gallery !== current.can_access_gallery) {
        changes.can_access_gallery = { from: current.can_access_gallery, to: can_access_gallery };
      }
      if (menuAccess !== undefined) {
        changes.menu_access = { from: current.menu_access, to: effectiveMenuAccess };
      }
      if (biMenuAccessForUpdate !== null) {
        changes.bi_menu_access = { from: current.bi_menu_access, to: biMenuAccessForUpdate };
      }
      
      const updateQuery = `
        UPDATE user_establishment_permissions SET
          can_edit_os = COALESCE($1, can_edit_os),
          can_edit_operational_detail = COALESCE($2, can_edit_operational_detail),
          can_view_os = COALESCE($3, can_view_os),
          can_download_os = COALESCE($4, can_download_os),
          can_view_operational_detail = COALESCE($5, can_view_operational_detail),
          can_create_os = COALESCE($6, can_create_os),
          can_create_operational_detail = COALESCE($7, can_create_operational_detail),
          can_manage_reservations = COALESCE($8, can_manage_reservations),
          can_manage_checkins = COALESCE($9, can_manage_checkins),
          can_view_reports = COALESCE($10, can_view_reports),
          can_create_edit_reservations = COALESCE($11, can_create_edit_reservations),
          can_manage_whatsapp = COALESCE($12, can_manage_whatsapp),
          can_configure_ia = COALESCE($13, can_configure_ia),
          can_view_cardapio = COALESCE($14, can_view_cardapio),
          can_create_cardapio = COALESCE($15, can_create_cardapio),
          can_edit_cardapio = COALESCE($16, can_edit_cardapio),
          can_delete_cardapio = COALESCE($17, can_delete_cardapio),
          can_access_gallery = COALESCE($18, can_access_gallery),
          can_access_justino360 = COALESCE($19, can_access_justino360),
          can_manage_justino360 = COALESCE($20, can_manage_justino360),
          can_validate_justino360 = COALESCE($21, can_validate_justino360),
          can_access_rh_ideia = COALESCE($22, can_access_rh_ideia),
          menu_access = COALESCE($23::jsonb, menu_access),
          bi_menu_access = COALESCE($24::jsonb, bi_menu_access),
          is_active = COALESCE($25, is_active),
          updated_by = $26,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $27
        RETURNING *
      `;
      
      const values = [
        can_edit_os,
        can_edit_operational_detail,
        can_view_os,
        can_download_os,
        flags.can_view_operational_detail,
        can_create_os,
        can_create_operational_detail,
        flags.can_manage_reservations,
        flags.can_manage_checkins,
        can_view_reports,
        flags.can_create_edit_reservations,
        flags.can_manage_whatsapp,
        can_configure_ia,
        flags.can_view_cardapio,
        flags.can_create_cardapio,
        flags.can_edit_cardapio,
        can_delete_cardapio,
        can_access_gallery,
        flags.can_access_justino360,
        can_manage_justino360,
        can_validate_justino360,
        flags.can_access_rh_ideia,
        menuAccess !== undefined ? JSON.stringify(effectiveMenuAccess) : null,
        biMenuAccessForUpdate !== null ? JSON.stringify(biMenuAccessForUpdate) : null,
        is_active,
        req.user.id,
        id
      ];
      
      const result = await pool.query(updateQuery, values);
      
      // Log de auditoria
      if (Object.keys(changes).length > 0) {
        await pool.query(
          `INSERT INTO permission_audit_logs (
            user_id, user_email, action_type, permission_id,
            target_user_id, target_user_email, establishment_id,
            permission_changes, ip_address, user_agent
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            req.user.id,
            req.user.email || req.user.userEmail,
            'UPDATE',
            id,
            current.user_id,
            current.user_email,
            current.establishment_id,
            JSON.stringify(changes),
            req.ip,
            req.get('user-agent')
          ]
        );
      }
      
      invalidateScopeCaches();
      res.json({
        success: true,
        data: withMenuAccess(result.rows[0]),
        message: 'Permissão atualizada com sucesso'
      });
    } catch (error) {
      console.error('❌ Erro ao atualizar permissão:', {
        permission_id: req.params && req.params.id,
        message: error.message,
      });
      res.status(500).json({
        success: false,
        error: 'Erro ao atualizar permissão',
        details: error.message
      });
    }
  });

  /**
   * @route   DELETE /api/establishment-permissions/:id
   * @desc    Remove uma permissão (soft delete)
   * @access  Private (Admin)
   */
  router.delete('/:id', auth, async (req, res) => {
    try {
      const { id } = req.params;
      
      // Buscar permissão antes de deletar
      const currentQuery = `SELECT * FROM user_establishment_permissions WHERE id = $1`;
      const currentResult = await pool.query(currentQuery, [id]);
      
      if (currentResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Permissão não encontrada'
        });
      }
      
      const current = currentResult.rows[0];
      const actor = await resolveActorScope(pool, req.user);
      if (!canAccessOperationalEstablishment(actor, current.establishment_id)) {
        return res.status(404).json({ success: false, error: 'Permissão não encontrada' });
      }
      
      // Soft delete (marcar como inativo)
      const deleteQuery = `
        UPDATE user_establishment_permissions 
        SET is_active = FALSE, updated_by = $1, updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
        RETURNING *
      `;
      
      const result = await pool.query(deleteQuery, [req.user.id, id]);
      
      // Log de auditoria
      await pool.query(
        `INSERT INTO permission_audit_logs (
          user_id, user_email, action_type, permission_id,
          target_user_id, target_user_email, establishment_id,
          permission_changes, ip_address, user_agent
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          req.user.id,
          req.user.email || req.user.userEmail,
          'DELETE',
          id,
          current.user_id,
          current.user_email,
          current.establishment_id,
          JSON.stringify({ deleted: true }),
          req.ip,
          req.get('user-agent')
        ]
      );
      
      invalidateScopeCaches();
      res.json({
        success: true,
        data: result.rows[0],
        message: 'Permissão removida com sucesso'
      });
    } catch (error) {
      console.error('❌ Erro ao remover permissão:', error);
      res.status(500).json({
        success: false,
        error: 'Erro ao remover permissão',
        details: error.message
      });
    }
  });

  /**
   * @route   GET /api/establishment-permissions/audit-logs
   * @desc    Lista logs de auditoria de permissões
   * @access  Private (Admin)
   */
  router.get('/audit-logs', auth, async (req, res) => {
    try {
      const { user_id, target_user_id, establishment_id, action_type, limit = 100 } = req.query;
      const actor = await resolveActorScope(pool, req.user);

      if (establishment_id && !canAccessOperationalEstablishment(actor, establishment_id)) {
        return res.status(404).json({ success: false, error: 'Não encontrado' });
      }
      
      let query = `
        SELECT 
          pal.*,
          u.name as user_name,
          tu.name as target_user_name,
          p.name as establishment_name
        FROM permission_audit_logs pal
        LEFT JOIN users u ON pal.user_id = u.id
        LEFT JOIN users tu ON pal.target_user_id = tu.id
        LEFT JOIN places p ON pal.establishment_id = p.id
        WHERE 1=1
      `;
      
      const params = [];
      let paramIndex = 1;

      const scopeSql = sqlEstablishmentInScope(actor, 'pal.establishment_id', paramIndex);
      query += ` ${scopeSql.sql}`;
      params.push(...scopeSql.params);
      paramIndex += scopeSql.params.length;
      
      if (user_id) {
        query += ` AND pal.user_id = $${paramIndex++}`;
        params.push(user_id);
      }
      
      if (target_user_id) {
        query += ` AND pal.target_user_id = $${paramIndex++}`;
        params.push(target_user_id);
      }
      
      if (establishment_id) {
        query += ` AND pal.establishment_id = $${paramIndex++}`;
        params.push(establishment_id);
      }
      
      if (action_type) {
        query += ` AND pal.action_type = $${paramIndex++}`;
        params.push(action_type);
      }
      
      query += ` ORDER BY pal.created_at DESC LIMIT $${paramIndex++}`;
      params.push(parseInt(limit, 10) || 100);
      
      const result = await pool.query(query, params);
      
      res.json({
        success: true,
        data: result.rows,
        count: result.rows.length
      });
    } catch (error) {
      console.error('❌ Erro ao buscar logs de auditoria:', error);
      res.status(500).json({
        success: false,
        error: 'Erro ao buscar logs de auditoria',
        details: error.message
      });
    }
  });

  return router;
};

