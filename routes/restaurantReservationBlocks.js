const express = require('express');
const authenticateToken = require('../middleware/auth');
const optionalAuth = require('../middleware/optionalAuth');
const tenantMiddleware = require('../tenancy/tenantMiddleware');
const requireModule = require('../tenancy/requireModule');
const reservasPermissionMiddleware = require('../tenancy/reservasPermissionMiddleware');
const {
  establishmentScopeClause,
  denyIfCannotReadEstablishment,
} = require('../tenancy/queryScope');
const { queryWithRlsContext } = require('../tenancy/scopedQuery');
const { resolveOrganizationIdForEstablishment, resolveOrganizationIdForUser } = require('../tenancy/resolveOrganizationId');
const { rlsContextFromRequest } = require('../tenancy/rlsRequestContext');
const { emitReservationBlockChanged } = require('../utils/agendaRealtime');

/** Realtime é opcional: nunca deve falhar a requisição. */
const notifyBlockChange = (params) => {
  try {
    emitReservationBlockChanged(params);
  } catch (error) {
    console.warn('[reservationBlocks] realtime indisponível:', error.message);
  }
};

module.exports = (pool) => {
  const router = express.Router();
  router.use(optionalAuth);
  router.use(tenantMiddleware());
  router.use(requireModule('reservas'));
  router.use(reservasPermissionMiddleware);

  // Garante que a tabela de bloqueios exista (útil em ambientes onde a migration ainda não rodou)
  const ensureBlocksTableExists = async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS restaurant_reservation_blocks (
        id SERIAL PRIMARY KEY,
        establishment_id INT NOT NULL,
        area_id INT NULL,
        start_datetime TIMESTAMP NOT NULL,
        end_datetime   TIMESTAMP NOT NULL,
        reason TEXT NOT NULL,
        recurrence_type VARCHAR(20) NOT NULL DEFAULT 'none',
        recurrence_weekday SMALLINT NULL,
        max_people_capacity INT NULL,
        created_by INT NULL REFERENCES users(id),
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);

    await pool.query(
      'ALTER TABLE restaurant_reservation_blocks ADD COLUMN IF NOT EXISTS organization_id INT NULL',
    );

    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_reservation_blocks_estab_date
        ON restaurant_reservation_blocks (establishment_id, start_datetime, end_datetime);
    `);

    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_reservation_blocks_area
        ON restaurant_reservation_blocks (area_id);
    `);
  };

  // Lista bloqueios com filtros opcionais
  // IMPORTANTE: rota pública (sem autenticação) para permitir que o frontend
  // da página /reservar oculte horários bloqueados. Os dados expostos aqui
  // não incluem informações sensíveis de usuário.
  router.get('/', async (req, res) => {
    try {
      const { establishment_id, date } = req.query;
      const params = [];
      let where = 'WHERE 1=1';

      if (establishment_id) {
        params.push(establishment_id);
        where += ` AND establishment_id = $${params.length}`;
      }

      if (date) {
        // Bloqueios que tocam o dia informado
        params.push(date);
        params.push(date);
        where += ` AND start_datetime::date <= $${params.length - 1}
                   AND end_datetime::date >= $${params.length}`;
      }

      {
        const scope = establishmentScopeClause(req, 'establishment_id', params.length + 1);
        if (scope.sql) {
          where += scope.sql;
          params.push(...scope.params);
        }
      }

      let result;
      try {
        result = await pool.query(
          `SELECT * FROM restaurant_reservation_blocks ${where}
           ORDER BY start_datetime ASC`,
          params
        );
      } catch (error) {
        // Se a tabela não existir (erro 42P01), cria e tenta de novo
        if (error.code === '42P01') {
          console.warn('Tabela restaurant_reservation_blocks não encontrada. Criando automaticamente...');
          await ensureBlocksTableExists();
          result = await pool.query(
            `SELECT * FROM restaurant_reservation_blocks ${where}
             ORDER BY start_datetime ASC`,
            params
          );
        } else {
          throw error;
        }
      }

      res.json({ success: true, blocks: result.rows });
    } catch (error) {
      console.error('❌ Erro ao buscar bloqueios de agenda:', error);
      res.status(500).json({ success: false, error: 'Erro interno do servidor' });
    }
  });

  // Cria um novo bloqueio
  router.post('/', authenticateToken, async (req, res) => {
    try {
      const {
        establishment_id,
        area_id,
        start_datetime,
        end_datetime,
        reason,
        recurrence_type = 'none',
        recurrence_weekday = null,
        max_people_capacity = null,
      } = req.body;

      if (!establishment_id || !start_datetime || !end_datetime || !reason) {
        return res.status(400).json({
          success: false,
          error: 'Campos obrigatórios: establishment_id, start_datetime, end_datetime, reason',
        });
      }

      if (!(await require('../tenancy/reservationScope').denyIfCannotReadReservation(pool, req, res, establishment_id, 'operational', 'Estabelecimento não encontrado'))) {
        return;
      }

      const userId = req.user?.id || null;

      let organizationId = await resolveOrganizationIdForEstablishment(
        pool,
        establishment_id,
      );
      if (!organizationId) {
        organizationId = await resolveOrganizationIdForUser(pool, req.user);
      }
      const rlsCtx = rlsContextFromRequest(req, organizationId);
      if (!rlsCtx) {
        return res.status(503).json({
          success: false,
          error: 'Organização indisponível para criar bloqueio.',
        });
      }

      const insertSql = `INSERT INTO restaurant_reservation_blocks (
            establishment_id, area_id, start_datetime, end_datetime,
            reason, recurrence_type, recurrence_weekday, max_people_capacity, created_by, organization_id
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
          RETURNING *`;
      const insertParams = [
        establishment_id,
        area_id || null,
        start_datetime,
        end_datetime,
        reason,
        recurrence_type,
        recurrence_weekday,
        max_people_capacity,
        userId,
        organizationId,
      ];

      let result;
      try {
        result = await queryWithRlsContext(pool, rlsCtx, insertSql, insertParams);
      } catch (error) {
        // Se a tabela não existir (erro 42P01), cria e tenta de novo
        if (error.code === '42P01') {
          console.warn('Tabela restaurant_reservation_blocks não encontrada. Criando automaticamente...');
          await ensureBlocksTableExists();
          result = await queryWithRlsContext(pool, rlsCtx, insertSql, insertParams);
        } else {
          throw error;
        }
      }

      const created = result.rows[0];
      notifyBlockChange({
        establishmentId: created.establishment_id,
        action: 'created',
        blockIds: [created.id],
        date: String(created.start_datetime).slice(0, 10),
        reason: created.reason,
      });

      res.status(201).json({ success: true, block: created });
    } catch (error) {
      console.error('❌ Erro ao criar bloqueio de agenda:', error);
      res.status(500).json({ success: false, error: 'Erro interno do servidor' });
    }
  });

  // Atualiza um bloqueio existente
  router.put('/:id', authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const {
        area_id,
        start_datetime,
        end_datetime,
        reason,
        recurrence_type,
        recurrence_weekday,
        max_people_capacity,
      } = req.body;

      const fields = [];
      const params = [];
      let idx = 1;

      const addField = (name, value) => {
        fields.push(`${name} = $${idx}`);
        params.push(value);
        idx += 1;
      };

      if (area_id !== undefined) addField('area_id', area_id);
      if (start_datetime !== undefined) addField('start_datetime', start_datetime);
      if (end_datetime !== undefined) addField('end_datetime', end_datetime);
      if (reason !== undefined) addField('reason', reason);
      if (recurrence_type !== undefined) addField('recurrence_type', recurrence_type);
      if (recurrence_weekday !== undefined) addField('recurrence_weekday', recurrence_weekday);
      if (max_people_capacity !== undefined) addField('max_people_capacity', max_people_capacity);

      if (!fields.length) {
        return res.status(400).json({ success: false, error: 'Nenhum campo para atualizar' });
      }

      const existing = await pool.query(
        'SELECT establishment_id FROM restaurant_reservation_blocks WHERE id = $1 LIMIT 1',
        [id],
      );
      if (existing.rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Bloqueio não encontrado' });
      }
      if (!(await require('../tenancy/reservationScope').denyIfCannotReadReservation(pool, req, res, existing.rows[0].establishment_id, 'operational', 'Bloqueio não encontrado'))) {
        return;
      }

      params.push(id);

      await pool.query(
        `UPDATE restaurant_reservation_blocks
         SET ${fields.join(', ')}
         WHERE id = $${idx}`,
        params
      );

      notifyBlockChange({
        establishmentId: existing.rows[0].establishment_id,
        action: 'updated',
        blockIds: [Number(id)],
        date: start_datetime ? String(start_datetime).slice(0, 10) : null,
        reason: reason || null,
      });

      res.json({ success: true });
    } catch (error) {
      console.error('❌ Erro ao atualizar bloqueio de agenda:', error);
      res.status(500).json({ success: false, error: 'Erro interno do servidor' });
    }
  });

  // Remove um bloqueio
  router.delete('/:id', authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const existing = await pool.query(
        'SELECT establishment_id, start_datetime FROM restaurant_reservation_blocks WHERE id = $1 LIMIT 1',
        [id],
      );
      if (existing.rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Bloqueio não encontrado' });
      }
      if (!(await require('../tenancy/reservationScope').denyIfCannotReadReservation(pool, req, res, existing.rows[0].establishment_id, 'operational', 'Bloqueio não encontrado'))) {
        return;
      }
      await pool.query('DELETE FROM restaurant_reservation_blocks WHERE id = $1', [id]);

      notifyBlockChange({
        establishmentId: existing.rows[0].establishment_id,
        action: 'deleted',
        blockIds: [Number(id)],
        date: String(existing.rows[0].start_datetime).slice(0, 10),
      });

      res.json({ success: true });
    } catch (error) {
      console.error('❌ Erro ao deletar bloqueio de agenda:', error);
      res.status(500).json({ success: false, error: 'Erro interno do servidor' });
    }
  });

  return router;
};

