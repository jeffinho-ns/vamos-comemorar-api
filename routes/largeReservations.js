// routes/largeReservations.js

const express = require('express');
const router = express.Router();
const NotificationService = require('../services/notificationService');
const optionalAuth = require('../middleware/optionalAuth');
const requireStaffUser = require('../tenancy/requireStaffUser');
const tenantMiddleware = require('../tenancy/tenantMiddleware');
const requireModule = require('../tenancy/requireModule');
const reservasPermissionMiddleware = require('../tenancy/reservasPermissionMiddleware');
const {
  establishmentScopeClause,
  canReadEstablishment,
  denyIfCannotReadEstablishment,
} = require('../tenancy/queryScope');
const { resolveOrganizationIdForEstablishment } = require('../tenancy/resolveOrganizationId');
const {
  normalizeLargeReservationStatus,
  normalizeLargeReservationOrigin,
  tablesPayloadFromTableNumber,
} = require('../services/largeReservationEnums');

module.exports = (pool) => {
  router.use(optionalAuth);
  router.use(tenantMiddleware());
  router.use(requireModule('reservas'));
  router.use(reservasPermissionMiddleware);
  /**
   * @route   GET /api/large-reservations
   * @desc    Lista todas as reservas grandes com filtros opcionais
   * @access  Private
   */
    router.get('/', requireStaffUser, async (req, res) => {
    try {
      const { date, status, area_id, establishment_id, limit, sort, order, include_cancelled } = req.query;

      let query = `
        SELECT
          lr.id,
          lr.establishment_id,
          lr.client_name,
          lr.client_phone,
          lr.client_email,
          lr.data_nascimento_cliente,
          lr.reservation_date,
          lr.reservation_time,
          lr.number_of_people,
          lr.area_id,
          lr.selected_tables,
          lr.status::TEXT as status,
          lr.origin::TEXT as origin,
          lr.notes,
          lr.admin_notes,
          lr.created_by,
          lr.check_in_time,
          lr.check_out_time,
          lr.email_sent,
          lr.whatsapp_sent,
          lr.created_at,
          lr.updated_at,
          lr.checked_in,
          lr.checkin_time,
          lr.event_type,
          lr.evento_id,
          ra.name as area_name,
          u.name as created_by_name,
          COALESCE(CAST(p.name AS TEXT), CAST(b.name AS TEXT)) as establishment_name
        FROM large_reservations lr
        LEFT JOIN restaurant_areas ra ON lr.area_id = ra.id
        LEFT JOIN users u ON lr.created_by = u.id
        LEFT JOIN places p ON lr.establishment_id = p.id
        LEFT JOIN bars b ON lr.establishment_id = b.id
        WHERE 1=1
      `;
      const params = [];
      let paramIndex = 1;
      
      // Por padrão, excluir reservas canceladas, a menos que include_cancelled=true
      if (include_cancelled !== 'true') {
        query += ` AND lr.status::TEXT NOT IN ('CANCELADA')`;
      }
      
      if (date) {
        query += ` AND lr.reservation_date = $${paramIndex++}`;
        params.push(date);
      }
      if (status) {
        // Normalizar status para maiúsculo (ENUM aceita apenas valores específicos)
        const normalizedStatus = status.toUpperCase();
        query += ` AND lr.status::TEXT = $${paramIndex++}`;
        params.push(normalizedStatus);
      }
      if (area_id) {
        query += ` AND lr.area_id = $${paramIndex++}`;
        params.push(area_id);
      }
      if (establishment_id) {
        query += ` AND lr.establishment_id = $${paramIndex++}`;
        params.push(establishment_id);
        console.log('🔍 Filtrando reservas grandes por establishment_id:', establishment_id);
      }
      {
        const scope = establishmentScopeClause(req, 'lr.establishment_id', paramIndex);
        if (scope.sql) {
          query += scope.sql;
          params.push(...scope.params);
          paramIndex = scope.nextIndex;
        }
      }
      if (sort && order) {
        query += ` ORDER BY lr.${sort} ${order.toUpperCase()}`;
      } else {
        query += ` ORDER BY lr.reservation_date DESC, lr.reservation_time DESC`;
      }
      if (limit) {
        query += ` LIMIT $${paramIndex++}`;
        params.push(parseInt(limit));
      }
      const result = await pool.query(query, params);
      const reservations = result.rows;
      console.log(`✅ ${reservations.length} reservas grandes encontradas (canceladas excluídas: ${include_cancelled !== 'true'})`);
      res.json({
        success: true,
        reservations: reservations
      });
    } catch (error) {
      console.error('❌ Erro ao buscar reservas grandes:', error);
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor',
        message: error.message,
        stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
      });
    }
  });

  /**
   * @route   GET /api/large-reservations/:id
   * @desc    Busca uma reserva grande específica
   * @access  Private
   */
  router.get('/:id', requireStaffUser, async (req, res) => {
    try {
      const { id } = req.params;
      const query = `
        SELECT
          lr.id,
          lr.establishment_id,
          lr.client_name,
          lr.client_phone,
          lr.client_email,
          lr.data_nascimento_cliente,
          lr.reservation_date,
          lr.reservation_time,
          lr.number_of_people,
          lr.area_id,
          lr.selected_tables,
          lr.status::TEXT as status,
          lr.origin::TEXT as origin,
          lr.notes,
          lr.admin_notes,
          lr.created_by,
          lr.check_in_time,
          lr.check_out_time,
          lr.email_sent,
          lr.whatsapp_sent,
          lr.created_at,
          lr.updated_at,
          lr.checked_in,
          lr.checkin_time,
          lr.event_type,
          lr.evento_id,
          ra.name as area_name,
          u.name as created_by_name,
          COALESCE(CAST(p.name AS TEXT), CAST(b.name AS TEXT)) as establishment_name
        FROM large_reservations lr
        LEFT JOIN restaurant_areas ra ON lr.area_id = ra.id
        LEFT JOIN users u ON lr.created_by = u.id
        LEFT JOIN places p ON lr.establishment_id = p.id
        LEFT JOIN bars b ON lr.establishment_id = b.id
        WHERE lr.id = $1
      `;
      const result = await pool.query(query, [id]);
      if (result.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Reserva grande não encontrada'
        });
      }
      if (!(await require('../tenancy/reservationScope').canReadReservationEstablishment(pool, req, result.rows[0].establishment_id, 'operational'))) {
        return res.status(404).json({
          success: false,
          error: 'Reserva grande não encontrada'
        });
      }
      res.json({
        success: true,
        reservation: result.rows[0]
      });
    } catch (error) {
      console.error('❌ Erro ao buscar reserva grande:', error);
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor'
      });
    }
  });

  /**
   * @route   POST /api/large-reservations
   * @desc    Cria uma nova reserva grande
   * @access  Private
   */
  // Helper: verifica bloqueios de agenda para reservas grandes
  const checkReservationBlocks = async ({
    establishmentIdNumber,
    areaIdNumber,
    reservation_date,
    reservation_time,
    number_of_people,
  }) => {
    if (!reservation_date || !reservation_time || !establishmentIdNumber) {
      return null;
    }

    const reservationDateTime = `${reservation_date}T${String(
      reservation_time,
    ).substring(0, 8)}`;

    // 1) Bloqueios de intervalo direto
    const blocksResult = await pool.query(
      `
      SELECT *
      FROM restaurant_reservation_blocks
      WHERE establishment_id = $1
        AND (area_id IS NULL OR area_id = $2)
        AND start_datetime <= $3
        AND end_datetime   >= $3
      `,
      [establishmentIdNumber, areaIdNumber || null, reservationDateTime],
    );

    let activeBlock = blocksResult.rows[0] || null;

    // 2) Bloqueios recorrentes semanais (por dia da semana)
    if (!activeBlock) {
      const weekday = new Date(reservation_date + 'T00:00:00').getDay();
      const recResult = await pool.query(
        `
        SELECT *
        FROM restaurant_reservation_blocks
        WHERE establishment_id = $1
          AND (area_id IS NULL OR area_id = $2)
          AND recurrence_type = 'weekly'
          AND recurrence_weekday = $3
        `,
        [establishmentIdNumber, areaIdNumber || null, weekday],
      );
      activeBlock = recResult.rows[0] || null;
    }

    if (!activeBlock) return null;

    // Bloqueio total
    if (activeBlock.max_people_capacity == null) {
      return {
        type: 'full',
        reason:
          activeBlock.reason ||
          'Este período está bloqueado para novas reservas. Por favor, escolha outro dia/horário.',
      };
    }

    // Bloqueio parcial: checar capacidade máxima de pessoas considerando
    // restaurant_reservations + large_reservations
    const capResult = await pool.query(
      `
      SELECT COALESCE(SUM(number_of_people), 0)::int AS total_people
      FROM (
        SELECT reservation_date, establishment_id, area_id, number_of_people, status
        FROM restaurant_reservations
        UNION ALL
        SELECT reservation_date, establishment_id, area_id, number_of_people, status
        FROM large_reservations
      ) t
      WHERE reservation_date = $1
        AND establishment_id = $2
        AND (area_id = $3 OR $3 IS NULL)
        AND status IN ('confirmed', 'checked-in', 'seated', 'NOVA')
      `,
      [reservation_date, establishmentIdNumber, areaIdNumber || null],
    );

    const currentPeople = parseInt(capResult.rows[0].total_people, 10) || 0;
    const newPeople = Number(number_of_people) || 0;

    if (currentPeople + newPeople > activeBlock.max_people_capacity) {
      return {
        type: 'partial',
        reason:
          'Este horário está com capacidade reduzida e já atingiu o limite de pessoas permitido. ' +
          'Por favor, escolha outro horário ou data.',
      };
    }

    return null;
  };

  router.post('/', async (req, res) => {
    try {
      console.log('📥 Dados recebidos na API de reservas grandes:', JSON.stringify(req.body, null, 2));

      const {
        client_name, client_phone, client_email, data_nascimento_cliente,
        reservation_date, reservation_time, number_of_people, area_id,
        selected_tables, table_number, status = 'NOVA', origin = 'CLIENTE',
        notes, admin_notes, created_by, establishment_id,
        send_email, send_whatsapp, event_type, evento_id
      } = req.body;

      // Validações
      console.log('🔍 Validando dados recebidos:', {
        client_name: !!client_name,
        reservation_date: !!reservation_date,
        reservation_time: !!reservation_time,
        number_of_people: number_of_people,
        establishment_id: establishment_id,
        establishment_id_type: typeof establishment_id
      });

      if (!client_name || !reservation_date || !reservation_time || !number_of_people || establishment_id === undefined || establishment_id === null) {
        return res.status(400).json({ 
          success: false, 
          error: 'Campos essenciais faltando (nome, data, hora, pessoas, estabelecimento).',
          received: {
            client_name: !!client_name,
            reservation_date: !!reservation_date,
            reservation_time: !!reservation_time,
            number_of_people: number_of_people,
            establishment_id: establishment_id
          }
        });
      }
      if (Number(number_of_people) < 11) {
        return res.status(400).json({ success: false, error: 'Esta rota é apenas para reservas com 11+ pessoas.' });
      }

      // Garantir que establishment_id seja um número
      const establishmentIdNumber = Number(establishment_id);
      if (isNaN(establishmentIdNumber)) {
        return res.status(400).json({ 
          success: false, 
          error: 'establishment_id deve ser um número válido.' 
        });
      }

      // Verificar bloqueios de agenda antes de inserir
      const areaIdNumber = area_id ? Number(area_id) : null;
      const blockInfo = await checkReservationBlocks({
        establishmentIdNumber,
        areaIdNumber,
        reservation_date,
        reservation_time,
        number_of_people,
      });

      if (blockInfo) {
        return res.status(400).json({
          success: false,
          error: blockInfo.reason,
        });
      }

      // organization_id obrigatório (RLS NOT NULL) — derivado do estabelecimento operacional.
      const organizationIdForInsert =
        (await resolveOrganizationIdForEstablishment(pool, establishmentIdNumber)) ??
        (req.tenant?.primaryOrganizationId ?? null);

      // Inserção no Banco de Dados
      // Primeiro tenta com todos os campos (incluindo event_type e evento_id)
      let insertQuery = `
        INSERT INTO large_reservations (
          client_name, client_phone, client_email, data_nascimento_cliente, reservation_date,
          reservation_time, number_of_people, area_id, selected_tables,
          status, origin, notes, admin_notes, created_by, establishment_id,
          event_type, evento_id, organization_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) RETURNING id
      `;

      // ### CORREÇÃO DEFINITIVA AQUI ###
      // Garantimos que todos os campos que podem ser nulos recebam `null` ao invés de `undefined`.
      let insertParams = [
        client_name,
        client_phone || null,
        client_email || null,
        data_nascimento_cliente || null,
        reservation_date,
        reservation_time,
        number_of_people,
        area_id || null, // Garante que area_id também seja nulo se não vier
        selected_tables ? JSON.stringify(selected_tables) : null,
        normalizeLargeReservationStatus(status, 'NOVA'),
        normalizeLargeReservationOrigin(origin, 'CLIENTE'),
        notes || null,
        admin_notes || null,
        created_by || null,
        establishmentIdNumber,
        event_type || null,
        evento_id || null,
        organizationIdForInsert
      ];
      
      console.log('📝 Tentando inserir com todos os campos. Params:', insertParams.map((p, i) => `$${i+1}=${p}`).join(', '));
      
      let result;
      try {
        console.log('📝 Executando INSERT com query:', insertQuery.substring(0, 100) + '...');
        console.log('📝 Número de parâmetros:', insertParams.length);
        result = await pool.query(insertQuery, insertParams);
        console.log('✅ Inserção bem-sucedida com todos os campos. ID:', result.rows[0]?.id);
      } catch (insertError) {
        console.error('❌ ========== ERRO NO INSERT ==========');
        console.error('❌ Mensagem:', insertError.message);
        console.error('❌ Código:', insertError.code);
        console.error('❌ Stack:', insertError.stack);
        console.error('❌ Query:', insertQuery);
        console.error('❌ Parâmetros:', insertParams);
        console.error('❌ ======================================');
        
        // Se o erro for relacionado a colunas que não existem, tenta sem event_type e evento_id
        // PostgreSQL retorna erros como: column "event_type" does not exist
        if (insertError.message && (
          insertError.message.includes('column "event_type"') || 
          insertError.message.includes('column "evento_id"') ||
          insertError.message.includes('Unknown column') ||
          insertError.message.includes('does not exist') ||
          insertError.code === '42703' // PostgreSQL error code for undefined column
        )) {
          console.log('⚠️ Campos event_type ou evento_id não existem na tabela. Tentando inserir sem eles...');
          insertQuery = `
            INSERT INTO large_reservations (
              client_name, client_phone, client_email, data_nascimento_cliente, reservation_date,
              reservation_time, number_of_people, area_id, selected_tables,
              status, origin, notes, admin_notes, created_by, establishment_id,
              organization_id
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING id
          `;
          insertParams = [
            client_name,
            client_phone || null,
            client_email || null,
            data_nascimento_cliente || null,
            reservation_date,
            reservation_time,
            number_of_people,
            area_id || null,
            selected_tables ? JSON.stringify(selected_tables) : null,
            normalizeLargeReservationStatus(status, 'NOVA'),
            normalizeLargeReservationOrigin(origin, 'CLIENTE'),
            notes || null,
            admin_notes || null,
            created_by || null,
            establishmentIdNumber,
            organizationIdForInsert
          ];
          console.log('📝 Tentando inserir sem event_type/evento_id com params:', insertParams.map((p, i) => `$${i+1}=${p}`).join(', '));
          try {
            result = await pool.query(insertQuery, insertParams);
            console.log('✅ Inserção bem-sucedida sem event_type/evento_id. ID:', result.rows[0]?.id);
          } catch (fallbackError) {
            console.error('❌ Erro mesmo no fallback:', fallbackError.message);
            console.error('❌ Código:', fallbackError.code);
            throw fallbackError;
          }
        } else {
          // Se for outro erro, relança
          throw insertError;
        }
      }
      
      const reservationId = result.rows[0].id;

      // O restante do código para buscar a reserva, criar a lista e enviar notificações continua o mesmo.
      // Tenta buscar com todos os campos, se der erro tenta com campos mínimos
      let newReservationResult;
      try {
        newReservationResult = await pool.query(`
          SELECT
            lr.id,
            lr.establishment_id,
            lr.client_name,
            lr.client_phone,
            lr.client_email,
            lr.data_nascimento_cliente,
            lr.reservation_date,
            lr.reservation_time,
            lr.number_of_people,
            lr.area_id,
            lr.selected_tables,
            CAST(lr.status AS TEXT) as status,
            CAST(lr.origin AS TEXT) as origin,
            lr.notes,
            lr.admin_notes,
            lr.created_by,
            lr.check_in_time,
            lr.check_out_time,
            lr.email_sent,
            lr.whatsapp_sent,
            lr.created_at,
            lr.updated_at,
            lr.checked_in,
            lr.checkin_time,
            lr.event_type,
            lr.evento_id,
            ra.name as area_name,
            u.name as created_by_name,
            COALESCE(CAST(p.name AS TEXT), CAST(b.name AS TEXT)) as establishment_name
          FROM large_reservations lr
          LEFT JOIN restaurant_areas ra ON lr.area_id = ra.id
          LEFT JOIN users u ON lr.created_by = u.id
          LEFT JOIN places p ON lr.establishment_id = p.id
          LEFT JOIN bars b ON lr.establishment_id = b.id
          WHERE lr.id = $1
        `, [reservationId]);
      } catch (selectError) {
        console.error('❌ Erro ao buscar reserva criada:', selectError.message);
        console.error('❌ Código do erro:', selectError.code);
        console.error('❌ Stack:', selectError.stack);
        
        // Se o erro for relacionado a colunas que não existem, tenta com campos mínimos
        if (selectError.message && (
          selectError.message.includes('column') && selectError.message.includes('does not exist') ||
          selectError.message.includes('Unknown column') ||
          selectError.code === '42703' // PostgreSQL error code for undefined column
        )) {
          console.log('⚠️ Alguns campos não existem na tabela. Buscando apenas campos básicos...');
          try {
            newReservationResult = await pool.query(`
              SELECT
                lr.id,
                lr.establishment_id,
                lr.client_name,
                lr.client_phone,
                lr.client_email,
                lr.data_nascimento_cliente,
                lr.reservation_date,
                lr.reservation_time,
                lr.number_of_people,
                lr.area_id,
                lr.selected_tables,
                CAST(lr.status AS TEXT) as status,
                CAST(lr.origin AS TEXT) as origin,
                lr.notes,
                lr.admin_notes,
                lr.created_by,
                lr.created_at,
                lr.updated_at,
                COALESCE(lr.check_in_time, NULL) as check_in_time,
                COALESCE(lr.check_out_time, NULL) as check_out_time,
                COALESCE(lr.email_sent, 0) as email_sent,
                COALESCE(lr.whatsapp_sent, 0) as whatsapp_sent,
                COALESCE(lr.checked_in, 0) as checked_in,
                COALESCE(lr.checkin_time, NULL) as checkin_time,
                NULL as event_type,
                NULL as evento_id,
                ra.name as area_name,
                u.name as created_by_name,
                COALESCE(CAST(p.name AS TEXT), CAST(b.name AS TEXT)) as establishment_name
              FROM large_reservations lr
              LEFT JOIN restaurant_areas ra ON lr.area_id = ra.id
              LEFT JOIN users u ON lr.created_by = u.id
              LEFT JOIN places p ON lr.establishment_id = p.id
              LEFT JOIN bars b ON lr.establishment_id = b.id
              WHERE lr.id = $1
            `, [reservationId]);
            console.log('✅ Busca bem-sucedida com campos mínimos');
          } catch (minimalSelectError) {
            console.error('❌ Erro mesmo com campos mínimos:', minimalSelectError.message);
            // Última tentativa: apenas campos essenciais
            newReservationResult = await pool.query(`
              SELECT
                lr.id,
                lr.establishment_id,
                lr.client_name,
                lr.client_phone,
                lr.client_email,
                lr.reservation_date,
                lr.reservation_time,
                lr.number_of_people,
                CAST(lr.status AS TEXT) as status,
                CAST(lr.origin AS TEXT) as origin,
                lr.notes,
                lr.created_at,
                lr.updated_at,
                NULL as area_id,
                NULL as selected_tables,
                NULL as admin_notes,
                NULL as created_by,
                NULL as check_in_time,
                NULL as check_out_time,
                0 as email_sent,
                0 as whatsapp_sent,
                0 as checked_in,
                NULL as checkin_time,
                NULL as event_type,
                NULL as evento_id,
                NULL as area_name,
                NULL as created_by_name,
                NULL as establishment_name
              FROM large_reservations lr
              WHERE lr.id = $1
            `, [reservationId]);
            console.log('✅ Busca bem-sucedida com apenas campos essenciais');
          }
        } else {
          // Se for outro erro, relança
          throw selectError;
        }
      }

      if (!newReservationResult || newReservationResult.rows.length === 0) {
        console.error(`🚨 FALHA CRÍTICA: Reserva com ID ${reservationId} foi inserida mas não pôde ser recuperada.`);
        return res.status(500).json({ success: false, error: 'Falha ao processar a reserva após a criação.' });
      }
      const newReservation = newReservationResult.rows[0];

      let guestListLink = null;
      const reservationDateObj = new Date(reservation_date + 'T00:00:00');
      const dayOfWeek = reservationDateObj.getDay();
      if (dayOfWeek === 5 || dayOfWeek === 6) { // Sexta ou Sábado
        try {
          const detectedEventType = (dayOfWeek === 5) ? 'lista_sexta' : (event_type || null);
          const token = require('crypto').randomBytes(24).toString('hex');
          const expiresAt = `${reservation_date} 23:59:59`;

          console.log('📝 Criando guest_list para reserva:', {
            reservationId,
            detectedEventType,
            expiresAt
          });

          await pool.query(
            `INSERT INTO guest_lists (reservation_id, reservation_type, event_type, shareable_link_token, expires_at, establishment_id, organization_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [reservationId, 'large', detectedEventType, token, expiresAt, establishmentIdNumber, organizationIdForInsert]
          );
          const baseUrl = process.env.PUBLIC_BASE_URL || 'https://agilizaiapp.com.br';
          guestListLink = `${baseUrl}/lista/${token}`;
          console.log('✅ Guest list criada com sucesso:', guestListLink);
        } catch (guestListError) {
          console.error('❌ Erro ao criar guest_list:', guestListError.message);
          console.error('❌ Stack:', guestListError.stack);
          // Não falhar a criação da reserva se a guest_list falhar
          // A guest_list pode ser criada depois
        }
      }
      
      const notificationService = new NotificationService();
      if (send_email && client_email) {
        try { await notificationService.sendLargeReservationConfirmationEmail(newReservation); console.log('✅ Email enviado.'); } 
        catch(e) { console.error('❌ Falha ao enviar email:', e.message); }
      }
      if (send_whatsapp && client_phone) {
        try { await notificationService.sendLargeReservationConfirmationWhatsApp(newReservation); console.log('✅ WhatsApp enviado.'); } 
        catch(e) { console.error('❌ Falha ao enviar WhatsApp:', e.message); }
      }
      try { await notificationService.sendAdminNotification(newReservation); console.log('✅ Notificação para admin enviada.'); } 
      catch (e) { console.error('❌ Falha ao notificar admin:', e.message); }

      const responseBody = {
        success: true,
        message: 'Reserva grande criada com sucesso',
        reservation: newReservation
      };
      if (guestListLink) {
        responseBody.guest_list_link = guestListLink;
      }
      res.status(201).json(responseBody);

    } catch (error) {
      console.error('❌ ========== ERRO CRÍTICO AO CRIAR RESERVA GRANDE ==========');
      console.error('❌ Mensagem:', error.message);
      console.error('❌ Código do erro:', error.code);
      console.error('❌ Stack trace completo:', error.stack);
      console.error('❌ Dados recebidos:', JSON.stringify(req.body, null, 2));
      console.error('❌ Tipo do erro:', error.constructor.name);
      
      // Log adicional para erros do PostgreSQL
      if (error.code) {
        console.error('❌ Código PostgreSQL:', error.code);
        console.error('❌ Detalhes PostgreSQL:', error.detail);
        console.error('❌ Hint PostgreSQL:', error.hint);
        console.error('❌ Posição do erro:', error.position);
      }
      
      console.error('❌ ============================================================');
      
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor ao criar reserva',
        message: error.message,
        code: error.code || 'UNKNOWN_ERROR',
        details: process.env.NODE_ENV === 'development' ? {
          stack: error.stack,
          detail: error.detail,
          hint: error.hint
        } : undefined
      });
    }
  });

  /**
   * @route   PUT /api/large-reservations/:id
   * @desc    Atualiza uma reserva grande existente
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
        selected_tables,
        table_number,
        status,
        origin,
        notes,
        admin_notes,
        check_in_time,
        check_out_time
      } = req.body;

      // Verificar se a reserva existe
      const existingResult = await pool.query(
        'SELECT id, establishment_id FROM large_reservations WHERE id = $1',
        [id]
      );

      if (existingResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Reserva grande não encontrada'
        });
      }

      if (!(await require('../tenancy/reservationScope').denyIfCannotReadReservation(pool, req, res, existingResult.rows[0].establishment_id, 'operational', 'Reserva grande não encontrada'))) {
        return;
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
        params.push(data_nascimento_cliente || null);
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
      let tablesToSave = selected_tables;
      if (tablesToSave === undefined && table_number !== undefined) {
        tablesToSave = tablesPayloadFromTableNumber(table_number);
      }
      if (tablesToSave !== undefined) {
        const selectedTablesJson = tablesToSave == null
          ? null
          : Array.isArray(tablesToSave)
            ? JSON.stringify(tablesToSave)
            : tablesToSave;
        updateFields.push(`selected_tables = $${paramIndex++}`);
        params.push(selectedTablesJson);
      }
      if (status !== undefined) {
        updateFields.push(`status = $${paramIndex++}`);
        params.push(normalizeLargeReservationStatus(status, 'NOVA'));
      }
      if (origin !== undefined) {
        updateFields.push(`origin = $${paramIndex++}`);
        params.push(normalizeLargeReservationOrigin(origin, 'CLIENTE'));
      }
      if (notes !== undefined) {
        updateFields.push(`notes = $${paramIndex++}`);
        params.push(notes);
      }
      if (admin_notes !== undefined) {
        updateFields.push(`admin_notes = $${paramIndex++}`);
        params.push(admin_notes);
      }
      if (check_in_time !== undefined) {
        updateFields.push(`check_in_time = $${paramIndex++}`);
        params.push(check_in_time);
      }
      if (check_out_time !== undefined) {
        updateFields.push(`check_out_time = $${paramIndex++}`);
        params.push(check_out_time);
      }

      // Sempre atualizar o timestamp
      updateFields.push('updated_at = CURRENT_TIMESTAMP');
      params.push(id);

      const query = `
        UPDATE large_reservations SET
          ${updateFields.join(', ')}
        WHERE id = $${paramIndex}
      `;

      await pool.query(query, params);

      // Buscar a reserva atualizada
      const updatedResult = await pool.query(`
        SELECT
          lr.*,
          ra.name as area_name,
          u.name as created_by_name,
          COALESCE(CAST(p.name AS TEXT), CAST(b.name AS TEXT)) as establishment_name
        FROM large_reservations lr
        LEFT JOIN restaurant_areas ra ON lr.area_id = ra.id
        LEFT JOIN users u ON lr.created_by = u.id
        LEFT JOIN places p ON lr.establishment_id = p.id
        LEFT JOIN bars b ON lr.establishment_id = b.id
        WHERE lr.id = $1
      `, [id]);

      res.json({
        success: true,
        message: 'Reserva grande atualizada com sucesso',
        reservation: updatedResult.rows[0]
      });

    } catch (error) {
      console.error('❌ Erro ao atualizar reserva grande:', error);
      const invalidEnum = error.code === '22P02' || /invalid input value for enum/i.test(error.message || '');
      res.status(invalidEnum ? 400 : 500).json({
        success: false,
        error: invalidEnum
          ? 'Status ou origem inválidos para reserva grande.'
          : (error.message || 'Erro interno do servidor')
      });
    }
  });

  /**
   * @route   DELETE /api/large-reservations/:id
   * @desc    Deleta uma reserva grande
   * @access  Private
   */
  router.delete('/:id', requireStaffUser, async (req, res) => {
    try {
      const { id } = req.params;

      // Verificar se a reserva existe
      const existingResult = await pool.query(
        'SELECT id, establishment_id FROM large_reservations WHERE id = $1',
        [id]
      );

      if (existingResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Reserva grande não encontrada'
        });
      }

      if (!(await require('../tenancy/reservationScope').denyIfCannotReadReservation(pool, req, res, existingResult.rows[0].establishment_id, 'operational', 'Reserva grande não encontrada'))) {
        return;
      }

      await pool.query('DELETE FROM large_reservations WHERE id = $1', [id]);

      res.json({
        success: true,
        message: 'Reserva grande deletada com sucesso'
      });

    } catch (error) {
      console.error('❌ Erro ao deletar reserva grande:', error);
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor'
      });
    }
  });

  /**
   * @route   GET /api/large-reservations/capacity/check
   * @desc    Verifica capacidade disponível para uma reserva grande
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

      // Calcular capacidade total do estabelecimento
      const areasResult = await pool.query(
        'SELECT SUM(capacity_dinner) as total_capacity FROM restaurant_areas'
      );
      const totalCapacity = parseInt(areasResult.rows[0]?.total_capacity) || 0;

      // Contar pessoas das reservas ativas para a data (reservas normais + grandes)
      const activeReservationsResult = await pool.query(`
        SELECT SUM(number_of_people) as total_people
        FROM (
          SELECT number_of_people FROM restaurant_reservations
          WHERE reservation_date = $1 AND establishment_id = $2 AND status IN ('confirmed', 'checked-in')
          UNION ALL
          SELECT number_of_people FROM large_reservations
          WHERE reservation_date = $3 AND establishment_id = $4 AND status::TEXT IN ('CONFIRMADA', 'CHECKED_IN')
        ) as all_reservations
      `, [date, establishment_id, date, establishment_id]);

      const currentPeople = parseInt(activeReservationsResult.rows[0]?.total_people) || 0;
      const newPeople = parseInt(new_reservation_people) || 0;
      const totalWithNew = currentPeople + newPeople;

      // Trava só para o mesmo dia + hora: só considera waitlist quando `time` é informado
      let hasWaitlist = false;
      if (time && String(time).trim()) {
        const timeTrim = String(time).trim();
        const timeHhMm = timeTrim.length >= 5 ? timeTrim.substring(0, 5) : timeTrim;
        const timeHhMmSs = timeHhMm.length === 5 ? timeHhMm + ':00' : timeHhMm;
        const waitlistCountResult = await pool.query(
          `SELECT COUNT(*) as count FROM waitlist
           WHERE status = 'AGUARDANDO' AND establishment_id = $1 AND preferred_date = $2
             AND preferred_time IS NOT NULL
             AND (TRIM(preferred_time::text) = $3 OR TRIM(preferred_time::text) = $4 OR LEFT(TRIM(preferred_time::text), 5) = $5)`,
          [establishment_id, date, timeHhMm, timeHhMmSs, timeHhMm]
        );
        hasWaitlist = parseInt(waitlistCountResult.rows[0]?.count) > 0;
      }

      const canMakeReservation = !hasWaitlist && totalWithNew <= totalCapacity;

      res.json({
        success: true,
        capacity: {
          totalCapacity,
          currentPeople,
          newPeople,
          totalWithNew,
          availableCapacity: totalCapacity - currentPeople,
          hasWaitlist,
          canMakeReservation,
          occupancyPercentage: totalCapacity > 0 ? Math.round((currentPeople / totalCapacity) * 100) : 0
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
   * @route   GET /api/large-reservations/stats/dashboard
   * @desc    Busca estatísticas das reservas grandes para o dashboard
   * @access  Private
   */
  router.get('/stats/dashboard', requireStaffUser, async (req, res) => {
    try {
      const today = new Date().toISOString().split('T')[0];

      const scTotal = establishmentScopeClause(req, 'establishment_id', 1);
      const scToday = establishmentScopeClause(req, 'establishment_id', 2);

      const totalReservationsResult = await pool.query(
        `SELECT COUNT(*) as count FROM large_reservations WHERE 1=1${scTotal.sql}`,
        [...scTotal.params]
      );

      const todayReservationsResult = await pool.query(
        `SELECT COUNT(*) as count FROM large_reservations WHERE reservation_date = $1${scToday.sql}`,
        [today, ...scToday.params]
      );

      let rate = 0;
      try {
        const occupancyRateResult = await pool.query(
          `SELECT
            (COUNT(CASE WHEN status::TEXT IN ('CONFIRMADA', 'CHECKED_IN') THEN 1 END) * 100.0 / NULLIF(COUNT(*), 0)) as rate
           FROM large_reservations
           WHERE reservation_date = $1${scToday.sql}`,
          [today, ...scToday.params]
        );
        rate = Math.round(parseFloat(occupancyRateResult.rows[0]?.rate) || 0);
      } catch (rateError) {
        console.error('❌ Erro ao calcular taxa de ocupação:', rateError);
        rate = 0;
      }

      res.json({
        success: true,
        stats: {
          totalReservations: parseInt(totalReservationsResult.rows[0]?.count) || 0,
          todayReservations: parseInt(todayReservationsResult.rows[0]?.count) || 0,
          occupancyRate: rate
        }
      });

    } catch (error) {
      console.error('❌ Erro ao buscar estatísticas:', error);
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor',
        message: error.message
      });
    }
  });

  /**
   * @route   POST /api/large-reservations/:id/add-guest-list
   * @desc    Adiciona uma lista de convidados a uma reserva grande
   * @access  Private
   */
  router.post('/:id/add-guest-list', async (req, res) => {
    try {
      const { id } = req.params;
      const { event_type } = req.body;

      // Verificar se a reserva existe
      const reservationResult = await pool.query(
        'SELECT * FROM large_reservations WHERE id = $1',
        [id]
      );

      if (!reservationResult.rows || reservationResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Reserva não encontrada'
        });
      }

      const reservation = reservationResult.rows[0];
      const reservationData = reservation;

      // Verificar se já existe uma guest list para esta reserva
      const existingGuestListResult = await pool.query(
        `SELECT id FROM guest_lists WHERE reservation_id = $1 AND reservation_type = 'large'`,
        [id]
      );

      if (existingGuestListResult.rows.length > 0) {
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
      
      // Validar se a data é válida
      if (isNaN(reservationDateObj.getTime())) {
        return res.status(400).json({
          success: false,
          error: 'Data da reserva inválida'
        });
      }
      
      reservationDateObj.setDate(reservationDateObj.getDate() + 1); // +1 dia
      reservationDateObj.setHours(23, 59, 59, 0); // Final do dia
      const expiresAt = reservationDateObj.toISOString().slice(0, 19).replace('T', ' ');

      const guestListOrgId =
        (reservationData.organization_id ?? null) ??
        (await resolveOrganizationIdForEstablishment(pool, reservationData.establishment_id)) ??
        (req.tenant?.primaryOrganizationId ?? null);

      const glResult = await pool.query(
        `INSERT INTO guest_lists (reservation_id, reservation_type, event_type, shareable_link_token, expires_at, establishment_id, organization_id)
         VALUES ($1, 'large', $2, $3, $4, $5, $6) RETURNING id`,
        [id, validEventType, token, expiresAt, reservationData.establishment_id ?? null, guestListOrgId]
      );
      const guestListId = glResult.rows[0].id;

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
            [guestListId, reservationData.client_name || 'Dono da reserva', ownerQrToken, guestListOrgId]
          );
        }
      } catch (err) {
        console.warn('⚠️ Convidado owner não criado (colunas qr_code_token/is_owner podem não existir):', err.message);
      }

      const baseUrl = process.env.PUBLIC_BASE_URL || 'https://agilizaiapp.com.br';
      const guestListLink = `${baseUrl}/lista/${token}`;

      console.log('✅ Lista de convidados adicionada à reserva grande:', id);

      res.status(201).json({
        success: true,
        message: 'Lista de convidados criada com sucesso',
        guest_list_link: guestListLink,
        shareable_link_token: token
      });

    } catch (error) {
      console.error('❌ Erro ao adicionar lista de convidados à reserva grande:', error);
      console.error('❌ Stack trace:', error.stack);
      console.error('❌ Detalhes:', {
        reservationId: req.params.id,
        eventType: req.body.event_type,
        errorMessage: error.message,
        errorCode: error.code
      });
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor',
        details: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  });

  /**
   * @route   POST /api/large-reservations/:id/checkin
   * @desc    Faz check-in da reserva grande
   * @access  Private (Admin)
   */
  router.post('/:id/checkin', requireStaffUser, async (req, res) => {
    try {
      const { id } = req.params;

      // Verificar se a reserva existe
      const reservationResult = await pool.query(
        'SELECT * FROM large_reservations WHERE id = $1',
        [id]
      );

      if (reservationResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Reserva grande não encontrada'
        });
      }

      const reservation = reservationResult.rows[0];

      if (!(await require('../tenancy/reservationScope').denyIfCannotReadReservation(pool, req, res, reservation.establishment_id, 'operational', 'Reserva grande não encontrada'))) {
        return;
      }

      // Verificar se já fez check-in
      if (reservation.checked_in) {
        return res.status(400).json({
          success: false,
          error: 'Check-in já foi realizado para esta reserva',
          checkin_time: reservation.checkin_time
        });
      }

      // Atualizar check-in da reserva e status
      await pool.query(
        'UPDATE large_reservations SET checked_in = TRUE, checkin_time = CURRENT_TIMESTAMP, status = $1 WHERE id = $2',
        ['CHECKED_IN', id]
      );

      console.log(`✅ Check-in da reserva grande confirmado: ${reservation.client_name} (ID: ${id})`);

      res.json({
        success: true,
        message: 'Check-in da reserva grande confirmado com sucesso',
        reservation: {
          id: reservation[0].id,
          client_name: reservation[0].client_name,
          checked_in: true,
          checkin_time: new Date().toISOString()
        }
      });

    } catch (error) {
      console.error('❌ Erro ao fazer check-in da reserva grande:', error);
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor'
      });
    }
  });

  /**
   * @route   GET /api/large-reservations/:id/guest-list
   * @desc    Busca a lista de convidados de uma reserva grande
   * @access  Private
   */
  router.get('/:id/guest-list', requireStaffUser, async (req, res) => {
    try {
      const { id } = req.params;

      const reservationScope = await pool.query(
        'SELECT establishment_id FROM large_reservations WHERE id = $1',
        [id],
      );
      if (!reservationScope.rows[0]) {
        return res.status(404).json({ success: false, error: 'Reserva grande não encontrada' });
      }
      if (!(await require('../tenancy/reservationScope').canReadReservationEstablishment(pool, req, reservationScope.rows[0].establishment_id, 'operational'))) {
        return res.status(404).json({ success: false, error: 'Reserva grande não encontrada' });
      }

      const guestListResult = await pool.query(
        `SELECT gl.*, COUNT(g.id) as total_guests
         FROM guest_lists gl
         LEFT JOIN guests g ON g.guest_list_id = gl.id
         WHERE gl.reservation_id = $1 AND gl.reservation_type = 'large'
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

      const guestsResult = await pool.query(
        'SELECT id, name, whatsapp, created_at FROM guests WHERE guest_list_id = $1 ORDER BY created_at DESC',
        [guestListData.id]
      );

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
        guests: guestsResult.rows
      });
    } catch (error) {
      console.error('❌ Erro ao buscar lista de convidados da reserva grande:', error);
      res.status(500).json({
        success: false,
        error: 'Erro interno do servidor'
      });
    }
  });

  return router;
};
