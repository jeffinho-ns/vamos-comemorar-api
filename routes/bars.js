const express = require('express');
const router = express.Router();
const optionalAuth = require('../middleware/optionalAuth');
const authenticateToken = require('../middleware/auth');
const tenantMiddleware = require('../tenancy/tenantMiddleware');
const {
  loadListFilterForRequest,
  sqlBarIsolation,
  ENABLED_MODULES_FOR_BAR_SQL,
} = require('../tenancy/establishmentListIsolation');
const {
  resolveActorScope,
  canAccessBarId,
} = require('../tenancy/orgIsolation');
const {
  actorCanWriteLegacyMedia,
  actorCanCreateHouse,
} = require('../services/establishmentMediaLegacyGuard');

module.exports = (pool) => {
    router.use(optionalAuth);
    // Rota para criar um novo estabelecimento
    router.post('/', authenticateToken, tenantMiddleware(), async (req, res) => {
        if (!(await actorCanWriteLegacyMedia(pool, req))) {
            return res.status(403).json({ error: 'Acesso somente leitura.' });
        }
        if (!(await actorCanCreateHouse(pool, req))) {
            return res.status(403).json({ error: 'Somente administrador da organização pode criar casas.' });
        }
        const { 
            name, slug, description, logoUrl, coverImageUrl, coverImages, address, rating, 
            reviewsCount, latitude, longitude, amenities, popupImageUrl,
            // ✨ Adicionados os novos campos
            facebook, instagram, whatsapp,
            partner_logos
        } = req.body;
        
        try {
            const ratingValue = rating ? parseFloat(rating) : null;
            const reviewsCountValue = reviewsCount ? parseInt(reviewsCount) : null;
            const latitudeValue = latitude ? parseFloat(latitude) : null;
            const longitudeValue = longitude ? parseFloat(longitude) : null;
            
            let coverImagesValue = '[]';
            if (coverImages) {
                if (Array.isArray(coverImages)) {
                    coverImagesValue = JSON.stringify(coverImages);
                } else if (typeof coverImages === 'string') {
                    coverImagesValue = coverImages;
                }
            }

            let partnerLogosValue = '[]';
            if (partner_logos) {
                if (Array.isArray(partner_logos)) {
                    partnerLogosValue = JSON.stringify(partner_logos.slice(0, 5));
                } else if (typeof partner_logos === 'string') {
                    partnerLogosValue = partner_logos;
                }
            }
            
            // ✨ Query de INSERT atualizada para incluir as novas colunas
            const result = await pool.query(
                'INSERT INTO bars (name, slug, description, logoUrl, coverImageUrl, coverImages, address, rating, reviewsCount, latitude, longitude, amenities, popupImageUrl, facebook, instagram, whatsapp, partner_logos) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id',
                [
                    name, slug, description, logoUrl, coverImageUrl, coverImagesValue, 
                    address, ratingValue, reviewsCountValue, latitudeValue, longitudeValue, 
                    JSON.stringify(amenities), popupImageUrl, 
                    // ✨ Adicionados os valores dos novos campos
                    facebook || null, instagram || null, whatsapp || null,
                    partnerLogosValue
                ]
            );
            
            const newBar = { id: result.rows[0].id, ...req.body };
            res.status(201).json(newBar);
        } catch (error) {
            console.error('Erro ao criar estabelecimento:', error);
            res.status(500).json({ error: 'Erro ao criar estabelecimento.' });
        }
    });

    // Função helper para normalizar campos do bar para camelCase
    const normalizeBarFields = (bar) => {
        const normalized = { ...bar };
        
        // Normalizar campos de imagem (PostgreSQL retorna em minúsculas)
        normalized.logoUrl = bar.logoUrl || bar.logourl || null;
        normalized.coverImageUrl = bar.coverImageUrl || bar.coverimageurl || null;
        normalized.popupImageUrl = bar.popupImageUrl || bar.popupimageurl || null;
        normalized.reviewsCount = bar.reviewsCount !== undefined ? bar.reviewsCount : (bar.reviewscount !== undefined ? bar.reviewscount : null);
        
        // Parse amenities se existir
        const amenitiesValue = bar.amenities || bar.Amenities;
        if (amenitiesValue) {
            try {
                normalized.amenities = typeof amenitiesValue === 'string' ? JSON.parse(amenitiesValue) : amenitiesValue;
            } catch (e) {
                normalized.amenities = [];
            }
        } else {
            normalized.amenities = [];
        }
        
        // Parse coverImages se existir
        const coverImagesValue = bar.coverImages || bar.coverimages;
        if (coverImagesValue) {
            try {
                normalized.coverImages = typeof coverImagesValue === 'string' ? JSON.parse(coverImagesValue) : coverImagesValue;
            } catch (e) {
                normalized.coverImages = [];
            }
        } else {
            normalized.coverImages = [];
        }

        const partnerLogosRaw = bar.partner_logos;
        if (partnerLogosRaw !== undefined && partnerLogosRaw !== null && partnerLogosRaw !== '') {
            try {
                normalized.partner_logos =
                    typeof partnerLogosRaw === 'string'
                        ? JSON.parse(partnerLogosRaw)
                        : partnerLogosRaw;
                if (!Array.isArray(normalized.partner_logos)) {
                    normalized.partner_logos = [];
                }
            } catch (e) {
                normalized.partner_logos = [];
            }
        } else {
            normalized.partner_logos = [];
        }
        
        // Remover campos duplicados em minúsculas
        delete normalized.logourl;
        delete normalized.coverimageurl;
        delete normalized.popupimageurl;
        delete normalized.reviewscount;
        delete normalized.coverimages;
        
        return normalized;
    };

    // Rota para listar todos os estabelecimentos
    router.get('/', optionalAuth, async (req, res) => {
        try {
            const {
                shouldReadFromEstablishments,
                listBarsFromEstablishments,
            } = require('../services/establishmentLegacyAdapter');

            const listFilter = await loadListFilterForRequest(pool, req);
            if (listFilter.mode === 'context_required') {
                return res.status(409).json({
                    success: false,
                    error: 'context_required',
                    organizationIds: listFilter.organizationIds,
                });
            }
            const isolation = sqlBarIsolation(listFilter, 1);

            // Estabelecimentos arquivados no Super Admin não aparecem em nenhuma listagem.
            const result = shouldReadFromEstablishments()
                ? { rows: await listBarsFromEstablishments(pool, listFilter) }
                : await pool.query(
                    `
                    SELECT b.*,
                      (
                        SELECT e.organization_id
                          FROM meu_backup_db.establishments e
                         WHERE e.legacy_bar_id = b.id
                         LIMIT 1
                      ) AS organization_id,
                      ${ENABLED_MODULES_FOR_BAR_SQL}
                    FROM bars b
                    WHERE NOT EXISTS (
                      SELECT 1 FROM meu_backup_db.establishments e
                       WHERE e.legacy_bar_id = b.id AND e.status = 'archived'
                    )
                    ${isolation.sql}
                `,
                    isolation.params,
                  );
            const barsFormatted = result.rows.map(bar => normalizeBarFields(bar));
            res.json(barsFormatted);
        } catch (error) {
            console.error('Erro ao listar estabelecimentos:', error);
            res.status(500).json({ error: 'Erro ao listar estabelecimentos.' });
        }
    });

    // Rota para buscar um estabelecimento específico
    router.get('/:id', async (req, res) => {
        const { id } = req.params;
        try {
            const {
                shouldReadFromEstablishments,
                getBarFromEstablishments,
            } = require('../services/establishmentLegacyAdapter');

            const barRow = shouldReadFromEstablishments()
                ? await getBarFromEstablishments(pool, id)
                : (
                    await pool.query('SELECT * FROM bars WHERE id = $1', [id])
                  ).rows[0];

            if (!barRow) {
                return res.status(404).json({ error: 'Estabelecimento não encontrado.' });
            }
            if (req.user) {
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
                if (!(await canAccessBarId(pool, actor, id))) {
                    return res.status(404).json({ error: 'Estabelecimento não encontrado.' });
                }
            }
            const bar = normalizeBarFields(barRow);
            res.json(bar);
        } catch (error) {
            console.error('Erro ao buscar estabelecimento:', error);
            res.status(500).json({ error: 'Erro ao buscar estabelecimento.' });
        }
    });

    // Rota para atualizar um estabelecimento
    router.put('/:id', authenticateToken, tenantMiddleware(), async (req, res) => {
        const { id } = req.params;
        if (!(await actorCanWriteLegacyMedia(pool, req))) {
            return res.status(403).json({ error: 'Acesso somente leitura.' });
        }
        const actor = await resolveActorScope(pool, req.user);
        if (!(await canAccessBarId(pool, actor, id))) {
            return res.status(404).json({ error: 'Estabelecimento não encontrado.' });
        }
        const { 
            name, slug, description, logoUrl, coverImageUrl, coverImages, address, rating, 
            reviewsCount, latitude, longitude, amenities, popupImageUrl,
            // ✨ Adicionados os novos campos
            facebook, instagram, whatsapp,
            partner_logos
        } = req.body;
        
        try {
            const ratingValue = rating ? parseFloat(rating) : null;
            const reviewsCountValue = reviewsCount ? parseInt(reviewsCount) : null;
            const latitudeValue = latitude ? parseFloat(latitude) : null;
            const longitudeValue = longitude ? parseFloat(longitude) : null;

            let coverImagesValue = '[]';
            if (coverImages) {
                if (Array.isArray(coverImages)) {
                    coverImagesValue = JSON.stringify(coverImages);
                } else if (typeof coverImages === 'string') {
                    coverImagesValue = coverImages;
                }
            }

            let partnerLogosValue = '[]';
            if (partner_logos) {
                if (Array.isArray(partner_logos)) {
                    partnerLogosValue = JSON.stringify(partner_logos.slice(0, 5));
                } else if (typeof partner_logos === 'string') {
                    partnerLogosValue = partner_logos;
                }
            }

            // ✨ Query de UPDATE atualizada para incluir as novas colunas
            await pool.query(
                'UPDATE bars SET name = $1, slug = $2, description = $3, logoUrl = $4, coverImageUrl = $5, coverImages = $6, address = $7, rating = $8, reviewsCount = $9, latitude = $10, longitude = $11, amenities = $12, popupImageUrl = $13, facebook = $14, instagram = $15, whatsapp = $16, partner_logos = $17 WHERE id = $18',
                [
                    name, slug, description, logoUrl, coverImageUrl, coverImagesValue, 
                    address, ratingValue, reviewsCountValue, latitudeValue, longitudeValue, 
                    JSON.stringify(amenities), popupImageUrl, 
                    // ✨ Adicionados os valores dos novos campos
                    facebook || null, instagram || null, whatsapp || null,
                    partnerLogosValue,
                    id
                ]
            );
            
            res.json({ message: 'Estabelecimento atualizado com sucesso.' });
        } catch (error) {
            console.error('Erro ao atualizar estabelecimento:', error);
            res.status(500).json({ error: 'Erro ao atualizar estabelecimento.' });
        }
    });

    // Rota para excluir um estabelecimento
    router.delete('/:id', authenticateToken, tenantMiddleware(), async (req, res) => {
        const { id } = req.params;
        try {
            if (!(await actorCanWriteLegacyMedia(pool, req))) {
                return res.status(403).json({ error: 'Acesso somente leitura.' });
            }
            const actor = await resolveActorScope(pool, req.user);
            if (!(await canAccessBarId(pool, actor, id))) {
                return res.status(404).json({ error: 'Estabelecimento não encontrado.' });
            }
            await pool.query('DELETE FROM bars WHERE id = $1', [id]);
            res.json({ message: 'Estabelecimento excluído com sucesso.' });
        } catch (error) {
            console.error('Erro ao excluir estabelecimento:', error);
            res.status(500).json({ error: 'Erro ao excluir estabelecimento.' });
        }
    });

    return router;
};
