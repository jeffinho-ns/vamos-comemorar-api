// controllers/EventosController.js

const { establishmentScopeClause, canReadEstablishment } = require('../tenancy/queryScope');
const establishmentRules = require('../services/establishmentRules');
const { resolveOrganizationIdForEstablishment } = require('../tenancy/resolveOrganizationId');
const { getOperationalIdForProfile } = require('../tenancy/operationalProfileIds');

/**
 * Controller para gerenciamento de Eventos e Listas
 * VERSÃO 2: Integrado com tabela 'eventos' existente
 * Suporta eventos únicos e semanais
 */

class EventosController {
  constructor(pool, checkAndAwardPromoterGifts = null) {
    this.pool = pool;
    this.checkAndAwardPromoterGifts = checkAndAwardPromoterGifts;
  }

  /**
   * Mesma ideia de routes/events.js: filename legado → tenta URL na tabela cardapio_images.
   */
  async getCloudinaryUrlForImageFilename(filename) {
    if (!filename || typeof filename !== 'string') return null;
    const trimmed = filename.trim();
    if (!trimmed || trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      return null;
    }
    const leaf = trimmed.includes('/') ? trimmed.replace(/^.*\//, '') : trimmed;
    try {
      const result = await this.pool.query(
        `SELECT url FROM cardapio_images 
         WHERE (filename = $1 OR filename = $2) AND url IS NOT NULL 
         LIMIT 1`,
        [trimmed, leaf],
      );
      return result.rows[0]?.url || null;
    } catch {
      return null;
    }
  }

  /**
   * URL pública para exibir imagem do evento (Firebase completo, Cloudinary ou FTP legado).
   */
  async resolveEventImagePublicUrl(raw, urlCache) {
    if (raw == null) return null;
    const trimmed = String(raw).trim();
    if (!trimmed || trimmed === 'null' || trimmed === 'undefined') return null;
    if (urlCache && urlCache.has(trimmed)) return urlCache.get(trimmed);

    const BASE_IMAGE_URL = 'https://grupoideiaum.com.br/cardapio-agilizaiapp/';

    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      if (urlCache) urlCache.set(trimmed, trimmed);
      return trimmed;
    }

    let imagemUrl = `${BASE_IMAGE_URL}${trimmed}`;
    const cloudinaryUrl = await this.getCloudinaryUrlForImageFilename(trimmed);
    if (cloudinaryUrl) {
      imagemUrl = cloudinaryUrl;
    }

    if (urlCache) urlCache.set(trimmed, imagemUrl);
    return imagemUrl;
  }

  /**
   * GET /api/v1/eventos/todos
   * Lista TODOS os eventos (sistema antigo) para habilitar uso com listas
   */
  async getTodosEventos(req, res) {
    try {
      const { establishment_id } = req.query;
      
      let query = `
        SELECT 
          id as evento_id,
          nome_do_evento as nome,
          data_do_evento as data_evento,
          hora_do_evento as horario_funcionamento,
          tipo_evento,
          dia_da_semana,
          usado_para_listas,
          casa_do_evento,
          id_place as establishment_id
        FROM eventos
        WHERE 1=1
      `;
      
      const params = [];
      
      let paramIndex = 1;
      if (establishment_id) {
        query += ` AND id_place = $${paramIndex++}`;
        params.push(establishment_id);
      }
      
      query += ` ORDER BY 
        CASE WHEN tipo_evento = 'unico' THEN data_do_evento END DESC,
        CASE WHEN tipo_evento = 'semanal' THEN dia_da_semana END ASC
      `;
      
      const eventosResult = await this.pool.query(query, params);
      
      res.json({
        success: true,
        eventos: eventosResult.rows
      });
    } catch (error) {
      console.error('❌ Erro ao listar todos os eventos:', error);
      res.status(500).json({
        success: false,
        error: 'Erro ao listar eventos',
        details: error.message
      });
    }
  }

  /**
   * PUT /api/v1/eventos/:eventoId/habilitar-listas
   * Habilita um evento existente para usar sistema de listas
   */
  async habilitarParaListas(req, res) {
    try {
      const { eventoId } = req.params;
      const { habilitar } = req.body;
      
      await this.pool.query(`
        UPDATE eventos
        SET usado_para_listas = $1
        WHERE id = $2
      `, [habilitar ? true : false, eventoId]);
      
      const eventoResult = await this.pool.query(`
        SELECT * FROM eventos WHERE id = $1
      `, [eventoId]);
      
      res.json({
        success: true,
        message: `Evento ${habilitar ? 'habilitado' : 'desabilitado'} para sistema de listas`,
        evento: eventoResult.rows[0]
      });
    } catch (error) {
      console.error('❌ Erro ao habilitar evento:', error);
      res.status(500).json({
        success: false,
        error: 'Erro ao habilitar evento',
        details: error.message
      });
    }
  }

  /**
   * GET /api/v1/eventos/dashboard
   * Retorna dados consolidados para o dashboard de eventos
   * Suporta eventos únicos e semanais
   */
  async getDashboard(req, res) {
    try {
      const { establishment_id } = req.query;

      if (establishment_id && !canReadEstablishment(req, establishment_id, 'place')) {
        return res.status(404).json({ success: false, error: 'Estabelecimento não encontrado' });
      }

      const buildPlaceFilter = (paramIndex) => {
        if (establishment_id) {
          return {
            sql: `AND e.id_place = $${paramIndex}`,
            params: [establishment_id],
            nextIndex: paramIndex + 1,
          };
        }
        const scope = establishmentScopeClause(req, 'e.id_place', paramIndex);
        return {
          sql: scope.sql,
          params: scope.params,
          nextIndex: scope.nextIndex,
        };
      };
      
      console.log('📊 Dashboard request - establishment_id:', establishment_id);
      console.log('📊 Buscando TODOS os eventos (únicos e semanais) para o estabelecimento:', establishment_id || 'TODOS');
      
      // Query para buscar o próximo evento único
      let proximoEventoParamIndex = 1;
      const proximoPlaceFilter = buildPlaceFilter(proximoEventoParamIndex);
      proximoEventoParamIndex = proximoPlaceFilter.nextIndex;
      const proximoEventoParams = [...proximoPlaceFilter.params];
      const proximoEventoQuery = `
        SELECT 
          e.id as evento_id,
          e.nome_do_evento as nome,
          TO_CHAR(e.data_do_evento, 'YYYY-MM-DD') as data_evento,
          e.hora_do_evento as horario_funcionamento,
          e.descricao,
          e.tipo_evento,
          e.dia_da_semana,
          e.usado_para_listas,
          COALESCE(CAST(p.name AS TEXT), CAST(b.name AS TEXT)) as establishment_name,
          e.id_place
        FROM eventos e
        LEFT JOIN places p ON e.id_place = p.id
        LEFT JOIN bars b ON e.id_place = b.id
        WHERE e.tipo_evento = 'unico' 
        AND (e.data_do_evento >= CURRENT_DATE OR e.data_do_evento IS NULL)
        ${proximoPlaceFilter.sql}
        ORDER BY e.data_do_evento ASC NULLS LAST
        LIMIT 1
      `;
      const proximoEventoUnicoResult = await this.pool.query(proximoEventoQuery, proximoEventoParams);
      const proximoEventoUnico = proximoEventoUnicoResult.rows;

      // Query para TODOS os eventos únicos futuros (para listar todos)
      // IMPORTANTE: Sem LIMIT para retornar TODOS os eventos únicos futuros
      const todosEventosParams = [];
      let todosEventosParamIndex = 1;
      const todosPlaceFilter = buildPlaceFilter(todosEventosParamIndex);
      todosEventosParamIndex = todosPlaceFilter.nextIndex;
      todosEventosParams.push(...todosPlaceFilter.params);
      const todosEventosQuery = `
        SELECT 
          e.id as evento_id,
          e.nome_do_evento as nome,
          TO_CHAR(e.data_do_evento, 'YYYY-MM-DD') as data_evento,
          e.hora_do_evento as horario_funcionamento,
          e.descricao,
          e.tipo_evento,
          e.usado_para_listas,
          COALESCE(CAST(p.name AS TEXT), CAST(b.name AS TEXT)) as establishment_name,
          e.id_place
        FROM eventos e
        LEFT JOIN places p ON e.id_place = p.id
        LEFT JOIN bars b ON e.id_place = b.id
        WHERE e.tipo_evento = 'unico' 
        AND (e.data_do_evento >= CURRENT_DATE OR e.data_do_evento IS NULL)
        ${todosPlaceFilter.sql}
        ORDER BY e.data_do_evento ASC NULLS LAST
        -- SEM LIMIT - retorna TODOS os eventos únicos futuros
      `;
      
      console.log('🔍 [getDashboard] Query para todos eventos únicos:', todosEventosQuery);
      console.log('🔍 [getDashboard] Parâmetros:', todosEventosParams);
      
      const todosEventosUnicosResult = await this.pool.query(todosEventosQuery, todosEventosParams);
      const todosEventosUnicos = todosEventosUnicosResult.rows;
      
      console.log(`✅ [getDashboard] Total de eventos únicos encontrados: ${todosEventosUnicos.length}`);

      // Query para eventos semanais ativos (TODOS os eventos semanais)
      const eventosSemanaisParams = [];
      let eventosSemanaisParamIndex = 1;
      const semanaisPlaceFilter = buildPlaceFilter(eventosSemanaisParamIndex);
      eventosSemanaisParamIndex = semanaisPlaceFilter.nextIndex;
      eventosSemanaisParams.push(...semanaisPlaceFilter.params);
      const eventosSemanaisQuery = `
        SELECT 
          e.id as evento_id,
          e.nome_do_evento as nome,
          e.hora_do_evento as horario_funcionamento,
          e.dia_da_semana,
          e.tipo_evento,
          COALESCE(CAST(p.name AS TEXT), CAST(b.name AS TEXT)) as establishment_name,
          e.id_place
        FROM eventos e
        LEFT JOIN places p ON e.id_place = p.id
        LEFT JOIN bars b ON e.id_place = b.id
        WHERE e.tipo_evento = 'semanal'
        ${semanaisPlaceFilter.sql}
        ORDER BY e.dia_da_semana ASC
      `;
      const eventosSemanaisResult = await this.pool.query(eventosSemanaisQuery, eventosSemanaisParams);
      const eventosSemanais = eventosSemanaisResult.rows;

      // Query para total de convidados (eventos únicos futuros + semanais)
      const totalConvidadosParams = [];
      let totalConvidadosParamIndex = 1;
      const convidadosPlaceFilter = buildPlaceFilter(totalConvidadosParamIndex);
      totalConvidadosParamIndex = convidadosPlaceFilter.nextIndex;
      totalConvidadosParams.push(...convidadosPlaceFilter.params);
      const totalConvidadosQuery = `
        SELECT COUNT(DISTINCT lc.lista_convidado_id) as total
        FROM listas_convidados lc
        INNER JOIN listas l ON lc.lista_id = l.lista_id
        INNER JOIN eventos e ON l.evento_id = e.id
        WHERE (
          (e.tipo_evento = 'unico' AND e.data_do_evento >= CURRENT_DATE)
          OR e.tipo_evento = 'semanal'
        )
        ${convidadosPlaceFilter.sql}
      `;
      const totalConvidadosResult = await this.pool.query(totalConvidadosQuery, totalConvidadosParams);
      const totalConvidados = totalConvidadosResult.rows;

      // Query para total de check-ins
      const totalCheckinsParams = [];
      let totalCheckinsParamIndex = 1;
      const checkinsPlaceFilter = buildPlaceFilter(totalCheckinsParamIndex);
      totalCheckinsParamIndex = checkinsPlaceFilter.nextIndex;
      totalCheckinsParams.push(...checkinsPlaceFilter.params);
      const totalCheckinsQuery = `
        SELECT COUNT(DISTINCT lc.lista_convidado_id) as total
        FROM listas_convidados lc
        INNER JOIN listas l ON lc.lista_id = l.lista_id
        INNER JOIN eventos e ON l.evento_id = e.id
        WHERE lc.status_checkin = 'Check-in'
        AND (
          (e.tipo_evento = 'unico' AND e.data_do_evento >= CURRENT_DATE)
          OR e.tipo_evento = 'semanal'
        )
        ${checkinsPlaceFilter.sql}
      `;
      const totalCheckinsResult = await this.pool.query(totalCheckinsQuery, totalCheckinsParams);
      const totalCheckins = totalCheckinsResult.rows;

      // Query para total de promoters ativos
      const totalPromotersResult = await this.pool.query(`
        SELECT COUNT(DISTINCT promoter_id) as total
        FROM promoters
        WHERE status::TEXT = 'Ativo'
      `);
      const totalPromoters = totalPromotersResult.rows;

      // Query para estatísticas por tipo de lista
      const estatisticasParams = [];
      let estatisticasParamIndex = 1;
      const statsPlaceFilter = buildPlaceFilter(estatisticasParamIndex);
      estatisticasParamIndex = statsPlaceFilter.nextIndex;
      estatisticasParams.push(...statsPlaceFilter.params);
      const estatisticasQuery = `
        SELECT 
          l.tipo,
          COUNT(DISTINCT lc.lista_convidado_id) as total_convidados,
          SUM(CASE WHEN lc.status_checkin = 'Check-in' THEN 1 ELSE 0 END) as total_checkins
        FROM listas l
        INNER JOIN eventos e ON l.evento_id = e.id
        LEFT JOIN listas_convidados lc ON l.lista_id = lc.lista_id
        WHERE (
          (e.tipo_evento = 'unico' AND e.data_do_evento >= CURRENT_DATE)
          OR e.tipo_evento = 'semanal'
        )
        ${statsPlaceFilter.sql}
        GROUP BY l.tipo
      `;
      const estatisticasPorTipoResult = await this.pool.query(estatisticasQuery, estatisticasParams);
      const estatisticasPorTipo = estatisticasPorTipoResult.rows;

      console.log('✅ Dashboard data encontrada:');
      console.log('   - Próximo evento único:', proximoEventoUnico.length > 0 ? proximoEventoUnico[0].nome : 'Nenhum');
      console.log('   - Total de eventos únicos futuros:', todosEventosUnicos.length);
      if (todosEventosUnicos.length > 0) {
        console.log('   - Eventos únicos:', todosEventosUnicos.map(e => `${e.nome} (${e.data_evento})`).join(', '));
      }
      console.log('   - Eventos semanais:', eventosSemanais.length);
      if (eventosSemanais.length > 0) {
        console.log('   - Nomes dos eventos semanais:', eventosSemanais.map(e => e.nome).join(', '));
      }
      console.log('   - Total de convidados:', totalConvidados[0]?.total || 0);

      res.json({
        success: true,
        dashboard: {
          proximoEvento: proximoEventoUnico.length > 0 ? proximoEventoUnico[0] : null,
          todosEventosUnicos: todosEventosUnicos,
          eventosSemanais: eventosSemanais,
          totalConvidados: totalConvidados[0]?.total || 0,
          totalCheckins: totalCheckins[0]?.total || 0,
          totalPromotersAtivos: totalPromoters[0]?.total || 0,
          estatisticasPorTipo: estatisticasPorTipo
        }
      });
    } catch (error) {
      console.error('❌ Erro ao buscar dashboard:', error);
      console.error('Stack trace:', error.stack);
      res.status(500).json({
        success: false,
        error: 'Erro ao buscar dados do dashboard',
        details: error.message
      });
    }
  }

  /**
   * GET /api/v1/eventos
   * Lista todos os eventos (únicos e semanais) com filtros opcionais
   */
  async getEventos(req, res) {
    try {
      const { establishment_id, status, tipo_evento, data_inicio, data_fim, data_evento, limit } = req.query;

      if (establishment_id && !canReadEstablishment(req, establishment_id, 'place')) {
        return res.status(404).json({ success: false, error: 'Estabelecimento não encontrado' });
      }
      
      // Fallback: quando houver establishment_id mas eventos antigos tiverem id_place NULL,
      // usar o nome do estabelecimento para casar com casa_do_evento (ex.: "Highline")
      let establishmentFallbackName = null;
      if (establishment_id) {
        try {
          const placeRes = await this.pool.query(
            'SELECT name FROM places WHERE id = $1',
            [establishment_id]
          );
          if (placeRes.rows.length > 0 && placeRes.rows[0].name) {
            establishmentFallbackName = `%${placeRes.rows[0].name}%`;
          } else {
            const barRes = await this.pool.query(
              'SELECT name FROM bars WHERE id = $1',
              [establishment_id]
            );
            if (barRes.rows.length > 0 && barRes.rows[0].name) {
              establishmentFallbackName = `%${barRes.rows[0].name}%`;
            }
          }
        } catch (fallbackErr) {
          console.warn('⚠️ Não foi possível obter nome do estabelecimento para fallback:', fallbackErr.message);
        }
      }
      
      let query = `
        SELECT 
          e.id as evento_id,
          e.nome_do_evento as nome,
          TO_CHAR(e.data_do_evento, 'YYYY-MM-DD') as data_evento,
          e.hora_do_evento as horario_funcionamento,
          e.hora_do_evento as horario,
          e.descricao,
          e.tipo_evento,
          e.dia_da_semana,
          e.usado_para_listas,
          e.casa_do_evento,
          e.id_place as establishment_id,
          e.imagem_do_evento,
          p.nome as promoter_criador_nome,
          COALESCE(CAST(pl.name AS TEXT), CAST(b.name AS TEXT)) as establishment_name,
          COUNT(DISTINCT l.lista_id) as total_listas,
          COUNT(DISTINCT lc.lista_convidado_id) as total_convidados,
          SUM(CASE WHEN lc.status_checkin = 'Check-in' THEN 1 ELSE 0 END) as total_checkins
        FROM eventos e
        LEFT JOIN promoters p ON e.promoter_criador_id = p.promoter_id
        LEFT JOIN places pl ON e.id_place = pl.id
        LEFT JOIN bars b ON e.id_place = b.id
        LEFT JOIN listas l ON e.id = l.evento_id
        LEFT JOIN listas_convidados lc ON l.lista_id = lc.lista_id
        WHERE 1=1
      `;
      
      const params = [];
      let paramIndex = 1;

      // Isolamento multi-org: sem establishment_id na query, só casas do escopo do usuário.
      const tenantScope = establishmentScopeClause(req, 'e.id_place', paramIndex);
      query += tenantScope.sql;
      params.push(...tenantScope.params);
      paramIndex = tenantScope.nextIndex;
      
      if (establishment_id) {
        // Filtra por id_place; se houver fallbackName, também inclui eventos com id_place NULL e casa_do_evento compatível
        if (establishmentFallbackName) {
          query += ` AND (e.id_place = $${paramIndex++} OR (e.id_place IS NULL AND e.casa_do_evento ILIKE $${paramIndex++}))`;
          params.push(establishment_id, establishmentFallbackName);
        } else {
          query += ` AND e.id_place = $${paramIndex++}`;
          params.push(establishment_id);
        }
      }
      
      if (tipo_evento) {
        query += ` AND e.tipo_evento = $${paramIndex++}`;
        params.push(tipo_evento);
      }
      
      // Novo: filtro por data específica (útil para vincular reservas)
      // Só aplica filtro de data se não for evento semanal (verifica o tipo do evento na linha, não o parâmetro)
      if (data_evento) {
        query += ` AND (e.tipo_evento = 'semanal' OR e.data_do_evento = $${paramIndex++})`;
        params.push(data_evento);
      }
      
      if (data_inicio) {
        query += ` AND (e.tipo_evento = 'semanal' OR e.data_do_evento >= $${paramIndex++})`;
        params.push(data_inicio);
      }
      
      if (data_fim) {
        query += ` AND (e.tipo_evento = 'semanal' OR e.data_do_evento <= $${paramIndex++})`;
        params.push(data_fim);
      }
      
      query += ` GROUP BY e.id, e.nome_do_evento, e.data_do_evento, e.hora_do_evento, e.descricao, e.tipo_evento, e.dia_da_semana, e.usado_para_listas, e.casa_do_evento, e.id_place, e.imagem_do_evento, e.criado_em, p.nome, pl.name, b.name`;
      
      // Ordenação melhorada: eventos únicos por data (NULLs por último), semanais por dia da semana (inteiro)
      query += ` ORDER BY 
        CASE WHEN e.tipo_evento = 'unico' THEN 0 ELSE 1 END,
        CASE WHEN e.tipo_evento = 'unico' AND e.data_do_evento IS NULL THEN 1 ELSE 0 END,
        e.data_do_evento DESC NULLS LAST,
        (CASE WHEN e.tipo_evento = 'semanal' THEN e.dia_da_semana END) ASC NULLS LAST,
        e.hora_do_evento DESC NULLS LAST,
        e.criado_em DESC NULLS LAST
      `;
      
      if (limit) {
        query += ` LIMIT $${paramIndex++}`;
        params.push(parseInt(limit));
      }
      
      const eventosResult = await this.pool.query(query, params);
      const urlCache = new Map();
      const eventos = await Promise.all(
        eventosResult.rows.map(async (row) => {
          const imagem_url = await this.resolveEventImagePublicUrl(
            row.imagem_do_evento,
            urlCache,
          );
          const { imagem_do_evento, ...rest } = row;
          return { ...rest, imagem_url };
        }),
      );

      res.json({
        success: true,
        eventos
      });
    } catch (error) {
      console.error('❌ Erro ao listar eventos:', error);
      res.status(500).json({
        success: false,
        error: 'Erro ao listar eventos'
      });
    }
  }

  /**
   * GET /api/v1/eventos/:eventoId
   * Busca um evento específico com detalhes
   */
  async getEvento(req, res) {
    try {
      const { eventoId } = req.params;
      
      const eventosResult = await this.pool.query(`
        SELECT 
          e.id as evento_id,
          e.nome_do_evento as nome,
          TO_CHAR(e.data_do_evento, 'YYYY-MM-DD') as data_evento,
          e.hora_do_evento as horario_funcionamento,
          e.descricao,
          e.tipo_evento,
          e.dia_da_semana,
          e.usado_para_listas,
          e.casa_do_evento,
          e.local_do_evento,
          e.categoria,
          e.id_place as establishment_id,
          p.nome as promoter_criador_nome,
          p.email as promoter_criador_email,
          COALESCE(CAST(pl.name AS TEXT), CAST(b.name AS TEXT)) as establishment_name
        FROM eventos e
        LEFT JOIN promoters p ON e.promoter_criador_id = p.promoter_id
        LEFT JOIN places pl ON e.id_place = pl.id
        LEFT JOIN bars b ON e.id_place = b.id
        WHERE e.id = $1
      `, [eventoId]);
      
      if (eventosResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Evento não encontrado'
        });
      }
      
      res.json({
        success: true,
        evento: eventosResult.rows[0]
      });
    } catch (error) {
      console.error('❌ Erro ao buscar evento:', error);
      res.status(500).json({
        success: false,
        error: 'Erro ao buscar evento'
      });
    }
  }

  /**
   * POST /api/v1/eventos
   * Cria um novo evento (único ou semanal)
   */
  async createEvento(req, res) {
    try {
      const {
        nome,
        data_evento,
        hora_evento,
        tipo_evento,
        dia_da_semana,
        descricao,
        casa_evento,
        local_evento,
        promoter_criador_id,
        establishment_id,
        categoria
      } = req.body;
      
      // Validações
      if (!nome || !hora_evento || !tipo_evento) {
        return res.status(400).json({
          success: false,
          error: 'Nome, hora e tipo de evento são obrigatórios'
        });
      }

      // Validação específica por tipo
      if (tipo_evento === 'unico' && !data_evento) {
        return res.status(400).json({
          success: false,
          error: 'Data é obrigatória para eventos únicos'
        });
      }

      if (tipo_evento === 'semanal' && !dia_da_semana) {
        return res.status(400).json({
          success: false,
          error: 'Dia da semana é obrigatório para eventos semanais (0=Dom, 1=Seg, ...)'
        });
      }
      
      const orgId = await resolveOrganizationIdForEstablishment(this.pool, establishment_id);

      const result = await this.pool.query(`
        INSERT INTO eventos (
          nome_do_evento, data_do_evento, hora_do_evento, tipo_evento,
          dia_da_semana, descricao, casa_do_evento, local_do_evento,
          promoter_criador_id, id_place, categoria, usado_para_listas, organization_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, TRUE, $12) RETURNING id
      `, [
        nome, 
        tipo_evento === 'unico' ? data_evento : null,
        hora_evento, 
        tipo_evento,
        tipo_evento === 'semanal' ? dia_da_semana : null,
        descricao, 
        casa_evento,
        local_evento,
        promoter_criador_id, 
        establishment_id,
        categoria,
        orgId,
      ]);
      
      const novoEventoResult = await this.pool.query(`
        SELECT * FROM eventos WHERE id = $1
      `, [result.rows[0].id]);
      const novoEvento = novoEventoResult.rows;
      
      res.status(201).json({
        success: true,
        message: 'Evento criado com sucesso',
        evento: novoEvento[0]
      });
    } catch (error) {
      console.error('❌ Erro ao criar evento:', error);
      res.status(500).json({
        success: false,
        error: 'Erro ao criar evento'
      });
    }
  }

  /**
   * PUT /api/v1/eventos/:eventoId
   * Atualiza um evento existente
   */
  async updateEvento(req, res) {
    try {
      const { eventoId } = req.params;
      const {
        nome,
        data_evento,
        hora_evento,
        tipo_evento,
        dia_da_semana,
        descricao,
        usado_para_listas
      } = req.body;
      
      await this.pool.query(`
        UPDATE eventos
        SET nome_do_evento = $1, data_do_evento = $2, hora_do_evento = $3,
            tipo_evento = $4, dia_da_semana = $5, descricao = $6,
            usado_para_listas = $7
        WHERE id = $8
      `, [
        nome, 
        tipo_evento === 'unico' ? data_evento : null,
        hora_evento,
        tipo_evento,
        tipo_evento === 'semanal' ? dia_da_semana : null,
        descricao,
        usado_para_listas,
        eventoId
      ]);
      
      const eventoAtualizadoResult = await this.pool.query(`
        SELECT * FROM eventos WHERE id = $1
      `, [eventoId]);
      const eventoAtualizado = eventoAtualizadoResult.rows;
      
      res.json({
        success: true,
        message: 'Evento atualizado com sucesso',
        evento: eventoAtualizado[0]
      });
    } catch (error) {
      console.error('❌ Erro ao atualizar evento:', error);
      res.status(500).json({
        success: false,
        error: 'Erro ao atualizar evento'
      });
    }
  }

  /**
   * GET /api/v1/eventos/:eventoId/listas
   * Retorna todas as listas de um evento e seus convidados
   */
  async getListasEvento(req, res) {
    try {
      const { eventoId } = req.params;
      
      console.log('🔍 [getListasEvento] Buscando listas para evento_id:', eventoId);
      
      // Primeiro, verificar se o evento existe
      const eventoResult = await this.pool.query(`
        SELECT 
          e.id,
          e.nome_do_evento,
          e.usado_para_listas,
          e.tipo_evento,
          e.data_do_evento,
          COALESCE(CAST(p.name AS TEXT), CAST(b.name AS TEXT)) as establishment_name
        FROM eventos e
        LEFT JOIN places p ON e.id_place = p.id
        LEFT JOIN bars b ON e.id_place = b.id
        WHERE e.id = $1
      `, [eventoId]);
      
      if (eventoResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Evento não encontrado'
        });
      }
      
      console.log('📋 [getListasEvento] Evento encontrado:', eventoResult.rows[0]);
      
      // Buscar listas do evento
      const listasResult = await this.pool.query(`
        SELECT 
          l.*,
          p.nome as promoter_nome,
          p.email as promoter_email,
          p.telefone as promoter_telefone,
          COUNT(DISTINCT lc.lista_convidado_id) as total_convidados,
          SUM(CASE WHEN lc.status_checkin = 'Check-in' THEN 1 ELSE 0 END) as total_checkins,
          SUM(CASE WHEN lc.status_checkin = 'Pendente' THEN 1 ELSE 0 END) as total_pendentes,
          SUM(CASE WHEN lc.status_checkin = 'No-Show' THEN 1 ELSE 0 END) as total_noshow
        FROM listas l
        LEFT JOIN promoters p ON l.promoter_responsavel_id = p.promoter_id
        LEFT JOIN listas_convidados lc ON l.lista_id = lc.lista_id
        WHERE l.evento_id = $1
        GROUP BY l.lista_id, l.evento_id, l.promoter_responsavel_id, l.nome, l.tipo, l.observacoes, COALESCE(l.created_at, l.created_at), p.nome, p.email, p.telefone
        ORDER BY l.tipo, l.nome
      `, [eventoId]);
      const listas = listasResult.rows;
      
      console.log(`✅ [getListasEvento] Encontradas ${listas.length} listas`);
      
      if (listas.length > 0) {
        console.log('📋 [getListasEvento] Listas encontradas:', listas.map(l => ({
          lista_id: l.lista_id,
          nome: l.nome,
          tipo: l.tipo,
          promoter: l.promoter_nome,
          total_convidados: l.total_convidados
        })));
      }
      
      // Buscar convidados de cada lista
      for (let lista of listas) {
        console.log(`🔍 [getListasEvento] Buscando convidados para lista_id: ${lista.lista_id} (${lista.nome})`);
        
        const convidadosResult = await this.pool.query(`
          SELECT 
            lc.*,
            STRING_AGG(b.nome, ', ') as beneficios
          FROM listas_convidados lc
          LEFT JOIN lista_convidado_beneficio lcb ON lc.lista_convidado_id = lcb.lista_convidado_id
          LEFT JOIN beneficios b ON lcb.beneficio_id = b.beneficio_id
          WHERE lc.lista_id = $1
          GROUP BY lc.lista_convidado_id
          ORDER BY lc.nome_convidado
        `, [lista.lista_id]);
        const convidados = convidadosResult.rows;
        
        console.log(`✅ [getListasEvento] Lista ${lista.lista_id}: ${convidados.length} convidados`);
        
        lista.convidados = convidados;
      }
      
      console.log('🎉 [getListasEvento] Retornando dados completos');
      
      res.json({
        success: true,
        evento: eventoResult.rows[0],
        listas
      });
    } catch (error) {
      console.error('❌ [getListasEvento] Erro ao buscar listas do evento:', error);
      console.error('Stack:', error.stack);
      res.status(500).json({
        success: false,
        error: 'Erro ao buscar listas do evento',
        details: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  }

  /**
   * POST /api/v1/listas/:listaId/convidado
   * Adiciona um convidado a uma lista
   */
  async addConvidado(req, res) {
    try {
      const { listaId } = req.params;
      const {
        nome_convidado,
        telefone_convidado,
        email_convidado,
        is_vip,
        observacoes,
        beneficios
      } = req.body;
      
      if (!nome_convidado) {
        return res.status(400).json({
          success: false,
          error: 'Nome do convidado é obrigatório'
        });
      }
      
      const listaResult = await this.pool.query(`
        SELECT lista_id, evento_id, promoter_responsavel_id FROM listas WHERE lista_id = $1
      `, [listaId]);
      
      if (listaResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Lista não encontrada'
        });
      }
      
      const lista = listaResult.rows[0];
      
      // Se a lista não está vinculada a um evento mas o promoter está vinculado ao evento,
      // tentar vincular automaticamente
      if (!lista.evento_id && lista.promoter_responsavel_id) {
        console.log(`ℹ️ Lista ${listaId} não está vinculada a um evento. Verificando se promoter está vinculado...`);
        
        // Verificar se o promoter está vinculado a algum evento via promoter_eventos
        try {
          const promoterEventosResult = await this.pool.query(`
            SELECT evento_id FROM promoter_eventos 
            WHERE promoter_id = $1 
            ORDER BY created_at DESC 
            LIMIT 1
          `, [lista.promoter_responsavel_id]);
          
          if (promoterEventosResult.rows.length > 0) {
            const eventoIdFromPromoter = promoterEventosResult.rows[0].evento_id;
            // Vincular a lista ao evento do promoter
            await this.pool.query(`
              UPDATE listas SET evento_id = $1 WHERE lista_id = $2
            `, [eventoIdFromPromoter, listaId]);
            console.log(`✅ Lista ${listaId} vinculada automaticamente ao evento ${eventoIdFromPromoter}`);
          }
        } catch (linkError) {
          console.error('⚠️ Erro ao tentar vincular lista ao evento:', linkError);
        }
      }
      
      const result = await this.pool.query(`
        INSERT INTO listas_convidados (
          lista_id, nome_convidado, telefone_convidado, email_convidado,
          is_vip, observacoes, status_checkin
        ) VALUES ($1, $2, $3, $4, $5, $6, 'Pendente') RETURNING lista_convidado_id
      `, [listaId, nome_convidado, telefone_convidado, email_convidado, is_vip || false, observacoes]);
      
      const convidadoId = result.rows[0].lista_convidado_id;
      
      if (beneficios && Array.isArray(beneficios) && beneficios.length > 0) {
        // PostgreSQL requires individual INSERT statements or using unnest
        for (const beneficioId of beneficios) {
          await this.pool.query(`
            INSERT INTO lista_convidado_beneficio 
            (lista_convidado_id, beneficio_id, utilizado, data_utilizacao)
            VALUES ($1, $2, $3, $4)
          `, [convidadoId, beneficioId, false, null]);
        }
      }
      
      const novoConvidadoResult = await this.pool.query(`
        SELECT 
          lc.*,
          STRING_AGG(b.nome, ', ') as beneficios
        FROM listas_convidados lc
        LEFT JOIN lista_convidado_beneficio lcb ON lc.lista_convidado_id = lcb.lista_convidado_id
        LEFT JOIN beneficios b ON lcb.beneficio_id = b.beneficio_id
        WHERE lc.lista_convidado_id = $1
        GROUP BY lc.lista_convidado_id
      `, [convidadoId]);
      
      res.status(201).json({
        success: true,
        message: 'Convidado adicionado com sucesso',
        convidado: novoConvidadoResult.rows[0]
      });
    } catch (error) {
      console.error('❌ Erro ao adicionar convidado:', error);
      res.status(500).json({
        success: false,
        error: 'Erro ao adicionar convidado'
      });
    }
  }

  /**
   * PUT /api/v1/checkin/:listaConvidadoId
   * Atualiza o status de check-in de um convidado
   */
  async updateCheckin(req, res) {
    try {
      const { listaConvidadoId } = req.params;
      let { status_checkin, entrada_tipo, entrada_valor } = req.body;
      
      if (!['Pendente', 'Check-in', 'No-Show'].includes(status_checkin)) {
        return res.status(400).json({
          success: false,
          error: 'Status de check-in inválido'
        });
      }
      
      // Buscar informações do convidado e promoter ANTES de atualizar
      const convidadoInfoResult = await this.pool.query(`
        SELECT 
          lc.nome_convidado,
          p.email as promoter_email
        FROM listas_convidados lc
        INNER JOIN listas l ON lc.lista_id = l.lista_id
        LEFT JOIN promoters p ON l.promoter_responsavel_id = p.promoter_id
        WHERE lc.lista_convidado_id = $1
      `, [listaConvidadoId]);
      
      if (convidadoInfoResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Convidado não encontrado'
        });
      }
      
      const convidadoInfo = convidadoInfoResult.rows[0];
      
      // Verificar se deve aplicar VIP automaticamente
      // Todos os convidados da promoter rafacolelho@highlinebar.com.br têm entrada VIP a noite toda
      if (status_checkin === 'Check-in' && convidadoInfo.promoter_email) {
        const isRafacolelho = convidadoInfo.promoter_email.toLowerCase() === 'rafacolelho@highlinebar.com.br';
        
        if (isRafacolelho) {
          entrada_tipo = 'VIP';
          entrada_valor = 0;
          console.log(`⭐ VIP automático aplicado para ${convidadoInfo.nome_convidado || 'convidado'} (promoter: ${convidadoInfo.promoter_email}) - Entrada VIP a noite toda`);
        }
      }
      
      const dataCheckin = status_checkin === 'Check-in' ? new Date() : null;
      
      // Atualizar com campos de entrada (tratamento de erro caso as colunas não existam)
      try {
        await this.pool.query(`
          UPDATE listas_convidados
          SET status_checkin = $1, 
              data_checkin = $2,
              entrada_tipo = $3,
              entrada_valor = $4
          WHERE lista_convidado_id = $5
        `, [status_checkin, dataCheckin, entrada_tipo || null, entrada_valor || null, listaConvidadoId]);
      } catch (updateError) {
        // Se der erro porque as colunas não existem, tentar sem elas
        if (updateError.code === '42703' || updateError.message?.includes('entrada_tipo') || updateError.message?.includes('entrada_valor')) {
          console.log('⚠️ Colunas entrada_tipo/entrada_valor não existem, atualizando sem elas...');
          await this.pool.query(`
            UPDATE listas_convidados
            SET status_checkin = $1, 
                data_checkin = $2
            WHERE lista_convidado_id = $3
          `, [status_checkin, dataCheckin, listaConvidadoId]);
        } else {
          // Se for outro erro, relançar
          throw updateError;
        }
      }
      
      const convidadoResult = await this.pool.query(`
        SELECT 
          lc.*,
          l.nome as lista_nome,
          l.tipo as lista_tipo,
          p.nome as promoter_nome,
          p.promoter_id,
          p.email as promoter_email,
          STRING_AGG(b.nome, ', ') as beneficios
        FROM listas_convidados lc
        INNER JOIN listas l ON lc.lista_id = l.lista_id
        LEFT JOIN promoters p ON l.promoter_responsavel_id = p.promoter_id
        LEFT JOIN lista_convidado_beneficio lcb ON lc.lista_convidado_id = lcb.lista_convidado_id
        LEFT JOIN beneficios b ON lcb.beneficio_id = b.beneficio_id
        WHERE lc.lista_convidado_id = $1
        GROUP BY lc.lista_convidado_id, l.nome, l.tipo, p.nome, p.promoter_id, p.email
      `, [listaConvidadoId]);
      
      const convidado = convidadoResult.rows[0];
      console.log(`✅ Check-in atualizado: ${convidado?.nome_convidado || 'N/A'} - Tipo: ${entrada_tipo || 'N/A'} - Valor: R$ ${entrada_valor || 0}`);
      
      // Verificar e liberar brindes para o promoter se o check-in foi confirmado
      let giftsAwarded = [];
      if (status_checkin === 'Check-in' && convidado.promoter_id && this.checkAndAwardPromoterGifts) {
        try {
          // Buscar o evento_id da lista
          const listaEventoResult = await this.pool.query(`
            SELECT l.evento_id 
            FROM listas l 
            WHERE l.lista_id = (SELECT lista_id FROM listas_convidados WHERE lista_convidado_id = $1)
          `, [listaConvidadoId]);
          
          if (listaEventoResult.rows.length > 0) {
            const eventoId = listaEventoResult.rows[0].evento_id;
            const giftResult = await this.checkAndAwardPromoterGifts(convidado.promoter_id, eventoId);
            if (giftResult && giftResult.success && giftResult.gifts && giftResult.gifts.length > 0) {
              giftsAwarded = giftResult.gifts;
              console.log(`🎁 Brindes liberados para promoter ${convidado.promoter_id} no evento ${eventoId}:`, giftsAwarded.map(g => g.descricao).join(', '));
            }
          }
        } catch (giftError) {
          console.error('⚠️ Erro ao verificar brindes de promoter (não bloqueia o check-in):', giftError);
          // Não bloqueia o check-in mesmo se houver erro na verificação de brindes
        }
      }
      
      res.json({
        success: true,
        message: `Check-in atualizado para: ${status_checkin}`,
        convidado: convidado,
        gifts_awarded: giftsAwarded // Informa se algum brinde foi liberado
      });
    } catch (error) {
      console.error('❌ Erro ao atualizar check-in:', error);
      console.error('❌ Detalhes do erro:', {
        message: error.message,
        code: error.code,
        detail: error.detail,
        stack: error.stack
      });
      res.status(500).json({
        success: false,
        error: 'Erro ao atualizar check-in',
        message: error.message || 'Erro desconhecido',
        detail: error.detail || null
      });
    }
  }

  /**
   * GET /api/v1/promoters
   * Lista promoters com estatísticas
   */
  async getPromoters(req, res) {
    try {
      const { status, limit, establishment_id } = req.query;
      
      let query = `
        SELECT 
          p.*,
          COUNT(DISTINCT l.lista_id) as total_listas,
          COUNT(DISTINCT lc.lista_convidado_id) as total_convidados,
          SUM(CASE WHEN lc.status_checkin = 'Check-in' THEN 1 ELSE 0 END) as total_checkins
        FROM promoters p
        LEFT JOIN listas l ON p.promoter_id = l.promoter_responsavel_id
        LEFT JOIN listas_convidados lc ON l.lista_id = lc.lista_id
        WHERE 1=1
      `;
      
      const params = [];
      let paramIndex = 1;
      
      if (status) {
        query += ` AND p.status::TEXT = $${paramIndex++}`;
        params.push(status);
      }
      
      // Filtrar por establishment_id se fornecido
      if (establishment_id) {
        query += ` AND p.establishment_id = $${paramIndex++}`;
        params.push(parseInt(establishment_id));
      }
      
      query += ` GROUP BY p.promoter_id`;
      query += ` ORDER BY p.nome ASC`;
      
      if (limit) {
        query += ` LIMIT $${paramIndex++}`;
        params.push(parseInt(limit));
      }
      
      const promotersResult = await this.pool.query(query, params);
      
      res.json({
        success: true,
        promoters: promotersResult.rows
      });
    } catch (error) {
      console.error('❌ Erro ao listar promoters:', error);
      console.error('   Mensagem:', error.message);
      console.error('   Código:', error.code);
      console.error('   Stack:', error.stack);
      res.status(500).json({
        success: false,
        error: 'Erro ao listar promoters',
        message: error.message || 'Erro desconhecido'
      });
    }
  }

  /**
   * GET /api/v1/hostess
   * Lista hostess
   */
  async getHostess(req, res) {
    try {
      const { status, establishment_id, limit } = req.query;
      
      let query = `
        SELECT 
          h.*,
          COALESCE(pl.name, b.name) as establishment_name
        FROM hostess h
        LEFT JOIN places pl ON h.establishment_id = pl.id
        LEFT JOIN bars b ON h.establishment_id = b.id
        WHERE 1=1
      `;
      
      const params = [];
      let paramIndex = 1;
      
      if (status) {
        query += ` AND h.status = $${paramIndex++}`;
        params.push(status);
      }
      
      if (establishment_id) {
        query += ` AND h.establishment_id = $${paramIndex++}`;
        params.push(establishment_id);
      }
      
      query += ` ORDER BY h.nome ASC`;
      
      if (limit) {
        query += ` LIMIT $${paramIndex++}`;
        params.push(parseInt(limit));
      }
      
      const hostessResult = await this.pool.query(query, params);
      
      res.json({
        success: true,
        hostess: hostessResult.rows
      });
    } catch (error) {
      console.error('❌ Erro ao listar hostess:', error);
      res.status(500).json({
        success: false,
        error: 'Erro ao listar hostess'
      });
    }
  }

  /**
   * GET /api/v1/beneficios
   * Lista benefícios
   */
  async getBeneficios(req, res) {
    try {
      const { ativo } = req.query;
      
      let query = `SELECT * FROM beneficios WHERE 1=1`;
      const params = [];
      let paramIndex = 1;
      
      if (ativo !== undefined) {
        query += ` AND ativo = $${paramIndex++}`;
        params.push(ativo === 'true' ? true : false);
      }
      
      query += ` ORDER BY tipo, nome`;
      
      const beneficiosResult = await this.pool.query(query, params);
      
      res.json({
        success: true,
        beneficios: beneficiosResult.rows
      });
    } catch (error) {
      console.error('❌ Erro ao listar benefícios:', error);
      res.status(500).json({
        success: false,
        error: 'Erro ao listar benefícios'
      });
    }
  }

  /**
   * POST /api/v1/listas
   * Cria uma nova lista
   */
  async createLista(req, res) {
    try {
      const {
        evento_id,
        promoter_responsavel_id,
        nome,
        tipo,
        observacoes
      } = req.body;
      
      if (!evento_id || !nome || !tipo) {
        return res.status(400).json({
          success: false,
          error: 'Evento, nome e tipo são obrigatórios'
        });
      }
      
      const result = await this.pool.query(`
        INSERT INTO listas (
          evento_id, promoter_responsavel_id, nome, tipo, observacoes
        ) VALUES ($1, $2, $3, $4, $5) RETURNING lista_id
      `, [evento_id, promoter_responsavel_id, nome, tipo, observacoes]);
      
      const novaListaResult = await this.pool.query(`
        SELECT 
          l.*,
          p.nome as promoter_nome
        FROM listas l
        LEFT JOIN promoters p ON l.promoter_responsavel_id = p.promoter_id
        WHERE l.lista_id = $1
      `, [result.rows[0].lista_id]);
      
      res.status(201).json({
        success: true,
        message: 'Lista criada com sucesso',
        lista: novaListaResult.rows[0]
      });
    } catch (error) {
      console.error('❌ Erro ao criar lista:', error);
      res.status(500).json({
        success: false,
        error: 'Erro ao criar lista'
      });
    }
  }

  /**
   * GET /api/v1/listas/:listaId/detalhes
   * Retorna detalhes completos de uma lista
   */
  async getDetalhesLista(req, res) {
    try {
      const { listaId } = req.params;
      
      const listaResult = await this.pool.query(`
        SELECT 
          l.*,
          e.nome_do_evento as evento_nome,
          TO_CHAR(e.data_do_evento, 'YYYY-MM-DD') as data_evento,
          e.hora_do_evento as horario_funcionamento,
          e.tipo_evento,
          e.dia_da_semana,
          p.nome as promoter_nome,
          p.email as promoter_email,
          p.telefone as promoter_telefone,
          COUNT(DISTINCT lc.lista_convidado_id) as total_convidados,
          SUM(CASE WHEN lc.status_checkin = 'Check-in' THEN 1 ELSE 0 END) as total_checkins,
          SUM(CASE WHEN lc.status_checkin = 'Pendente' THEN 1 ELSE 0 END) as total_pendentes
        FROM listas l
        INNER JOIN eventos e ON l.evento_id = e.id
        LEFT JOIN promoters p ON l.promoter_responsavel_id = p.promoter_id
        LEFT JOIN listas_convidados lc ON l.lista_id = lc.lista_id
        WHERE l.lista_id = $1
        GROUP BY l.lista_id, l.evento_id, l.promoter_responsavel_id, l.nome, l.tipo, l.observacoes, COALESCE(l.created_at, l.created_at), e.nome_do_evento, e.data_do_evento, e.hora_do_evento, e.tipo_evento, e.dia_da_semana, p.nome, p.email, p.telefone
      `, [listaId]);
      
      if (listaResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Lista não encontrada'
        });
      }
      
      const convidadosResult = await this.pool.query(`
        SELECT 
          lc.*,
          STRING_AGG(DISTINCT b.nome, ', ') as beneficios,
          STRING_AGG(DISTINCT CAST(b.beneficio_id AS TEXT), ', ') as beneficio_ids
        FROM listas_convidados lc
        LEFT JOIN lista_convidado_beneficio lcb ON lc.lista_convidado_id = lcb.lista_convidado_id
        LEFT JOIN beneficios b ON lcb.beneficio_id = b.beneficio_id
        WHERE lc.lista_id = $1
        GROUP BY lc.lista_convidado_id
        ORDER BY lc.status_checkin DESC, lc.nome_convidado ASC
      `, [listaId]);
      
      res.json({
        success: true,
        lista: listaResult.rows[0],
        convidados: convidadosResult.rows
      });
    } catch (error) {
      console.error('❌ Erro ao buscar detalhes da lista:', error);
      res.status(500).json({
        success: false,
        error: 'Erro ao buscar detalhes da lista'
      });
    }
  }
  /**
   * GET /api/v1/eventos/:eventoId/checkins
   * Retorna todas as listas de check-ins consolidadas para um evento específico
   * Inclui: reservas de mesas, convidados de listas, promoters e convidados VIP
   */
  async getCheckinsConsolidados(req, res) {
    try {
      const { eventoId } = req.params;
      
      console.log('🔍 Buscando check-ins consolidados para evento:', eventoId);
      
      // 1. Buscar informações do evento
      const eventoResult = await this.pool.query(`
        SELECT 
          e.id as evento_id,
          e.nome_do_evento as nome,
          TO_CHAR(e.data_do_evento, 'YYYY-MM-DD') as data_evento,
          e.hora_do_evento as horario,
          e.tipo_evento,
          e.id_place,
          e.casa_do_evento,
          COALESCE(CAST(pl.name AS TEXT), CAST(b.name AS TEXT)) as establishment_name
        FROM eventos e
        LEFT JOIN places pl ON e.id_place = pl.id
        LEFT JOIN bars b ON e.id_place = b.id
        WHERE e.id = $1
      `, [eventoId]);
      
      if (eventoResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Evento não encontrado'
        });
      }
      
      let eventoInfo = eventoResult.rows[0];
      let establishment_id = eventoInfo.id_place;
      
      console.log(`🔍 DEBUG - Evento ${eventoId} encontrado:`, {
        id_place: eventoInfo.id_place,
        casa_do_evento: eventoInfo.casa_do_evento,
        nome: eventoInfo.nome
      });
      
      // Se id_place estiver NULL, tentar buscar baseado no casa_do_evento
      if (!establishment_id && eventoInfo.casa_do_evento) {
        console.log(`🔍 Evento ${eventoId} não tem id_place. Buscando baseado em casa_do_evento: "${eventoInfo.casa_do_evento}"`);
        
        // Tentar buscar em places
        try {
          const placeResult = await this.pool.query(`
            SELECT id FROM places 
            WHERE REPLACE(LOWER(name), ' ', '') = REPLACE(LOWER($1), ' ', '')
            LIMIT 1
          `, [eventoInfo.casa_do_evento]);
          
          if (placeResult.rows.length > 0) {
            establishment_id = placeResult.rows[0].id;
            console.log(`✅ Encontrado id_place em places: ${establishment_id}`);
          } else {
            // Tentar buscar em bars
            const barResult = await this.pool.query(`
              SELECT id FROM bars 
              WHERE REPLACE(LOWER(name), ' ', '') = REPLACE(LOWER($1), ' ', '')
              LIMIT 1
            `, [eventoInfo.casa_do_evento]);
            
            if (barResult.rows.length > 0) {
              establishment_id = barResult.rows[0].id;
              console.log(`✅ Encontrado id_place em bars: ${establishment_id}`);
            } else {
              // Fallback: verificar se é Highline
              const casaLower = eventoInfo.casa_do_evento.toLowerCase();
              if (casaLower.includes('high') && casaLower.includes('line')) {
                establishment_id = getOperationalIdForProfile('highline');
                console.log(`✅ Detectado Highline, usando id_place = ${establishment_id}`);
              }
            }
          }
          
          // Se encontrou, atualizar no banco
          if (establishment_id) {
            try {
              await this.pool.query(`
                UPDATE eventos 
                SET id_place = $1 
                WHERE id = $2 AND id_place IS NULL
              `, [establishment_id, eventoId]);
              console.log(`✅ Atualizado id_place do evento ${eventoId} para ${establishment_id}`);
              
              // Buscar nome do estabelecimento
              const nameResult = await this.pool.query(`
                SELECT name FROM places WHERE id = $1
                UNION ALL
                SELECT name FROM bars WHERE id = $1
                LIMIT 1
              `, [establishment_id]);
              
              if (nameResult.rows.length > 0) {
                eventoInfo.establishment_name = nameResult.rows[0].name;
              }
            } catch (updateErr) {
              console.warn(`⚠️ Erro ao atualizar id_place do evento ${eventoId}:`, updateErr.message);
            }
          } else {
            console.warn(`⚠️ Não foi possível encontrar id_place para casa_do_evento: "${eventoInfo.casa_do_evento}"`);
          }
        } catch (searchErr) {
          console.error(`❌ Erro ao buscar id_place baseado em casa_do_evento:`, searchErr.message);
        }
      }
      
      // Atualizar eventoInfo com establishment_id
      eventoInfo.establishment_id = establishment_id;
      
      console.log('📋 Evento Info (FINAL):', {
        evento_id: eventoInfo.evento_id,
        nome: eventoInfo.nome,
        data_evento: eventoInfo.data_evento,
        establishment_id: eventoInfo.establishment_id,
        establishment_name: eventoInfo.establishment_name,
        casa_do_evento: eventoInfo.casa_do_evento
      });
      
      // Se ainda não tem establishment_id, tentar uma última vez com busca direta
      if (!eventoInfo.establishment_id) {
        console.warn(`⚠️ ATENÇÃO: Evento ${eventoId} ainda não tem establishment_id após todas as tentativas!`);
        console.warn(`⚠️ casa_do_evento: "${eventoInfo.casa_do_evento}"`);
        
        // Última tentativa: buscar diretamente por "Highline"
        if (eventoInfo.casa_do_evento && eventoInfo.casa_do_evento.toLowerCase().includes('highline')) {
          const highlineId = getOperationalIdForProfile('highline');
          if (highlineId) {
            console.log(`🔧 Última tentativa: forçando id_place = ${highlineId} para Highline`);
            try {
              await this.pool.query(`UPDATE eventos SET id_place = $1 WHERE id = $2`, [highlineId, eventoId]);
              eventoInfo.establishment_id = highlineId;
              console.log(`✅ Forçado id_place = ${highlineId} para evento ${eventoId}`);
            } catch (err) {
              console.error(`❌ Erro ao forçar id_place:`, err.message);
            }
          }
        }
      }
      
      // Vincular automaticamente reservas de restaurante a este evento
      // quando têm o mesmo establishment_id e data_evento
      // IMPORTANTE: Para eventos duplicados, vincula TODAS as reservas da data,
      // mesmo que já estejam vinculadas a outro evento (substitui o vínculo)
      if (eventoInfo.establishment_id && eventoInfo.data_evento) {
        try {
          console.log('🔗 Vinculando reservas automaticamente ao evento:', {
            evento_id: eventoId,
            establishment_id: eventoInfo.establishment_id,
            data_evento: eventoInfo.data_evento
          });
          
          // Verificar quantas reservas existem antes da vinculação (todas, não apenas sem evento_id)
          const checkBeforeRestaurant = await this.pool.query(`
            SELECT 
              COUNT(*) FILTER (WHERE evento_id IS NULL) as sem_evento,
              COUNT(*) FILTER (WHERE evento_id IS NOT NULL AND evento_id != $1) as com_outro_evento,
              COUNT(*) as total
            FROM restaurant_reservations 
            WHERE establishment_id = $2 
            AND reservation_date::DATE = $3::DATE
          `, [eventoId, eventoInfo.establishment_id, eventoInfo.data_evento]);
          const statsRestaurant = checkBeforeRestaurant.rows[0];
          console.log(`📊 Reservas de restaurante: ${statsRestaurant.total} total, ${statsRestaurant.sem_evento} sem evento, ${statsRestaurant.com_outro_evento} com outro evento`);
          
          // Vincular TODAS as restaurant_reservations da data ao evento atual
          // Isso garante que eventos duplicados vejam todas as reservas da data
          const updateResultRestaurant = await this.pool.query(`
            UPDATE restaurant_reservations 
            SET evento_id = $1 
            WHERE establishment_id = $2 
            AND reservation_date::DATE = $3::DATE
            AND (evento_id IS NULL OR evento_id != $1)
          `, [eventoId, eventoInfo.establishment_id, eventoInfo.data_evento]);
          console.log(`✅ ${updateResultRestaurant.rowCount} reservas de restaurante vinculadas automaticamente`);
          
          // Verificar quantas reservas grandes existem antes da vinculação
          const checkBeforeLarge = await this.pool.query(`
            SELECT 
              COUNT(*) FILTER (WHERE evento_id IS NULL) as sem_evento,
              COUNT(*) FILTER (WHERE evento_id IS NOT NULL AND evento_id != $1) as com_outro_evento,
              COUNT(*) as total
            FROM large_reservations 
            WHERE establishment_id = $2 
            AND reservation_date::DATE = $3::DATE
          `, [eventoId, eventoInfo.establishment_id, eventoInfo.data_evento]);
          const statsLarge = checkBeforeLarge.rows[0];
          console.log(`📊 Reservas grandes: ${statsLarge.total} total, ${statsLarge.sem_evento} sem evento, ${statsLarge.com_outro_evento} com outro evento`);
          
          // Vincular TODAS as large_reservations da data ao evento atual
          const updateResultLarge = await this.pool.query(`
            UPDATE large_reservations 
            SET evento_id = $1 
            WHERE establishment_id = $2 
            AND reservation_date::DATE = $3::DATE
            AND (evento_id IS NULL OR evento_id != $1)
          `, [eventoId, eventoInfo.establishment_id, eventoInfo.data_evento]);
          console.log(`✅ ${updateResultLarge.rowCount} reservas grandes vinculadas automaticamente`);
        } catch (err) {
          console.error('⚠️ Erro ao vincular reservas automaticamente:', err);
          console.error('⚠️ Stack:', err.stack);
          // Continua mesmo se falhar (coluna pode não existir ainda)
        }
      }
      
      // 2. Buscar reservas de mesa vinculadas ao evento (via convidados)
      // Fallback: se não tiver vínculo de evento, considerar por data do evento
      const reservasMesaResult = await this.pool.query(`
        SELECT DISTINCT
          r.id as id,
          'reserva_mesa' as tipo,
          r.nome_lista as origem,
          u.name as responsavel,
          r.data_reserva,
          r.quantidade_convidados,
          COUNT(c.id) as total_convidados,
          SUM(CASE WHEN c.status = 'CHECK-IN' THEN 1 ELSE 0 END) as convidados_checkin
        FROM reservas r
        LEFT JOIN users u ON r.user_id = u.id
        LEFT JOIN convidados c ON r.id = c.reserva_id
        WHERE 
          r.evento_id = $1
          OR ($2::DATE IS NOT NULL AND r.evento_id IS NULL AND r.data_reserva::DATE = $2::DATE)
        GROUP BY 
          r.id,
          r.nome_lista,
          u.name,
          r.data_reserva,
          r.quantidade_convidados
        ORDER BY r.data_reserva DESC
      `, [eventoId, eventoInfo.data_evento || null]);
      
      // 3. Buscar convidados de reservas
      const convidadosReservasResult = await this.pool.query(`
        SELECT 
          c.id,
          'convidado_reserva' as tipo,
          c.nome,
          c.email,
          c.documento,
          c.status,
          c.data_checkin,
          NULL::TEXT as entrada_tipo,
          NULL::NUMERIC as entrada_valor,
          r.nome_lista as origem,
          u.name as responsavel
        FROM convidados c
        INNER JOIN reservas r ON c.reserva_id = r.id
        LEFT JOIN users u ON r.user_id = u.id
        WHERE 
          r.evento_id = $1
          OR ($2::DATE IS NOT NULL AND r.evento_id IS NULL AND r.data_reserva::DATE = $2::DATE)
        ORDER BY c.nome ASC
      `, [eventoId, eventoInfo.data_evento || null]);
      
      // 4. Buscar listas e convidados de promoters
      // Usar a mesma lógica da página de listas: buscar listas primeiro, depois convidados
      let listasPromotersResult = { rows: [] };
      try {
        // Primeiro, buscar todas as listas relacionadas ao evento
        // Usar a mesma query que a página de listas usa (getListasEvento)
        // Buscar listas de promoters vinculadas ao evento atual
        const listasResult = await this.pool.query(`
          SELECT DISTINCT
            l.lista_id,
            l.nome,
            l.evento_id,
            l.promoter_responsavel_id,
            p.nome as promoter_nome
          FROM meu_backup_db.listas l
          LEFT JOIN meu_backup_db.promoters p ON l.promoter_responsavel_id = p.promoter_id
          WHERE l.evento_id = $1
          UNION
          SELECT DISTINCT
            l2.lista_id,
            l2.nome,
            l2.evento_id,
            l2.promoter_responsavel_id,
            p2.nome as promoter_nome
          FROM meu_backup_db.listas l2
          LEFT JOIN meu_backup_db.promoters p2 ON l2.promoter_responsavel_id = p2.promoter_id
          LEFT JOIN meu_backup_db.promoter_eventos pe ON pe.promoter_id = p2.promoter_id AND pe.evento_id = $1
          WHERE l2.evento_id IS NULL AND pe.evento_id = $1
        `, [eventoId]);
        
        const listaIds = listasResult.rows.map(l => l.lista_id);
        
        console.log(`📋 Listas de promoters encontradas: ${listaIds.length}`);
        if (listaIds.length > 0) {
          listasResult.rows.forEach(lista => {
            console.log(`   - Lista ID: ${lista.lista_id}, Nome: ${lista.nome}, Promoter: ${lista.promoter_nome || 'N/A'}`);
          });
          
          // Buscar todos os convidados dessas listas (mesma lógica que getListasEvento)
          // Tentar com entrada_tipo/entrada_valor; se colunas não existirem (ex: migração não rodou), usar NULL
          try {
            listasPromotersResult = await this.pool.query(`
              SELECT DISTINCT
                lc.lista_convidado_id as id,
                'convidado_promoter' as tipo,
                lc.nome_convidado as nome,
                lc.telefone_convidado as telefone,
                lc.status_checkin,
                lc.data_checkin,
                lc.is_vip,
                lc.observacoes,
                lc.entrada_tipo,
                lc.entrada_valor,
                COALESCE(NULLIF(TRIM(lc.vip_tipo), ''), pc.vip_tipo) as vip_tipo,
                l.nome as origem,
                l.tipo as tipo_lista,
                COALESCE(p.nome, 'N/A') as responsavel,
                COALESCE(p.promoter_id, l.promoter_responsavel_id)::INTEGER as promoter_id
              FROM meu_backup_db.listas_convidados lc
              INNER JOIN meu_backup_db.listas l ON lc.lista_id = l.lista_id
              LEFT JOIN meu_backup_db.promoters p ON l.promoter_responsavel_id = p.promoter_id
              LEFT JOIN LATERAL (
                SELECT vip_tipo FROM meu_backup_db.promoter_convidados
                WHERE promoter_id = l.promoter_responsavel_id
                  AND TRIM(nome) = TRIM(lc.nome_convidado)
                  AND vip_tipo IN ('M','F')
                LIMIT 1
              ) pc ON true
              WHERE lc.lista_id = ANY($1)
              ORDER BY lc.nome_convidado ASC
            `, [listaIds]);
          } catch (colsError) {
            const missingColumn = colsError.code === '42703' || (colsError.message && (colsError.message.includes('entrada_tipo') || colsError.message.includes('entrada_valor') || colsError.message.includes('vip_tipo')));
            if (missingColumn) {
              listasPromotersResult = await this.pool.query(`
                SELECT DISTINCT
                  lc.lista_convidado_id as id,
                  'convidado_promoter' as tipo,
                  lc.nome_convidado as nome,
                  lc.telefone_convidado as telefone,
                  lc.status_checkin,
                  lc.data_checkin,
                  lc.is_vip,
                  lc.observacoes,
                  NULL::TEXT as entrada_tipo,
                  NULL::NUMERIC as entrada_valor,
                  pc.vip_tipo as vip_tipo,
                  l.nome as origem,
                  l.tipo as tipo_lista,
                  COALESCE(p.nome, 'N/A') as responsavel,
                  COALESCE(p.promoter_id, l.promoter_responsavel_id)::INTEGER as promoter_id
                FROM meu_backup_db.listas_convidados lc
                INNER JOIN meu_backup_db.listas l ON lc.lista_id = l.lista_id
                LEFT JOIN meu_backup_db.promoters p ON l.promoter_responsavel_id = p.promoter_id
                LEFT JOIN LATERAL (
                  SELECT vip_tipo FROM meu_backup_db.promoter_convidados
                  WHERE promoter_id = l.promoter_responsavel_id
                    AND TRIM(nome) = TRIM(lc.nome_convidado)
                    AND vip_tipo IN ('M','F')
                  LIMIT 1
                ) pc ON true
                WHERE lc.lista_id = ANY($1)
                ORDER BY lc.nome_convidado ASC
              `, [listaIds]);
            } else {
              throw colsError;
            }
          }
          
          console.log(`📋 Convidados de promoters encontrados: ${listasPromotersResult.rows.length}`);
          if (listasPromotersResult.rows.length > 0) {
            console.log(`   Primeiros convidados:`, listasPromotersResult.rows.slice(0, 3).map(c => ({
              id: c.id,
              nome: c.nome,
              promoter: c.responsavel,
              promoter_id: c.promoter_id,
              lista: c.origem
            })));
          }
        } else {
          console.log('⚠️ Nenhuma lista de promoter encontrada para este evento');
        }
      } catch (queryError) {
        console.error('❌ Erro na query de convidados de promoters:', queryError);
        console.error('   Mensagem:', queryError.message);
        console.error('   Código:', queryError.code);
        console.error('   Stack:', queryError.stack);
        // Retornar array vazio em caso de erro para não quebrar o endpoint
        listasPromotersResult = { rows: [] };
      }

      // 4.1. Enriquecer convidados de promoters com regras de entrada (para modal de check-in)
      if (listasPromotersResult.rows.length > 0 && eventoInfo.establishment_id) {
        try {
          const rulesResult = await this.pool.query(`
            SELECT id, promoter_id, COALESCE(valor_entrada, 0)::NUMERIC as valor_entrada, entrada_config
            FROM gift_rules
            WHERE establishment_id = $1
              AND tipo_beneficiario = 'PROMOTER'
              AND status = 'ATIVA'
              AND (evento_id = $2 OR evento_id IS NULL)
            ORDER BY CASE WHEN promoter_id IS NOT NULL THEN 0 ELSE 1 END, id ASC
          `, [eventoInfo.establishment_id, eventoId || null]);
          const rules = rulesResult.rows || [];
          const byPromoter = new Map();
          const generalRules = [];
          rules.forEach((r) => {
            const normalized = {
              valor_entrada: parseFloat(r.valor_entrada) || 0,
              entrada_config: r.entrada_config && typeof r.entrada_config === 'object' ? r.entrada_config : null,
            };
            if (r.promoter_id != null) byPromoter.set(Number(r.promoter_id), normalized);
            else generalRules.push(normalized);
          });
          const defaultRule = generalRules.length > 0 ? generalRules[0] : { valor_entrada: 0, entrada_config: null };
          listasPromotersResult.rows.forEach((row) => {
            const promoterId = row.promoter_id != null ? Number(row.promoter_id) : null;
            const selectedRule = promoterId != null && byPromoter.has(promoterId)
              ? byPromoter.get(promoterId)
              : defaultRule;
            row.valor_entrada_regra = selectedRule?.valor_entrada || 0;
            row.entrada_config_regra = selectedRule?.entrada_config || null;
          });
        } catch (err) {
          if (err.code !== '42703') console.error('Erro ao buscar regras de entrada do promoter:', err.message);
          listasPromotersResult.rows.forEach((row) => {
            row.valor_entrada_regra = 0;
            row.entrada_config_regra = null;
          });
        }
      }

      // 5. Buscar promoters vinculados ao evento
      const promotersResult = await this.pool.query(`
        SELECT
          p.promoter_id as id,
          'promoter' as tipo,
          p.nome,
          p.email,
          p.telefone,
          p.tipo_categoria,
          COUNT(DISTINCT l.lista_id) as total_listas,
          COUNT(DISTINCT lc.lista_convidado_id) as total_convidados,
          SUM(CASE WHEN lc.status_checkin = 'Check-in' THEN 1 ELSE 0 END) as convidados_checkin
        FROM promoters p
        LEFT JOIN listas l 
          ON p.promoter_id = l.promoter_responsavel_id 
          AND (l.evento_id = $1 OR ($2::DATE IS NOT NULL AND l.evento_id IS NULL AND COALESCE(l.created_at, l.created_at)::DATE = $2::DATE))
        LEFT JOIN listas_convidados lc ON l.lista_id = lc.lista_id
        WHERE EXISTS (
          SELECT 1 
          FROM listas l2 
          WHERE l2.promoter_responsavel_id = p.promoter_id 
            AND (l2.evento_id = $1 OR ($2::DATE IS NOT NULL AND l2.evento_id IS NULL AND COALESCE(l2.created_at, l2.created_at)::DATE = $2::DATE))
        )
        OR EXISTS (
          SELECT 1
          FROM promoter_eventos pe
          WHERE pe.promoter_id = p.promoter_id
            AND pe.evento_id = $1
        )
        GROUP BY p.promoter_id, p.nome, p.email, p.telefone, p.tipo_categoria
        ORDER BY p.nome ASC
      `, [eventoId, eventoInfo.data_evento || null]);
      
      // 6. Buscar reservas grandes (camarotes) do estabelecimento na mesma data
      // Só busca se tiver establishment_id e data_evento (não é evento semanal)
      let camarotes = [];
      if (eventoInfo.establishment_id && eventoInfo.data_evento) {
        try {
          const camarotesResult = await this.pool.query(`
            SELECT 
              lr.id,
              'camarote' as tipo,
              lr.client_name as responsavel,
              lr.event_type as origem,
              lr.reservation_date,
              lr.reservation_time,
              lr.number_of_people,
              lr.checked_in,
              lr.checkin_time,
              COUNT(g.id) as total_convidados,
              SUM(CASE WHEN g.checked_in = TRUE THEN 1 ELSE 0 END) as convidados_checkin
            FROM large_reservations lr
            LEFT JOIN guest_lists gl ON lr.id = gl.reservation_id AND gl.reservation_type = 'large'
            LEFT JOIN guests g ON gl.id = g.guest_list_id
            WHERE lr.establishment_id = $1
            AND lr.reservation_date::DATE = $2::DATE
            GROUP BY lr.id
            ORDER BY lr.reservation_time ASC
          `, [eventoInfo.establishment_id, eventoInfo.data_evento]);
          camarotes = camarotesResult.rows;
        } catch (err) {
          console.error('Erro ao buscar camarotes:', err);
          camarotes = [];
        }
      }

      // 6.1. Buscar reservas de aniversário (birthday_reservations) por estabelecimento e data
      let reservasAniversario = [];
      if (eventoInfo.establishment_id && eventoInfo.data_evento) {
        try {
          const aniversarioResult = await this.pool.query(`
            SELECT 
              br.id,
              'reserva_aniversario' as tipo,
              br.aniversariante_nome as responsavel,
              br.data_aniversario::DATE as data_aniversario,
              br.quantidade_convidados,
              br.id_casa_evento as establishment_id
            FROM birthday_reservations br
            WHERE br.id_casa_evento = $1
              AND br.data_aniversario::DATE = $2::DATE
            ORDER BY br.data_aniversario DESC, br.id DESC
          `, [eventoInfo.establishment_id, eventoInfo.data_evento]);
          reservasAniversario = aniversarioResult.rows;
        } catch (err) {
          console.error('❌ Erro ao buscar reservas de aniversário:', err);
          reservasAniversario = [];
        }
      }

      // 7. Buscar guest_lists de reservas de restaurante (estilo Sistema de Reservas)
      // Só busca se tiver establishment_id e data_evento (não é evento semanal)
      let reservasRestaurante = [];
      let guestListsRestaurante = [];
      console.log('🔍 [DEBUG] Verificando condições para buscar guest lists:', {
        evento_id: eventoId,
        establishment_id: eventoInfo.establishment_id,
        data_evento: eventoInfo.data_evento,
        tem_establishment_id: !!eventoInfo.establishment_id,
        tem_data_evento: !!eventoInfo.data_evento,
        tipo_establishment_id: typeof eventoInfo.establishment_id,
        tipo_data_evento: typeof eventoInfo.data_evento
      });
      
      // Garantir que guestListsRestaurante está inicializado
      if (guestListsRestaurante === undefined) {
        guestListsRestaurante = [];
      }
      
      if (eventoInfo.establishment_id && eventoInfo.data_evento) {
        const eventEstRules = await establishmentRules.getEstablishmentRules(
          this.pool,
          eventoInfo.establishment_id,
        );
        const isReservaRooftop = establishmentRules.usesExtendedGuestListWindow(eventEstRules);
        let dateStart = eventoInfo.data_evento;
        let dateEnd = eventoInfo.data_evento;
        if (isReservaRooftop) {
          const d = new Date(eventoInfo.data_evento + 'T12:00:00');
          const start = new Date(d);
          start.setDate(start.getDate() - 7);
          const end = new Date(d);
          end.setDate(end.getDate() + 30);
          dateStart = start.toISOString().split('T')[0];
          dateEnd = end.toISOString().split('T')[0];
          console.log('📅 Reserva Rooftop: buscando múltiplos dias', { dateStart, dateEnd });
        }
        console.log('✅ Condições satisfeitas! Buscando guest lists...');
        console.log('🔍 Buscando guest lists para evento:', {
          evento_id: eventoId,
          establishment_id: eventoInfo.establishment_id,
          data_evento: eventoInfo.data_evento
        });
        try {
          // Buscar guest_lists completas (estrutura igual ao Sistema de Reservas)
          // Busca tanto listas vinculadas a restaurant_reservations quanto a large_reservations
          // Tenta filtrar por evento_id se a coluna existir, caso contrário usa filtro tradicional
          let guestListsResult = [];
          const guestListDateParams = isReservaRooftop
            ? [eventoInfo.establishment_id, dateStart, dateEnd]
            : [eventoInfo.establishment_id, eventoInfo.data_evento];
          
          try {
            console.log('📝 Tentando buscar guest lists com filtro de evento_id...');
            
            // DEBUG: Verificar quantas reservas foram vinculadas ao evento
            const debugReservations = await this.pool.query(`
              SELECT 
                COUNT(*) as total_reservations,
                COUNT(CASE WHEN evento_id = $3 THEN 1 END) as vinculadas_ao_evento,
                COUNT(CASE WHEN evento_id IS NULL THEN 1 END) as sem_evento,
                COUNT(CASE WHEN evento_id IS NOT NULL AND evento_id != $3 THEN 1 END) as vinculadas_outro_evento
              FROM restaurant_reservations
              WHERE establishment_id = $1
              AND reservation_date::DATE = $2::DATE
            `, [eventoInfo.establishment_id, eventoInfo.data_evento, eventoId]);
            console.log('🔍 DEBUG - Status das reservas:', debugReservations.rows[0]);
            
            // DEBUG: Verificar quantas reservas têm guest_lists
            const debugGuestLists = await this.pool.query(`
              SELECT 
                COUNT(DISTINCT rr.id) as reservas_com_guest_list,
                COUNT(DISTINCT gl.id) as total_guest_lists
              FROM restaurant_reservations rr
              LEFT JOIN guest_lists gl ON gl.reservation_id = rr.id AND gl.reservation_type = 'restaurant'
              WHERE rr.establishment_id = $1
              AND rr.reservation_date::DATE = $2::DATE
              AND rr.evento_id = $3
            `, [eventoInfo.establishment_id, eventoInfo.data_evento, eventoId]);
            console.log('🔍 DEBUG - Guest lists disponíveis:', debugGuestLists.rows[0]);
            
            // Query para listas vinculadas a restaurant_reservations
            // Busca apenas reservas vinculadas ao evento (a vinculação automática já foi feita acima)
            console.log('🔍 Buscando guest lists de restaurant_reservations:', {
              establishment_id: eventoInfo.establishment_id,
              data_evento: eventoInfo.data_evento,
              evento_id: eventoId
            });
            const resultRestaurant = await this.pool.query(`
              SELECT 
                gl.id as guest_list_id,
                gl.reservation_type,
                gl.event_type,
                gl.shareable_link_token,
                gl.expires_at,
                gl.owner_checked_in,
                gl.owner_checkin_time,
                NULL::INTEGER as owner_checked_out,
                NULL::TIMESTAMP as owner_checkout_time,
                CASE WHEN gl.expires_at >= NOW() THEN 1 ELSE 0 END AS is_valid,
                rr.client_name as owner_name,
                rr.id as reservation_id,
                rr.reservation_date,
                rr.reservation_time,
                rr.number_of_people,
                rr.origin,
                rr.table_number,
                rr.checked_in as reservation_checked_in,
                rr.checkin_time as reservation_checkin_time,
                rr.status,
                rr.notes,
                COALESCE(CAST(u.name AS TEXT), 'Sistema') as created_by_name,
                ra.name as area_name,
                COUNT(DISTINCT g.id) as total_guests,
                SUM(CASE WHEN g.checked_in = TRUE THEN 1 ELSE 0 END) as guests_checked_in
              FROM guest_lists gl
              INNER JOIN restaurant_reservations rr ON gl.reservation_id = rr.id AND gl.reservation_type = 'restaurant'
              LEFT JOIN users u ON rr.created_by = u.id
              LEFT JOIN restaurant_areas ra ON rr.area_id = ra.id
              LEFT JOIN guests g ON gl.id = g.guest_list_id
              WHERE rr.establishment_id = $1
              AND (${isReservaRooftop ? 'rr.reservation_date::DATE >= $2::DATE AND rr.reservation_date::DATE <= $3::DATE' : 'rr.reservation_date::DATE = $2::DATE'})
              GROUP BY gl.id, gl.reservation_type, gl.event_type, gl.shareable_link_token, gl.expires_at, gl.owner_checked_in, gl.owner_checkin_time, rr.client_name, rr.id, rr.reservation_date, rr.reservation_time, rr.number_of_people, rr.origin, rr.table_number, rr.checked_in, rr.checkin_time, rr.status, rr.notes, u.name, ra.name
            `, guestListDateParams);
            console.log(`✅ Encontradas ${resultRestaurant.rows.length} guest lists de restaurant_reservations`);
            
            // DEBUG ESPECÍFICO: Verificar se há reservas no banco para este estabelecimento/data
            if (resultRestaurant.rows.length === 0) {
              const debugQuery = await this.pool.query(`
                SELECT 
                  COUNT(*) as total_reservations,
                  COUNT(CASE WHEN gl.id IS NOT NULL THEN 1 END) as reservas_com_guest_list,
                  COUNT(CASE WHEN gl.id IS NULL THEN 1 END) as reservas_sem_guest_list
                FROM restaurant_reservations rr
                LEFT JOIN guest_lists gl ON gl.reservation_id = rr.id AND gl.reservation_type = 'restaurant'
                WHERE rr.establishment_id = $1
                AND (${isReservaRooftop ? 'rr.reservation_date::DATE >= $2::DATE AND rr.reservation_date::DATE <= $3::DATE' : 'rr.reservation_date::DATE = $2::DATE'})
              `, guestListDateParams);
              
              console.log('🔍 [DEBUG] Diagnóstico de reservas:', {
                establishment_id: eventoInfo.establishment_id,
                data_evento: eventoInfo.data_evento,
                total_reservations: debugQuery.rows[0]?.total_reservations || 0,
                reservas_com_guest_list: debugQuery.rows[0]?.reservas_com_guest_list || 0,
                reservas_sem_guest_list: debugQuery.rows[0]?.reservas_sem_guest_list || 0
              });
              
              // Se há reservas mas sem guest_lists, logar algumas para debug
              if (debugQuery.rows[0]?.reservas_sem_guest_list > 0) {
                const reservasSemGuestList = await this.pool.query(`
                  SELECT rr.id, rr.client_name, rr.reservation_date, rr.reservation_time
                  FROM restaurant_reservations rr
                  LEFT JOIN guest_lists gl ON gl.reservation_id = rr.id AND gl.reservation_type = 'restaurant'
                  WHERE rr.establishment_id = $1
                  AND (${isReservaRooftop ? 'rr.reservation_date::DATE >= $2::DATE AND rr.reservation_date::DATE <= $3::DATE' : 'rr.reservation_date::DATE = $2::DATE'})
                  AND gl.id IS NULL
                  LIMIT 5
                `, guestListDateParams);
                
                console.log('📋 [DEBUG] Exemplos de reservas sem guest_list:', reservasSemGuestList.rows);
              }
            }
            
            // DEBUG: Verificar quantas large_reservations foram vinculadas
            const debugLargeReservations = await this.pool.query(`
              SELECT 
                COUNT(*) as total_reservations,
                COUNT(CASE WHEN evento_id = ${isReservaRooftop ? '$4' : '$3'} THEN 1 END) as vinculadas_ao_evento,
                COUNT(CASE WHEN evento_id IS NULL THEN 1 END) as sem_evento,
                COUNT(CASE WHEN evento_id IS NOT NULL AND evento_id != ${isReservaRooftop ? '$4' : '$3'} THEN 1 END) as vinculadas_outro_evento
              FROM large_reservations
              WHERE establishment_id = $1
              AND (${isReservaRooftop ? 'reservation_date::DATE >= $2::DATE AND reservation_date::DATE <= $3::DATE' : 'reservation_date::DATE = $2::DATE'})
            `, isReservaRooftop ? [...guestListDateParams, eventoId] : [eventoInfo.establishment_id, eventoInfo.data_evento, eventoId]);
            console.log('🔍 DEBUG - Status das large_reservations:', debugLargeReservations.rows[0]);
            
            // DEBUG: Verificar quantas large_reservations têm guest_lists
            const debugLargeGuestLists = await this.pool.query(`
              SELECT 
                COUNT(DISTINCT lr.id) as reservas_com_guest_list,
                COUNT(DISTINCT gl.id) as total_guest_lists
              FROM large_reservations lr
              LEFT JOIN guest_lists gl ON gl.reservation_id = lr.id AND gl.reservation_type = 'large'
              WHERE lr.establishment_id = $1
              AND (${isReservaRooftop ? 'lr.reservation_date::DATE >= $2::DATE AND lr.reservation_date::DATE <= $3::DATE' : 'lr.reservation_date::DATE = $2::DATE'})
              AND lr.evento_id = ${isReservaRooftop ? '$4' : '$3'}
            `, isReservaRooftop ? [...guestListDateParams, eventoId] : [eventoInfo.establishment_id, eventoInfo.data_evento, eventoId]);
            console.log('🔍 DEBUG - Guest lists de large_reservations disponíveis:', debugLargeGuestLists.rows[0]);
            
            // Query para listas vinculadas a large_reservations (listas criadas sem reserva de restaurante)
            // Busca apenas reservas vinculadas ao evento (a vinculação automática já foi feita acima)
            console.log('🔍 Buscando guest lists de large_reservations:', {
              establishment_id: eventoInfo.establishment_id,
              data_evento: eventoInfo.data_evento,
              evento_id: eventoId
            });
            const resultLarge = await this.pool.query(`
              SELECT 
                gl.id as guest_list_id,
                gl.reservation_type,
                gl.event_type,
                gl.shareable_link_token,
                gl.expires_at,
                gl.owner_checked_in,
                gl.owner_checkin_time,
                NULL::INTEGER as owner_checked_out,
                NULL::TIMESTAMP as owner_checkout_time,
                CASE WHEN gl.expires_at >= NOW() THEN 1 ELSE 0 END AS is_valid,
                lr.client_name as owner_name,
                lr.id as reservation_id,
                lr.reservation_date,
                lr.reservation_time,
                lr.number_of_people,
                lr.origin,
                NULL as table_number,
                CASE WHEN lr.status = 'CHECKED_IN' THEN 1 ELSE 0 END as reservation_checked_in,
                lr.check_in_time as reservation_checkin_time,
                COALESCE(CAST(u.name AS TEXT), 'Sistema') as created_by_name,
                NULL as area_name,
                COUNT(DISTINCT g.id) as total_guests,
                SUM(CASE WHEN g.checked_in = TRUE THEN 1 ELSE 0 END) as guests_checked_in
              FROM guest_lists gl
              INNER JOIN large_reservations lr ON gl.reservation_id = lr.id AND gl.reservation_type = 'large'
              LEFT JOIN users u ON lr.created_by = u.id
              LEFT JOIN guests g ON gl.id = g.guest_list_id
              WHERE lr.establishment_id = $1
              AND (${isReservaRooftop ? 'lr.reservation_date::DATE >= $2::DATE AND lr.reservation_date::DATE <= $3::DATE' : 'lr.reservation_date::DATE = $2::DATE'})
              GROUP BY gl.id, gl.reservation_type, gl.event_type, gl.shareable_link_token, gl.expires_at, gl.owner_checked_in, gl.owner_checkin_time, lr.client_name, lr.id, lr.reservation_date, lr.reservation_time, lr.number_of_people, lr.origin, lr.status, lr.check_in_time, u.name
            `, guestListDateParams);
            console.log(`✅ Encontradas ${resultLarge.rows.length} guest lists de large_reservations`);
            
            // DEBUG ESPECÍFICO: Verificar se há large_reservations no banco
            if (resultLarge.rows.length === 0) {
              const debugLargeQuery = await this.pool.query(`
                SELECT 
                  COUNT(*) as total_reservations,
                  COUNT(CASE WHEN gl.id IS NOT NULL THEN 1 END) as reservas_com_guest_list,
                  COUNT(CASE WHEN gl.id IS NULL THEN 1 END) as reservas_sem_guest_list
                FROM large_reservations lr
                LEFT JOIN guest_lists gl ON gl.reservation_id = lr.id AND gl.reservation_type = 'large'
                WHERE lr.establishment_id = $1
                AND (${isReservaRooftop ? 'lr.reservation_date::DATE >= $2::DATE AND lr.reservation_date::DATE <= $3::DATE' : 'lr.reservation_date::DATE = $2::DATE'})
              `, guestListDateParams);
              
              console.log('🔍 [DEBUG] Diagnóstico de large_reservations:', {
                establishment_id: eventoInfo.establishment_id,
                data_evento: eventoInfo.data_evento,
                total_reservations: debugLargeQuery.rows[0]?.total_reservations || 0,
                reservas_com_guest_list: debugLargeQuery.rows[0]?.reservas_com_guest_list || 0,
                reservas_sem_guest_list: debugLargeQuery.rows[0]?.reservas_sem_guest_list || 0
              });
            }
            
            // Combinar resultados
            guestListsResult = [...resultRestaurant.rows, ...resultLarge.rows];
            console.log(`📊 Resultados encontrados: ${resultRestaurant.rows.length} de restaurant_reservations, ${resultLarge.rows.length} de large_reservations`);
            
            // ATRIBUIR IMEDIATAMENTE após combinar resultados para garantir que seja sempre definido
            guestListsRestaurante = guestListsResult;
            console.log(`✅ [ATRIBUIÇÃO IMEDIATA] Guest lists atribuídas: ${guestListsRestaurante.length}`);
            
            // Notes já estão incluídos diretamente na query principal acima (rr.notes)
            
            // Ordenar por horário
            guestListsResult.sort((a, b) => {
              const timeA = a.reservation_time || '00:00:00';
              const timeB = b.reservation_time || '00:00:00';
              return timeA.localeCompare(timeB);
            });
            
          } catch (err) {
            // Fallback: se a coluna evento_id não existir, usa a query sem esse filtro
            console.log('⚠️ Erro ao buscar com evento_id, tentando sem filtro:', err.message);
            console.log('⚠️ Stack:', err.stack);
            
            // Query para restaurant_reservations (sem filtro de evento_id)
            const resultRestaurant = await this.pool.query(`
              SELECT 
                gl.id as guest_list_id,
                gl.reservation_type,
                gl.event_type,
                gl.shareable_link_token,
                gl.expires_at,
                gl.owner_checked_in,
                gl.owner_checkin_time,
                NULL::INTEGER as owner_checked_out,
                NULL::TIMESTAMP as owner_checkout_time,
                CASE WHEN gl.expires_at >= NOW() THEN 1 ELSE 0 END AS is_valid,
                rr.client_name as owner_name,
                rr.id as reservation_id,
                rr.reservation_date,
                rr.reservation_time,
                rr.number_of_people,
                rr.origin,
                rr.table_number,
                rr.checked_in as reservation_checked_in,
                rr.checkin_time as reservation_checkin_time,
                rr.status,
                rr.notes,
                COALESCE(CAST(u.name AS TEXT), 'Sistema') as created_by_name,
                ra.name as area_name,
                COUNT(DISTINCT g.id) as total_guests,
                SUM(CASE WHEN g.checked_in = TRUE THEN 1 ELSE 0 END) as guests_checked_in
              FROM guest_lists gl
              INNER JOIN restaurant_reservations rr ON gl.reservation_id = rr.id AND gl.reservation_type = 'restaurant'
              LEFT JOIN users u ON rr.created_by = u.id
              LEFT JOIN restaurant_areas ra ON rr.area_id = ra.id
              LEFT JOIN guests g ON gl.id = g.guest_list_id
              WHERE rr.establishment_id = $1
              AND (${isReservaRooftop ? 'rr.reservation_date::DATE >= $2::DATE AND rr.reservation_date::DATE <= $3::DATE' : 'rr.reservation_date::DATE = $2::DATE'})
              GROUP BY gl.id, gl.reservation_type, gl.event_type, gl.shareable_link_token, gl.expires_at, gl.owner_checked_in, gl.owner_checkin_time, rr.client_name, rr.id, rr.reservation_date, rr.reservation_time, rr.number_of_people, rr.origin, rr.table_number, rr.checked_in, rr.checkin_time, rr.status, rr.notes, u.name, ra.name
            `, guestListDateParams);
            
            // Query para large_reservations (sem filtro de evento_id)
            const resultLarge = await this.pool.query(`
              SELECT 
                gl.id as guest_list_id,
                gl.reservation_type,
                gl.event_type,
                gl.shareable_link_token,
                gl.expires_at,
                gl.owner_checked_in,
                gl.owner_checkin_time,
                NULL::INTEGER as owner_checked_out,
                NULL::TIMESTAMP as owner_checkout_time,
                CASE WHEN gl.expires_at >= NOW() THEN 1 ELSE 0 END AS is_valid,
                lr.client_name as owner_name,
                lr.id as reservation_id,
                lr.reservation_date,
                lr.reservation_time,
                lr.number_of_people,
                lr.origin,
                NULL as table_number,
                CASE WHEN lr.status = 'CHECKED_IN' THEN 1 ELSE 0 END as reservation_checked_in,
                lr.check_in_time as reservation_checkin_time,
                COALESCE(CAST(u.name AS TEXT), 'Sistema') as created_by_name,
                NULL as area_name,
                COUNT(DISTINCT g.id) as total_guests,
                SUM(CASE WHEN g.checked_in = TRUE THEN 1 ELSE 0 END) as guests_checked_in
              FROM guest_lists gl
              INNER JOIN large_reservations lr ON gl.reservation_id = lr.id AND gl.reservation_type = 'large'
              LEFT JOIN users u ON lr.created_by = u.id
              LEFT JOIN guests g ON gl.id = g.guest_list_id
              WHERE lr.establishment_id = $1
              AND (${isReservaRooftop ? 'lr.reservation_date::DATE >= $2::DATE AND lr.reservation_date::DATE <= $3::DATE' : 'lr.reservation_date::DATE = $2::DATE'})
              GROUP BY gl.id, gl.reservation_type, gl.event_type, gl.shareable_link_token, gl.expires_at, gl.owner_checked_in, gl.owner_checkin_time, lr.client_name, lr.id, lr.reservation_date, lr.reservation_time, lr.number_of_people, lr.origin, lr.status, lr.check_in_time, u.name
            `, guestListDateParams);
            
            // Combinar resultados
            guestListsResult = [...resultRestaurant.rows, ...resultLarge.rows];
            console.log(`📊 Resultados encontrados (fallback): ${resultRestaurant.rows.length} de restaurant_reservations, ${resultLarge.rows.length} de large_reservations`);
            
            // ATRIBUIR IMEDIATAMENTE após combinar resultados para garantir que seja sempre definido
            guestListsRestaurante = guestListsResult;
            console.log(`✅ [ATRIBUIÇÃO IMEDIATA FALLBACK] Guest lists atribuídas: ${guestListsRestaurante.length}`);
            
            // Notes já estão incluídos diretamente na query principal acima (rr.notes)
            
            // Ordenar por horário
            guestListsResult.sort((a, b) => {
              const timeA = a.reservation_time || '00:00:00';
              const timeB = b.reservation_time || '00:00:00';
              return timeA.localeCompare(timeB);
            });
          }
          
          // Garantir que guestListsRestaurante seja sempre atribuído (pode já ter sido atribuído acima)
          if (!guestListsRestaurante || guestListsRestaurante.length === 0) {
            guestListsRestaurante = guestListsResult;
          }
          console.log(`✅ Guest lists de reservas restaurante encontradas: ${guestListsRestaurante.length}`);
          
          // DEBUG ESPECÍFICO: Se não encontrou nada, verificar o que há no banco
          if (guestListsRestaurante.length === 0) {
            console.log('⚠️ [DEBUG] Nenhuma guest list encontrada. Verificando dados no banco...');
            const totalCheck = await this.pool.query(`
              SELECT 
                (SELECT COUNT(*) FROM restaurant_reservations WHERE establishment_id = $1 AND (${isReservaRooftop ? 'reservation_date::DATE >= $2::DATE AND reservation_date::DATE <= $3::DATE' : 'reservation_date::DATE = $2::DATE'})) as total_restaurant,
                (SELECT COUNT(*) FROM large_reservations WHERE establishment_id = $1 AND (${isReservaRooftop ? 'reservation_date::DATE >= $2::DATE AND reservation_date::DATE <= $3::DATE' : 'reservation_date::DATE = $2::DATE'})) as total_large,
                (SELECT COUNT(*) FROM guest_lists gl 
                 INNER JOIN restaurant_reservations rr ON gl.reservation_id = rr.id AND gl.reservation_type = 'restaurant'
                 WHERE rr.establishment_id = $1 AND (${isReservaRooftop ? 'rr.reservation_date::DATE >= $2::DATE AND rr.reservation_date::DATE <= $3::DATE' : 'rr.reservation_date::DATE = $2::DATE'})) as guest_lists_restaurant,
                (SELECT COUNT(*) FROM guest_lists gl 
                 INNER JOIN large_reservations lr ON gl.reservation_id = lr.id AND gl.reservation_type = 'large'
                 WHERE lr.establishment_id = $1 AND (${isReservaRooftop ? 'lr.reservation_date::DATE >= $2::DATE AND lr.reservation_date::DATE <= $3::DATE' : 'lr.reservation_date::DATE = $2::DATE'})) as guest_lists_large
            `, guestListDateParams);
            
            console.log('📊 [DEBUG] Resumo completo do banco:', totalCheck.rows[0]);
          }
          
          if (guestListsRestaurante.length > 0) {
            console.log('📋 Detalhes das guest lists encontradas:', guestListsRestaurante.slice(0, 5).map(gl => ({
              guest_list_id: gl.guest_list_id,
              owner_name: gl.owner_name,
              reservation_id: gl.reservation_id,
              reservation_date: gl.reservation_date,
              total_guests: gl.total_guests,
              guests_checked_in: gl.guests_checked_in,
              establishment_id: eventoInfo.establishment_id,
              data_evento: eventoInfo.data_evento
            })));
          } else {
            console.log('⚠️ Nenhuma guest list encontrada. Verificando possíveis causas...');
            // Verificar se há reservas no banco para este estabelecimento e data
            const checkReservations = await this.pool.query(`
              SELECT COUNT(*) as total
              FROM restaurant_reservations
              WHERE establishment_id = $1
              AND (${isReservaRooftop ? 'reservation_date::DATE >= $2::DATE AND reservation_date::DATE <= $3::DATE' : 'reservation_date::DATE = $2::DATE'})
            `, guestListDateParams);
            console.log('📊 Total de reservas no banco:', checkReservations.rows[0]?.total || 0);
            
            const checkGuestLists = await this.pool.query(`
              SELECT COUNT(*) as total
              FROM guest_lists gl
              INNER JOIN restaurant_reservations rr ON gl.reservation_id = rr.id AND gl.reservation_type = 'restaurant'
              WHERE rr.establishment_id = $1
              AND (${isReservaRooftop ? 'rr.reservation_date::DATE >= $2::DATE AND rr.reservation_date::DATE <= $3::DATE' : 'rr.reservation_date::DATE = $2::DATE'})
            `, guestListDateParams);
            console.log('📊 Total de guest lists no banco:', checkGuestLists.rows[0]?.total || 0);
          }
          
          // Buscar também reservas de restaurante SEM guest list (reservas simples)
          const reservasDateParamsMain = isReservaRooftop
            ? [eventoInfo.establishment_id, dateStart, dateEnd, eventoId]
            : [eventoInfo.establishment_id, eventoInfo.data_evento, eventoId];
          let reservasSemGuestList = [];
          try {
            const reservasSemGuestListResult = await this.pool.query(`
              SELECT 
                rr.id,
                'reserva_restaurante' as tipo,
                rr.client_name as responsavel,
                rr.origin as origem,
                rr.reservation_date,
                rr.reservation_time,
                rr.number_of_people,
                rr.table_number,
                ra.name as area_name,
                rr.checked_in,
                rr.checkin_time,
                rr.checked_out,
                rr.checkout_time,
                rr.status,
                rr.notes,
                NULL as admin_notes,
                0 as total_convidados,
                0 as convidados_checkin,
                NULL as guest_list_id
              FROM restaurant_reservations rr
              LEFT JOIN restaurant_areas ra ON rr.area_id = ra.id
              LEFT JOIN guest_lists gl ON gl.reservation_id = rr.id AND gl.reservation_type = 'restaurant'
              WHERE rr.establishment_id = $1
              AND (${isReservaRooftop ? 'rr.reservation_date::DATE >= $2::DATE AND rr.reservation_date::DATE <= $3::DATE' : 'rr.reservation_date::DATE = $2::DATE'})
              AND gl.id IS NULL
              AND (rr.evento_id = ${isReservaRooftop ? '$4' : '$3'} OR rr.evento_id IS NULL OR rr.evento_id = 0)
              ORDER BY rr.reservation_time ASC
            `, reservasDateParamsMain);
            
            reservasSemGuestList = reservasSemGuestListResult.rows;
            console.log(`✅ Reservas de restaurante SEM guest list encontradas: ${reservasSemGuestList.length}`);
            if (reservasSemGuestList.length > 0) {
              console.log('📋 Primeiras reservas sem guest list:', reservasSemGuestList.slice(0, 3).map(r => ({
                id: r.id,
                responsavel: r.responsavel,
                data: r.reservation_date,
                hora: r.reservation_time,
                client_name: r.responsavel, // Backend retorna client_name as responsavel
                guest_list_id: r.guest_list_id
              })));
              
              // Debug específico para Luis Felipe Martins
              const luisFelipe = reservasSemGuestList.find(r => 
                (r.responsavel && r.responsavel.toLowerCase().includes('luis')) ||
                (r.responsavel && r.responsavel.toLowerCase().includes('felipe')) ||
                (r.responsavel && r.responsavel.toLowerCase().includes('martins'))
              );
              if (luisFelipe) {
                console.log('🎯 [DEBUG] Reserva Luis Felipe Martins encontrada no backend:', {
                  id: luisFelipe.id,
                  responsavel: luisFelipe.responsavel,
                  data: luisFelipe.reservation_date,
                  guest_list_id: luisFelipe.guest_list_id,
                  establishment_id: eventoInfo.establishment_id,
                  data_evento: eventoInfo.data_evento
                });
              }
            }
          } catch (err) {
            console.error('❌ Erro ao buscar reservas sem guest list:', err);
            // Se der erro (provavelmente porque evento_id não existe), tentar sem o filtro
            try {
              const reservasSemGuestListResult = await this.pool.query(`
                SELECT 
                  rr.id,
                  'reserva_restaurante' as tipo,
                  rr.client_name as responsavel,
                  rr.origin as origem,
                  rr.reservation_date,
                  rr.reservation_time,
                  rr.number_of_people,
                  rr.table_number,
                  ra.name as area_name,
                  rr.checked_in,
                  rr.checkin_time,
                  rr.checked_out,
                  rr.checkout_time,
                  rr.status,
                  rr.notes,
                  NULL as admin_notes,
                  0 as total_convidados,
                  0 as convidados_checkin,
                  NULL as guest_list_id
                FROM restaurant_reservations rr
                LEFT JOIN restaurant_areas ra ON rr.area_id = ra.id
                LEFT JOIN guest_lists gl ON gl.reservation_id = rr.id AND gl.reservation_type = 'restaurant'
                WHERE rr.establishment_id = $1
                AND (${isReservaRooftop ? 'rr.reservation_date::DATE >= $2::DATE AND rr.reservation_date::DATE <= $3::DATE' : 'rr.reservation_date::DATE = $2::DATE'})
                AND gl.id IS NULL
                AND (rr.status NOT IN ('cancelled', 'CANCELADA') OR rr.status IS NULL)
                ORDER BY rr.reservation_time ASC
              `, guestListDateParams);
              
              reservasSemGuestList = reservasSemGuestListResult.rows;
              console.log(`✅ Reservas de restaurante SEM guest list encontradas (sem filtro evento_id): ${reservasSemGuestList.length}`);
            } catch (err2) {
              console.error('❌ Erro ao buscar reservas sem guest list (fallback):', err2);
              reservasSemGuestList = [];
            }
          }
          
          // Para compatibilidade: também retornar no formato antigo
          // Primeiro adicionar as reservas COM guest list
          reservasRestaurante = guestListsResult.map(gl => ({
            id: gl.reservation_id,
            tipo: 'reserva_restaurante',
            responsavel: gl.owner_name,
            origem: gl.origin,
            reservation_date: gl.reservation_date,
            reservation_time: gl.reservation_time,
            number_of_people: gl.number_of_people,
            table_number: gl.table_number,
            area_name: gl.area_name,
            checked_in: gl.reservation_checked_in,
            checkin_time: gl.reservation_checkin_time,
            status: gl.status || 'NOVA',
            notes: gl.notes || null,
            admin_notes: gl.admin_notes || null,
            total_convidados: gl.total_guests || 0,
            convidados_checkin: gl.guests_checked_in || 0,
            guest_list_id: gl.guest_list_id // Incluir guest_list_id para identificar reservas com guest list
          }));
          
          // Depois adicionar as reservas SEM guest list (já vêm com guest_list_id: NULL)
          reservasRestaurante = [...reservasRestaurante, ...reservasSemGuestList];
        } catch (err) {
          console.error('❌ Erro ao buscar guest_lists de reservas restaurante:', err);
          console.error('   Mensagem:', err.message);
          console.error('   Stack:', err.stack);
          // Em caso de erro, tentar buscar sem filtro de evento_id como fallback
          try {
            console.log('🔄 Tentando fallback: buscar todas as reservas do estabelecimento...');
            const fallbackResult = await this.pool.query(`
              SELECT 
                gl.id as guest_list_id,
                gl.reservation_type,
                gl.event_type,
                gl.shareable_link_token,
                gl.expires_at,
                gl.owner_checked_in,
                gl.owner_checkin_time,
                NULL::INTEGER as owner_checked_out,
                NULL::TIMESTAMP as owner_checkout_time,
                CASE WHEN gl.expires_at >= NOW() THEN 1 ELSE 0 END AS is_valid,
                rr.client_name as owner_name,
                rr.id as reservation_id,
                rr.reservation_date,
                rr.reservation_time,
                rr.number_of_people,
                rr.origin,
                rr.table_number,
                rr.checked_in as reservation_checked_in,
                rr.checkin_time as reservation_checkin_time,
                rr.status,
                rr.notes,
                COALESCE(CAST(u.name AS TEXT), 'Sistema') as created_by_name,
                ra.name as area_name,
                COUNT(DISTINCT g.id) as total_guests,
                SUM(CASE WHEN g.checked_in = TRUE THEN 1 ELSE 0 END) as guests_checked_in
              FROM guest_lists gl
              INNER JOIN restaurant_reservations rr ON gl.reservation_id = rr.id AND gl.reservation_type = 'restaurant'
              LEFT JOIN users u ON rr.created_by = u.id
              LEFT JOIN restaurant_areas ra ON rr.area_id = ra.id
              LEFT JOIN guests g ON gl.id = g.guest_list_id
              WHERE rr.establishment_id = $1
              AND rr.reservation_date::DATE = $2::DATE
              GROUP BY gl.id, gl.reservation_type, gl.event_type, gl.shareable_link_token, gl.expires_at, gl.owner_checked_in, gl.owner_checkin_time, rr.client_name, rr.id, rr.reservation_date, rr.reservation_time, rr.number_of_people, rr.origin, rr.table_number, rr.checked_in, rr.checkin_time, rr.status, rr.notes, u.name, ra.name
            `, [eventoInfo.establishment_id, eventoInfo.data_evento]);
            guestListsRestaurante = fallbackResult.rows;
            console.log(`✅ Fallback: ${guestListsRestaurante.length} guest lists encontradas`);
          } catch (fallbackErr) {
            console.error('❌ Erro no fallback também:', fallbackErr);
            guestListsRestaurante = [];
            reservasRestaurante = [];
          }
        }
      }

      // 8. Buscar convidados das reservas de restaurante
      // Só busca se tiver establishment_id e data_evento (não é evento semanal)
      let convidadosReservasRestaurante = [];
      if (eventoInfo.establishment_id && eventoInfo.data_evento) {
        const convEstRules = await establishmentRules.getEstablishmentRules(
          this.pool,
          eventoInfo.establishment_id,
        );
        const convIsReservaRooftop =
          establishmentRules.usesExtendedGuestListWindow(convEstRules);
        let convDateStart = eventoInfo.data_evento;
        let convDateEnd = eventoInfo.data_evento;
        if (convIsReservaRooftop) {
          const d = new Date(eventoInfo.data_evento + 'T12:00:00');
          const start = new Date(d);
          start.setDate(start.getDate() - 7);
          const end = new Date(d);
          end.setDate(end.getDate() + 30);
          convDateStart = start.toISOString().split('T')[0];
          convDateEnd = end.toISOString().split('T')[0];
        }
        const convidadosDateParams = convIsReservaRooftop
          ? [eventoInfo.establishment_id, convDateStart, convDateEnd]
          : [eventoInfo.establishment_id, eventoInfo.data_evento];
        try {
          console.log('🔍 Buscando convidados de reservas restaurante:', {
            establishment_id: eventoInfo.establishment_id,
            data_evento: eventoInfo.data_evento
          });
          
          const convidadosReservasRestauranteResult = await this.pool.query(`
            SELECT 
              g.id,
              'convidado_reserva_restaurante' as tipo,
              g.name as nome,
              g.whatsapp as telefone,
              NULL as data_nascimento,
              g.checked_in as status_checkin,
              g.checkin_time as data_checkin,
              g.entrada_tipo,
              g.entrada_valor,
              rr.client_name as responsavel,
              rr.origin as origem,
              rr.id as reserva_id
            FROM guests g
            INNER JOIN guest_lists gl ON g.guest_list_id = gl.id
            INNER JOIN restaurant_reservations rr ON gl.reservation_id = rr.id AND gl.reservation_type = 'restaurant'
            WHERE rr.establishment_id = $1
            AND (${convIsReservaRooftop ? 'rr.reservation_date::DATE >= $2::DATE AND rr.reservation_date::DATE <= $3::DATE' : 'rr.reservation_date::DATE = $2::DATE'})
            ORDER BY g.name ASC
          `, convidadosDateParams);
          
          convidadosReservasRestaurante = convidadosReservasRestauranteResult.rows;
          console.log(`✅ Convidados de reservas restaurante encontrados: ${convidadosReservasRestaurante.length}`);
          
          if (convidadosReservasRestaurante.length > 0) {
            console.log('📋 Primeiros convidados:', convidadosReservasRestaurante.slice(0, 3));
          } else {
            // Debug: verificar se há reservas no establishment/date
            const reservasDebugResult = await this.pool.query(`
              SELECT COUNT(*) as total FROM restaurant_reservations 
              WHERE establishment_id = $1 AND (${convIsReservaRooftop ? 'reservation_date::DATE >= $2::DATE AND reservation_date::DATE <= $3::DATE' : 'reservation_date::DATE = $2::DATE'})
            `, convidadosDateParams);
            console.log('🔍 Reservas no establishment/date:', reservasDebugResult.rows[0]?.total || 0);
            
            // Debug: verificar se há guest_lists para essas reservas
            const guestListsDebugResult = await this.pool.query(`
              SELECT COUNT(*) as total FROM guest_lists gl
              INNER JOIN restaurant_reservations rr ON gl.reservation_id = rr.id AND gl.reservation_type = 'restaurant'
              WHERE rr.establishment_id = $1 AND (${convIsReservaRooftop ? 'rr.reservation_date::DATE >= $2::DATE AND rr.reservation_date::DATE <= $3::DATE' : 'rr.reservation_date::DATE = $2::DATE'})
            `, convidadosDateParams);
            console.log('🔍 Guest lists encontradas:', guestListsDebugResult.rows[0]?.total || 0);
          }
        } catch (err) {
          console.error('❌ Erro ao buscar convidados de reservas restaurante:', err);
          convidadosReservasRestaurante = [];
        }
      } else {
        console.log('⚠️ Evento não possui establishment_id ou data_evento, pulando busca de convidados de reservas restaurante');
        console.log('⚠️ [DEBUG] Valores:', {
          establishment_id: eventoInfo.establishment_id,
          data_evento: eventoInfo.data_evento,
          evento_id: eventoId
        });
      }
      
      // Garantir que guestListsRestaurante sempre existe, mesmo que vazio
      if (!guestListsRestaurante) {
        guestListsRestaurante = [];
      }
      
      // Se não foi buscado (porque não tem establishment_id ou data_evento), garantir que seja array vazio
      if (guestListsRestaurante === undefined) {
        guestListsRestaurante = [];
      }
      
      console.log('📊 [FINAL] Resumo antes de retornar:', {
        evento_id: eventoId,
        guestListsRestaurante: guestListsRestaurante.length,
        reservasRestaurante: reservasRestaurante.length,
        establishment_id: eventoInfo.establishment_id,
        data_evento: eventoInfo.data_evento,
        hasEstablishmentId: !!eventoInfo.establishment_id,
        hasDataEvento: !!eventoInfo.data_evento,
        establishment_name: eventoInfo.establishment_name,
        sampleGuestList: guestListsRestaurante[0] ? {
          guest_list_id: guestListsRestaurante[0].guest_list_id,
          owner_name: guestListsRestaurante[0].owner_name,
          reservation_id: guestListsRestaurante[0].reservation_id
        } : null
      });
      
      // 9. Calcular estatísticas gerais
      const reservasMesa = reservasMesaResult.rows;
      const convidadosReservas = convidadosReservasResult.rows;
      const listasPromoters = listasPromotersResult.rows;
      const promoters = promotersResult.rows;
      
      const totalReservasMesa = reservasMesa.length;
      const totalConvidadosReservas = convidadosReservas.length;
      const checkinConvidadosReservas = convidadosReservas.filter(c => c.status === 'CHECK-IN').length;
      
      const totalPromoters = promoters.length;
      const totalConvidadosPromoters = listasPromoters.length;
      const checkinConvidadosPromoters = listasPromoters.filter(c => c.status_checkin === 'Check-in').length;
      
      const totalCamarotes = camarotes.length;
      const checkinCamarotes = camarotes.filter(c => c.checked_in === true || c.checked_in === 1).length;
      
      const totalReservasRestaurante = reservasRestaurante.length;
      const totalConvidadosReservasRestaurante = convidadosReservasRestaurante.length;
      const checkinConvidadosReservasRestaurante = convidadosReservasRestaurante.filter(c => c.status_checkin === true || c.status_checkin === 1).length;
      
      console.log('✅ Check-ins consolidados encontrados:');
      console.log(`   - Reservas de mesa: ${totalReservasMesa}`);
      console.log(`   - Convidados de reservas: ${totalConvidadosReservas} (${checkinConvidadosReservas} check-ins)`);
      console.log(`   - Reservas de restaurante: ${totalReservasRestaurante}`);
      console.log(`   - Convidados de reservas restaurante: ${totalConvidadosReservasRestaurante} (${checkinConvidadosReservasRestaurante} check-ins)`);
      console.log(`   - Promoters: ${totalPromoters}`);
      console.log(`   - Convidados de promoters: ${totalConvidadosPromoters} (${checkinConvidadosPromoters} check-ins)`);
      console.log(`   - Camarotes: ${totalCamarotes} (${checkinCamarotes} check-ins)`);
      
      // 9. Buscar atrações do evento
      let atracoes = [];
      try {
        const atracoesResult = await this.pool.query(`
          SELECT 
            id,
            nome_atracao,
            ambiente,
            horario_inicio,
            horario_termino
          FROM evento_atracoes
          WHERE evento_id = $1
          ORDER BY horario_inicio ASC
        `, [eventoId]);
        atracoes = atracoesResult.rows;
        console.log(`✅ Atrações encontradas: ${atracoes.length}`);
      } catch (err) {
        console.error('❌ Erro ao buscar atrações:', err);
        atracoes = [];
      }

      console.log('📊 Resumo final dos dados:', {
        reservasMesa: reservasMesa.length,
        convidadosReservas: convidadosReservas.length,
        reservasRestaurante: reservasRestaurante.length,
        convidadosReservasRestaurante: convidadosReservasRestaurante.length,
        promoters: promoters.length,
        convidadosPromoters: listasPromoters.length,
        camarotes: camarotes.length,
        atracoes: atracoes.length
      });

      // Garantir que guestListsRestaurante está definido e é um array
      if (!Array.isArray(guestListsRestaurante)) {
        console.warn('⚠️ [WARNING] guestListsRestaurante não é um array! Tipo:', typeof guestListsRestaurante);
        guestListsRestaurante = [];
      }
      
      console.log('🔍 [DEBUG ANTES DE RETORNAR] Verificando dados finais:', {
        guestListsRestaurante_length: guestListsRestaurante.length,
        guestListsRestaurante_isArray: Array.isArray(guestListsRestaurante),
        convidadosReservasRestaurante_length: convidadosReservasRestaurante.length
      });
      
      res.json({
        success: true,
        evento: eventoInfo,
        dados: {
          reservasMesa: reservasMesa,
          convidadosReservas: convidadosReservas,
          reservasRestaurante: reservasRestaurante,
          convidadosReservasRestaurante: convidadosReservasRestaurante,
          guestListsRestaurante: guestListsRestaurante || [],
          promoters: promoters,
          convidadosPromoters: listasPromoters,
          camarotes: camarotes,
          reservasAniversario: reservasAniversario,
          atracoes: atracoes
        },
        estatisticas: {
          totalReservasMesa,
          totalConvidadosReservas,
          checkinConvidadosReservas,
          totalReservasRestaurante,
          totalConvidadosReservasRestaurante,
          checkinConvidadosReservasRestaurante,
          totalPromoters,
          totalConvidadosPromoters,
          checkinConvidadosPromoters,
          totalCamarotes,
          checkinCamarotes,
          totalGeral: totalConvidadosReservas + totalConvidadosReservasRestaurante + totalConvidadosPromoters + camarotes.reduce((sum, c) => sum + c.total_convidados, 0),
          checkinGeral: checkinConvidadosReservas + checkinConvidadosReservasRestaurante + checkinConvidadosPromoters + camarotes.reduce((sum, c) => sum + c.convidados_checkin, 0)
        }
      });
    } catch (error) {
      console.error('❌ Erro ao buscar check-ins consolidados:', error);
      res.status(500).json({
        success: false,
        error: 'Erro ao buscar check-ins consolidados',
        details: error.message
      });
    }
  }

}

module.exports = EventosController;
