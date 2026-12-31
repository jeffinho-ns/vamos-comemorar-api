// routes/restaurantReservations.js

const express = require('express');
const router = express.Router();
const NotificationService = require('../services/notificationService');
const authenticateToken = require('../middleware/auth');
const requireStaffUser = require('../tenancy/requireStaffUser');
const { logAction } = require('../middleware/actionLogger');
const { getRooftopFlowRoomFromReservation, getRooftopFlowRoomFromGuestList, emitRooftopQueueRefresh } = require('../utils/rooftopFlowSocket');
const { loadActiveRestaurantAreas } = require('../services/conversationEngine/helpers');
const { sendFlyersForEvent } = require('../services/flyer/flyerService');
const optionalAuth = require('../middleware/optionalAuth');
const tenantMiddleware = require('../tenancy/tenantMiddleware');
const requireModule = require('../tenancy/requireModule');
const reservasPermissionMiddleware = require('../tenancy/reservasPermissionMiddleware');
const {
  establishmentScopeClause,
  canReadEstablishment,
  denyIfCannotReadEstablishment,
} = require('../tenancy/queryScope');
const establishmentRules = require('../services/establishmentRules');
const {
  isSecondGiroBistro,
  shouldForceEsperaAntecipada,
  withEsperaAntecipadaNotes,
  stripEsperaAntecipadaNotes,
} = require('../services/bistroSecondGiro');
const { resolveOrganizationIdForEstablishment } = require('../tenancy/resolveOrganizationId');
const {
  canonicalizeReservaEstablishmentId,
  queryEstablishmentIdsForReservations,
} = require('../services/reservaEstablishmentIds');
const {
  checkAreaCapacity,
  isConfirmingStatus,
} = require('../services/areaCapacityCheck');
const { emitBiLiveChanged } = require('../utils/biLiveRealtime');

module.exports = (pool) => {
  // SaaS multi-tenant: identifica o usuário se houver token e OBSERVA acesso por tenant.
  // INERTE enquanto SAAS_MODE != observe/on — não bloqueia nada (ver tenancy/README.md).
  router.use(optionalAuth);
  router.use(require('../commercial/publicationGate').publicationMiddleware(pool, 'reservas'));
  router.use(tenantMiddleware());
  router.use(requireModule('reservas'));
  router.use(reservasPermissionMiddleware);
  let reservationPolicyTableReady = false;
  const ensureReservationPolicyTable = async () => {
    if (reservationPolicyTableReady) return;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS restaurant_reservation_policy (
        establishment_id INT PRIMARY KEY,
        allow_capacity_override BOOLEAN NOT NULL DEFAULT FALSE,
        allow_outside_hours BOOLEAN NOT NULL DEFAULT FALSE,
        max_daily_people INT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
    await pool.query(
      'ALTER TABLE restaurant_reservation_policy ADD COLUMN IF NOT EXISTS max_daily_people INT NULL;'
    );
    reservationPolicyTableReady = true;
  };

  const getReservationPolicy = async (establishmentId) => {
    await ensureReservationPolicyTable();
    try {
      const result = await pool.query(
        `SELECT allow_capacity_override, allow_outside_hours, max_daily_people
         FROM restaurant_reservation_policy
         WHERE establishment_id = $1`,
        [establishmentId]
      );
      if (!result.rows[0]) {
        return {
          allow_capacity_override: false,
          allow_outside_hours: false,
          max_daily_people: null,
        };
      }
      const rawMax = result.rows[0].max_daily_people;
      const max =
        rawMax === null || rawMax === undefined ? null : Math.max(0, Number(rawMax) || 0);
      return {
        allow_capacity_override: !!result.rows[0].allow_capacity_override,
        allow_outside_hours: !!result.rows[0].allow_outside_hours,
        max_daily_people: max && max > 0 ? max : null,
      };
    } catch (e) {
      console.error('⚠️ getReservationPolicy:', e);
      return {
        allow_capacity_override: false,
        allow_outside_hours: false,
        max_daily_people: null,
      };
    }
  };

  /** Snapshot estável para auditoria (antes/depois) em logs de reserva */
  function auditReservationSnapshot(row) {
    if (!row) return null;
    return {
      client_name: row.client_name,
      client_phone: row.client_phone,
      client_email: row.client_email,
      reservation_date: row.reservation_date,
      reservation_time: row.reservation_time,
      number_of_people: row.number_of_people,
      area_id: row.area_id,
      area_name: row.area_name,
      table_number: row.table_number,
      status: row.status,
      notes: row.notes,
      establishment_id: row.establishment_id,
      establishment_name: row.establishment_name,
      origin: row.origin,
      check_in_time: row.check_in_time,
      check_out_time: row.check_out_time,
    };
  }

  // Limite diário e regras por perfil (config em establishments — Fase 7)

  const operatingWindowsCache = new Map();

  const { getDefaultWindowsForEstablishmentId } = require('../services/operationalHours/defaultWeeklySchedule');

  const defaultWindowsByEstablishment = async (establishmentId, dateStr) => {
    if (dateStr === '2026-04-20') {
      const rules = await establishmentRules.getEstablishmentRules(pool, establishmentId);
      const profile = rules?.profile;
      if (profile === 'seu_justino') {
        return [{ start: '12:00', end: '00:00', label: 'Segunda especial (20/04): 12:00–00:00' }];
      }
      if (profile === 'pracinha') {
        return [{ start: '14:00', end: '00:00', label: 'Segunda especial (20/04): 14:00–00:00' }];
      }
      if (profile === 'rooftop') {
        return [{ start: '12:00', end: '20:00', label: 'Segunda especial (20/04): 12:00–20:00' }];
      }
    }

    return getDefaultWindowsForEstablishmentId(establishmentId, dateStr).map((windowText) => {
      const [start, end] = String(windowText).split('-');
      return {
        start,
        end,
        label: `${start}–${end}`,
      };
    });
  };

  const toMinutes = (timeStr) => {
    const [h, m] = String(timeStr || '').split(':').map(Number);
    if (Number.isNaN(h)) return null;
    return h * 60 + (Number.isNaN(m) ? 0 : m);
  };

  const isTimeWithinWindows = (timeStr, windows) => {
    const value = toMinutes(timeStr);
    if (value == null || !Array.isArray(windows) || windows.length === 0) return false;
    return windows.some((w) => {
      const startMin = toMinutes(w.start);
      const endMin = toMinutes(w.end);
      if (startMin == null || endMin == null) return false;
      if (endMin < startMin) {
        return value >= startMin || value <= endMin;
      }
      return value >= startMin && value <= endMin;
    });
  };

  const getOperatingWindowsForDate = async (establishmentId, dateStr) => {
    const cacheKey = `${establishmentId}|${dateStr}`;
    if (operatingWindowsCache.has(cacheKey)) {
      return operatingWindowsCache.get(cacheKey);
    }

    let windows = [];
    try {
      const overrideResult = await pool.query(
        `SELECT is_open, start_time::text, end_time::text, second_start_time::text, second_end_time::text
           FROM restaurant_reservation_date_overrides
          WHERE establishment_id = $1 AND override_date = $2
          LIMIT 1`,
        [establishmentId, dateStr]
      );

      if (overrideResult.rows.length > 0) {
        const o = overrideResult.rows[0];
        if (!o.is_open) {
          windows = [];
        } else {
          if (o.start_time && o.end_time) {
            windows.push({
              start: o.start_time.slice(0, 5),
              end: o.end_time.slice(0, 5),
              label: `${o.start_time.slice(0, 5)}–${o.end_time.slice(0, 5)}`,
            });
          }
          if (o.second_start_time && o.second_end_time) {
            windows.push({
              start: o.second_start_time.slice(0, 5),
              end: o.second_end_time.slice(0, 5),
              label: `${o.second_start_time.slice(0, 5)}–${o.second_end_time.slice(0, 5)}`,
            });
          }
        }
        operatingWindowsCache.set(cacheKey, windows);
        return windows;
      }

      const date = new Date(`${dateStr}T00:00:00`);
      if (!Number.isNaN(date.getTime())) {
        const weekday = date.getDay();
        const weeklyResult = await pool.query(
          `SELECT is_open, start_time::text, end_time::text, second_start_time::text, second_end_time::text
             FROM restaurant_reservation_operating_hours
            WHERE establishment_id = $1 AND weekday = $2
            LIMIT 1`,
          [establishmentId, weekday]
        );
        if (weeklyResult.rows.length > 0) {
          const w = weeklyResult.rows[0];
          if (w.is_open) {
            if (w.start_time && w.end_time) {
              windows.push({
                start: w.start_time.slice(0, 5),
                end: w.end_time.slice(0, 5),
                label: `${w.start_time.slice(0, 5)}–${w.end_time.slice(0, 5)}`,
              });
            }
            if (w.second_start_time && w.second_end_time) {
              windows.push({
                start: w.second_start_time.slice(0, 5),
                end: w.second_end_time.slice(0, 5),
                label: `${w.second_start_time.slice(0, 5)}–${w.second_end_time.slice(0, 5)}`,
              });
            }
          }
          operatingWindowsCache.set(cacheKey, windows);
          return windows;
        }
      }
    } catch (e) {
      // fallback para regras antigas quando tabelas ainda não existem
    }

    windows = await defaultWindowsByEstablishment(establishmentId, dateStr);
    operatingWindowsCache.set(cacheKey, windows);
    return windows;
  };

  // Determina se um horário do Reserva Rooftop pertence ao "almoço" ou "jantar"
  // com base na data (para saber o dia da semana) e nas faixas de funcionamento
  // DEFINITIVAS:
  //
  // - Terça a Quinta: 1 giro único (jantar)
  //     • 18:00–22:30 → jantar
  //
  // - Sexta: 2 giros
  //     • 12:00–16:00 → almoço (1º giro)
  //     • 17:00–22:30 → jantar (2º giro)
  //
  // - Sábado: 2 giros
  //     • 12:00–16:00 → almoço (1º giro)
  //     • 17:00–22:30 → jantar (2º giro)
  //
  // - Domingo: 2 giros
  //     • 12:00–16:00 → almoço (1º giro)
  //     • 17:00–20:30 → jantar (2º giro)
  //
  // Janela morta (sem reservas nem lista de espera):
  //   • Entre 16:01 e 16:59 em Sexta, Sábado e Domingo.
  const getRooftopShift = async (establishmentId, dateStr, timeStr) => {
    if (!dateStr || !timeStr) return null;
    try {
      const windows = await getOperatingWindowsForDate(establishmentId, dateStr);
      if (!isTimeWithinWindows(timeStr, windows)) return null;
      if (windows.length <= 1) return 'dinner';
      const first = windows[0];
      return isTimeWithinWindows(timeStr, [first]) ? 'lunch' : 'dinner';
    } catch (e) {
      console.warn('⚠️ Erro ao calcular shift (dualShift):', e.message);
      return null;
    }
  };

  const isSameRooftopShift = async (establishmentId, dateStr, timeA, timeB) => {
    const shiftA = await getRooftopShift(establishmentId, dateStr, timeA);
    const shiftB = await getRooftopShift(establishmentId, dateStr, timeB);
    if (!shiftA || !shiftB) return false;
    return shiftA === shiftB;
  };

  const isWithinOperatingHours = async (establishmentId, dateStr, timeStr) => {
    if (!dateStr || !timeStr) return false;
    const windows = await getOperatingWindowsForDate(establishmentId, dateStr);
    if (!windows.length) return false;
    return isTimeWithinWindows(timeStr, windows);
  };

  const normalizeReservationDateValue = (value) => {
    if (!value) return '';
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) return '';
      return value.toISOString().split('T')[0];
    }
    const text = String(value);
    if (text.includes('T')) return text.split('T')[0];
    return text.substring(0, 10);
  };

  const normalizeReservationTimeValue = (value) => {
    const text = String(value || '').trim();
    if (!text) return '';
    const [hours, minutes] = text.split(':');
    const h = String(hours || '0').padStart(2, '0');
    const m = String(minutes || '0').padStart(2, '0');
    return `${h}:${m}`;
  };

  const isSameReservationSlot = (existingReservation, { areaId, date, time }) =>
    Number(areaId) === Number(existingReservation.area_id) &&
    normalizeReservationDateValue(date) ===
      normalizeReservationDateValue(existingReservation.reservation_date) &&
    normalizeReservationTimeValue(time) ===
      normalizeReservationTimeValue(existingReservation.reservation_time);

  // Regras de bloqueio de agenda devem valer sempre, independentemente de
  // permissões de horário (allow_outside_hours).
  const checkReservationBlocks = async ({
    establishmentIdNumber,
    areaIdNumber,
    reservationDate,
    reservationTime,
    numberOfPeople,
    allowCapacityOverride = false,
    excludeReservationId = null,
  }) => {
    if (!reservationDate || !reservationTime || !establishmentIdNumber) {
      return null;
    }

    const reservationDateTime = `${reservationDate}T${String(reservationTime).substring(0, 8)}`;

    // 1) Bloqueios por intervalo específico.
    const blocksResult = await pool.query(
      `
      SELECT *
      FROM restaurant_reservation_blocks
      WHERE establishment_id = $1
        AND (area_id IS NULL OR area_id = $2)
        AND start_datetime <= $3
        AND end_datetime   >= $3
      `,
      [establishmentIdNumber, areaIdNumber || null, reservationDateTime]
    );

    let activeBlock = blocksResult.rows[0] || null;

    // 2) Bloqueios recorrentes semanais.
    if (!activeBlock) {
      const weekday = new Date(reservationDate + 'T00:00:00').getDay();
      const recResult = await pool.query(
        `
        SELECT *
        FROM restaurant_reservation_blocks
        WHERE establishment_id = $1
          AND (area_id IS NULL OR area_id = $2)
          AND recurrence_type = 'weekly'
          AND recurrence_weekday = $3
        `,
        [establishmentIdNumber, areaIdNumber || null, weekday]
      );
      activeBlock = recResult.rows[0] || null;
    }

    if (!activeBlock) return null;

    // Bloqueio total.
    if (activeBlock.max_people_capacity == null) {
      return {
        blocked: true,
        error:
          activeBlock.reason ||
          'Este período está bloqueado para novas reservas. Por favor, escolha outro dia/horário.',
      };
    }

    // Bloqueio parcial por capacidade.
    if (!allowCapacityOverride) {
      const capParams = [reservationDate, establishmentIdNumber, areaIdNumber || null];
      let excludeClause = '';
      if (excludeReservationId) {
        capParams.push(Number(excludeReservationId));
        excludeClause = ` AND id <> $${capParams.length}`;
      }
      const capResult = await pool.query(
        `
        SELECT COALESCE(SUM(number_of_people), 0)::int AS total_people
        FROM restaurant_reservations
        WHERE reservation_date = $1
          AND establishment_id = $2
          AND ($3::int IS NULL OR area_id = $3)
          AND status IN (
            'NOVA', 'CONFIRMADA', 'CHECKED_IN', 'SEATED',
            'confirmed', 'checked-in', 'seated'
          )${excludeClause}
        `,
        capParams
      );

      const currentPeople = parseInt(capResult.rows[0].total_people, 10) || 0;
      const incomingPeople = Number(numberOfPeople) || 0;

      if (currentPeople + incomingPeople > activeBlock.max_people_capacity) {
        return {
          blocked: true,
          error:
            'Este horário está com capacidade reduzida e já atingiu o limite de pessoas permitido. ' +
            'Por favor, escolha outro horário ou data.',
        };
      }
    }

    return null;
  };

  /**
   * @route   GET /api/restaurant-reservations
   * @desc    Lista todas as reservas do restaurante com filtros opcionais
   * @access  Private
   */
  router.get('/', requireStaffUser, async (req, res) => {
    try {
      const { date, status, area_id, establishment_id, limit, sort, order, include_cancelled } = req.query;
      
      console.log('🔍 [GET /restaurant-reservations] Parâmetros:', { 
        date, status, area_id, establishment_id, limit, include_cancelled 
      });
      
      let query = `
        SELECT
          rr.*,
          COALESCE(NULLIF(TRIM(rr.area_display_name), ''), ra.name) as area_name,
          u.name as created_by_name,
          COALESCE(p.name, b.name) as establishment_name,
          gl_latest.event_type
        FROM restaurant_reservations rr
        LEFT JOIN restaurant_areas ra ON rr.area_id = ra.id
        LEFT JOIN users u ON rr.created_by = u.id
        LEFT JOIN places p ON rr.establishment_id = p.id
        LEFT JOIN bars b ON rr.establishment_id = b.id
        LEFT JOIN (
          SELECT DISTINCT ON (reservation_id)
            reservation_id,
            event_type::text AS event_type
          FROM guest_lists
          WHERE reservation_type = 'restaurant'
          ORDER BY reservation_id, id DESC
        ) gl_latest ON gl_latest.reservation_id = rr.id
        WHERE 1=1
      `;
      const params = [];
      let paramIndex = 1;
      
      // Por padrão, excluir reservas canceladas e finalizadas, a menos que include_cancelled=true
      // Status inativos que não bloqueiam mesas: cancelled, completed, finalized, no_show
      if (include_cancelled !== 'true') {
        query += ` AND rr.status NOT IN (
          'cancelled', 'CANCELADA', 'CANCELED', 'CANCELLED',
          'completed', 'COMPLETED', 'CONCLUIDA', 'CONCLUÍDA', 'FINALIZADA', 'FINALIZED',
          'no_show', 'NO_SHOW', 'NO-SHOW'
        )`;
      }
      
      if (date) { query += ` AND rr.reservation_date = $${paramIndex++}`; params.push(date); }
      if (status) { query += ` AND rr.status = $${paramIndex++}`; params.push(status); }
      if (area_id) { query += ` AND rr.area_id = $${paramIndex++}`; params.push(area_id); }
      if (establishment_id) {
        const ids = queryEstablishmentIdsForReservations(establishment_id);
        if (ids.length === 1) {
          query += ` AND rr.establishment_id = $${paramIndex++}`;
          params.push(ids[0]);
        } else if (ids.length > 1) {
          query += ` AND rr.establishment_id = ANY($${paramIndex++}::int[])`;
          params.push(ids);
        }
      }
      // SaaS multi-tenant: isolamento de LEITURA por escopo do usuário autenticado.
      // INERTE enquanto SAAS_MODE != on (não altera a query); admin/anônimo veem tudo.
      {
        const scope = establishmentScopeClause(req, 'rr.establishment_id', paramIndex);
        if (scope.sql) { query += scope.sql; params.push(...scope.params); paramIndex = scope.nextIndex; }
      }
      if (sort && order) { query += ` ORDER BY rr."${sort}" ${order.toUpperCase()}`; } 
      else { query += ` ORDER BY rr.reservation_date DESC, rr.reservation_time DESC`; }
      if (limit) { query += ` LIMIT $${paramIndex++}`; params.push(parseInt(limit)); }

      const reservationsResult = await pool.query(query, params);
      const reservations = reservationsResult.rows;
      
      console.log(`✅ [GET /restaurant-reservations] ${reservations.length} reservas encontradas`);
      
      if (reservations.length === 0) {
        console.log('⚠️ Nenhuma reserva encontrada. Verifique:');
        console.log('   1. Se há reservas no banco para este estabelecimento');
        console.log('   2. Se as datas estão corretas (ano atual)');
        console.log('   3. Se o establishment_id está correto');
      }
      
      res.json({ success: true, reservations, totalFound: reservations.length });
    } catch (error) {
      console.error('❌ Erro ao buscar reservas:', error);
      res.status(500).json({ success: false, error: 'Erro interno do servidor', message: error.message });
    }
  });

  /**
   * @route   GET /api/restaurant-reservations/capacity/check
   * @desc    Verifica capacidade disponível para uma data específica
   * @access  Private
   */
  router.get('/capacity/check', async (req, res) => {
    try {
      const { date, establishment_id, new_reservation_people, time } = req.query;

      if (!date || !establishment_id) {
        return res.status(400).json({
          success: false,
          error: 'Parâmetros obrigatórios: date, establishment_id'
        });
      }

      // Filtrar áreas pelo estabelecimento (mesma lógica de GET /api/restaurant-areas:
      // id 9 = Reserva Rooftop; demais = excluir áreas "Reserva Rooftop - ...")
      const establishmentIdNum = canonicalizeReservaEstablishmentId(
        parseInt(establishment_id, 10) || 0,
      );
      const estRules = await establishmentRules.getEstablishmentRules(pool, establishmentIdNum);
      const usesDualShiftEst = establishmentRules.usesDualShift(estRules);
      const strictHoursEst = establishmentRules.usesStrictHours(estRules);
      const capacityPolicy = await getReservationPolicy(establishmentIdNum);
      const areaWhere = establishmentRules.buildAreasNameFilterSql(estRules);

      const areasResult = await pool.query(
        `SELECT
           COALESCE(SUM(ra.capacity_dinner), 0)::int as total_dinner,
           COALESCE(SUM(ra.capacity_lunch), 0)::int as total_lunch
         FROM restaurant_areas ra
         WHERE ra.is_active = TRUE AND ${areaWhere}`
      );

      const totalDinner = Math.max(0, parseInt(areasResult.rows[0]?.total_dinner, 10) || 0);
      const totalLunch = Math.max(0, parseInt(areasResult.rows[0]?.total_lunch, 10) || 0);

      const timeStr = time && String(time).trim() ? String(time).trim() : null;
      let rooftopShift = null;

      if (usesDualShiftEst && timeStr) {
        rooftopShift = await getRooftopShift(establishmentIdNum, date, timeStr);
      }

      let totalCapacity = totalDinner;
      if (totalCapacity === 0 && totalLunch > 0) {
        totalCapacity = totalLunch;
      }

      // Para o Reserva Rooftop, usar capacidade distinta por turno (almoço/jantar)
      if (usesDualShiftEst && rooftopShift) {
        if (rooftopShift === 'lunch' && totalLunch > 0) {
          totalCapacity = totalLunch;
        } else if (rooftopShift === 'dinner' && totalDinner > 0) {
          totalCapacity = totalDinner;
        }
      }

      if (totalCapacity === 0) {
        totalCapacity = 99999;
      }

      // Override: limite diário de pessoas configurado por estabelecimento
      // (politica restaurant_reservation_policy.max_daily_people). Quando
      // definido (>0), passa a ser o teto real do dia para esse estabelecimento.
      if (
        capacityPolicy.max_daily_people &&
        Number.isFinite(capacityPolicy.max_daily_people) &&
        capacityPolicy.max_daily_people > 0
      ) {
        totalCapacity = capacityPolicy.max_daily_people;
      }

      // Contar pessoas das reservas ativas para a data (valores numéricos seguros)
      let currentPeople = 0;

      const capacityEstablishmentIds = queryEstablishmentIdsForReservations(establishmentIdNum);

      // Para o Reserva Rooftop, somar apenas as pessoas do mesmo turno (almoço/jantar)
      if (usesDualShiftEst && timeStr && rooftopShift) {
        const activeReservationsResult = await pool.query(
          `
          SELECT reservation_time, number_of_people
          FROM restaurant_reservations
          WHERE reservation_date = $1
            AND establishment_id = ANY($2::int[])
            AND status IN ('confirmed', 'checked-in', 'seated')
        `,
          [date, capacityEstablishmentIds]
        );

        const rows = activeReservationsResult.rows || [];
        currentPeople = 0;
        for (const row of rows) {
          const rowTime = row.reservation_time ? String(row.reservation_time) : '';
          if (!rowTime) continue;
          const sameShift = await isSameRooftopShift(establishmentIdNum, date, rowTime, timeStr);
          if (sameShift) {
            currentPeople += Math.max(0, Number(row.number_of_people) || 0);
          }
        }
      } else {
        const activeReservationsResult = await pool.query(
          `
        SELECT COALESCE(SUM(number_of_people), 0)::int as total_people
        FROM restaurant_reservations
        WHERE reservation_date = $1
        AND establishment_id = ANY($2::int[])
        AND status IN ('confirmed', 'checked-in', 'seated')
      `,
          [date, capacityEstablishmentIds]
        );

        currentPeople = Math.max(
          0,
          parseInt(activeReservationsResult.rows[0]?.total_people, 10) || 0
        );
      }

      const newPeople = Math.max(0, parseInt(new_reservation_people, 10) || 0);
      const totalWithNew = currentPeople + newPeople;

      // Limite de quantidade de reservas por dia para o Reserva Rooftop
      let dailyReservationsCount = null;
      let dailyReservationsLimitReached = false;

      const maxDailyReservations = establishmentRules.getMaxDailyReservations(estRules);

      if (maxDailyReservations) {
        try {
          const dailyCountResult = await pool.query(
            `
            SELECT COUNT(*) AS count
            FROM restaurant_reservations
            WHERE reservation_date = $1
              AND establishment_id = ANY($2::int[])
              AND status NOT IN (
                'cancelled', 'CANCELADA', 'CANCELED', 'CANCELLED',
                'completed', 'COMPLETED', 'CONCLUIDA', 'CONCLUÍDA', 'FINALIZADA', 'FINALIZED',
                'no_show', 'NO_SHOW', 'NO-SHOW'
              )
          `,
            [date, capacityEstablishmentIds]
          );
          dailyReservationsCount =
            parseInt(dailyCountResult.rows[0]?.count, 10) || 0;
          dailyReservationsLimitReached =
            !capacityPolicy.allow_capacity_override &&
            dailyReservationsCount >= maxDailyReservations;
        } catch (e) {
          console.error(
            '⚠️ Erro ao verificar limite diário de reservas (capacity.check):',
            e
          );
        }
      }

      // Trava só para o mesmo dia + hora: só considera waitlist quando `time` é informado
      // e apenas entradas com preferred_date + preferred_time exatos (mesmo estabelecimento)
      let hasWaitlist = false;
      if (time && String(time).trim()) {
        const timeTrim = String(time).trim();
        const timeHhMm = timeTrim.length >= 5 ? timeTrim.substring(0, 5) : timeTrim;
        const timeHhMmSs = timeHhMm.length === 5 ? timeHhMm + ':00' : timeHhMm;
        const waitlistCountResult = await pool.query(
          `SELECT COUNT(*) as count FROM waitlist
           WHERE status = 'AGUARDANDO' AND establishment_id = $1 AND preferred_date = $2
             AND COALESCE(has_bistro_table, FALSE) = FALSE
             AND preferred_time IS NOT NULL
             AND (TRIM(preferred_time::text) = $3 OR TRIM(preferred_time::text) = $4 OR LEFT(TRIM(preferred_time::text), 5) = $5)`,
          [establishment_id, date, timeHhMm, timeHhMmSs, timeHhMm]
        );
        hasWaitlist = parseInt(waitlistCountResult.rows[0].count) > 0;
      }

      // Se for Reserva Rooftop e o horário não estiver em nenhum turno válido,
      // nunca permitir reserva via capacity.check (salvo política allow_outside_hours)
      let outsideOperatingHours = false;
      if (
        !capacityPolicy.allow_outside_hours &&
        strictHoursEst &&
        timeStr
      ) {
        if (usesDualShiftEst) {
          outsideOperatingHours = !rooftopShift;
        } else {
          outsideOperatingHours = !(await isWithinOperatingHours(
            establishmentIdNum,
            date,
            timeStr,
          ));
        }
      }

      const capacityOk =
        capacityPolicy.allow_capacity_override || totalWithNew <= totalCapacity;

      const canMakeReservation =
        !hasWaitlist &&
        !dailyReservationsLimitReached &&
        !outsideOperatingHours &&
        capacityOk;

      const availableCapacity = Math.max(0, totalCapacity - currentPeople);

      res.json({
        success: true,
        capacity: {
          totalCapacity,
          currentPeople,
          newPeople,
          totalWithNew,
          availableCapacity,
          hasWaitlist,
          canMakeReservation,
          occupancyPercentage:
            totalCapacity > 0
              ? Math.round((currentPeople / totalCapacity) * 100)
              : 0,
          // Informações extras específicas do Reserva Rooftop
          rooftopShift,
          dailyReservationsCount,
          dailyReservationsLimitReached,
          maxDailyReservationsRooftop: maxDailyReservations,
          outsideOperatingHours,
          outsideRooftopOperatingHours: outsideOperatingHours,
        }
      });

    } catch (error) {
      console.error('❌ Erro ao verificar capacidade:', error);
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor'
      });
    }
  });

  /**
   * @route   GET /api/restaurant-reservations/area-capacity
   * @desc    Capacidade por área (Camarotes / Áreas VIP / Rooftop) para uma data
   * @access  Private (escopo do estabelecimento)
   */
  router.get('/area-capacity', async (req, res) => {
    try {
      const areaId = parseInt(String(req.query.area_id || ''), 10);
      const establishmentId = canonicalizeReservaEstablishmentId(
        parseInt(String(req.query.establishment_id || ''), 10) || 0
      );
      const { normalizeReservationDateToYmd } = require('../services/areaCapacityCheck');
      const reservationDate = normalizeReservationDateToYmd(
        req.query.date != null ? String(req.query.date) : null
      );
      const people = parseInt(String(req.query.people || req.query.number_of_people || '0'), 10);
      const excludeId = req.query.exclude_reservation_id
        ? parseInt(String(req.query.exclude_reservation_id), 10)
        : null;

      if (!Number.isFinite(areaId) || areaId <= 0 || !establishmentId || !reservationDate) {
        return res.status(400).json({
          success: false,
          error: 'Parâmetros obrigatórios válidos: area_id, establishment_id, date (YYYY-MM-DD)',
        });
      }

      if (!(await require('../tenancy/reservationScope').denyIfCannotReadReservation(pool, req, res, establishmentId, 'operational'))) {
        return;
      }

      const capacity = await checkAreaCapacity(pool, {
        areaId,
        establishmentId,
        reservationDate,
        requestedPeople: Number.isFinite(people) ? Math.max(0, people) : 0,
        excludeReservationId: Number.isFinite(excludeId) ? excludeId : null,
        areaDisplayName: req.query.area_display_name
          ? String(req.query.area_display_name)
          : null,
        tableNumber: req.query.table_number
          ? String(req.query.table_number)
          : null,
      });

      return res.json({ success: true, ...capacity });
    } catch (error) {
      const status = error.statusCode || 500;
      console.error('❌ Erro ao verificar capacidade por área:', error);
      return res.status(status).json({
        success: false,
        error: status === 500 ? 'Erro interno do servidor' : error.message,
      });
    }
  });

  /**
   * @route   GET /api/restaurant-reservations/:id/area-capacity
   * @desc    Capacidade da área da reserva (aviso ao confirmar Camarote/VIP/Rooftop)
   * @access  Private
   */
  router.get('/:id/area-capacity', requireStaffUser, async (req, res) => {
    try {
      const id = parseInt(String(req.params.id || ''), 10);
      if (!Number.isFinite(id) || id <= 0) {
        return res.status(400).json({ success: false, error: 'ID inválido' });
      }

      const existing = await pool.query(
        `SELECT id, establishment_id FROM restaurant_reservations WHERE id = $1`,
        [id]
      );
      if (!existing.rows[0]) {
        return res.status(404).json({ success: false, error: 'Reserva não encontrada' });
      }
      if (!(await require('../tenancy/reservationScope').denyIfCannotReadReservation(pool, req, res, existing.rows[0].establishment_id, 'operational'))) {
        return;
      }

      const capacity = await checkAreaCapacity(pool, { reservationId: id });
      return res.json({ success: true, ...capacity });
    } catch (error) {
      const status = error.statusCode || 500;
      console.error('❌ Erro ao verificar capacidade por área da reserva:', error);
      return res.status(status).json({
        success: false,
        error: status === 500 ? 'Erro interno do servidor' : error.message,
      });
    }
  });

  /**
   * @route   GET /api/restaurant-reservations/stats/dashboard
   * @desc    Busca estatísticas para o dashboard
   * @access  Private
   */
  router.get('/stats/dashboard', requireStaffUser, async (req, res) => {
    try {
      const today = new Date().toISOString().split('T')[0];

      // SaaS multi-tenant: isolamento por escopo do usuário autenticado.
      // INERTE enquanto SAAS_MODE != on (cláusula vazia → queries idênticas às originais).
      const scTotal = establishmentScopeClause(req, 'establishment_id', 1);
      const scToday = establishmentScopeClause(req, 'establishment_id', 2);

      // Total de reservas
      const totalReservationsResult = await pool.query(
        `SELECT COUNT(*) as count FROM restaurant_reservations WHERE 1=1${scTotal.sql}`,
        [...scTotal.params]
      );

      // Reservas de hoje
      const todayReservationsResult = await pool.query(
        `SELECT COUNT(*) as count FROM restaurant_reservations WHERE reservation_date = $1${scToday.sql}`,
        [today, ...scToday.params]
      );

      // Taxa de ocupação (simplificada). NULLIF evita divisão por zero quando o
      // escopo não tem reservas hoje (antes erraria; comportamento sem escopo igual).
      const occupancyRateResult = await pool.query(`
        SELECT
          (COUNT(CASE WHEN status IN ('confirmed', 'checked-in') THEN 1 END) * 100.0 / NULLIF(COUNT(*), 0)) as rate
        FROM restaurant_reservations
        WHERE reservation_date = $1${scToday.sql}
      `, [today, ...scToday.params]);

      res.json({
        success: true,
        stats: {
          totalReservations: parseInt(totalReservationsResult.rows[0].count),
          todayReservations: parseInt(todayReservationsResult.rows[0].count),
          occupancyRate: Math.round(parseFloat(occupancyRateResult.rows[0].rate) || 0)
        }
      });

    } catch (error) {
      console.error('❌ Erro ao buscar estatísticas:', error);
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor'
      });
    }
  });

  /**
   * @route   GET /api/restaurant-reservations/:id
   * @desc    Busca uma reserva específica
   * @access  Private
   */
  router.get('/:id', requireStaffUser, async (req, res) => {
    try {
      const { id } = req.params;

      const query = `
        SELECT
          rr.*,
          COALESCE(NULLIF(TRIM(rr.area_display_name), ''), ra.name) as area_name,
          u.name as created_by_name,
          COALESCE(p.name, b.name) as establishment_name
        FROM restaurant_reservations rr
        LEFT JOIN restaurant_areas ra ON rr.area_id = ra.id
        LEFT JOIN users u ON rr.created_by = u.id
        LEFT JOIN places p ON rr.establishment_id = p.id
        LEFT JOIN bars b ON rr.establishment_id = b.id
        WHERE rr.id = $1
      `;

      const reservationResult = await pool.query(query, [id]);

      if (reservationResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Reserva não encontrada'
        });
      }

      const reservation = reservationResult.rows[0];

      // SaaS multi-tenant: usuário escopado não lê reserva de outra casa.
      // INERTE até SAAS_MODE=on; admin/anônimo passam. 404 para não revelar existência.
      if (!(await require('../tenancy/reservationScope').canReadReservationEstablishment(pool, req, reservation.establishment_id, 'operational'))) {
        return res.status(404).json({ success: false, error: 'Reserva não encontrada' });
      }

      res.json({
        success: true,
        reservation
      });

    } catch (error) {
      console.error('❌ Erro ao buscar reserva:', error);
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor'
      });
    }
  });


  /**
   * @route   POST /api/restaurant-reservations
   * @desc    Cria uma nova reserva
   * @access  Private
   */
  router.post('/', async (req, res) => {
    try {
      console.log('📥 Dados recebidos na API:', JSON.stringify(req.body, null, 2));

      const {
        client_name,
        client_phone,
        client_email,
        data_nascimento_cliente,
        reservation_date,
        reservation_time,
        number_of_people,
        area_id,
        table_number,
        status = 'NOVA',
        origin = 'PESSOAL',
        notes,
        created_by,
        establishment_id,
        evento_id,
        send_email = true,
        send_whatsapp = true,
        blocks_entire_area = false,
        area_display_name,
        has_bistro_table = false,
        espera_antecipada = false
      } = req.body;

      // Validações básicas
      if (!client_name || !client_name.trim()) {
        return res.status(400).json({
          success: false,
          error: 'Campo obrigatório: client_name'
        });
      }
      
      if (!reservation_date) {
        return res.status(400).json({
          success: false,
          error: 'Campo obrigatório: reservation_date'
        });
      }
      
      if (!reservation_time) {
        return res.status(400).json({
          success: false,
          error: 'Campo obrigatório: reservation_time'
        });
      }
      
      // Validação do area_id - deve ser um número válido
      if (!area_id || area_id === '' || area_id === '0') {
        return res.status(400).json({
          success: false,
          error: 'Campo obrigatório: area_id (deve ser um número válido)'
        });
      }
      
      const areaIdNumber = Number(area_id);
      if (isNaN(areaIdNumber) || areaIdNumber <= 0) {
        return res.status(400).json({
          success: false,
          error: `area_id inválido: ${area_id}. Deve ser um número maior que 0.`
        });
      }

      // Validação do establishment_id para evitar inserção nula
      if (establishment_id === null || establishment_id === undefined || establishment_id === '' || establishment_id === '0') {
        return res.status(400).json({
          success: false,
          error: 'establishment_id é obrigatório para criar a reserva.'
        });
      }
      
      const establishmentIdNumber = canonicalizeReservaEstablishmentId(establishment_id);
      if (isNaN(establishmentIdNumber) || establishmentIdNumber <= 0) {
        return res.status(400).json({
          success: false,
          error: `establishment_id inválido: ${establishment_id}. Deve ser um número maior que 0.`
        });
      }

      const placeCheck = await pool.query(
        'SELECT id FROM places WHERE id = $1 LIMIT 1',
        [establishmentIdNumber]
      );
      if (!placeCheck.rows[0]) {
        return res.status(400).json({
          success: false,
          error: 'establishment_id inválido ou fora do cadastro operacional.',
        });
      }

      const organizationIdForInsert = await resolveOrganizationIdForEstablishment(
        pool,
        establishmentIdNumber,
      );

      const createEstRules = await establishmentRules.getEstablishmentRules(
        pool,
        establishmentIdNumber,
      );
      const createUsesDualShift = establishmentRules.usesDualShift(createEstRules);
      const createStrictHours = establishmentRules.usesStrictHours(createEstRules);
      const createMaxDaily = establishmentRules.getMaxDailyReservations(createEstRules);

      const allowedAreas = await loadActiveRestaurantAreas(pool, establishmentIdNumber);
      if (!allowedAreas.some((area) => Number(area.id) === areaIdNumber)) {
        const allowedIds = allowedAreas.map((area) => Number(area.id)).filter(Boolean);
        return res.status(400).json({
          success: false,
          error: 'area_id não pertence ao estabelecimento informado.',
          details: {
            area_id: areaIdNumber,
            establishment_id: establishmentIdNumber,
            areas_permitidas: allowedIds,
          },
        });
      }
      
      // Garantir que number_of_people seja um número válido
      const numberOfPeople = Number(number_of_people);
      if (isNaN(numberOfPeople) || numberOfPeople < 1) {
        return res.status(400).json({
          success: false,
          error: `number_of_people inválido: ${number_of_people}. Deve ser um número maior ou igual a 1.`
        });
      }

      const reservationPolicy = await getReservationPolicy(establishmentIdNumber);

      // 🔒 Verificar bloqueios de agenda (bloqueio total ou capacidade parcial)
      try {
        const blockResult = await checkReservationBlocks({
          establishmentIdNumber,
          areaIdNumber,
          reservationDate: reservation_date,
          reservationTime: reservation_time,
          numberOfPeople,
          allowCapacityOverride: reservationPolicy.allow_capacity_override,
        });
        if (blockResult?.blocked) {
          return res.status(400).json({
            success: false,
            error: blockResult.error,
          });
        }
      } catch (blockError) {
        console.error('⚠️ Erro ao verificar bloqueios de agenda:', blockError);
        // Em caso de erro na verificação, não bloquear a criação (fallback seguro)
      }

      // Limite diário de reservas para o Reserva Rooftop (establishment_id = 9)
      // Conta apenas reservas ativas (ignora canceladas, concluídas e no-show)
      if (createMaxDaily && reservation_date && !reservationPolicy.allow_capacity_override) {
        try {
          const dailyCountResult = await pool.query(
            `
            SELECT COUNT(*) AS count
            FROM restaurant_reservations
            WHERE reservation_date = $1
              AND establishment_id = ANY($2::int[])
              AND status NOT IN (
                'cancelled', 'CANCELADA', 'CANCELED', 'CANCELLED',
                'completed', 'COMPLETED', 'CONCLUIDA', 'CONCLUÍDA', 'FINALIZADA', 'FINALIZED',
                'no_show', 'NO_SHOW', 'NO-SHOW'
              )
          `,
            [reservation_date, queryEstablishmentIdsForReservations(establishmentIdNumber)]
          );
          const dailyCount = parseInt(dailyCountResult.rows[0]?.count, 10) || 0;
          if (dailyCount >= createMaxDaily) {
            return res.status(400).json({
              success: false,
              error: `Limite diário de ${createMaxDaily} reservas atingido para este estabelecimento nesta data.`
            });
          }
        } catch (e) {
          console.error(
            '⚠️ Erro ao verificar limite diário de reservas (POST /restaurant-reservations):',
            e
          );
        }
      }

      if (createUsesDualShift && reservation_date && reservation_time && !reservationPolicy.allow_outside_hours) {
        const rooftopShift = await getRooftopShift(establishmentIdNumber, reservation_date, reservation_time);
        const rooftopWindows = await getOperatingWindowsForDate(establishmentIdNumber, reservation_date);
        if (!rooftopShift) {
          const windowsLabel =
            rooftopWindows.length > 0
              ? rooftopWindows.map((w) => w.label).join(' | ')
              : 'Reservas fechadas para este dia';
          return res.status(400).json({
            success: false,
            error:
              'Horário fora do funcionamento. ' +
              `Regras atuais: ${windowsLabel}.`
          });
        }
      }

      if (
        !createUsesDualShift &&
        createStrictHours &&
        reservation_date &&
        reservation_time &&
        !reservationPolicy.allow_outside_hours
      ) {
        const withinHours = await isWithinOperatingHours(
          establishmentIdNumber,
          reservation_date,
          reservation_time,
        );
        if (!withinHours) {
          const windows = await getOperatingWindowsForDate(
            establishmentIdNumber,
            reservation_date,
          );
          const windowsLabel =
            windows.length > 0
              ? windows.map((w) => w.label).join(' | ')
              : 'Reservas fechadas para este dia';
          return res.status(400).json({
            success: false,
            error: `Horário fora do funcionamento. Horários do dia: ${windowsLabel}.`,
          });
        }
      }

      // 2º GIRO (BISTRÔ) — Seu Justino e Pracinha.
      // Só vira espera antecipada se o dia já tiver ocupação real (ou capacidade lotada).
      let finalEsperaAntecipada = false;
      let finalNotes = notes || '';
      let finalTableNumber = table_number;
      
      const isSeuJustino =
        establishmentRules.isProfile(createEstRules, 'seu_justino') ||
        establishmentIdNumber === 1;
      const isPracinha = establishmentRules.isPracinha(createEstRules);
      const createProfile = createEstRules?.profile
        || (isPracinha ? 'pracinha' : isSeuJustino ? 'seu_justino' : null);

      if ((isSeuJustino || isPracinha) && reservation_date && reservation_time) {
        const secondGiro = isSecondGiroBistro({
          date: reservation_date,
          time: reservation_time,
          profile: createProfile,
        });

        let occupyingCount = 0;
        if (secondGiro) {
          try {
            const occupyingResult = await pool.query(
              `SELECT COUNT(*) AS count
                 FROM restaurant_reservations
                WHERE establishment_id = $1
                  AND reservation_date = $2
                  AND status NOT IN (
                    'cancelled', 'CANCELADA', 'CANCELED', 'CANCELLED',
                    'completed', 'COMPLETED', 'CONCLUIDA', 'CONCLUÍDA', 'FINALIZADA', 'FINALIZED',
                    'no_show', 'NO_SHOW', 'NO-SHOW'
                  )
                  AND COALESCE(table_number, '') <> ''
                  AND COALESCE(notes, '') NOT ILIKE '%ESPERA ANTECIPADA%'`,
              [establishmentIdNumber, reservation_date],
            );
            occupyingCount = parseInt(occupyingResult.rows[0]?.count, 10) || 0;
          } catch (occupyingError) {
            console.error('⚠️ Erro ao contar ocupação do 1º giro (espera antecipada):', occupyingError);
          }
        }

        const adminAssignedTable =
          origin === 'PESSOAL' && table_number != null && String(table_number).trim() !== '';

        finalEsperaAntecipada = shouldForceEsperaAntecipada({
          isSecondGiro: secondGiro,
          occupyingCount,
        });

        // Atendente/recepção com mesa escolhida: não desfazer a alocação.
        if (adminAssignedTable) {
          finalEsperaAntecipada = false;
        }

        if (finalEsperaAntecipada) {
          finalNotes = withEsperaAntecipadaNotes(finalNotes);
          finalTableNumber = null;
        }
      }

      // Validação de horários de funcionamento para Seu Justino (ID 1) e Pracinha do Seu Justino (ID 8)
      // Apenas para não-admins (origin !== 'PESSOAL' indica reserva de cliente)
      // NOTA: Não aplicar validação de horário se for espera antecipada (já foi tratada acima)
      const isAdminReservationForTimeValidation = origin === 'PESSOAL';
      
      if ((isSeuJustino || isPracinha) && !isAdminReservationForTimeValidation && !finalEsperaAntecipada && reservation_time && reservation_date) {
        const windows = await getOperatingWindowsForDate(establishmentIdNumber, reservation_date);
        const isValidTime = isTimeWithinWindows(reservation_time, windows);
        if (!isValidTime) {
          const windowsLabel =
            windows.length > 0
              ? windows.map((w) => w.label).join(' | ')
              : 'Reservas fechadas para este dia.';
          return res.status(400).json({
            success: false,
            error: `Horário fora do funcionamento. Regras atuais: ${windowsLabel}`
          });
        }
      }

      // Verificar se há uma reserva bloqueando toda a área para esta data
      // IMPORTANTE: O bloqueio é apenas para a área específica no mesmo estabelecimento
      if (areaIdNumber && reservation_date && establishmentIdNumber) {
        // Verificar se há uma reserva bloqueando a área específica para esta data no mesmo estabelecimento
        const areaBlockedResult = await pool.query(
          `SELECT id, client_name, establishment_id, area_id
           FROM restaurant_reservations
           WHERE reservation_date = $1 
             AND area_id = $2 
             AND establishment_id = $3
             AND blocks_entire_area = TRUE
             AND status NOT IN ('CANCELADA', 'cancelled')`,
          [reservation_date, areaIdNumber, establishmentIdNumber]
        );
        
        if (areaBlockedResult.rows.length > 0) {
          const blockingReservation = areaBlockedResult.rows[0];
          return res.status(400).json({
            success: false,
            error: `A área está completamente bloqueada para esta data pela reserva #${blockingReservation.id} (${blockingReservation.client_name}). Não é possível criar novas reservas nesta área e data.`
          });
        }
      }

      // Validação: se table_number foi informado, verificar conflito considerando horário
      // Para reservas de admin (origin = 'PESSOAL'), permitir criar mesmo com conflito (apenas avisar)
      // Suporta múltiplas mesas separadas por vírgula (ex: "1, 2" ou "1,2")
      const isAdminReservationForConflict = origin === 'PESSOAL';
      
      if (table_number && areaIdNumber && reservation_date) {
        const tableNumberStr = String(table_number).trim();
        const hasMultipleTables = tableNumberStr.includes(',');
        
        // Função auxiliar para verificar sobreposição de horários
        const hasTimeOverlap = (time1, time2) => {
          // Considera que uma reserva dura aproximadamente 2 horas
          // Se os horários estão dentro de 2 horas um do outro, há sobreposição
          const [h1, m1] = time1.split(':').map(Number);
          const [h2, m2] = time2.split(':').map(Number);
          const minutes1 = h1 * 60 + (m1 || 0);
          const minutes2 = h2 * 60 + (m2 || 0);
          const diff = Math.abs(minutes1 - minutes2);
          return diff < 120; // 2 horas em minutos
        };
        
        if (hasMultipleTables) {
          // Múltiplas mesas: validar cada uma individualmente
          const tableNumbers = tableNumberStr.split(',').map(t => t.trim()).filter(t => t);
          
          // Buscar todas as reservas do dia na mesma área com horário
          const allReservationsResult = await pool.query(
            `SELECT id, table_number, reservation_time FROM restaurant_reservations
             WHERE reservation_date = $1 AND area_id = $2 
             AND status NOT IN ('CANCELADA')`,
            [reservation_date, areaIdNumber]
          );
          
          // Verificar se alguma mesa que queremos reservar já está reservada no mesmo horário
          for (const singleTableNumber of tableNumbers) {
            for (const existingReservation of allReservationsResult.rows) {
              const existingTableNumber = String(existingReservation.table_number || '').trim();
              const existingTime = existingReservation.reservation_time;
              
              // Verificar se a mesa está na reserva existente (pode ser única ou múltipla)
              let tableMatches = false;
              if (existingTableNumber === singleTableNumber) {
                tableMatches = true;
              } else if (existingTableNumber.includes(',')) {
                const existingTables = existingTableNumber.split(',').map(t => t.trim());
                if (existingTables.includes(singleTableNumber)) {
                  tableMatches = true;
                }
              }
              
              // Se a mesa coincide, verificar sobreposição de horário
              if (tableMatches) {
                if (hasTimeOverlap(reservation_time, existingTime)) {
                  if (isAdminReservationForConflict) {
                    // Para admin, apenas avisar mas permitir criar
                    console.log(`⚠️ Aviso: Mesa ${singleTableNumber} já tem reserva no horário ${existingTime}, mas permitindo criação (admin)`);
                  } else {
                    // Para clientes, bloquear
                    return res.status(400).json({
                      success: false,
                      error: `Mesa ${singleTableNumber} já está reservada para este horário (${existingTime})`
                    });
                  }
                }
              }
            }
          }
        } else {
          // Mesa única: verificar conflitos (incluindo se está em reservas com múltiplas mesas)
          const allReservationsResult = await pool.query(
            `SELECT id, table_number, reservation_time FROM restaurant_reservations
             WHERE reservation_date = $1 AND area_id = $2 
             AND status NOT IN ('CANCELADA')`,
            [reservation_date, areaIdNumber]
          );
          
          for (const existingReservation of allReservationsResult.rows) {
            const existingTableNumber = String(existingReservation.table_number || '').trim();
            const existingTime = existingReservation.reservation_time;
            
            // Verificar se a mesa coincide
            let tableMatches = false;
            if (existingTableNumber === tableNumberStr) {
              tableMatches = true;
            } else if (existingTableNumber.includes(',')) {
              const existingTables = existingTableNumber.split(',').map(t => t.trim());
              if (existingTables.includes(tableNumberStr)) {
                tableMatches = true;
              }
            }
            
            // Se a mesa coincide, verificar sobreposição de horário
            if (tableMatches) {
              if (hasTimeOverlap(reservation_time, existingTime)) {
                if (isAdminReservationForConflict) {
                  // Para admin, apenas avisar mas permitir criar
                  console.log(`⚠️ Aviso: Mesa ${tableNumberStr} já tem reserva no horário ${existingTime}, mas permitindo criação (admin)`);
                } else {
                  // Para clientes, bloquear
                  return res.status(400).json({
                    success: false,
                    error: `Mesa já está reservada para este horário (${existingTime})`
                  });
                }
              }
            }
          }
        }
      }

      // Validação: se table_number foi informado, conferir se a(s) mesa(s) existe(m) e pertence(m) à área
      // NOTA: Para reservas criadas por admin (origin = 'PESSOAL'), permitir mesas virtuais
      // (mesas que não existem na tabela restaurant_tables mas são válidas para Seu Justino/Highline)
      if (table_number && areaIdNumber) {
        try {
          const tableNumberStr = String(table_number).trim();
          const hasMultipleTables = tableNumberStr.includes(',');
          const originUpper = String(origin || '').trim().toUpperCase();
          const isAdminReservation = originUpper === 'PESSOAL';
          const allowVirtualTables =
            isAdminReservation ||
            (originUpper === 'WHATSAPP' &&
              establishmentRules.areasManagementFrozen(createEstRules));
          
          if (hasMultipleTables) {
            // Múltiplas mesas: validar cada uma individualmente
            const tableNumbers = tableNumberStr.split(',').map(t => t.trim()).filter(t => t);
            
            for (const singleTableNumber of tableNumbers) {
              const tableRowResult = await pool.query(
                `SELECT id FROM restaurant_tables WHERE area_id = $1 AND table_number = $2 AND is_active = TRUE LIMIT 1`,
                [areaIdNumber, singleTableNumber]
              );
              
              // Se a mesa não existe na tabela, mas é uma reserva de admin, permitir (mesa virtual)
              if (tableRowResult.rows.length === 0 && !allowVirtualTables) {
                return res.status(400).json({ 
                  success: false, 
                  error: `Mesa ${singleTableNumber} inválida para a área selecionada` 
                });
              }
              
              if (tableRowResult.rows.length === 0 && allowVirtualTables) {
                console.log(`ℹ️ Mesa virtual permitida: ${singleTableNumber} na área ${areaIdNumber} origin=${originUpper}`);
              }
            }
          } else {
            // Mesa única: validação original
            const tableRowResult = await pool.query(
              `SELECT id FROM restaurant_tables WHERE area_id = $1 AND table_number = $2 AND is_active = TRUE LIMIT 1`,
              [areaIdNumber, tableNumberStr]
            );
            
            // Se a mesa não existe na tabela, mas é uma reserva de admin, permitir (mesa virtual)
            if (tableRowResult.rows.length === 0 && !allowVirtualTables) {
              return res.status(400).json({ success: false, error: 'Mesa inválida para a área selecionada' });
            }
            
            if (tableRowResult.rows.length === 0 && allowVirtualTables) {
              console.log(`ℹ️ Mesa virtual permitida: ${tableNumberStr} na área ${areaIdNumber} origin=${originUpper}`);
            }
          }
        } catch (e) {
          // Se a tabela de mesas não existir ainda, segue sem impedir criação
          console.log('ℹ️ Tabela restaurant_tables não encontrada, pulando validação de mesa.');
        }
      }

      // Bloqueio de capacidade por área ao criar já confirmada (Camarote / VIP / Rooftop)
      if (isConfirmingStatus(status) && areaIdNumber && reservation_date && establishmentIdNumber) {
        try {
          const areaCapacity = await checkAreaCapacity(pool, {
            areaId: areaIdNumber,
            establishmentId: establishmentIdNumber,
            reservationDate: String(reservation_date).slice(0, 10),
            requestedPeople: Number(number_of_people) || 0,
            areaDisplayName: area_display_name || null,
            tableNumber: table_number || null,
          });
          if (areaCapacity.applies && !areaCapacity.fits) {
            const areaLabel = areaCapacity.area_name || 'área restrita';
            return res.status(409).json({
              success: false,
              error: `Capacidade insuficiente em ${areaLabel}: ${areaCapacity.reserved_people} já reservados + ${areaCapacity.requested_people} desta reserva excedem a capacidade de ${areaCapacity.capacity}.`,
              capacity: areaCapacity,
            });
          }
        } catch (capErr) {
          console.error('⚠️ Erro ao verificar capacidade por área (POST):', capErr);
          if (capErr.statusCode && capErr.statusCode !== 500) {
            return res.status(capErr.statusCode).json({
              success: false,
              error: capErr.message,
            });
          }
        }
      }

      // Inserir reserva no banco de dados
      const insertQuery = `
        INSERT INTO restaurant_reservations (
          client_name, client_phone, client_email, data_nascimento_cliente, reservation_date,
          reservation_time, number_of_people, area_id, table_number,
          status, origin, notes, created_by, establishment_id, evento_id, blocks_entire_area,
          area_display_name, has_bistro_table, organization_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19) RETURNING id
      `;

      // Garantir que todos os parâmetros sejam válidos (usar variáveis convertidas)
      // Usar finalTableNumber e finalNotes para espera antecipada
      const insertParams = [
        client_name || null,
        client_phone || null,
        client_email || null,
        data_nascimento_cliente || null,
        reservation_date || null,
        reservation_time || null,
        numberOfPeople, // Usar variável convertida
        areaIdNumber, // Usar variável convertida
        finalTableNumber || null, // null para espera antecipada (não desconta mesa)
        status || 'NOVA',
        origin || 'PESSOAL',
        finalNotes || null, // Nota com "ESPERA ANTECIPADA" se aplicável
        created_by || null,
        establishmentIdNumber, // Usar variável convertida
        evento_id || null,
        blocks_entire_area || false,
        (typeof area_display_name === 'string' && area_display_name.trim()) ? area_display_name.trim() : null,
        has_bistro_table || finalEsperaAntecipada || false,
        organizationIdForInsert,
      ];

      console.log('📝 Parâmetros de inserção:', insertParams);
      
      const result = await pool.query(insertQuery, insertParams);
      const reservationId = result.rows[0].id;

      // REGRA DE ESPERA ANTECIPADA: Se for espera antecipada, criar também entrada na waitlist
      if (finalEsperaAntecipada) {
        try {
          console.log('📋 Criando entrada na waitlist para reserva de espera antecipada:', reservationId);
          
          // Calcular posição na fila
          let positionQuery = "SELECT COUNT(*) as count FROM waitlist WHERE status = 'AGUARDANDO' AND establishment_id = $1 AND preferred_date = $2";
          const positionParams = [establishmentIdNumber, reservation_date];
          if (reservation_time) {
            positionQuery += " AND preferred_time = $3";
            positionParams.push(reservation_time.substring(0, 5)); // HH:MM
          } else {
            positionQuery += " AND preferred_time IS NULL";
          }
          const positionResult = await pool.query(positionQuery, positionParams);
          const position = parseInt(positionResult.rows[0].count) + 1;
          
          // Estimar tempo de espera (simplificado: 15 minutos por pessoa na frente)
          const estimatedWaitTime = (position - 1) * 15;
          
          // Criar entrada na waitlist
          const waitlistQuery = `
            INSERT INTO waitlist (
              establishment_id, preferred_date, preferred_area_id, preferred_table_number,
              client_name, client_phone, client_email, number_of_people, 
              preferred_time, status, position, estimated_wait_time, notes, has_bistro_table,
              organization_id
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id
          `;
          
          const waitlistParams = [
            establishmentIdNumber,
            reservation_date,
            areaIdNumber,
            null, // preferred_table_number (será atribuído quando alocar mesa)
            client_name,
            client_phone || null,
            client_email || null,
            numberOfPeople,
            reservation_time ? reservation_time.substring(0, 5) : null, // HH:MM
            'AGUARDANDO',
            position,
            estimatedWaitTime,
            `Reserva de Espera Antecipada (ID: ${reservationId}) - ${finalNotes}`,
            has_bistro_table || finalEsperaAntecipada || false,
            organizationIdForInsert,
          ];
          
          const waitlistResult = await pool.query(waitlistQuery, waitlistParams);
          console.log('✅ Entrada criada na waitlist:', waitlistResult.rows[0].id);
        } catch (waitlistError) {
          // Não falhar a criação da reserva se houver erro na waitlist
          console.error('⚠️ Erro ao criar entrada na waitlist (reserva criada mesmo assim):', waitlistError);
        }
      }

      // Buscar a reserva criada com dados completos (area_name = área exibida ao cliente)
      const newReservationResult = await pool.query(`
        SELECT
          rr.*,
          COALESCE(NULLIF(TRIM(rr.area_display_name), ''), ra.name) as area_name,
          u.name as created_by_name,
          COALESCE(p.name, b.name) as establishment_name
        FROM restaurant_reservations rr
        LEFT JOIN restaurant_areas ra ON rr.area_id = ra.id
        LEFT JOIN users u ON rr.created_by = u.id
        LEFT JOIN places p ON rr.establishment_id = p.id
        LEFT JOIN bars b ON rr.establishment_id = b.id
        WHERE rr.id = $1
      `, [reservationId]);

      // Enviar notificações em criação (cliente e admin)
      const notificationService = new NotificationService();
      
      // Enviar email de confirmação
      if (send_email && client_email) {
        try {
          const emailResult = await notificationService.sendReservationConfirmationEmail(newReservationResult.rows[0]);
          if (emailResult.success) {
            console.log('✅ Email de confirmação enviado');
          } else {
            console.error('❌ Erro ao enviar email:', emailResult.error);
          }
        } catch (error) {
          console.error('❌ Erro ao enviar email:', error);
        }
      }

      // Enviar WhatsApp de confirmação
      if (send_whatsapp && client_phone) {
        try {
          const whatsappResult = await notificationService.sendReservationConfirmationWhatsApp(newReservationResult.rows[0]);
          if (whatsappResult.success) {
            console.log('✅ WhatsApp de confirmação enviado');
          } else {
            console.error('❌ Erro ao enviar WhatsApp:', whatsappResult.error);
          }
        } catch (error) {
          console.error('❌ Erro ao enviar WhatsApp:', error);
        }
      }

      // Enviar notificação para admin (sempre)
      try {
        await notificationService.sendAdminReservationNotification(newReservationResult.rows[0]);
        console.log('✅ Notificação admin enviada');
      } catch (error) {
        console.error('❌ Erro ao enviar notificação admin:', error);
      }

      // Registrar log de ação
      if (created_by) {
        try {
          const userInfoResult = await pool.query('SELECT id, name, email, role FROM users WHERE id = $1', [created_by]);
          if (userInfoResult.rows.length > 0) {
            const user = userInfoResult.rows[0];
            await logAction(pool, {
              userId: user.id,
              userName: user.name,
              userEmail: user.email,
              userRole: user.role,
              actionType: 'create_reservation',
              actionDescription: `Criou reserva para ${client_name} - ${reservation_date} às ${reservation_time}`,
              resourceType: 'restaurant_reservation',
              resourceId: reservationId,
              establishmentId: establishmentIdNumber,
              establishmentName: newReservationResult.rows[0].establishment_name,
              status: 'success',
              additionalData: {
                audit: {
                  before: null,
                  after: auditReservationSnapshot(newReservationResult.rows[0]),
                },
              },
            });
          }
        } catch (logError) {
          console.error('❌ Erro ao registrar log:', logError);
        }
      }

      // NOVO: Gerar lista de convidados se for reserva grande (4+ pessoas) OU aniversário no HighLine
      let guestListLink = null;
      
      // Critérios para criar lista:
      // 1. Reserva grande (4+ pessoas) OU
      // 2. Aniversário no HighLine (sexta/sábado + establishment_id = 1)
      const reservationDateObj = new Date(reservation_date + 'T00:00:00');
      const dayOfWeek = reservationDateObj.getDay(); // Domingo = 0, Sexta = 5, Sábado = 6
      const isWeekend = dayOfWeek === 5 || dayOfWeek === 6; // Sexta ou Sábado
      const isHighLine = establishmentIdNumber === 1;
      const isLargeGroup = numberOfPeople > 4;
      const isBirthdayReservation = isWeekend && isHighLine;

      if (isLargeGroup || isBirthdayReservation) {
        try {
          const crypto = require('crypto');
          const token = crypto.randomBytes(24).toString('hex');
          
          // Garantir que a data de expiração seja no futuro (adicionar 1 dia após a data da reserva)
          const reservationDateObj = new Date(reservation_date + 'T00:00:00');
          const dayOfWeek = reservationDateObj.getDay();
          
          // Data de expiração: 1 dia após a reserva às 23:59:59
          const expirationDate = new Date(reservation_date + 'T00:00:00');
          expirationDate.setDate(expirationDate.getDate() + 1); // +1 dia
          expirationDate.setHours(23, 59, 59, 0);
          const expiresAt = expirationDate.toISOString().slice(0, 19).replace('T', ' ');

          let eventType = req.body.event_type || null;
          if (typeof eventType === 'string') {
            eventType = eventType.trim() || null;
            // Validar se o event_type é um valor válido do ENUM
            if (eventType && !['aniversario', 'despedida', 'lista_sexta'].includes(eventType.toLowerCase())) {
              eventType = null; // Se for 'outros' ou inválido, usar null
            } else if (eventType) {
              eventType = eventType.toLowerCase();
            }
          }
          
          // Prioridade: valor enviado > regras automáticas > null (nunca default 'despedida' ou 'outros')
          if (isBirthdayReservation && !eventType) {
            eventType = 'aniversario';
          } else if (dayOfWeek === 5 && !eventType) {
            eventType = 'lista_sexta';
          }
          // Se for reserva grande sem event_type, mantém como null (não usa 'outros')

          // Criar a guest list vinculada à reserva
          const glResult = await pool.query(
            `INSERT INTO guest_lists (reservation_id, reservation_type, event_type, shareable_link_token, expires_at, establishment_id, organization_id)
             VALUES ($1, 'restaurant', $2, $3, $4, $5, $6) RETURNING id`,
            [reservationId, eventType, token, expiresAt, establishmentIdNumber, organizationIdForInsert]
          );
          const guestListId = glResult.rows[0].id;

          // Dono da reserva como convidado com QR Code próprio (mesmo fluxo do add-guest-list)
          try {
            const hasQr = await pool.query(
              `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'guests' AND column_name = 'qr_code_token'`
            );
            const hasOwner = await pool.query(
              `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'guests' AND column_name = 'is_owner'`
            );
            if (hasQr.rows.length > 0 && hasOwner.rows.length > 0) {
              const ownerQrToken = 'vc_guest_' + crypto.randomBytes(24).toString('hex');
              await pool.query(
                `INSERT INTO guests (guest_list_id, name, whatsapp, is_owner, qr_code_token, organization_id) VALUES ($1, $2, NULL, TRUE, $3, $4)`,
                [guestListId, client_name || 'Dono da reserva', ownerQrToken, organizationIdForInsert]
              );
            }
          } catch (err) {
            console.warn('⚠️ Convidado owner não criado na criação da lista (qr_code_token/is_owner):', err.message);
          }

          const baseUrl = process.env.PUBLIC_BASE_URL || 'https://agilizaiapp.com.br';
          guestListLink = `${baseUrl}/lista/${token}`;
          
          const logMessage = isBirthdayReservation 
            ? `✅ Lista de convidados criada automaticamente para ANIVERSÁRIO no HighLine: ${guestListLink}`
            : `✅ Lista de convidados criada automaticamente para RESERVA GRANDE: ${guestListLink}`;
          console.log(logMessage);
        } catch (guestListError) {
          console.error('❌ Erro ao criar lista de convidados:', guestListError);
          // Não falha a reserva se houver erro na lista de convidados
        }
      }

      const responseBody = {
        success: true,
        message: 'Reserva criada com sucesso',
        reservation: newReservationResult.rows[0]
      };

      // Adicionar o link da lista de convidados se foi criado
      if (guestListLink) {
        responseBody.guest_list_link = guestListLink;
        responseBody.has_guest_list = true;
      }

      emitBiLiveChanged('reserva_criada');
      res.status(201).json(responseBody);

    } catch (error) {
      console.error('❌ Erro ao criar reserva:', error);
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor'
      });
    }
  });



  /**
   * @route   PUT /api/restaurant-reservations/:id
   * @desc    Atualiza uma reserva existente
   * @access  Private
   */
  router.put('/:id', requireStaffUser, async (req, res) => {
    try {
      const { id } = req.params;
      const {
        client_name,
        client_phone,
        client_email,
        data_nascimento_cliente,
        reservation_date,
        reservation_time,
        number_of_people,
        area_id,
        table_number,
        status,
        origin,
        notes,
        check_in_time,
        check_out_time,
        evento_id,
        event_type,
        area_display_name,
        has_bistro_table
      } = req.body;

      // Estado completo antes da alteração (auditoria antes/depois)
      const existingReservationResult = await pool.query(
        `
        SELECT
          rr.*,
          COALESCE(NULLIF(TRIM(rr.area_display_name), ''), ra.name) as area_name,
          COALESCE(p.name, b.name) as establishment_name
        FROM restaurant_reservations rr
        LEFT JOIN restaurant_areas ra ON rr.area_id = ra.id
        LEFT JOIN places p ON rr.establishment_id = p.id
        LEFT JOIN bars b ON rr.establishment_id = b.id
        WHERE rr.id = $1
      `,
        [id]
      );

      if (existingReservationResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Reserva não encontrada'
        });
      }

      const existingReservation = existingReservationResult.rows[0];

      if (!(await require('../tenancy/reservationScope').denyIfCannotReadReservation(pool, req, res, existingReservation.establishment_id, 'operational'))) {
        return;
      }

      // Alterar somente o status de uma reserva existente não cria nova ocupação.
      // A capacidade já foi considerada quando a reserva foi criada; revalidar aqui
      // pode contar a mesma reserva novamente e impedir uma confirmação operacional.
      // Revalidar somente quando a operação também altera dados que mudam a ocupação.
      const hasCapacityRelevantChange = [
        area_id,
        reservation_date,
        number_of_people,
        area_display_name,
        table_number,
      ].some((value) => value !== undefined);

      // Bloqueio de capacidade por área (Camarote / Área VIP / Rooftop) ao confirmar
      // permanece ativo quando a operação altera área, data, quantidade ou mesa.
      if (
        hasCapacityRelevantChange &&
        status !== undefined &&
        isConfirmingStatus(status) &&
        !isConfirmingStatus(existingReservation.status)
      ) {
        try {
          const areaCapacity = await checkAreaCapacity(pool, {
            reservationId: Number(id),
            areaId: area_id !== undefined ? Number(area_id) : undefined,
            reservationDate:
              reservation_date !== undefined
                ? String(reservation_date).slice(0, 10)
                : undefined,
            requestedPeople:
              number_of_people !== undefined
                ? Number(number_of_people)
                : undefined,
            areaDisplayName:
              area_display_name !== undefined ? area_display_name : undefined,
            tableNumber: table_number !== undefined ? table_number : undefined,
            excludeReservationId: Number(id),
          });
          if (areaCapacity.applies && !areaCapacity.fits) {
            const areaLabel = areaCapacity.area_name || 'área restrita';
            return res.status(409).json({
              success: false,
              error: `Capacidade insuficiente em ${areaLabel}: ${areaCapacity.reserved_people} já reservados + ${areaCapacity.requested_people} desta reserva excedem a capacidade de ${areaCapacity.capacity}.`,
              capacity: areaCapacity,
            });
          }
        } catch (capErr) {
          console.error('⚠️ Erro ao verificar capacidade por área (PUT):', capErr);
          if (capErr.statusCode && capErr.statusCode !== 500) {
            return res.status(capErr.statusCode).json({
              success: false,
              error: capErr.message,
            });
          }
        }
      }

      const reservationBeforeAudit = auditReservationSnapshot(existingReservation);
      
      // Se data/hora/área estão sendo alteradas, verificar bloqueios de agenda.
      const newAreaId = area_id !== undefined ? Number(area_id) : existingReservation.area_id;
      const newDate = reservation_date !== undefined ? reservation_date : existingReservation.reservation_date;
      const newTime = reservation_time !== undefined ? reservation_time : existingReservation.reservation_time;
      const establishmentId = existingReservation.establishment_id;
      const reservationPolicy = await getReservationPolicy(establishmentId);

      const reservationSlotUnchanged = isSameReservationSlot(existingReservation, {
        areaId: newAreaId,
        date: newDate,
        time: newTime,
      });

      // Bloqueios de agenda valem para novas reservas. Ao editar uma reserva existente
      // no mesmo dia/horário/área, permitir salvar (nome, mesa, status, observações etc.).
      // Se o slot mudar, reaplicar bloqueios como em uma nova reserva (excluindo a própria).
      if (!reservationSlotUnchanged) {
        try {
          const blockResult = await checkReservationBlocks({
            establishmentIdNumber: establishmentId,
            areaIdNumber: newAreaId,
            reservationDate: newDate,
            reservationTime: newTime,
            numberOfPeople:
              number_of_people !== undefined
                ? Number(number_of_people)
                : Number(existingReservation.number_of_people),
            allowCapacityOverride: reservationPolicy.allow_capacity_override,
            excludeReservationId: Number(id),
          });
          if (blockResult?.blocked) {
            return res.status(400).json({
              success: false,
              error: blockResult.error,
            });
          }
        } catch (blockError) {
          console.error('⚠️ Erro ao verificar bloqueios de agenda (PUT):', blockError);
        }
      }
      
      // Verificar se há uma reserva bloqueando toda a área para a nova data/área no mesmo estabelecimento (exceto a própria reserva sendo editada)
      if (newAreaId && newDate && establishmentId) {
        const areaBlockedResult = await pool.query(
          `SELECT id, client_name, establishment_id, area_id
           FROM restaurant_reservations
           WHERE reservation_date = $1 
             AND area_id = $2 
             AND establishment_id = $3
             AND blocks_entire_area = TRUE
             AND id != $4
             AND status NOT IN ('CANCELADA', 'cancelled')`,
          [newDate, newAreaId, establishmentId, id]
        );
        
        if (areaBlockedResult.rows.length > 0) {
          const blockingReservation = areaBlockedResult.rows[0];
          return res.status(400).json({
            success: false,
            error: `A área está completamente bloqueada para esta data pela reserva #${blockingReservation.id} (${blockingReservation.client_name}). Não é possível atualizar a reserva para esta área e data.`
          });
        }
      }

      // Construir query dinamicamente baseado nos campos fornecidos
      let updateFields = [];
      let params = [];
      let paramIndex = 1;

      if (client_name !== undefined) {
        updateFields.push(`client_name = $${paramIndex++}`);
        params.push(client_name);
      }
      if (client_phone !== undefined) {
        updateFields.push(`client_phone = $${paramIndex++}`);
        params.push(client_phone);
      }
      if (client_email !== undefined) {
        updateFields.push(`client_email = $${paramIndex++}`);
        params.push(client_email);
      }
      if (data_nascimento_cliente !== undefined) {
        updateFields.push(`data_nascimento_cliente = $${paramIndex++}`);
        params.push(data_nascimento_cliente);
      }
      if (reservation_date !== undefined) {
        updateFields.push(`reservation_date = $${paramIndex++}`);
        params.push(reservation_date);
      }
      if (reservation_time !== undefined) {
        updateFields.push(`reservation_time = $${paramIndex++}`);
        params.push(reservation_time);
      }
      if (number_of_people !== undefined) {
        updateFields.push(`number_of_people = $${paramIndex++}`);
        params.push(number_of_people);
      }
      if (area_id !== undefined) {
        updateFields.push(`area_id = $${paramIndex++}`);
        params.push(area_id);
      }
      if (table_number !== undefined) {
        updateFields.push(`table_number = $${paramIndex++}`);
        params.push(table_number);
        const assignedTable =
          table_number != null && String(table_number).trim() !== '';
        if (assignedTable && notes === undefined) {
          const stripped = stripEsperaAntecipadaNotes(existingReservation.notes);
          updateFields.push(`notes = $${paramIndex++}`);
          params.push(stripped);
          if (has_bistro_table === undefined) {
            updateFields.push(`has_bistro_table = $${paramIndex++}`);
            params.push(false);
          }
        }
      }
      if (status !== undefined) {
        updateFields.push(`status = $${paramIndex++}`);
        params.push(status);
        const normalizedStatus = String(status).toLowerCase().replace(/_/g, '-');
        if (normalizedStatus === 'checked-in' || normalizedStatus === 'seated') {
          updateFields.push(`checked_in = $${paramIndex++}`);
          params.push(true);
        }
        if (
          normalizedStatus === 'completed' ||
          normalizedStatus === 'concluida' ||
          normalizedStatus === 'concluída' ||
          normalizedStatus === 'finalized' ||
          normalizedStatus === 'finalizada'
        ) {
          updateFields.push(`checked_in = $${paramIndex++}`);
          params.push(true);
          updateFields.push(`checked_out = $${paramIndex++}`);
          params.push(true);
        }
      }
      if (origin !== undefined) {
        updateFields.push(`origin = $${paramIndex++}`);
        params.push(origin);
      }
      if (notes !== undefined) {
        updateFields.push(`notes = $${paramIndex++}`);
        params.push(notes);
      }
      if (check_in_time !== undefined) {
        updateFields.push(`check_in_time = $${paramIndex++}`);
        params.push(check_in_time);
      }
      if (check_out_time !== undefined) {
        updateFields.push(`check_out_time = $${paramIndex++}`);
        params.push(check_out_time);
      }
      if (evento_id !== undefined) {
        updateFields.push(`evento_id = $${paramIndex++}`);
        params.push(evento_id);
      }
      if (req.body.blocks_entire_area !== undefined) {
        updateFields.push(`blocks_entire_area = $${paramIndex++}`);
        params.push(req.body.blocks_entire_area === true || req.body.blocks_entire_area === 1);
      }
      if (area_display_name !== undefined) {
        updateFields.push(`area_display_name = $${paramIndex++}`);
        params.push((typeof area_display_name === 'string' && area_display_name.trim()) ? area_display_name.trim() : null);
      }
      if (has_bistro_table !== undefined) {
        updateFields.push(`has_bistro_table = $${paramIndex++}`);
        params.push(has_bistro_table || false);
      }

      // Sempre atualizar o timestamp
      updateFields.push('updated_at = CURRENT_TIMESTAMP');
      params.push(id);

      const query = `
        UPDATE restaurant_reservations SET
          ${updateFields.join(', ')}
        WHERE id = $${paramIndex}
      `;

      await pool.query(query, params);

      // Flyer automático de cancelamento (aba Flyers). Best-effort.
      if (status !== undefined && /cancel/i.test(String(status))) {
        try {
          const rr = await pool.query(
            `SELECT id, client_phone, establishment_id FROM restaurant_reservations WHERE id = $1`,
            [id]
          );
          const row = rr.rows[0];
          if (row?.client_phone && row?.establishment_id) {
            await sendFlyersForEvent(pool, req.app, {
              establishmentId: row.establishment_id,
              waId: row.client_phone,
              event: 'reserva_cancelada',
              reservationId: row.id,
            });
          }
        } catch (flyerErr) {
          console.warn('[reservas] flyer reserva_cancelada falhou:', flyerErr.message);
        }
      }

      // Atualizar event_type na guest_list quando existir (Reserva Grande)
      if (event_type !== undefined) {
        const et = event_type == null || String(event_type).trim() === '' ? null : String(event_type).trim();
        const glUpdate = await pool.query(
          `UPDATE guest_lists SET event_type = $1
           WHERE reservation_id = $2 AND reservation_type IN ('restaurant', 'large')`,
          [et, id]
        );
        console.log('📝 event_type recebido:', event_type, '→ persistido:', et, '| linhas atualizadas:', glUpdate.rowCount || 0);
        if ((glUpdate.rowCount || 0) > 0) {
          console.log('✅ event_type da lista de convidados atualizado para reserva', id);
        }
      }

      // Se o status foi alterado para 'completed', verificar lista de espera
      if (status === 'completed') {
        await checkWaitlistAndNotify(pool);
      }

      // Buscar a reserva atualizada (area_name = área exibida ao cliente)
      const updatedReservationResult = await pool.query(`
        SELECT
          rr.*,
          COALESCE(NULLIF(TRIM(rr.area_display_name), ''), ra.name) as area_name,
          u.name as created_by_name,
          COALESCE(p.name, b.name) as establishment_name
        FROM restaurant_reservations rr
        LEFT JOIN restaurant_areas ra ON rr.area_id = ra.id
        LEFT JOIN users u ON rr.created_by = u.id
        LEFT JOIN places p ON rr.establishment_id = p.id
        LEFT JOIN bars b ON rr.establishment_id = b.id
        WHERE rr.id = $1
      `, [id]);

      // Enviar notificações quando o status for confirmado (cliente e admin)
      try {
        if (status && (String(status).toLowerCase() === 'confirmed' || String(status).toUpperCase() === 'CONFIRMADA')) {
          const notificationService = new NotificationService();
          const r = updatedReservationResult.rows[0];
          if (r?.client_email) {
            try {
              const emailResult = await notificationService.sendReservationConfirmedEmail(r);
              if (!emailResult?.success) {
                console.error('❌ Erro ao enviar email de reserva confirmada:', emailResult?.error);
              }
            } catch (e) {
              console.error('❌ Erro ao enviar email de reserva confirmada:', e);
            }
          }
          if (r?.client_phone) {
            try {
              const whatsappResult = await notificationService.sendReservationConfirmedWhatsApp(r);
              if (!whatsappResult?.success) {
                console.error('❌ Erro ao enviar WhatsApp de reserva confirmada:', whatsappResult?.error);
              }
            } catch (e) {
              console.error('❌ Erro ao enviar WhatsApp de reserva confirmada:', e);
            }
          }
        }
      } catch (e) {
        console.error('❌ Erro ao processar notificações de confirmação:', e);
      }

      // Registrar log de ação de atualização
      if (updatedReservationResult.rows[0].created_by) {
        try {
          const userInfoResult = await pool.query('SELECT id, name, email, role FROM users WHERE id = $1', [updatedReservationResult.rows[0].created_by]);
          if (userInfoResult.rows.length > 0) {
            const user = userInfoResult.rows[0];
            const changedFields = [];
            if (status !== undefined) changedFields.push(`status: ${status}`);
            if (table_number !== undefined) changedFields.push(`mesa: ${table_number}`);
            if (reservation_date !== undefined) changedFields.push(`data: ${reservation_date}`);
            
            await logAction(pool, {
              userId: user.id,
              userName: user.name,
              userEmail: user.email,
              userRole: user.role,
              actionType: 'update_reservation',
              actionDescription: `Atualizou reserva #${id} - ${changedFields.join(', ')}`,
              resourceType: 'restaurant_reservation',
              resourceId: id,
              establishmentId: updatedReservationResult.rows[0].establishment_id,
              establishmentName: updatedReservationResult.rows[0].establishment_name,
              status: 'success',
              additionalData: {
                audit: {
                  before: reservationBeforeAudit,
                  after: auditReservationSnapshot(updatedReservationResult.rows[0]),
                },
                changed_fields: changedFields,
              },
            });
          }
        } catch (logError) {
          console.error('❌ Erro ao registrar log:', logError);
        }
      }

      emitBiLiveChanged('reserva_alterada');
      res.json({
        success: true,
        message: 'Reserva atualizada com sucesso',
        reservation: updatedReservationResult.rows[0]
      });

    } catch (error) {
      console.error('❌ Erro ao atualizar reserva:', error);
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor'
      });
    }
  });



  /**
   * @route   DELETE /api/restaurant-reservations/:id
   * @desc    Deleta uma reserva
   * @access  Private
   */
  router.delete('/:id', requireStaffUser, async (req, res) => {
    try {
      const { id } = req.params;

      // Verificar se a reserva existe
      const existingReservationResult = await pool.query(
        'SELECT id, client_phone, establishment_id FROM restaurant_reservations WHERE id = $1',
        [id]
      );

      if (existingReservationResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Reserva não encontrada'
        });
      }

      const removedReservation = existingReservationResult.rows[0];

      if (!(await require('../tenancy/reservationScope').denyIfCannotReadReservation(pool, req, res, removedReservation.establishment_id, 'operational'))) {
        return;
      }

      await pool.query('DELETE FROM restaurant_reservations WHERE id = $1', [id]);

      // Flyer automático de cancelamento (reserva removida). Best-effort.
      if (removedReservation?.client_phone && removedReservation?.establishment_id) {
        try {
          await sendFlyersForEvent(pool, req.app, {
            establishmentId: removedReservation.establishment_id,
            waId: removedReservation.client_phone,
            event: 'reserva_cancelada',
            reservationId: removedReservation.id,
          });
        } catch (flyerErr) {
          console.warn('[reservas] flyer cancelamento (delete) falhou:', flyerErr.message);
        }
      }

      res.json({
        success: true,
        message: 'Reserva deletada com sucesso'
      });

    } catch (error) {
      console.error('❌ Erro ao deletar reserva:', error);
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor'
      });
    }
  });



  // Função auxiliar para verificar lista de espera e notificar
  async function checkWaitlistAndNotify(pool) {
    try {
      // Buscar a próxima pessoa na lista de espera
      const nextInLineResult = await pool.query(`
        SELECT * FROM waitlist
        WHERE status = 'AGUARDANDO'
        ORDER BY position ASC, created_at ASC
        LIMIT 1
      `);

      if (nextInLineResult.rows.length > 0) {
        const customer = nextInLineResult.rows[0];

        // Atualizar status para CHAMADO
        await pool.query(
          "UPDATE waitlist SET status = 'CHAMADO', updated_at = CURRENT_TIMESTAMP WHERE id = $1",
          [customer.id]
        );

        // Recalcular posições dos demais
        await recalculateWaitlistPositions(pool);

        console.log(`🔔 Mesa liberada! Cliente chamado: ${customer.client_name} (${customer.number_of_people} pessoas)`);

        return {
          success: true,
          customer: {
            id: customer.id,
            name: customer.client_name,
            people: customer.number_of_people,
            phone: customer.client_phone
          }
        };
      }

      return { success: false, message: 'Nenhum cliente na lista de espera' };

    } catch (error) {
      console.error('❌ Erro ao verificar lista de espera:', error);
      return { success: false, error: error.message };
    }
  }

  // Função auxiliar para recalcular posições da lista de espera
  async function recalculateWaitlistPositions(pool) {
    try {
      const waitingItemsResult = await pool.query(
        "SELECT id FROM waitlist WHERE status = 'AGUARDANDO' ORDER BY created_at ASC"
      );

      for (let i = 0; i < waitingItemsResult.rows.length; i++) {
        const newPosition = i + 1;
        const estimatedWaitTime = i * 15; // 15 minutos por pessoa na frente

        await pool.query(
          'UPDATE waitlist SET position = $1, estimated_wait_time = $2 WHERE id = $3',
          [newPosition, estimatedWaitTime, waitingItemsResult.rows[i].id]
        );
      }
    } catch (error) {
      console.error('❌ Erro ao recalcular posições:', error);
    }
  }

  /**
   * @route   POST /api/restaurant-reservations/:id/add-guest-list
   * @desc    Adiciona uma lista de convidados a uma reserva existente
   * @access  Private (Admin)
   */
  router.post('/:id/add-guest-list', async (req, res) => {
    try {
      const { id } = req.params;
      const { event_type } = req.body;

      // Validar e converter o ID
      const reservationId = parseInt(String(id).trim(), 10);
      if (isNaN(reservationId) || reservationId <= 0) {
        console.log('❌ [POST /add-guest-list] ID inválido:', id);
        return res.status(400).json({
          success: false,
          error: 'ID da reserva inválido'
        });
      }

      console.log('📥 [POST /add-guest-list] Recebendo requisição:', {
        reservationId: reservationId,
        reservationId_type: typeof reservationId,
        event_type: event_type,
        event_type_type: typeof event_type
      });

      // Verificar se a reserva existe
      const reservationResult = await pool.query(
        'SELECT * FROM restaurant_reservations WHERE id = $1',
        [reservationId]
      );

      if (!reservationResult.rows || reservationResult.rows.length === 0) {
        console.log('❌ [POST /add-guest-list] Reserva não encontrada:', reservationId);
        return res.status(404).json({
          success: false,
          error: 'Reserva não encontrada'
        });
      }

      const reservation = reservationResult.rows[0];
      const reservationData = reservation;
      const addGlEstablishmentId = Number(reservationData.establishment_id);
      const addGlOrganizationId =
        (await resolveOrganizationIdForEstablishment(pool, addGlEstablishmentId)) ??
        reservationData.organization_id ??
        null;

      console.log('✅ [POST /add-guest-list] Reserva encontrada:', {
        id: reservation.id,
        client_name: reservation.client_name,
        reservation_date: reservation.reservation_date,
        reservation_date_type: typeof reservation.reservation_date
      });

      // Verificar se já existe uma guest list para esta reserva
      const existingGuestListResult = await pool.query(
        `SELECT id FROM guest_lists WHERE reservation_id = $1 AND reservation_type = 'restaurant'`,
        [reservationId]
      );

      if (existingGuestListResult.rows.length > 0) {
        console.log('⚠️ [POST /add-guest-list] Reserva já possui lista de convidados:', reservationId);
        return res.status(400).json({
          success: false,
          error: 'Esta reserva já possui uma lista de convidados'
        });
      }

      // Validar e normalizar event_type
      // O ENUM no banco aceita apenas: 'aniversario', 'despedida', 'lista_sexta'
      // Se for 'outros' ou qualquer valor inválido, usar null
      let validEventType = null;
      if (event_type) {
        const normalizedType = String(event_type).trim().toLowerCase();
        if (['aniversario', 'despedida', 'lista_sexta'].includes(normalizedType)) {
          validEventType = normalizedType;
        }
        // Se for 'outros' ou qualquer outro valor inválido, mantém como null
      }

      // Validar que a reserva tem uma data válida
      if (!reservationData.reservation_date) {
        console.log('❌ [POST /add-guest-list] Reserva sem data:', {
          reservationId: reservationId,
          reservation_date: reservationData.reservation_date
        });
        return res.status(400).json({
          success: false,
          error: 'A reserva não possui uma data válida'
        });
      }

      // Criar a lista de convidados
      const crypto = require('crypto');
      const token = crypto.randomBytes(24).toString('hex');
      
      // Garantir que a data de expiração seja no futuro (adicionar 1 dia após a data da reserva)
      // Tratar diferentes formatos de data que podem vir do PostgreSQL
      let reservationDateObj;
      
      if (reservationData.reservation_date instanceof Date) {
        // Se já é um objeto Date, usar diretamente
        reservationDateObj = new Date(reservationData.reservation_date);
      } else {
        // Se é string, tratar diferentes formatos
        const reservationDateStr = String(reservationData.reservation_date).trim();
        
        // Se já contém 'T' (formato ISO), usar diretamente
        if (reservationDateStr.includes('T')) {
          reservationDateObj = new Date(reservationDateStr);
        } else {
          // Se é formato YYYY-MM-DD, adicionar hora
          reservationDateObj = new Date(reservationDateStr + 'T00:00:00');
        }
      }
      
      console.log('📅 [POST /add-guest-list] Processando data:', {
        reservation_date_raw: reservationData.reservation_date,
        reservation_date_type: typeof reservationData.reservation_date,
        reservation_date_is_date: reservationData.reservation_date instanceof Date,
        reservation_date_obj: reservationDateObj.toISOString(),
        is_valid: !isNaN(reservationDateObj.getTime())
      });
      
      // Validar se a data é válida
      if (isNaN(reservationDateObj.getTime())) {
        console.log('❌ [POST /add-guest-list] Data inválida:', {
          reservationId: reservationId,
          reservation_date: reservationData.reservation_date,
          reservation_date_type: typeof reservationData.reservation_date,
          parsed_date: reservationDateObj
        });
        return res.status(400).json({
          success: false,
          error: 'Data da reserva inválida'
        });
      }
      
      reservationDateObj.setDate(reservationDateObj.getDate() + 1); // +1 dia
      reservationDateObj.setHours(23, 59, 59, 0); // Final do dia
      const expiresAt = reservationDateObj.toISOString().slice(0, 19).replace('T', ' ');

      console.log('💾 [POST /add-guest-list] Inserindo guest list:', {
        reservation_id: reservationId,
        reservation_type: 'restaurant',
        event_type: validEventType,
        expires_at: expiresAt
      });

      const glResult = await pool.query(
        `INSERT INTO guest_lists (reservation_id, reservation_type, event_type, shareable_link_token, expires_at, establishment_id, organization_id)
         VALUES ($1, 'restaurant', $2, $3, $4, $5, $6) RETURNING id`,
        [
          reservationId,
          validEventType,
          token,
          expiresAt,
          addGlEstablishmentId || null,
          addGlOrganizationId,
        ]
      );
      const guestListId = glResult.rows[0].id;
      
      console.log('✅ [POST /add-guest-list] Guest list criada com sucesso:', guestListId);

      // Dono da reserva como convidado com QR Code próprio (se colunas existirem)
      try {
        const hasQr = await pool.query(
          `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'guests' AND column_name = 'qr_code_token'`
        );
        const hasOwner = await pool.query(
          `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'guests' AND column_name = 'is_owner'`
        );
        if (hasQr.rows.length > 0 && hasOwner.rows.length > 0) {
          const ownerQrToken = 'vc_guest_' + crypto.randomBytes(24).toString('hex');
          await pool.query(
            `INSERT INTO guests (guest_list_id, name, whatsapp, is_owner, qr_code_token, organization_id) VALUES ($1, $2, NULL, TRUE, $3, $4)`,
            [guestListId, reservationData.client_name || 'Dono da reserva', ownerQrToken, addGlOrganizationId]
          );
        }
      } catch (err) {
        console.warn('⚠️ Convidado owner não criado (colunas qr_code_token/is_owner podem não existir):', err.message);
      }

      const baseUrl = process.env.PUBLIC_BASE_URL || 'https://agilizaiapp.com.br';
      const guestListLink = `${baseUrl}/lista/${token}`;

      console.log('✅ Lista de convidados adicionada à reserva:', reservationId);

      res.status(201).json({
        success: true,
        message: 'Lista de convidados criada com sucesso',
        guest_list_link: guestListLink,
        shareable_link_token: token
      });

    } catch (error) {
      console.error('❌ Erro ao adicionar lista de convidados:', error);
      console.error('❌ Stack trace:', error.stack);
      console.error('❌ Detalhes:', {
        reservationId: req.params.id,
        eventType: req.body.event_type,
        errorMessage: error.message,
        errorCode: error.code,
        errorDetail: error.detail,
        errorConstraint: error.constraint
      });
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor',
        details: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  });

  /**
   * @route   POST /api/restaurant-reservations/:id/checkin-owner
   * @desc    Faz check-in do dono da lista de convidados (aceita ID da guest list)
   * @access  Private (Admin)
   */
  router.post('/:id/checkin-owner', requireStaffUser, async (req, res) => {
    try {
      const { id } = req.params;
      const { owner_name } = req.body;

      // Primeiro, tentar como ID da guest list
      let guestListId = id;
      
      // Verificar se existe uma guest list com este ID
      const guestListResult = await pool.query(
        `SELECT * FROM guest_lists WHERE id = $1`,
        [id]
      );
      const guestList = guestListResult.rows[0];

      if (!guestList) {
        // Se não encontrou, tentar como reservation_id
        const reservationResult2 = await pool.query(
          'SELECT * FROM restaurant_reservations WHERE id = $1',
          [id]
        );
        const reservation2 = reservationResult2.rows[0];

        if (!reservation2) {
          return res.status(404).json({
            success: false,
            error: 'Reserva ou lista de convidados não encontrada'
          });
        }

        // Buscar a guest list da reserva
        const guestListFromReservationResult = await pool.query(
          `SELECT * FROM guest_lists WHERE reservation_id = $1 AND reservation_type = 'restaurant'`,
          [id]
        );

        if (guestListFromReservationResult.rows.length === 0) {
          return res.status(404).json({
            success: false,
            error: 'Esta reserva não possui lista de convidados'
          });
        }

        guestListId = guestListFromReservationResult.rows[0].id;
      }

      const ownerEstablishmentId =
        (guestList && (guestList.establishment_id || guestList.reservation_id))
          ? (guestList.establishment_id || null)
          : null;
      let scopedEstablishmentId = ownerEstablishmentId;
      if (scopedEstablishmentId == null) {
        const scopeRow = await pool.query(
          `SELECT COALESCE(rr.establishment_id, lr.establishment_id) AS establishment_id
             FROM guest_lists gl
             LEFT JOIN restaurant_reservations rr
               ON gl.reservation_id = rr.id AND gl.reservation_type = 'restaurant'
             LEFT JOIN large_reservations lr
               ON gl.reservation_id = lr.id AND gl.reservation_type = 'large'
            WHERE gl.id = $1
            LIMIT 1`,
          [guestListId],
        );
        scopedEstablishmentId = scopeRow.rows[0] && scopeRow.rows[0].establishment_id;
      }
      if (!(await require('../tenancy/reservationScope').denyIfCannotReadReservation(pool, req, res, scopedEstablishmentId, 'operational'))) {
        return;
      }

      // Atualizar check-in do dono na guest list
      await pool.query(
        `UPDATE guest_lists SET owner_checked_in = 1, owner_checkin_time = CURRENT_TIMESTAMP WHERE id = $1`,
        [guestListId]
      );

      console.log(`✅ Check-in do dono confirmado: ${owner_name} (Guest List #${guestListId})`);

      const io = req.app.get('socketio');
      if (io) {
        const room = await getRooftopFlowRoomFromGuestList(pool, guestListId);
        if (room) emitRooftopQueueRefresh(io, room.establishment_id, room.flow_date);
      }

      res.json({
        success: true,
        message: 'Check-in do dono da lista confirmado com sucesso'
      });

    } catch (error) {
      console.error('❌ Erro ao fazer check-in do dono:', error);
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor'
      });
    }
  });

  /**
   * @route   POST /api/restaurant-reservations/:id/checkin
   * @desc    Faz check-in da reserva
   * @access  Private (Admin)
   */
  router.post('/:id/checkin', requireStaffUser, async (req, res) => {
    const reservationId = parseInt(String(req.params.id).trim(), 10);
    if (isNaN(reservationId) || reservationId < 1) {
      return res.status(400).json({ success: false, error: 'ID da reserva inválido' });
    }

    try {
      // Detectar colunas existentes (checkin_time vs check_in_time; checked_in)
      const colResult = await pool.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'restaurant_reservations'
        AND column_name IN ('checked_in', 'checkin_time', 'check_in_time')
      `);
      const cols = colResult.rows.map(r => r.column_name);
      const hasCheckedIn = cols.includes('checked_in');
      const hasCheckinTime = cols.includes('checkin_time');
      const hasCheckInTime = cols.includes('check_in_time');
      const timeCol = hasCheckinTime ? 'checkin_time' : (hasCheckInTime ? 'check_in_time' : null);

      if (!hasCheckedIn || !timeCol) {
        try {
          if (!hasCheckedIn) await pool.query('ALTER TABLE restaurant_reservations ADD COLUMN IF NOT EXISTS checked_in SMALLINT DEFAULT 0');
          if (!hasCheckinTime && !hasCheckInTime) await pool.query('ALTER TABLE restaurant_reservations ADD COLUMN IF NOT EXISTS checkin_time TIMESTAMP');
        } catch (migErr) {
          console.warn('⚠️ Migração check-in reserva:', migErr.message);
        }
      }

      const timeColumn = hasCheckinTime ? 'checkin_time' : (hasCheckInTime ? 'check_in_time' : 'checkin_time');

      const reservationResult = await pool.query(
        'SELECT * FROM restaurant_reservations WHERE id = $1',
        [reservationId]
      );
      const reservation = reservationResult.rows[0];

      if (!reservation) {
        return res.status(404).json({
          success: false,
          error: 'Reserva não encontrada'
        });
      }

      if (!(await require('../tenancy/reservationScope').denyIfCannotReadReservation(pool, req, res, reservation.establishment_id, 'operational'))) {
        return;
      }

      const alreadyCheckedIn = reservation.checked_in === 1 || reservation.checked_in === true || reservation.checked_in === '1';
      if (alreadyCheckedIn) {
        const ct = reservation.checkin_time || reservation.check_in_time;
        return res.status(400).json({
          success: false,
          error: 'Check-in já foi realizado para esta reserva',
          checkin_time: ct
        });
      }

      await pool.query(
        `UPDATE restaurant_reservations SET checked_in = TRUE, ${timeColumn} = CURRENT_TIMESTAMP, status = 'checked-in' WHERE id = $1`,
        [reservationId]
      );

      console.log(`✅ Check-in da reserva confirmado: ${reservation.client_name} (ID: ${reservationId})`);
      emitBiLiveChanged('checkin_reserva');

      const io = req.app.get('socketio');
      if (io && reservation.establishment_id != null && reservation.reservation_date) {
        const flowDate = String(reservation.reservation_date).split('T')[0];
        if (/^\d{4}-\d{2}-\d{2}$/.test(flowDate)) {
          emitRooftopQueueRefresh(io, Number(reservation.establishment_id), flowDate);
        }
      }

      res.json({
        success: true,
        message: 'Check-in da reserva confirmado com sucesso',
        reservation: {
          id: reservation.id,
          client_name: reservation.client_name,
          checked_in: true,
          checkin_time: new Date().toISOString()
        }
      });

    } catch (error) {
      console.error('❌ Erro ao fazer check-in da reserva:', error.message || error);
      if (error.code) console.error('   PostgreSQL code:', error.code, 'detail:', error.detail || '');
      const msg = (error.message || String(error)).slice(0, 200);
      res.status(500).json({
        success: false,
        error: 'Erro ao fazer check-in da reserva',
        details: msg
      });
    }
  });

  /**
   * @route   POST /api/restaurant-reservations/:id/checkout
   * @desc    Faz check-out da reserva (mesmo fluxo das listas: check-in + check-out com horários)
   * @access  Private (Admin)
   */
  router.post('/:id/checkout', requireStaffUser, async (req, res) => {
    const reservationId = parseInt(String(req.params.id).trim(), 10);
    if (isNaN(reservationId) || reservationId < 1) {
      return res.status(400).json({ success: false, error: 'ID da reserva inválido' });
    }
    const eventoIdFromBody = req.body && (req.body.evento_id != null) ? parseInt(String(req.body.evento_id), 10) : null;
    const effectiveEventoId = (!isNaN(eventoIdFromBody) && eventoIdFromBody > 0) ? eventoIdFromBody : null;

    try {
      const colResult = await pool.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'restaurant_reservations'
        AND column_name IN ('checked_out', 'checkout_time', 'check_out_time')
      `);
      let cols = colResult.rows.map(r => r.column_name);
      const hasCheckedOut = cols.includes('checked_out');
      const hasCheckoutTime = cols.includes('checkout_time');
      const hasCheckOutTime = cols.includes('check_out_time');
      const timeCol = hasCheckoutTime ? 'checkout_time' : (hasCheckOutTime ? 'check_out_time' : null);

      if (!hasCheckedOut || !timeCol) {
        try {
          if (!hasCheckedOut) await pool.query('ALTER TABLE restaurant_reservations ADD COLUMN IF NOT EXISTS checked_out BOOLEAN DEFAULT FALSE');
          if (!hasCheckoutTime && !hasCheckOutTime) await pool.query('ALTER TABLE restaurant_reservations ADD COLUMN IF NOT EXISTS checkout_time TIMESTAMP');
          const reCol = await pool.query(`
            SELECT column_name FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = 'restaurant_reservations'
            AND column_name IN ('checked_out', 'checkout_time', 'check_out_time')
          `);
          cols = reCol.rows.map(r => r.column_name);
        } catch (migErr) {
          console.warn('⚠️ Migração check-out reserva:', migErr.message);
        }
      }

      const timeColumn = cols.includes('checkout_time') ? 'checkout_time' : (cols.includes('check_out_time') ? 'check_out_time' : 'checkout_time');

      const reservationResult = await pool.query(
        'SELECT * FROM restaurant_reservations WHERE id = $1',
        [reservationId]
      );
      const reservation = reservationResult.rows[0];

      if (!reservation) {
        return res.status(404).json({ success: false, error: 'Reserva não encontrada' });
      }

      if (!(await require('../tenancy/reservationScope').denyIfCannotReadReservation(pool, req, res, reservation.establishment_id, 'operational'))) {
        return;
      }

      const isCheckedIn = reservation.checked_in === 1 || reservation.checked_in === true || reservation.checked_in === '1';
      if (!isCheckedIn) {
        return res.status(400).json({
          success: false,
          error: 'É necessário fazer check-in antes do check-out'
        });
      }

      const alreadyCheckedOut = reservation.checked_out === 1 || reservation.checked_out === true || reservation.checked_out === '1' || !!reservation.checkout_time;
      if (alreadyCheckedOut) {
        return res.status(400).json({
          success: false,
          error: 'Check-out já foi realizado para esta reserva',
          checkout_time: reservation.checkout_time || reservation.check_out_time
        });
      }

      await pool.query(
        `UPDATE restaurant_reservations SET checked_out = TRUE, checked_in = TRUE, ${timeColumn} = CURRENT_TIMESTAMP, status = 'completed' WHERE id = $1`,
        [reservationId]
      );

      const checkoutTime = new Date().toISOString();
      const checkinTime = reservation.checkin_time || reservation.check_in_time;

      try {
        const tableExists = await pool.query(`
          SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'checkouts')
        `);
        if (tableExists.rows[0]?.exists) {
          let areaName = reservation.area_name;
          if (areaName == null && reservation.area_id) {
            const ar = await pool.query('SELECT name FROM restaurant_areas WHERE id = $1', [reservation.area_id]);
            areaName = ar.rows[0]?.name || null;
          }
          const eventoId = effectiveEventoId ?? reservation.evento_id ?? null;
          await pool.query(`
            INSERT INTO checkouts (
              checkout_type, entity_type, entity_id, name,
              checkin_time, checkout_time, status,
              reservation_id, table_number, area_name, establishment_id, evento_id, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, CURRENT_TIMESTAMP)
          `, [
            'reservation', 'restaurant_reservation', reservationId,
            reservation.client_name || '',
            checkinTime || null, checkoutTime, 'concluido',
            reservationId,
            reservation.table_number || null,
            areaName || null,
            reservation.establishment_id || null,
            eventoId
          ]);
          console.log(`✅ Check-out reserva registrado em checkouts: ${reservation.client_name}`);
        }
      } catch (checkoutErr) {
        console.warn('⚠️ Check-out reserva: falha ao inserir em checkouts:', checkoutErr.message);
      }

      console.log(`✅ Check-out da reserva confirmado: ${reservation.client_name} (ID: ${reservationId})`);
      emitBiLiveChanged('checkout_reserva');

      res.json({
        success: true,
        message: 'Check-out da reserva confirmado com sucesso',
        reservation: {
          id: reservation.id,
          client_name: reservation.client_name,
          checked_in: true,
          checked_out: true,
          checkin_time: checkinTime,
          checkout_time: checkoutTime
        }
      });
    } catch (error) {
      console.error('❌ Erro ao fazer check-out da reserva:', error.message || error);
      if (error.code) console.error('   PostgreSQL code:', error.code, 'detail:', error.detail || '');
      const msg = (error.message || String(error)).slice(0, 200);
      res.status(500).json({
        success: false,
        error: 'Erro ao fazer check-out da reserva',
        details: msg
      });
    }
  });

  /**
   * @route   GET /api/restaurant-reservations/:id/guest-list
   * @desc    Busca a lista de convidados de uma reserva
   * @access  Private
   */
  router.get('/:id/guest-list', requireStaffUser, async (req, res) => {
    try {
      const { id } = req.params;

      const estRow = await pool.query(
        'SELECT establishment_id FROM restaurant_reservations WHERE id = $1',
        [id],
      );
      if (!estRow.rows[0]) {
        return res.status(404).json({ success: false, error: 'Esta reserva não possui lista de convidados' });
      }
      if (!(await require('../tenancy/reservationScope').canReadReservationEstablishment(pool, req, estRow.rows[0].establishment_id, 'operational'))) {
        return res.status(404).json({ success: false, error: 'Esta reserva não possui lista de convidados' });
      }

      // Buscar a guest list da reserva
      const guestListResult = await pool.query(
        `SELECT gl.*, COUNT(g.id) as total_guests
         FROM guest_lists gl
         LEFT JOIN guests g ON g.guest_list_id = gl.id
         WHERE gl.reservation_id = $1 AND gl.reservation_type = 'restaurant'
         GROUP BY gl.id`,
        [id]
      );

      if (guestListResult.rows.length === 0) {
        return res.json({
          success: true,
          guest_list: null,
          guests: []
        });
      }

      const guestListData = guestListResult.rows[0];
      const baseUrl = process.env.PUBLIC_BASE_URL || 'https://agilizaiapp.com.br';
      const guestListLink = `${baseUrl}/lista/${guestListData.shareable_link_token}`;

      // Buscar os convidados
      const guestsResult = await pool.query(
        'SELECT id, name, whatsapp, created_at FROM guests WHERE guest_list_id = $1 ORDER BY created_at DESC',
        [guestListData.id]
      );
      const guests = guestsResult.rows;

      res.json({
        success: true,
        guest_list: {
          id: guestListData.id,
          event_type: guestListData.event_type,
          shareable_link_token: guestListData.shareable_link_token,
          expires_at: guestListData.expires_at,
          total_guests: guestListData.total_guests,
          guest_list_link: guestListLink
        },
        guests: guests
      });

    } catch (error) {
      console.error('❌ Erro ao buscar lista de convidados:', error);
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor'
      });
    }
  });

  /**
   * @route   PUT /api/restaurant-reservations/:id/link-event
   * @desc    Vincula uma reserva a um evento
   * @access  Private
   */
  router.put('/:id/link-event', requireStaffUser, async (req, res) => {
    try {
      const { id } = req.params;
      const { evento_id } = req.body;

      if (!evento_id) {
        return res.status(400).json({
          success: false,
          error: 'evento_id é obrigatório'
        });
      }

      // Verificar se a reserva existe
      const reservationsResult = await pool.query(
        'SELECT * FROM restaurant_reservations WHERE id = $1',
        [id]
      );

      if (reservationsResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Reserva não encontrada'
        });
      }

      const reservation = reservationsResult.rows[0];

      if (!(await require('../tenancy/reservationScope').denyIfCannotReadReservation(pool, req, res, reservation.establishment_id, 'operational'))) {
        return;
      }

      // Verificar se o evento existe
      const eventosResult = await pool.query(
        'SELECT id FROM eventos WHERE id = $1',
        [evento_id]
      );

      if (eventosResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Evento não encontrado'
        });
      }

      // Verificar se o evento pertence ao mesmo estabelecimento
      const evento = eventosResult.rows[0];
      const eventoDetalhesResult = await pool.query(
        'SELECT id_place as establishment_id FROM eventos WHERE id = $1',
        [evento_id]
      );

      if (eventoDetalhesResult.rows.length > 0 && eventoDetalhesResult.rows[0].establishment_id !== reservation.establishment_id) {
        return res.status(400).json({
          success: false,
          error: 'O evento não pertence ao mesmo estabelecimento da reserva'
        });
      }

      // Atualizar a reserva
      await pool.query(
        'UPDATE restaurant_reservations SET evento_id = $1 WHERE id = $2',
        [evento_id, id]
      );

      console.log(`✅ Reserva ${id} vinculada ao evento ${evento_id}`);

      res.json({
        success: true,
        message: 'Reserva vinculada ao evento com sucesso',
        reservation_id: id,
        evento_id: evento_id
      });

    } catch (error) {
      console.error('❌ Erro ao vincular reserva ao evento:', error);
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor'
      });
    }
  });

  /**
   * @route   POST /api/restaurant-reservations/:id/link-to-event
   * @desc    Vincula uma reserva a um evento e copia os convidados da guest_list para uma lista do evento
   * @access  Private
   */
  router.post('/:id/link-to-event', requireStaffUser, async (req, res) => {
    try {
      const { id } = req.params;
      const { evento_id } = req.body;

      console.log('🔗 Recebendo requisição para vincular reserva ao evento:', {
        reservation_id: id,
        evento_id: evento_id,
        evento_id_type: typeof evento_id,
        body: req.body
      });

      if (!evento_id) {
        return res.status(400).json({
          success: false,
          error: 'evento_id é obrigatório'
        });
      }

      // Garantir que evento_id seja um número válido
      const eventoIdNumber = Number(evento_id);
      if (isNaN(eventoIdNumber) || eventoIdNumber <= 0) {
        return res.status(400).json({
          success: false,
          error: 'evento_id deve ser um número válido maior que zero'
        });
      }

      // Verificar se a reserva existe em restaurant_reservations ou large_reservations
      // Primeiro tenta restaurant_reservations
      let reservationsResult2 = await pool.query(
        'SELECT *, \'restaurant\' as reservation_type FROM restaurant_reservations WHERE id = $1',
        [id]
      );

      let reservation = null;
      let reservationType = 'restaurant';

      // Se não encontrou em restaurant_reservations, tenta large_reservations
      if (reservationsResult2.rows.length === 0) {
        console.log(`🔍 Reserva ${id} não encontrada em restaurant_reservations, buscando em large_reservations...`);
        const largeReservationsResult = await pool.query(
          'SELECT *, \'large\' as reservation_type FROM large_reservations WHERE id = $1',
          [id]
        );

        if (largeReservationsResult.rows.length === 0) {
          return res.status(404).json({
            success: false,
            error: 'Reserva não encontrada'
          });
        }

        reservation = largeReservationsResult.rows[0];
        reservationType = 'large';
        console.log(`✅ Reserva ${id} encontrada em large_reservations`);
      } else {
        reservation = reservationsResult2.rows[0];
        reservationType = 'restaurant';
        console.log(`✅ Reserva ${id} encontrada em restaurant_reservations`);
      }

      // Verificar se o evento existe (usar o número convertido)
      const eventosResult2 = await pool.query(
        'SELECT id FROM eventos WHERE id = $1',
        [eventoIdNumber]
      );

      if (eventosResult2.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Evento não encontrado'
        });
      }

      // Verificar se o evento pertence ao mesmo estabelecimento (usar o número convertido)
      const eventoDetalhesResult2 = await pool.query(
        'SELECT id_place as establishment_id FROM eventos WHERE id = $1',
        [eventoIdNumber]
      );

      // Converter para números para comparação (evita problemas de tipo string vs number)
      // Se id_place for null, manter como null (não converter para 0)
      const eventoEstablishmentIdRaw = eventoDetalhesResult2.rows.length > 0 ? eventoDetalhesResult2.rows[0].establishment_id : null;
      const eventoEstablishmentId = eventoEstablishmentIdRaw !== null && eventoEstablishmentIdRaw !== undefined 
        ? Number(eventoEstablishmentIdRaw) 
        : null;
      const reservaEstablishmentId = Number(reservation.establishment_id);

      console.log('🔍 Verificando estabelecimentos:', {
        evento_id: eventoIdNumber,
        evento_establishment_id_raw: eventoEstablishmentIdRaw,
        evento_establishment_id: eventoEstablishmentId,
        reserva_establishment_id: reservaEstablishmentId,
        tipos: {
          evento_raw: typeof eventoEstablishmentIdRaw,
          evento: typeof eventoEstablishmentId,
          reserva: typeof reservaEstablishmentId
        },
        sao_iguais: eventoEstablishmentId === reservaEstablishmentId,
        evento_tem_id_place: eventoEstablishmentId !== null
      });

      // Só verificar estabelecimento se o evento tiver id_place definido
      // Se o evento não tiver id_place (null), permitir a vinculação
      if (eventoEstablishmentId !== null && eventoEstablishmentId !== reservaEstablishmentId) {
        console.log('❌ Estabelecimentos não correspondem:', {
          evento: eventoEstablishmentId,
          reserva: reservaEstablishmentId
        });
        return res.status(400).json({
          success: false,
          error: 'O evento não pertence ao mesmo estabelecimento da reserva'
        });
      }

      // Verificar se a reserva tem uma guest_list (pode ser do tipo 'restaurant' ou 'large')
      const guestListsResult = await pool.query(
        'SELECT id FROM guest_lists WHERE reservation_id = $1 AND reservation_type = $2',
        [id, reservationType]
      );

      if (guestListsResult.rows.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'Esta reserva não possui uma lista de convidados. Adicione uma lista de convidados primeiro.'
        });
      }

      const guestListId = guestListsResult.rows[0].id;

      // Buscar os convidados da guest_list
      const guestsResult2 = await pool.query(
        'SELECT name, whatsapp FROM guests WHERE guest_list_id = $1',
        [guestListId]
      );
      const guests = guestsResult2.rows;

      // Atualizar a reserva para vincular ao evento (pode ser restaurant_reservations ou large_reservations)
      // Usar o número convertido
      if (reservationType === 'restaurant') {
        await pool.query(
          'UPDATE restaurant_reservations SET evento_id = $1 WHERE id = $2',
          [eventoIdNumber, id]
        );
      } else {
        await pool.query(
          'UPDATE large_reservations SET evento_id = $1 WHERE id = $2',
          [eventoIdNumber, id]
        );
      }
      
      console.log(`✅ Reserva ${id} (tipo: ${reservationType}) vinculada ao evento ${eventoIdNumber}`);

      // Criar uma lista no evento se não existir uma para esta reserva (usar o número convertido)
      const existingListaResult = await pool.query(
        'SELECT lista_id FROM listas WHERE evento_id = $1 AND nome ILIKE $2',
        [eventoIdNumber, `%${reservation.client_name}%`]
      );

      let listaId;
      if (existingListaResult.rows.length > 0) {
        listaId = existingListaResult.rows[0].lista_id;
        console.log(`ℹ️ Lista já existe para esta reserva: ${listaId}`);
      } else {
        // Criar nova lista (usar o número convertido)
        const nomeLista = `Reserva - ${reservation.client_name}`;
        const listaResult = await pool.query(
          'INSERT INTO listas (evento_id, nome, tipo, observacoes) VALUES ($1, $2, $3, $4) RETURNING lista_id',
          [eventoIdNumber, nomeLista, 'Aniversário', `Lista de convidados da reserva #${id}`]
        );
        listaId = listaResult.rows[0].lista_id;
        console.log(`✅ Lista criada para o evento: ${listaId}`);
      }

      // Copiar os convidados para a lista do evento
      let copiedGuests = 0;
      for (const guest of guests) {
        // Verificar se o convidado já existe na lista
        const existingGuestResult = await pool.query(
          'SELECT lista_convidado_id FROM listas_convidados WHERE lista_id = $1 AND nome_convidado = $2',
          [listaId, guest.name]
        );

        if (existingGuestResult.rows.length === 0) {
          await pool.query(
            'INSERT INTO listas_convidados (lista_id, nome_convidado, telefone_convidado, status_checkin) VALUES ($1, $2, $3, $4)',
            [listaId, guest.name, guest.whatsapp || null, 'Pendente']
          );
          copiedGuests++;
        }
      }

      console.log(`✅ Reserva ${id} vinculada ao evento ${eventoIdNumber}. ${copiedGuests} convidados copiados para a lista ${listaId}`);

      res.json({
        success: true,
        message: `Reserva vinculada ao evento com sucesso! ${copiedGuests} convidados foram copiados para a lista do evento.`,
        reservation_id: id,
        evento_id: eventoIdNumber,
        lista_id: listaId,
        convidados_copiados: copiedGuests
      });

    } catch (error) {
      console.error('❌ Erro ao vincular reserva ao evento:', error);
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor'
      });
    }
  });

  return router;
};