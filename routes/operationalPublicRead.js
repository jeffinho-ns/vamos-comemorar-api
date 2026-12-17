'use strict';

const express = require('express');
const { assertCommercialTestPool } = require('../commercial/portalGuard');
const { readOperationsActor, barInHouse, itemInHouse } = require('../commercial/houseBoundary');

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

async function saveItem(pool, body, id) {
  const name = String(body.name || '').trim().slice(0, 80);
  const barId = Number(body.barId);
  const categoryId = Number(body.categoryId);
  const price = Number(body.price);
  if (!name || !Number.isInteger(barId) || !Number.isInteger(categoryId) || !Number.isFinite(price)) return null;
  const values = [
    name,
    String(body.description || ''),
    price,
    String(body.imageUrl || ''),
    categoryId,
    barId,
    body.subCategory ? String(body.subCategory).slice(0, 80) : null,
    Number(body.order) || 0,
  ];
  const query = id
    ? `UPDATE meu_backup_db.menu_items
          SET name = $1, description = $2, price = $3, imageurl = $4,
              categoryid = $5, barid = $6, subcategory = $7, "order" = $8
        WHERE id = $9
        RETURNING id`
    : `INSERT INTO meu_backup_db.menu_items
         (name, description, price, imageurl, categoryid, barid, subcategory, "order", visible)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,TRUE)
       RETURNING id`;
  const saved = await pool.query(query, id ? [...values, id] : values);
  return saved.rows[0] || null;
}

function cardapioRouter(pool) {
  const router = express.Router();
  router.use(guard(pool));

  router.get('/gallery/images', (_req, res) => {
    res.json({ data: [] });
  });

  router.get('/bars', async (req, res, next) => {
    try {
      const actor = readOperationsActor(req.headers.authorization);
      const rows = await pool.query(
        `SELECT id, name, slug, description, address
           FROM meu_backup_db.bars
          WHERE visible = TRUE
            AND ($1::int IS NULL OR organization_id = $1)
          ORDER BY id`,
        [actor ? actor.organization_id : null],
      );
      res.json(rows.rows.map((bar) => ({
        ...bar,
        logoUrl: '',
        coverImageUrl: '',
        coverImages: '[]',
        menu_display_style: 'normal',
        custom_seals: [],
        facebook: '',
        instagram: '',
        whatsapp: '',
      })));
    } catch (error) { next(error); }
  });

  router.get('/categories', async (_req, res, next) => {
    try {
      const rows = await pool.query(
        `SELECT id, name, barid AS "barId", "order"
           FROM meu_backup_db.menu_categories
          ORDER BY barid, "order"`,
      );
      res.json(rows.rows);
    } catch (error) { next(error); }
  });

  router.get('/items', async (req, res, next) => {
    try {
      const actor = readOperationsActor(req.headers.authorization);
      const barId = Number(req.query.barId);
      const rows = await pool.query(
        `SELECT i.id, i.name, i.description, i.price::float AS price,
                i.imageurl AS "imageUrl",
                i.categoryid AS "categoryId", i.barid AS "barId", i."order",
                i.subcategory AS "subCategory",
                c.name AS category,
                CASE WHEN i.visible THEN 1 ELSE 0 END AS visible
           FROM meu_backup_db.menu_items i
           JOIN meu_backup_db.menu_categories c ON c.id = i.categoryid
           JOIN meu_backup_db.bars b ON b.id = i.barid
          WHERE ($1::int IS NULL OR i.barid = $1)
            AND ($2::int IS NULL OR b.organization_id = $2)
          ORDER BY i."order", i.id`,
        [Number.isInteger(barId) && barId > 0 ? barId : null, actor ? actor.organization_id : null],
      );
      res.json(rows.rows);
    } catch (error) { next(error); }
  });

  router.post('/categories', async (req, res, next) => {
    try {
      const actor = readOperationsActor(req.headers.authorization);
      if (!actor) return res.status(401).json({ error: 'sessao_invalida' });
      const name = String(req.body?.name || '').trim().slice(0, 80);
      const barId = Number(req.body?.barId);
      if (!name || !Number.isInteger(barId)) return res.status(400).json({ error: 'categoria_invalida' });
      if (!(await barInHouse(pool, actor, barId))) return res.status(403).json({ error: 'fora_da_casa' });
      const inserted = await pool.query(
        `INSERT INTO meu_backup_db.menu_categories (barid, name, "order")
         VALUES ($1::int, $2::varchar, $3::int)
         RETURNING id, name, barid AS "barId", "order"`,
        [barId, name, Number(req.body?.order) || 0],
      );
      res.status(201).json(inserted.rows[0]);
    } catch (error) { next(error); }
  });

  router.post('/items', async (req, res, next) => {
    try {
      const actor = readOperationsActor(req.headers.authorization);
      if (!actor) return res.status(401).json({ error: 'sessao_invalida' });
      if (!(await barInHouse(pool, actor, req.body?.barId))) return res.status(403).json({ error: 'fora_da_casa' });
      const saved = await saveItem(pool, req.body || {});
      if (!saved) return res.status(400).json({ error: 'item_invalido' });
      res.status(201).json(saved);
    } catch (error) { next(error); }
  });

  router.put('/items/:id', async (req, res, next) => {
    try {
      const actor = readOperationsActor(req.headers.authorization);
      if (!actor) return res.status(401).json({ error: 'sessao_invalida' });
      if (!(await itemInHouse(pool, actor, req.params.id))) return res.status(403).json({ error: 'fora_da_casa' });
      if (!(await barInHouse(pool, actor, req.body?.barId))) return res.status(403).json({ error: 'fora_da_casa' });
      const saved = await saveItem(pool, req.body || {}, Number(req.params.id));
      if (!saved) return res.status(400).json({ error: 'item_invalido' });
      res.json(saved);
    } catch (error) { next(error); }
  });

  router.patch('/items/:id/visibility', async (req, res, next) => {
    try {
      const actor = readOperationsActor(req.headers.authorization);
      if (!actor) return res.status(401).json({ error: 'sessao_invalida' });
      if (!(await itemInHouse(pool, actor, req.params.id))) return res.status(403).json({ error: 'fora_da_casa' });
      const visible = req.body?.visible === false || req.body?.visible === 0 ? false : true;
      await pool.query(
        `UPDATE meu_backup_db.menu_items SET visible = $2 WHERE id = $1`,
        [Number(req.params.id), visible],
      );
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  router.delete('/items/:id', async (req, res, next) => {
    try {
      const actor = readOperationsActor(req.headers.authorization);
      if (!actor) return res.status(401).json({ error: 'sessao_invalida' });
      if (!(await itemInHouse(pool, actor, req.params.id))) return res.status(403).json({ error: 'fora_da_casa' });
      await pool.query(`UPDATE meu_backup_db.menu_items SET visible = FALSE WHERE id = $1`, [Number(req.params.id)]);
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  router.get('/items/trash', (_req, res) => res.json([]));
  router.get('/subcategories/category/:categoryId', (_req, res) => res.json([]));

  router.get('/bars/:id/item-likes', (_req, res) => {
    res.json({ counts: {}, liked: [] });
  });

  router.post('/bars/:id/item-likes/sync', (_req, res) => {
    res.json({ counts: {}, liked: [] });
  });

  return router;
}

function placesRouter(pool) {
  const router = express.Router();
  router.use(guard(pool));
  router.get('/', async (req, res, next) => {
    try {
      const actor = readOperationsActor(req.headers.authorization);
      const rows = await pool.query(
        `SELECT id, slug, name, email, description, logo, street, number, status, visible
           FROM meu_backup_db.places
          WHERE visible = TRUE AND status = 'active'
            AND ($1::int IS NULL OR organization_id = $1)
          ORDER BY id`,
        [actor ? actor.organization_id : null],
      );
      res.json({ data: rows.rows.map((place) => ({ ...place, commodities: [], photos: [] })) });
    } catch (error) { next(error); }
  });
  return router;
}

function areasRouter(pool) {
  const router = express.Router();
  router.use(guard(pool));
  router.get('/', async (req, res, next) => {
    try {
      const establishmentId = Number(req.query.establishment_id);
      const rows = await pool.query(
        `SELECT id, name, capacity_lunch, capacity_dinner, is_active, establishment_id
           FROM meu_backup_db.restaurant_areas
          WHERE is_active = TRUE AND establishment_id = $1
          ORDER BY name`,
        [establishmentId],
      );
      res.json({ success: true, areas: rows.rows });
    } catch (error) { next(error); }
  });
  return router;
}

function tablesRouter(pool) {
  const router = express.Router();
  router.use(guard(pool));
  router.get('/:areaId/availability', async (req, res, next) => {
    try {
      if (!req.query.date) return res.status(400).json({ success: false, error: 'date_obrigatoria' });
      const rows = await pool.query(
        `SELECT id, area_id, table_number, capacity, is_active, establishment_id
           FROM meu_backup_db.restaurant_tables
          WHERE area_id = $1 AND is_active = TRUE
          ORDER BY table_number`,
        [Number(req.params.areaId)],
      );
      res.json({
        success: true,
        date: req.query.date,
        area_id: Number(req.params.areaId),
        tables: rows.rows.map((table) => ({ ...table, is_reserved: false })),
      });
    } catch (error) { next(error); }
  });
  return router;
}

module.exports = function operationalPublicRead(pool) {
  return {
    cardapio: cardapioRouter(pool),
    places: placesRouter(pool),
    areas: areasRouter(pool),
    tables: tablesRouter(pool),
  };
};
