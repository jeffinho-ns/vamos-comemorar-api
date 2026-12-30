// Importa o Express
const fs = require('fs');
const express = require('express');
const bcryptjs = require('bcryptjs');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require("multer");
const path = require("path");
const authenticateToken = require('../middleware/auth');
const optionalAuth = require('../middleware/optionalAuth');
const tenantMiddleware = require('../tenancy/tenantMiddleware');
const {
  loadListFilterForRequest,
  sqlPlaceIsolation,
  ENABLED_MODULES_FOR_PLACE_SQL,
} = require('../tenancy/establishmentListIsolation');
const {
  resolveActorScope,
  canAccessOperationalEstablishment,
} = require('../tenancy/orgIsolation');
const { actorCanWriteLegacyMedia } = require('../services/establishmentMediaLegacyGuard');
const { resolvePlaceMedia } = require('../services/placesMediaPayload');
const router = express.Router();

const rootPath = path.resolve(__dirname, '..');
const upload = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, path.join(rootPath, 'uploads')),
        filename: (req, file, cb) => {
            const timestamp = Date.now();
            const ext = path.extname(file.originalname);
            const filename = `${timestamp}${ext}`; // Nomeia o arquivo como "timestamp.extensão"
            cb(null, filename);
        },
    }),
    limits: { fileSize: 20 * 1024 * 1024 },
});


const IMAGE_DIRECTORY = path.join(__dirname, 'uploads');

// Exporta uma função que aceita 'pool'
module.exports = (pool, upload) => {
    // Endpoint para criar um novo 'place' com logo e fotos
 // Endpoint para criar um novo 'place' com logo e fotos
router.post('/', authenticateToken, tenantMiddleware(), upload.fields([{ name: 'logo', maxCount: 1 }, { name: 'photos', maxCount: 10 }]), // Configura 'logo' e 'photos'
    async (req, res) => {
        if (!(await actorCanWriteLegacyMedia(pool, req))) {
            return res.status(403).json({ error: 'Acesso somente leitura.' });
        }
        console.log('Requisição recebida:', req.body);

        // Extrair dados do corpo da requisição
        const { 
            slug, name, email, description, street, number, latitude, longitude, status, visible, 
            commodities: commoditiesData // Recebe commodities como string JSON
        } = req.body;

        // Verificação de campos obrigatórios
        if (!slug || !name) {
            return res.status(400).json({ error: "Campos obrigatórios: slug e name" });
        }

        let commodities;
        let logo;
        let photos;
        try {
            ({ commodities, logo, photos } = resolvePlaceMedia(req));
        } catch (error) {
            return res.status(error.status || 400).json({ error: error.message || 'Payload de mídia inválido.' });
        }

        const organizationId = Number(req.tenant?.primaryOrganizationId);
        const scopedOrganizationId = Number.isFinite(organizationId) && organizationId > 0 ? organizationId : null;
        if (!req.user.is_super_admin && !scopedOrganizationId) {
            return res.status(403).json({ error: 'Organização ativa obrigatória para criar estabelecimento.' });
        }

        // Iniciar transação com o banco de dados
        let client;
        try {
            client = await pool.connect();
            await client.query('BEGIN');

            // Inserir dados do lugar ('place')
            const placeQuery = `
                INSERT INTO places (slug, name, email, description, logo, street, number, latitude, longitude, status, visible, organization_id)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id
            `;
            const placeData = [
                slug, name, email, description, logo, street, number, latitude, longitude, 
                status || 'active', visible !== undefined ? visible : 1, scopedOrganizationId
            ];

            await client.query('SAVEPOINT place_insert');
            let placeResult;
            try {
                placeResult = await client.query(placeQuery, placeData);
            } catch (insertErr) {
                if (!insertErr || insertErr.code !== '42703') throw insertErr;
                await client.query('ROLLBACK TO SAVEPOINT place_insert');
                placeResult = await client.query(
                    `INSERT INTO places (slug, name, email, description, logo, street, number, latitude, longitude, status, visible)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
                    [
                        slug, name, email, description, logo, street, number, latitude, longitude,
                        status || 'active', visible !== undefined ? visible : 1,
                    ]
                );
            }
            const placeId = placeResult.rows[0].id;

            // Inserir commodities relacionadas
            if (commodities.length > 0) {
                for (const c of commodities) {
                    await client.query(
                        'INSERT INTO commodities (place_id, icon, color, name, description) VALUES ($1, $2, $3, $4, $5)',
                        [placeId, c.icon, c.color, c.name, c.description]
                    );
                }
            }

            // Inserir fotos relacionadas
            if (photos.length > 0) {
                for (const p of photos) {
                    await client.query(
                        'INSERT INTO photos (place_id, photo, type, url) VALUES ($1, $2, $3, $4)',
                        [placeId, p.photo, p.type, p.url]
                    );
                }
            }

            // Commit da transação se tudo ocorreu bem
            await client.query('COMMIT');
            res.status(201).json({ message: "Place criado com sucesso", placeId });
        } catch (error) {
            if (client) await client.query('ROLLBACK').catch(() => {});
            console.error("Erro ao processar place:", error);
            res.status(500).json({ error: "Erro ao salvar o place no banco de dados" });
        } finally {
            if (client) client.release();
        }
    }
);


    // Atualização JSON do cadastro (endereço da empresa → places, establishments e bars).
router.patch('/:id', authenticateToken, tenantMiddleware(), async (req, res) => {
    const placeId = Number(req.params.id);
    if (!Number.isFinite(placeId) || placeId <= 0) {
        return res.status(400).json({ error: 'Estabelecimento inválido.' });
    }
    if (!(await actorCanWriteLegacyMedia(pool, req))) {
        return res.status(403).json({ error: 'Acesso somente leitura.' });
    }

    const actor = await resolveActorScope(pool, req.user);
    if (!canAccessOperationalEstablishment(actor, placeId)) {
        return res.status(404).json({ error: 'Lugar não encontrado' });
    }

    const { formatVenueAddress } = require('../services/venueAddress');
    const fields = formatVenueAddress(req.body);
    if (!fields.street && !fields.name && !fields.email) {
        return res.status(400).json({ error: 'Informe o endereço ou o nome do estabelecimento.' });
    }

    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        await client.query(
            `UPDATE places
                SET street = COALESCE(NULLIF($2, ''), street),
                    number = COALESCE($3, number),
                    email = COALESCE(NULLIF($4, ''), email),
                    name = COALESCE(NULLIF($5, ''), name)
              WHERE id = $1`,
            [placeId, fields.street, fields.numberInt, fields.email, fields.name],
        );
        await client.query(
            `UPDATE meu_backup_db.establishments
                SET street = COALESCE(NULLIF($2, ''), street),
                    number = COALESCE($3, number),
                    address = COALESCE(NULLIF($4, ''), address),
                    email = COALESCE(NULLIF($5, ''), email),
                    name = COALESCE(NULLIF($6, ''), name)
              WHERE legacy_place_id = $1`,
            [placeId, fields.street, fields.numberInt, fields.formatted, fields.email, fields.name],
        );
        await client.query(
            `UPDATE bars b
                SET address = COALESCE(NULLIF($2, ''), b.address),
                    name = COALESCE(NULLIF($3, ''), b.name)
               FROM meu_backup_db.establishments e
              WHERE e.legacy_place_id = $1
                AND e.legacy_bar_id = b.id`,
            [placeId, fields.formatted, fields.name],
        );
        await client.query('COMMIT');
        return res.json({
            success: true,
            street: fields.street,
            number: fields.number,
            address: fields.formatted,
        });
    } catch (error) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        console.error('Erro ao atualizar endereço do place:', error);
        return res.status(500).json({ error: 'Erro ao atualizar o estabelecimento.' });
    } finally {
        if (client) client.release();
    }
});

    //Rota para atualizar os dados do Places
  // Rota para atualizar os dados do Places
router.put('/:id', authenticateToken, tenantMiddleware(), upload.fields([{ name: 'logo', maxCount: 1 }, { name: 'photos', maxCount: 10 }]), 
async (req, res) => {
    const placeId = req.params.id; // Obter o ID do lugar a ser atualizado

    if (!(await actorCanWriteLegacyMedia(pool, req))) {
      return res.status(403).json({ error: 'Acesso somente leitura.' });
    }

    const actor = await resolveActorScope(pool, req.user);
    if (!canAccessOperationalEstablishment(actor, placeId)) {
      return res.status(404).json({ error: 'Lugar não encontrado' });
    }

    console.log('Requisição recebida:', req.body);

    // Extrair dados do corpo da requisição
    const { 
        slug, name, email, description, street, number, latitude, longitude, status, visible, 
        commodities: commoditiesData // Recebe commodities como string JSON
    } = req.body;

    // Verificação de campos obrigatórios
    if (!slug || !name) {
        return res.status(400).json({ error: "Campos obrigatórios: slug e name" });
    }

    let commodities;
    let logo;
    let photos;
    try {
        ({ commodities, logo, photos } = resolvePlaceMedia(req));
    } catch (error) {
        return res.status(error.status || 400).json({ error: error.message || 'Payload de mídia inválido.' });
    }

    // Iniciar transação com o banco de dados
    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');

        // Atualizar dados do lugar ('place')
        const placeQuery = `
            UPDATE places 
            SET slug = $1, name = $2, email = $3, description = $4, logo = COALESCE($5, logo), street = $6, number = $7, latitude = $8, longitude = $9, status = $10, visible = $11
            WHERE id = $12
        `;
        const placeData = [
            slug, name, email, description, logo, street, number, latitude, longitude, 
            status || 'active', visible !== undefined ? visible : 1, placeId
        ];

        await client.query(placeQuery, placeData);

        // Atualizar commodities relacionadas
        await client.query('DELETE FROM commodities WHERE place_id = $1', [placeId]);

        if (commodities.length > 0) {
            for (const c of commodities) {
                await client.query(
                    'INSERT INTO commodities (place_id, icon, color, name, description) VALUES ($1, $2, $3, $4, $5)',
                    [placeId, c.icon, c.color, c.name, c.description]
                );
            }
        }

        // Atualizar fotos relacionadas, se necessário
        if (photos.length > 0) {
            await client.query('DELETE FROM photos WHERE place_id = $1', [placeId]);
            for (const p of photos) {
                await client.query(
                    'INSERT INTO photos (place_id, photo, type, url) VALUES ($1, $2, $3, $4)',
                    [placeId, p.photo, p.type, p.url]
                );
            }
        }

        // Commit da transação se tudo ocorreu bem
        await client.query('COMMIT');

        // Recuperar todos os dados atualizados para retornar
        const updatedPlaceResult = await pool.query(`
            SELECT 
                p.id, p.slug, p.name, p.email, p.description, p.logo, p.street, p.number, 
                p.latitude, p.longitude, p.status, p.visible 
            FROM places p
            WHERE p.id = $1
        `, [placeId]);

        const updatedCommoditiesResult = await pool.query(`
            SELECT 
                place_id, id, icon, color, name, description 
            FROM commodities 
            WHERE place_id = $1
        `, [placeId]);

        const updatedPhotosResult = await pool.query(`
            SELECT 
                place_id, id, photo, type, url 
            FROM photos 
            WHERE place_id = $1
        `, [placeId]);

        // Formatar os dados atualizados
        const result = {
            ...updatedPlaceResult.rows[0],
            commodities: updatedCommoditiesResult.rows,
            photos: updatedPhotosResult.rows
        };

        res.status(200).json({ message: "Place atualizado com sucesso", place: result });
    } catch (error) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        console.error("Erro ao atualizar place:", error);
        res.status(500).json({ error: "Erro ao atualizar o place no banco de dados" });
    } finally {
        if (client) client.release();
    }
}
);









    // Rota para listar todos os lugares
// Rota para listar todos os lugares
router.get('/', optionalAuth, async (req, res) => {
    try {
      // Sem pool.connect() dedicado: evita checkout aninhado com loadListFilterForRequest
      // e libera conexões do pool imediatamente a cada SELECT.
      const {
        shouldReadFromEstablishments,
        listPlacesFromEstablishments,
      } = require('../services/establishmentLegacyAdapter');

      const listFilter = await loadListFilterForRequest(pool, req);
      if (listFilter.mode === 'context_required') {
        return res.status(409).json({
          success: false,
          error: 'context_required',
          organizationIds: listFilter.organizationIds,
        });
      }
      const isolation = sqlPlaceIsolation(listFilter, 1);

      // Estabelecimentos arquivados no Super Admin não aparecem em nenhuma listagem.
      // enabled_modules: NULL só para casa legado sem tenant; org SaaS usa o contrato da empresa.
      const placesResult = shouldReadFromEstablishments()
        ? { rows: await listPlacesFromEstablishments(pool, listFilter) }
        : await pool.query(
            `
          SELECT 
            p.id, p.slug, p.name, p.email, p.description, p.logo, p.street, p.number, 
            p.latitude, p.longitude, p.status, p.visible,
            (
              SELECT e.organization_id
              FROM meu_backup_db.establishments e
              WHERE e.legacy_place_id = p.id
              LIMIT 1
            ) AS organization_id,
            ${ENABLED_MODULES_FOR_PLACE_SQL}
          FROM places p
          WHERE NOT EXISTS (
            SELECT 1 FROM meu_backup_db.establishments e
             WHERE e.legacy_place_id = p.id AND e.status = 'archived'
          )
          ${isolation.sql}
        `,
            isolation.params,
          );

      const placeIds = placesResult.rows
        .map((p) => Number(p.id))
        .filter((n) => Number.isFinite(n) && n > 0);

      const [commoditiesResult, photosResult] = placeIds.length
        ? await Promise.all([
            pool.query(
              `SELECT place_id, id, icon, color, name, description
                 FROM commodities
                WHERE place_id = ANY($1::int[])`,
              [placeIds],
            ),
            pool.query(
              `SELECT place_id, id, photo, type, url
                 FROM photos
                WHERE place_id = ANY($1::int[])`,
              [placeIds],
            ),
          ])
        : [{ rows: [] }, { rows: [] }];

      const commoditiesByPlace = new Map();
      for (const row of commoditiesResult.rows) {
        const pid = Number(row.place_id);
        if (!commoditiesByPlace.has(pid)) commoditiesByPlace.set(pid, []);
        commoditiesByPlace.get(pid).push(row);
      }
      const photosByPlace = new Map();
      for (const row of photosResult.rows) {
        const pid = Number(row.place_id);
        if (!photosByPlace.has(pid)) photosByPlace.set(pid, []);
        photosByPlace.get(pid).push(row);
      }

      const formattedPlaces = placesResult.rows.map((place) => {
        const pid = Number(place.id);
        return {
          ...place,
          commodities: commoditiesByPlace.get(pid) || [],
          photos: photosByPlace.get(pid) || [],
        };
      });

      res.json({ data: formattedPlaces });
    } catch (error) {
      console.error('Erro ao listar locais:', error);
      res.status(500).json({ error: 'Erro ao listar locais' });
    }
  });

  
// Rota para buscar um lugar por ID
router.get('/:id', optionalAuth, async (req, res) => {
    try {
      const { id } = req.params;

      // Admin autenticado: só casas da própria org (público anônimo continua ok para vitrine).
      if (req.user && req.user.id) {
        const requested = Number(req.headers && req.headers['x-organization-id']);
        const scopedUser =
          Number.isFinite(requested) && requested > 0
            ? { ...req.user, active_organization_id: requested }
            : req.user;
        const listFilter = await loadListFilterForRequest(pool, { ...req, user: scopedUser });
        if (listFilter.mode === 'context_required') {
          return res.status(409).json({
            success: false,
            error: 'context_required',
            organizationIds: listFilter.organizationIds,
          });
        }
        const actor = await resolveActorScope(pool, scopedUser);
        if (!canAccessOperationalEstablishment(actor, id)) {
          return res.status(404).json({ error: 'Lugar não encontrado' });
        }
      }

      const {
        shouldReadFromEstablishments,
        getPlaceFromEstablishments,
      } = require('../services/establishmentLegacyAdapter');

      const placeRow = shouldReadFromEstablishments()
        ? await getPlaceFromEstablishments(pool, id)
        : (
            await pool.query(`
        SELECT 
          id, slug, name, email, description, logo, street, number, 
          latitude, longitude, status, visible 
        FROM places
        WHERE id = $1
      `, [id])
          ).rows[0];

      if (!placeRow) {
        return res.status(404).json({ error: 'Lugar não encontrado' });
      }

      const [commoditiesResult, photosResult] = await Promise.all([
        pool.query(
          `SELECT place_id, id, icon, color, name, description
             FROM commodities
            WHERE place_id = $1`,
          [id],
        ),
        pool.query(
          `SELECT place_id, id, photo, type, url
             FROM photos
            WHERE place_id = $1`,
          [id],
        ),
      ]);

      res.json({
        place: placeRow,
        commodities: commoditiesResult.rows,
        photos: photosResult.rows,
      });
    } catch (error) {
      console.error('Erro ao buscar lugar:', error);
      res.status(500).json({ error: 'Erro ao buscar lugar' });
    }
  });
  



// Endpoint para excluir um 'place' e seus dados relacionados (logo, commodities, fotos)
router.delete('/:id', authenticateToken, tenantMiddleware(), async (req, res) => {
    const { id } = req.params;
    if (!(await actorCanWriteLegacyMedia(pool, req))) {
      return res.status(403).json({ error: 'Acesso somente leitura.' });
    }

    const actor = await resolveActorScope(pool, req.user);
    if (!canAccessOperationalEstablishment(actor, id)) {
      return res.status(404).json({ error: 'Lugar não encontrado' });
    }

    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');

        // Excluir commodities relacionadas
        await client.query('DELETE FROM commodities WHERE place_id = $1', [id]);

        // Excluir fotos relacionadas
        await client.query('DELETE FROM photos WHERE place_id = $1', [id]);

        // Excluir o place
        await client.query('DELETE FROM places WHERE id = $1', [id]);

        // Commit da transação se tudo ocorreu bem
        await client.query('COMMIT');
        res.status(200).json({ message: "Place excluído com sucesso" });
    } catch (error) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        console.error("Erro ao excluir place:", error);
        res.status(500).json({ error: "Erro ao excluir o place" });
    } finally {
        if (client) client.release();
    }
});

  

    return router;
};