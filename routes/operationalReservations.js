'use strict';

const express = require('express');
const { assertCommercialTestPool } = require('../commercial/portalGuard');
const { readOperationsActor, placeInHouse, houseHasModule } = require('../commercial/houseBoundary');

function guard(pool) {
  return async function isolated(_req, res, next) {
    try {
      await assertCommercialTestPool(pool);
      return next();
    } catch (_error) {
      return res.status(404).json({ error: 'not_found' });
    }
  };
}

function reservationRow(row) {
  return {
    ...row,
    reservation_date: row.reservation_date instanceof Date
      ? row.reservation_date.toISOString().slice(0, 10)
      : String(row.reservation_date).slice(0, 10),
    reservation_time: String(row.reservation_time).slice(0, 8),
  };
}

function reservationsRouter(pool) {
  const router = express.Router();
  router.use(guard(pool));

  router.get('/', async (req, res, next) => {
    try {
      const actor = readOperationsActor(req.headers.authorization);
      if (!actor) return res.status(401).json({ error: 'sessao_invalida' });
      const establishmentId = Number(req.query.establishment_id);
      if (!(await placeInHouse(pool, actor, establishmentId))) {
        return res.json({ reservations: [] });
      }
      if (!(await houseHasModule(pool, actor, establishmentId, 'reservas'))) {
        return res.status(403).json({ error: 'modulo_nao_contratado' });
      }
      const rows = await pool.query(
        `SELECT r.*, a.name AS area_name
           FROM meu_backup_db.restaurant_reservations r
           LEFT JOIN meu_backup_db.restaurant_areas a ON a.id = r.area_id
          WHERE r.establishment_id = $1
          ORDER BY r.reservation_date, r.reservation_time, r.id`,
        [establishmentId],
      );
      res.json({ reservations: rows.rows.map(reservationRow) });
    } catch (error) { next(error); }
  });

  router.post('/', async (req, res, next) => {
    try {
      const actor = readOperationsActor(req.headers.authorization);
      if (!actor) return res.status(401).json({ error: 'sessao_invalida' });
      if (!(await placeInHouse(pool, actor, req.body?.establishment_id))) return res.status(403).json({ error: 'fora_da_casa' });
      if (!(await houseHasModule(pool, actor, req.body?.establishment_id, 'reservas'))) return res.status(403).json({ error: 'modulo_nao_contratado' });
      const saved = await writeReservation(pool, req.body || {});
      if (!saved) return res.status(400).json({ error: 'reserva_invalida' });
      res.status(201).json({ success: true, id: saved.id, reservation: saved });
    } catch (error) { next(error); }
  });

  router.put('/:id', async (req, res, next) => {
    try {
      const actor = readOperationsActor(req.headers.authorization);
      if (!actor) return res.status(401).json({ error: 'sessao_invalida' });
      if (!(await placeInHouse(pool, actor, req.body?.establishment_id))) return res.status(403).json({ error: 'fora_da_casa' });
      if (!(await houseHasModule(pool, actor, req.body?.establishment_id, 'reservas'))) return res.status(403).json({ error: 'modulo_nao_contratado' });
      const saved = await writeReservation(pool, req.body || {}, Number(req.params.id));
      if (!saved) return res.status(400).json({ error: 'reserva_invalida' });
      res.json({ success: true, reservation: saved });
    } catch (error) { next(error); }
  });

  router.delete('/:id', async (req, res, next) => {
    try {
      const actor = readOperationsActor(req.headers.authorization);
      if (!actor) return res.status(401).json({ error: 'sessao_invalida' });
      const owned = await pool.query(
        `SELECT r.id
           FROM meu_backup_db.restaurant_reservations r
           JOIN meu_backup_db.places p ON p.id = r.establishment_id
          WHERE r.id = $1 AND p.organization_id = $2`,
        [Number(req.params.id), actor.organization_id],
      );
      if (!owned.rows[0]) return res.status(403).json({ error: 'fora_da_casa' });
      await pool.query(`DELETE FROM meu_backup_db.restaurant_reservations WHERE id = $1`, [Number(req.params.id)]);
      res.json({ success: true });
    } catch (error) { next(error); }
  });

  return router;
}

async function writeReservation(pool, body, id) {
  const name = String(body.client_name || '').trim().slice(0, 160);
  const date = String(body.reservation_date || '');
  const time = String(body.reservation_time || '');
  const establishmentId = Number(body.establishment_id);
  const areaId = Number(body.area_id);
  const people = Number(body.number_of_people);
  if (!name || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}(:\d{2})?$/.test(time)) return null;
  if (!Number.isInteger(establishmentId) || !Number.isInteger(areaId) || !Number.isInteger(people) || people < 1) return null;
  const area = await pool.query(
    `SELECT id FROM meu_backup_db.restaurant_areas WHERE id = $1 AND establishment_id = $2`,
    [areaId, establishmentId],
  );
  if (!area.rows[0]) return null;
  const values = [
    name,
    body.client_phone || null,
    body.client_email || null,
    body.data_nascimento_cliente || null,
    date,
    time.length === 5 ? `${time}:00` : time,
    people,
    areaId,
    body.table_number || null,
    body.status || 'NOVA',
    body.origin || 'PESSOAL',
    body.notes || null,
    establishmentId,
    body.blocks_entire_area === true,
    body.area_display_name || null,
    body.event_type || null,
  ];
  const query = id
    ? `UPDATE meu_backup_db.restaurant_reservations
          SET client_name = $1, client_phone = $2, client_email = $3, data_nascimento_cliente = $4,
              reservation_date = $5, reservation_time = $6, number_of_people = $7, area_id = $8,
              table_number = $9, status = $10, origin = $11, notes = $12, establishment_id = $13,
              blocks_entire_area = $14, area_display_name = $15, event_type = $16
        WHERE id = $17
        RETURNING *`
    : `INSERT INTO meu_backup_db.restaurant_reservations
         (client_name, client_phone, client_email, data_nascimento_cliente, reservation_date,
          reservation_time, number_of_people, area_id, table_number, status, origin, notes,
          establishment_id, blocks_entire_area, area_display_name, event_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       RETURNING *`;
  const saved = await pool.query(query, id ? [...values, id] : values);
  return saved.rows[0] ? reservationRow(saved.rows[0]) : null;
}

function settingsRouter(pool) {
  const router = express.Router();
  router.use(guard(pool));
  router.get('/', async (req, res, next) => {
    try {
      const establishmentId = Number(req.query.establishment_id);
      let weekly = [];
      if (Number.isInteger(establishmentId) && establishmentId > 0) {
        const found = await pool.query(
          `SELECT s.payload
             FROM meu_backup_db.places p
             JOIN meu_backup_db.commercial_onboarding_steps s
               ON s.organization_id = p.organization_id
              AND s.flow_key = 'reservas'
              AND s.step_key = 'horarios'
              AND s.status = 'done'
            WHERE p.id = $1
            ORDER BY s.id DESC
            LIMIT 1`,
          [establishmentId],
        );
        const payload = found.rows[0]?.payload || {};
        const opens = String(payload.opensAt || '');
        const closes = String(payload.closesAt || '');
        if (/^\d{2}:\d{2}$/.test(opens) && /^\d{2}:\d{2}$/.test(closes) && closes > opens) {
          weekly = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
            weekday,
            is_open: true,
            start_time: opens,
            end_time: closes,
          }));
        }
      }
      res.json({
        success: true,
        policy: { allow_capacity_override: true, allow_outside_hours: weekly.length === 0, max_daily_people: null },
        weekly_settings: weekly,
        date_overrides: [],
      });
    } catch (error) { next(error); }
  });
  return router;
}

function emptyRouter(pool, payload) {
  const router = express.Router();
  router.use(guard(pool));
  router.get('/', (_req, res) => res.json(payload));
  return router;
}

module.exports = function operationalReservations(pool) {
  return {
    reservations: reservationsRouter(pool),
    large: emptyRouter(pool, { reservations: [] }),
    walkIns: emptyRouter(pool, { walkIns: [] }),
    waitlist: emptyRouter(pool, { waitlist: [] }),
    blocks: emptyRouter(pool, { success: true, blocks: [] }),
    settings: settingsRouter(pool),
    guestLists: emptyRouter(pool, { guestLists: [] }),
  };
};
