const express = require('express');
const router = express.Router();
const optionalAuth = require('../middleware/optionalAuth');
const authenticateToken = require('../middleware/auth');
const tenantMiddleware = require('../tenancy/tenantMiddleware');
const requireModule = require('../tenancy/requireModule');
const requirePermission = require('../tenancy/requirePermission');
const { logAction } = require('../middleware/actionLogger');
const { limiter60PerMin } = require('../middleware/rateLimiters');
const {
    requireLegacyMediaUser,
    requireLegacyMediaWrite,
    resolveActorBarIds,
    actorCanCreateHouse,
} = require('../services/establishmentMediaLegacyGuard');
const { escapeLikePattern } = require('../services/likePattern');
const { normalizePublicImagePath } = require('../services/publicImagePath');
const { normalizeSharedMediaFolder } = require('../services/establishmentMediaFolders');
const {
    resolveActorScope,
    canAccessOperationalEstablishment,
    resolveAccessibleBarIds,
    canAccessBarId,
    sqlEstablishmentInScope,
    sqlBarIdsInScope,
} = require('../tenancy/orgIsolation');
const {
    listPauseSchedules,
    createPauseSchedules,
    deletePauseSchedulesForScope,
    applySchedulesToMenuItems,
} = require('../services/menuPauseScheduleService');
const { resolveOrganizationIdForBar } = require('../services/menuOrganizationRepair');
const {
    findSubcategoryRef,
    renameSubcategory,
    buildSubcategoryPlaceholderInsert,
    isSubcategoryPlaceholderName,
} = require('../services/menuSubcategoryService');
const {
    listMenuHouses,
    updateMenuHouseSettings,
    assertSitioIlhaConfigAccess,
} = require('../services/cardapioMenuConfigService');
const {
    createMenuBackup,
    listMenuBackups,
    diffMenuBackup,
    restoreMenuBackup,
} = require('../services/cardapioBackupService');
const {
    listMenuItemLikes,
    setMenuItemLike,
    syncMenuItemLikes,
} = require('../services/menuItemLikesService');

module.exports = (pool) => {
    router.use(optionalAuth);
    router.use(require('../commercial/publicationGate').publicationMiddleware(pool, 'cardapio'));
    router.use(tenantMiddleware());
    router.use(requireModule('cardapio'));
    router.use((req, res, next) => {
        if (!req.user) return next();
        const perm = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)
            ? 'cardapio:update'
            : 'cardapio:read';
        return requirePermission(perm)(req, res, next);
    });

    async function assertBarInActorScope(req, res, barId) {
        if (!req.user) {
            res.status(401).json({ error: 'Não autenticado' });
            return false;
        }
        const actor = await resolveActorScope(pool, req.user);
        if (await canAccessBarId(pool, actor, barId)) {
            return true;
        }
        res.status(404).json({ error: 'Não encontrado' });
        return false;
    }

    async function assertMenuItemIdsInActorScope(req, res, ids) {
        if (!req.user) {
            res.status(403).json({ error: 'Não autenticado' });
            return false;
        }
        const unique = [...new Set((ids || []).map(Number).filter((n) => Number.isFinite(n) && n > 0))];
        if (!unique.length) {
            res.status(400).json({ error: 'itemIds é obrigatório.' });
            return false;
        }
        const { rows } = await pool.query(
            'SELECT id, barid FROM menu_items WHERE id = ANY($1::int[])',
            [unique],
        );
        if (rows.length !== unique.length) {
            res.status(404).json({ error: 'Não encontrado' });
            return false;
        }
        for (const row of rows) {
            if (!(await assertBarInActorScope(req, res, row.barid))) return false;
        }
        return true;
    }

    async function requireCardapioWrite(req, res, next) {
        if (!req.user) {
            return res.status(403).json({ message: 'Token é necessário', error: 'MISSING_TOKEN' });
        }
        if (req.user.is_super_admin === true || req.tenant?.isAdmin === true) return next();
        try {
            const orgIds = Array.isArray(req.tenant?.organizationIds)
                ? req.tenant.organizationIds.map(Number).filter((n) => Number.isFinite(n) && n > 0)
                : [];
            const activeOrg = Number(req.tenant?.primaryOrganizationId);
            const scopedOrgs = Number.isFinite(activeOrg) && activeOrg > 0 ? [activeOrg] : orgIds;
            const membership = await pool.query(
                `SELECT 1
                   FROM meu_backup_db.memberships m
                   JOIN meu_backup_db.role_permissions rp ON rp.role_id = m.role_id
                   JOIN meu_backup_db.permissions p ON p.id = rp.permission_id
                  WHERE m.user_id = $1 AND m.is_active = TRUE
                    AND p.key = 'cardapio:update'
                    AND ($2::int[] IS NULL OR m.organization_id = ANY($2::int[]))
                  LIMIT 1`,
                [req.user.id, scopedOrgs.length ? scopedOrgs : null],
            );
            if (membership.rows.length) return next();
        } catch (_) {
            /* RBAC pode não existir no legado */
        }
        try {
            const actor = await resolveActorScope(pool, req.user);
            const barIds = await resolveAccessibleBarIds(pool, actor);
            const ids = Array.isArray(barIds) ? barIds : (req.tenant?.establishmentIds || []);
            if (ids.length) {
                const uep = await pool.query(
                    `SELECT 1
                       FROM meu_backup_db.user_establishment_permissions
                      WHERE user_id = $1 AND is_active = TRUE AND establishment_id = ANY($2::int[])
                        AND (can_create_cardapio IS TRUE OR can_edit_cardapio IS TRUE)
                      LIMIT 1`,
                    [req.user.id, ids],
                );
                if (uep.rows.length) return next();
            }
        } catch (_) {
            /* UEP ausente */
        }
        return res.status(403).json({ error: 'Acesso somente leitura.' });
    }

    function isFeaturedFlag(value) {
        return value === true || value === 1 || value === '1' || value === 'true';
    }

    let priceRangeColumnsReady = false;

    function normalizeOptionalPrice(value) {
        if (value === undefined || value === null || value === '') return null;
        const amount = typeof value === 'number' ? value : parseFloat(String(value));
        return Number.isFinite(amount) ? amount : null;
    }

    function parseStoredMenuPrice(value) {
        if (value === undefined || value === null || value === '') return null;
        if (typeof value === 'number') {
            return Number.isFinite(value) && value > 0 ? value : null;
        }
        let text = String(value).trim().replace(/\s/g, '').replace(/^R\$\s?/i, '');
        if (!text) return null;
        if (text.includes(',') && text.includes('.')) {
            text = text.replace(/\./g, '').replace(',', '.');
        } else if (text.includes(',')) {
            text = text.replace(',', '.');
        }
        const amount = parseFloat(text);
        if (!Number.isFinite(amount) || amount <= 0) return null;
        return amount;
    }

    async function ensureMenuItemPriceRangeColumns(db) {
        if (priceRangeColumnsReady) return true;
        await db.query(`
            ALTER TABLE menu_items
                ADD COLUMN IF NOT EXISTS price_from NUMERIC(10, 2),
                ADD COLUMN IF NOT EXISTS price_to NUMERIC(10, 2)
        `);
        priceRangeColumnsReady = true;
        return true;
    }

    async function saveMenuItemPriceRange(client, itemId, body) {
        const hasFrom = Object.prototype.hasOwnProperty.call(body, 'priceFrom');
        const hasTo = Object.prototype.hasOwnProperty.call(body, 'priceTo');
        if (!hasFrom && !hasTo) return;
        if (!priceRangeColumnsReady) {
            await ensureMenuItemPriceRangeColumns(client);
        }
        const priceFrom = hasFrom ? parseStoredMenuPrice(body.priceFrom) : undefined;
        const priceTo = hasTo ? parseStoredMenuPrice(body.priceTo) : undefined;
        if (hasFrom && hasTo) {
            await client.query(
                'UPDATE menu_items SET price_from = $1, price_to = $2 WHERE id = $3',
                [priceFrom, priceTo, itemId],
            );
            return;
        }
        if (hasFrom) {
            await client.query('UPDATE menu_items SET price_from = $1 WHERE id = $2', [priceFrom, itemId]);
            return;
        }
        await client.query('UPDATE menu_items SET price_to = $1 WHERE id = $2', [priceTo, itemId]);
    }

    async function menuItemsHaveFeaturedColumn(db) {
        const result = await db.query(
            "SELECT 1 FROM information_schema.columns WHERE table_name = 'menu_items' AND column_name = 'featured' LIMIT 1",
        );
        return result.rows.length > 0;
    }

    async function saveMenuItemFeatured(client, itemId, featured) {
        if (featured === undefined) return;
        if (!(await menuItemsHaveFeaturedColumn(client))) return;
        await client.query('UPDATE menu_items SET featured = $1 WHERE id = $2', [
            isFeaturedFlag(featured),
            itemId,
        ]);
    }

    function toJsonbParam(value, fallback = null) {
        if (value === undefined || value === null || value === '') return fallback;
        if (typeof value === 'string') {
            try {
                JSON.parse(value);
                return value;
            } catch (_) {
                return fallback;
            }
        }
        try {
            return JSON.stringify(value);
        } catch (_) {
            return fallback;
        }
    }

    function toFiniteOrNull(value) {
        if (value === undefined || value === null || value === '') return null;
        const n = typeof value === 'number' ? value : parseFloat(String(value));
        return Number.isFinite(n) ? n : null;
    }

    function toIntOrNull(value) {
        if (value === undefined || value === null || value === '') return null;
        const n = typeof value === 'number' ? value : parseInt(String(value), 10);
        return Number.isFinite(n) ? n : null;
    }

    function emptyToNull(value) {
        if (value === undefined || value === null) return null;
        const s = String(value).trim();
        return s === '' ? null : s;
    }

    /**
     * URL pública de leitura no Firebase Storage (sem proxy da API).
     * Se FIREBASE_STORAGE_BUCKET não estiver definido, cai no proxy /public/images/.
     */
    function storageMediaUrl(apiBaseUrl, objectPath) {
        const bucket = process.env.FIREBASE_STORAGE_BUCKET;
        const p = String(objectPath || '').trim().replace(/^\/+/, '');
        if (!p) return null;
        if (bucket) {
            return `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encodeURIComponent(p)}?alt=media`;
        }
        const base = String(apiBaseUrl || '').replace(/\/+$/, '');
        return `${base}/public/images/${encodeURIComponent(p)}`;
    }

    function buildImageUrls(apiBaseUrl, filename) {
        const safe = String(filename || '').trim();
        if (!safe) return { thumbUrl: null, mediumUrl: null, fullUrl: null };

        const enc = (p) => storageMediaUrl(apiBaseUrl, p);

        // Novo padrão: *_full.webp / *_medium.webp / *_thumb.webp
        if (safe.endsWith('_full.webp')) {
            const base = safe.slice(0, -'_full.webp'.length);
            return {
                fullUrl: enc(`${base}_full.webp`),
                mediumUrl: enc(`${base}_medium.webp`),
                thumbUrl: enc(`${base}_thumb.webp`),
            };
        }

        // Legado: arquivo único. Tentamos convenção de sufixo antes da extensão.
        const m = safe.match(/^(.*)(\.[a-z0-9]+)$/i);
        if (m) {
            // Para não quebrar previews de imagens antigas (sem variantes geradas),
            // usamos o próprio arquivo como thumb/medium/full.
            return {
                fullUrl: enc(safe),
                mediumUrl: enc(safe),
                thumbUrl: enc(safe),
            };
        }

        return {
            fullUrl: enc(safe),
            mediumUrl: enc(safe),
            thumbUrl: enc(safe),
        };
    }
    function auditMenuItemSnapshot(row) {
        if (!row) return null;
        const snap = {
            id: row.id,
            name: row.name,
            description: row.description,
            price: row.price,
            categoryId: row.categoryid ?? row.categoryId,
            barId: row.barid ?? row.barId,
            subCategory: row.subcategory ?? row.subCategory,
            order: row.order,
        };
        if (row.visible !== undefined) snap.visible = row.visible;
        return snap;
    }
    // Função helper para extrair apenas o nome do arquivo da URL
    const extractFilename = (url) => {
        if (!url) return null;
        const urlStr = String(url);
        // Firebase Storage download URL: extrair o objectPath (decodificado) após /o/
        if (urlStr.includes('firebasestorage.googleapis.com')) {
            const match = urlStr.match(/\/o\/([^?]+)(?:\?|$)/);
            if (match && match[1]) {
                try {
                    return decodeURIComponent(match[1]);
                } catch {
                    return match[1];
                }
            }
        }
        // Se já é só o nome do arquivo (sem http/https ou /)
        if (!urlStr.includes('http') && !urlStr.includes('/')) {
            return urlStr.trim();
        }
        // Extrair nome do arquivo de URL completa
        const parts = urlStr.split('/');
        const filename = parts[parts.length - 1];
        // Remover query strings se houver
        return filename.split('?')[0].trim();
    };

    /**
     * Base pública da API (URLs absolutas de imagem no JSON).
     * Preferir PUBLIC_API_BASE_URL no Render/proxy; senão host da requisição.
     */
    function getPublicApiBaseUrl(req) {
        if (process.env.PUBLIC_API_BASE_URL) {
            return String(process.env.PUBLIC_API_BASE_URL).replace(/\/+$/, '');
        }
        const proto = req.get('x-forwarded-proto') || req.protocol;
        const host = req.get('x-forwarded-host') || req.get('host');
        return `${proto}://${host}`.replace(/\/+$/, '');
    }

    /**
     * Expande nome/arquivo solto para object path em cardapio/items (padrão do bucket no print).
     * - UUID + ext → cardapio/items/<uuid>.<ext>
     * - Nanoid 10 + .webp (ou _full/_medium/_thumb) → cardapio/items/<id>_full.webp etc.
     * - Path que já contém "/" → retorna como está
     */
    function expandBasenameToCardapioItemsObjectPath(basename) {
        const clean = String(basename || '').trim().replace(/^\/+/, '');
        if (!clean) return '';
        if (clean.includes('/')) return clean;

        const uuidFile =
            /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\.[a-z0-9]+)$/i.exec(
                clean,
            );
        if (uuidFile) {
            return `cardapio/items/${uuidFile[1]}${uuidFile[2]}`;
        }

        const nanoidVariants =
            /^([A-Z0-9]{10})((_full)|(_medium)|(_thumb))?(\.[a-z0-9]+)$/i.exec(clean);
        if (nanoidVariants) {
            const id = nanoidVariants[1];
            const explicitVariant = nanoidVariants[3];
            const ext = nanoidVariants[5] || '.webp';
            // Sem sufixo _full/_medium/_thumb no nome: manter extensão original (ex.: .jpeg legado).
            if (!explicitVariant) {
                return `cardapio/items/${id}${ext}`;
            }
            return `cardapio/items/${id}${explicitVariant}${ext}`;
        }

        return `cardapio/items/${clean}`;
    }

    /** Caminho canônico no bucket (ex.: cardapio/items/uuid.jpg) para deduplicar DB + Firebase. */
    function toGalleryObjectPath(value) {
        if (!value) return '';
        const urlStr = String(value).trim();
        if (!urlStr) return '';
        if (urlStr.includes('firebasestorage.googleapis.com')) {
            const match = urlStr.match(/\/o\/([^?]+)(?:\?|$)/);
            if (match && match[1]) {
                try {
                    return decodeURIComponent(match[1]).replace(/^\/+/, '');
                } catch {
                    return match[1].replace(/^\/+/, '');
                }
            }
        }
        const noQuery = urlStr.split('?')[0];
        if (noQuery.startsWith('http://') || noQuery.startsWith('https://')) {
            const parts = noQuery.split('/').filter(Boolean);
            const last = parts[parts.length - 1] || '';
            return toGalleryObjectPath(last);
        }
        const s = noQuery.replace(/^\/+/, '');
        if (s.startsWith('cardapio/items/')) return s;
        if (s.includes('/')) return s;
        return expandBasenameToCardapioItemsObjectPath(s);
    }

    /**
     * Normaliza imageUrl de menu_items para URL direta do Firebase (?alt=media) quando possível.
     * Mantém Cloudinary e outras URLs HTTP externas intactas.
     */
    function normalizeMenuItemImageUrlForPublic(apiBaseUrl, raw) {
        if (!raw || typeof raw !== 'string') return null;
        const trimmed = raw.trim();
        if (!trimmed) return null;

        const base = String(apiBaseUrl || '').replace(/\/+$/, '');
        const prefix = `${base}/public/images/`;

        if (isCloudinaryUrl(trimmed)) {
            const filename = extractFilename(trimmed);
            if (filename) {
                return storageMediaUrl(apiBaseUrl, expandBasenameToCardapioItemsObjectPath(filename));
            }
            return null;
        }

        if (trimmed.includes('firebasestorage.googleapis.com')) {
            const objectPath = extractFilename(trimmed);
            if (objectPath) {
                return `${base}/public/images/${encodeURIComponent(objectPath)}`;
            }
            return trimmed;
        }

        if (trimmed.includes('storage.googleapis.com')) {
            try {
                const url = new URL(trimmed);
                const parts = String(url.pathname || '')
                    .split('/')
                    .filter(Boolean);
                if (parts.length >= 2) {
                    const maybeBucket = parts[0];
                    const objectPath = decodeURIComponent(parts.slice(1).join('/'));
                    const configuredBucket = String(process.env.FIREBASE_STORAGE_BUCKET || '').trim();
                    if (!configuredBucket || maybeBucket === configuredBucket) {
                        return `${base}/public/images/${encodeURIComponent(objectPath)}`;
                    }
                }
            } catch (_) {
                // Mantém URL original em caso de parse inválido.
            }
            return trimmed;
        }

        if (trimmed.startsWith(prefix)) {
            let rest = trimmed.slice(prefix.length).split('?')[0];
            let decoded;
            try {
                decoded = decodeURIComponent(rest);
            } catch (_) {
                decoded = rest;
            }
            if (decoded.includes('/')) {
                return storageMediaUrl(base, decoded.replace(/^\/+/, ''));
            }
            return storageMediaUrl(base, expandBasenameToCardapioItemsObjectPath(decoded));
        }

        if (/^https?:\/\//i.test(trimmed)) {
            return trimmed;
        }

        return storageMediaUrl(base, expandBasenameToCardapioItemsObjectPath(trimmed));
    }

    // ============================================
    // ROTA DE GALERIA - DEVE VIR ANTES DE TODAS AS OUTRAS
    // ============================================
    
    // Rota para deletar imagem da galeria (verifica uso antes de deletar)
    // NOTA: Esta rota está obsoleta. Use /api/images/:imageId (DELETE) em routes/images.js
    // Mantida apenas para compatibilidade com código legado
    router.delete('/gallery/images/:filename', requireLegacyMediaUser, requireLegacyMediaWrite, async (req, res) => {
        try {
            const { filename } = req.params;
            {
                const scoped = await resolveActorBarIds(pool, req.user);
                if (Array.isArray(scoped.barIds)) {
                    if (!scoped.barIds.length) {
                        return res.status(404).json({ error: 'Imagem não encontrada' });
                    }
                    const likeFilename = escapeLikePattern(filename);
                    const owned = await pool.query(
                        `SELECT 1 FROM menu_items
                          WHERE deleted_at IS NULL AND barid = ANY($1::int[])
                            AND (imageurl = $2 OR imageurl LIKE '%' || $3 || '%' ESCAPE '\\')
                          LIMIT 1`,
                        [scoped.barIds, filename, likeFilename]
                    );
                    const ownedBar = owned.rows.length ? owned : await pool.query(
                        `SELECT 1 FROM bars
                          WHERE id = ANY($1::int[])
                            AND (logourl = $2 OR coverimageurl = $2 OR popupimageurl = $2
                              OR logourl LIKE '%' || $3 || '%' ESCAPE '\\'
                              OR coverimageurl LIKE '%' || $3 || '%' ESCAPE '\\'
                              OR popupimageurl LIKE '%' || $3 || '%' ESCAPE '\\')
                          LIMIT 1`,
                        [scoped.barIds, filename, likeFilename]
                    );
                    if (!ownedBar.rows.length) {
                        return res.status(404).json({ error: 'Imagem não encontrada' });
                    }
                }
            }
            
            console.log(`🗑️ [GALLERY] Tentando deletar imagem: ${filename}`);
            console.log(`⚠️ [GALLERY] Esta rota está obsoleta. Use /api/images/:imageId (DELETE) em vez disso.`);
            
            // Verificar se a imagem está sendo usada em menu_items
            const itemsUsingImage = await pool.query(`
                SELECT COUNT(*) as count
                FROM menu_items
                WHERE (imageurl = $1 OR imageurl LIKE '%' || $2 || '%' ESCAPE '\\')
                  AND deleted_at IS NULL
            `, [filename, escapeLikePattern(filename)]);
            
            const itemsCount = parseInt(itemsUsingImage.rows[0].count || 0);
            
            // Verificar se está sendo usada em bars
            const barsUsingImage = await pool.query(`
                SELECT COUNT(*) as count
                FROM bars
                WHERE logourl = $1 OR logourl LIKE '%' || $2 || '%' ESCAPE '\\'
                   OR coverimageurl = $1 OR coverimageurl LIKE '%' || $2 || '%' ESCAPE '\\'
                   OR popupimageurl = $1 OR popupimageurl LIKE '%' || $2 || '%' ESCAPE '\\'
            `, [filename, escapeLikePattern(filename)]);
            
            const barsCount = parseInt(barsUsingImage.rows[0].count || 0);
            
            const totalUsage = itemsCount + barsCount;
            
            if (totalUsage > 0) {
                return res.status(400).json({
                    error: 'Não é possível deletar esta imagem.',
                    message: `Esta imagem está sendo usada em ${totalUsage} lugar(es). Remova a imagem dos itens/bares antes de deletá-la.`,
                    usage: {
                        items: itemsCount,
                        bars: barsCount,
                        total: totalUsage
                    }
                });
            }
            
            // Deletar registro em cardapio_images (se existir) e tentar deletar do Storage (Firebase)
            // Para compatibilidade, aceitamos tanto filename (objectPath) quanto URL completa.
            const firebaseStorage = require('../services/firebaseStorageAdminService');
            const encodedPath = encodeURIComponent(filename).replace(/%2F/g, '%2F'); // manter compatível
            
            // Buscar registro no banco (priorizar match exato)
            const imgResult = await pool.query(
                `SELECT id, filename, url FROM cardapio_images 
                 WHERE filename = $1 OR url = $1
                 LIMIT 1`,
                [filename]
            );

            if (imgResult.rows.length > 0) {
                const img = imgResult.rows[0];

                // Checar uso por URL e por path (quando aparece URL encoded)
                const targetUrl = img.url;
                const encodedObjPath = encodeURIComponent(img.filename || filename);
                const likeEncoded = escapeLikePattern(encodedObjPath);
                const likeName = escapeLikePattern(filename);

                const itemsUsingImage = await pool.query(`
                    SELECT COUNT(*) as count
                    FROM menu_items
                    WHERE (
                        (imageurl = $1) OR
                        (imageurl LIKE '%' || $2 || '%' ESCAPE '\\') OR
                        (imageurl LIKE '%' || $3 || '%' ESCAPE '\\')
                    )
                      AND deleted_at IS NULL
                `, [targetUrl, likeEncoded, likeName]);
                
                const itemsCount = parseInt(itemsUsingImage.rows[0].count || 0);

                const barsUsingImage = await pool.query(`
                    SELECT COUNT(*) as count
                    FROM bars
                    WHERE (
                        (logourl = $1 OR logourl LIKE '%' || $2 || '%' ESCAPE '\\' OR logourl LIKE '%' || $3 || '%' ESCAPE '\\')
                        OR (coverimageurl = $1 OR coverimageurl LIKE '%' || $2 || '%' ESCAPE '\\' OR coverimageurl LIKE '%' || $3 || '%' ESCAPE '\\')
                        OR (popupimageurl = $1 OR popupimageurl LIKE '%' || $2 || '%' ESCAPE '\\' OR popupimageurl LIKE '%' || $3 || '%' ESCAPE '\\')
                    )
                `, [targetUrl, likeEncoded, likeName]);

                const barsCount = parseInt(barsUsingImage.rows[0].count || 0);
                const totalUsage2 = itemsCount + barsCount;

                if (totalUsage2 > 0) {
                    return res.status(400).json({
                        error: 'Não é possível deletar esta imagem.',
                        message: `Esta imagem está sendo usada em ${totalUsage2} lugar(es). Remova a imagem dos itens/bares antes de deletá-la.`,
                        usage: { items: itemsCount, bars: barsCount, total: totalUsage2 }
                    });
                }

                await pool.query('DELETE FROM cardapio_images WHERE id = $1', [img.id]);
                try {
                    await firebaseStorage.deleteByUrlOrPath(img.filename || img.url);
                } catch (e) {
                    console.warn('⚠️ [GALLERY] Falha ao deletar do Firebase Storage:', e.message);
                }

                return res.json({ success: true, message: 'Imagem deletada com sucesso', filename: img.filename, imageId: img.id });
            }

            // Se não achou em cardapio_images, ainda podemos deletar do Firebase Storage
            // se a imagem NÃO estiver sendo usada e se o "filename" for um objectPath válido.
            const encodedObjPath = encodeURIComponent(filename);
            const itemsUsingByPath = await pool.query(`
                SELECT COUNT(*) as count
                FROM menu_items
                WHERE (
                    imageurl LIKE '%' || $1 || '%' ESCAPE '\\'
                    OR imageurl = $2
                )
                  AND deleted_at IS NULL
            `, [escapeLikePattern(encodedObjPath), filename]);
            const itemsCount2 = parseInt(itemsUsingByPath.rows[0].count || 0);

            const barsUsingByPath = await pool.query(`
                SELECT COUNT(*) as count
                FROM bars
                WHERE (
                    logourl LIKE '%' || $1 || '%' ESCAPE '\\' OR logourl = $2
                    OR coverimageurl LIKE '%' || $1 || '%' ESCAPE '\\' OR coverimageurl = $2
                    OR popupimageurl LIKE '%' || $1 || '%' ESCAPE '\\' OR popupimageurl = $2
                )
            `, [escapeLikePattern(encodedObjPath), filename]);
            const barsCount2 = parseInt(barsUsingByPath.rows[0].count || 0);
            const totalUsage3 = itemsCount2 + barsCount2;

            if (totalUsage3 > 0) {
                return res.status(400).json({
                    error: 'Não é possível deletar esta imagem.',
                    message: `Esta imagem está sendo usada em ${totalUsage3} lugar(es). Remova a imagem dos itens/bares antes de deletá-la.`,
                    usage: { items: itemsCount2, bars: barsCount2, total: totalUsage3 }
                });
            }

            try {
                await firebaseStorage.deleteByUrlOrPath(filename);
                return res.json({
                    success: true,
                    message: 'Imagem deletada do Firebase Storage (sem registro em cardapio_images).',
                    filename
                });
            } catch (e) {
                return res.status(404).json({
                    error: 'Imagem não encontrada em cardapio_images',
                    filename,
                    message: 'A imagem não está registrada na galeria (cardapio_images) e não foi possível deletar do Firebase Storage.',
                    details: e.message
                });
            }
            
        } catch (error) {
            console.error('❌ [GALLERY] Erro ao deletar imagem da galeria:', error);
            res.status(500).json({ 
                error: 'Erro ao deletar imagem da galeria.', 
                details: error.message 
            });
        }
    });
    
    router.get('/gallery/images', limiter60PerMin, requireLegacyMediaUser, async (req, res) => {
        try {
            console.log('🖼️ [GALLERY] Endpoint chamado - Buscando imagens da galeria...');
            const images = [];
            const imageMap = new Map(); // Para evitar duplicatas e rastrear data mais recente
            const apiBaseUrl = `${req.protocol}://${req.get('host')}`;
            const page = Math.max(parseInt(String(req.query.page || '1'), 10) || 1, 1);
            const limitRaw = parseInt(String(req.query.limit || '30'), 10) || 30;
            const limit = Math.min(Math.max(limitRaw, 1), 2000);
            const scoped = await resolveActorBarIds(pool, req.user);
            const scopedBarIds = scoped.barIds;
            const scopedOrgIds = scoped.organizationIds;
            if (Array.isArray(scopedBarIds) && !scopedBarIds.length) {
                return res.json({ data: [], page, limit, total: 0, totalPages: 1, images: [], success: true });
            }

            // Buscar imagens da tabela cardapio_images (mais recentes primeiro)
            // Usar try-catch para caso a tabela não exista ou tenha problemas
            let cardapioImagesResult = { rows: [] };
            try {
                cardapioImagesResult = Array.isArray(scopedBarIds)
                    ? await pool.query(`
                    SELECT 
                        id,
                        filename,
                        url,
                        uploaded_at as created_at,
                        'cardapio_image' as source_type,
                        'general' as image_type
                    FROM cardapio_images
                    WHERE filename IS NOT NULL 
                      AND filename != ''
                      AND filename != ' '
                      AND filename != 'null'
                      AND (
                        (
                          organization_id = ANY($1::int[])
                          AND (bar_id IS NULL OR bar_id = ANY($2::int[]))
                        )
                        OR (
                          organization_id IS NULL
                          AND bar_id = ANY($2::int[])
                        )
                      )
                    ORDER BY uploaded_at DESC
                `, [scopedOrgIds && scopedOrgIds.length ? scopedOrgIds : [-1], scopedBarIds])
                    : await pool.query(`
                    SELECT 
                        id,
                        filename,
                        url,
                        uploaded_at as created_at,
                        'cardapio_image' as source_type,
                        'general' as image_type
                    FROM cardapio_images
                    WHERE filename IS NOT NULL 
                      AND filename != ''
                      AND filename != ' '
                      AND filename != 'null'
                    ORDER BY uploaded_at DESC
                `);
            } catch (cardapioError) {
                console.warn('⚠️ [GALLERY] Erro ao buscar de cardapio_images (tabela pode não existir):', cardapioError.message);
                if (cardapioError && cardapioError.code === '42703' && Array.isArray(scopedBarIds)) {
                    // Sem colunas de tenant, entity_id sozinho vaza casa de outra org.
                    cardapioImagesResult = { rows: [] };
                }
            }

            console.log(`📊 [GALLERY] Encontradas ${cardapioImagesResult.rows.length} imagens na tabela cardapio_images`);

            // Índice para lookup rápido (evita .find O(n²))
            const cardapioImagesByFilename = new Map();
            cardapioImagesResult.rows.forEach((row) => {
                if (row?.filename) cardapioImagesByFilename.set(row.filename, row);
            });

            cardapioImagesResult.rows.forEach(row => {
                const filename = row.filename;
                if (filename && filename !== 'null' && filename.trim() !== '') {
                    const urls = buildImageUrls(apiBaseUrl, filename);
                    imageMap.set(filename, {
                        imageId: row.id,
                        filename: filename,
                        // Não retornar URL com token do Firebase para evitar scraping/hotlinking.
                        // Em vez disso, expor um endpoint proxy com cache forte.
                        url: urls.thumbUrl,
                        thumbUrl: urls.thumbUrl,
                        mediumUrl: urls.mediumUrl,
                        fullUrl: urls.fullUrl,
                        sourceType: row.source_type,
                        imageType: row.image_type,
                        usageCount: 0,
                        createdAt: row.created_at,
                        isFromCardapioImages: true
                    });
                }
            });

            // Buscar imagens de menu_items
            const itemsResult = Array.isArray(scopedBarIds)
                ? await pool.query(`
                SELECT DISTINCT 
                    imageurl,
                    'menu_item' as source_type,
                    'item' as image_type,
                    COUNT(*) as usage_count,
                    MIN(id) as first_item_id
                FROM menu_items
                WHERE imageurl IS NOT NULL 
                  AND imageurl != ''
                  AND imageurl != ' '
                  AND imageurl != 'null'
                  AND (deleted_at IS NULL)
                  AND barid = ANY($1::int[])
                GROUP BY imageurl
                ORDER BY imageurl
            `, [scopedBarIds])
                : await pool.query(`
                SELECT DISTINCT 
                    imageurl,
                    'menu_item' as source_type,
                    'item' as image_type,
                    COUNT(*) as usage_count,
                    MIN(id) as first_item_id
                FROM menu_items
                WHERE imageurl IS NOT NULL 
                  AND imageurl != ''
                  AND imageurl != ' '
                  AND imageurl != 'null'
                  AND (deleted_at IS NULL)
                GROUP BY imageurl
                ORDER BY imageurl
            `);

            console.log(`📊 [GALLERY] Encontrados ${itemsResult.rows.length} itens com imagens`);

            const safeGalleryDirectUrl = (rawValue) => {
                if (!rawValue || typeof rawValue !== 'string') return null;
                const trimmed = rawValue.trim();
                if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) return null;
                if (isCloudinaryUrl(trimmed)) return null;
                return trimmed;
            };

            itemsResult.rows.forEach(row => {
                const rawValue = row.imageurl ? String(row.imageurl).trim() : '';
                const filename = extractFilename(rawValue);
                const directUrl = safeGalleryDirectUrl(rawValue);

                if (filename && filename !== 'null' && filename.trim() !== '') {
                    if (imageMap.has(filename)) {
                        // Atualizar contagem de uso
                        const existing = imageMap.get(filename);
                        existing.usageCount = (existing.usageCount || 0) + parseInt(row.usage_count);
                        existing.firstItemId = row.first_item_id;
                        // Se já temos uma URL direta (Firebase), preservar
                        if (!existing.url && directUrl) {
                            existing.url = directUrl;
                        }
                    } else {
                        // Buscar URL completa na tabela cardapio_images se existir, ou usar proxy/Firebase
                        let finalUrl = directUrl;
                        const cardapioImage = cardapioImagesByFilename.get(filename);
                        const objectPath = expandBasenameToCardapioItemsObjectPath(filename);
                        const urls = buildImageUrls(apiBaseUrl, objectPath);
                        if (!finalUrl) finalUrl = urls.thumbUrl;
                        
                        // Adicionar nova imagem
                        imageMap.set(filename, {
                            imageId: cardapioImage?.id || null,
                            filename: filename,
                            url: finalUrl, // URL completa (Firebase/Cloudinary) se encontrada
                            thumbUrl: urls.thumbUrl,
                            mediumUrl: urls.mediumUrl,
                            fullUrl: urls.fullUrl,
                            sourceType: row.source_type,
                            imageType: row.image_type,
                            usageCount: parseInt(row.usage_count),
                            firstItemId: row.first_item_id,
                            isFromCardapioImages: false
                        });
                    }
                }
            });

            // Buscar imagens de bars
            const barsResult = Array.isArray(scopedBarIds)
                ? await pool.query(`
                SELECT 
                    logourl,
                    coverimageurl,
                    popupimageurl,
                    id as bar_id,
                    name as bar_name
                FROM bars
                WHERE id = ANY($1::int[])
                  AND ((logourl IS NOT NULL AND logourl != '' AND logourl != ' ' AND logourl != 'null')
                   OR (coverimageurl IS NOT NULL AND coverimageurl != '' AND coverimageurl != ' ' AND coverimageurl != 'null')
                   OR (popupimageurl IS NOT NULL AND popupimageurl != '' AND popupimageurl != ' ' AND popupimageurl != 'null'))
            `, [scopedBarIds])
                : await pool.query(`
                SELECT 
                    logourl,
                    coverimageurl,
                    popupimageurl,
                    id as bar_id,
                    name as bar_name
                FROM bars
                WHERE (logourl IS NOT NULL AND logourl != '' AND logourl != ' ' AND logourl != 'null')
                   OR (coverimageurl IS NOT NULL AND coverimageurl != '' AND coverimageurl != ' ' AND coverimageurl != 'null')
                   OR (popupimageurl IS NOT NULL AND popupimageurl != '' AND popupimageurl != ' ' AND popupimageurl != 'null')
            `);

            console.log(`📊 [GALLERY] Encontrados ${barsResult.rows.length} bares com imagens`);

            barsResult.rows.forEach(row => {
                const buildGalleryUrls = (filename) =>
                    buildImageUrls(apiBaseUrl, expandBasenameToCardapioItemsObjectPath(filename));

                // Processar logoUrl
                if (row.logourl && row.logourl !== 'null' && row.logourl.trim() !== '') {
                    const rawValue = String(row.logourl).trim();
                    const filename = extractFilename(rawValue);
                    const directUrl = safeGalleryDirectUrl(rawValue);
                    if (filename) {
                        if (imageMap.has(filename)) {
                            const existing = imageMap.get(filename);
                            existing.usageCount = (existing.usageCount || 0) + 1;
                            if (!existing.barIds) existing.barIds = [];
                            existing.barIds.push({
                                id: row.bar_id,
                                name: row.bar_name,
                                type: 'bar_logo'
                            });
                            // Atualizar URL se não tiver e encontrar na tabela
                            if (!existing.url) {
                                const urls = buildGalleryUrls(filename);
                                existing.url = directUrl || urls.thumbUrl;
                            }
                        } else {
                            const cardapioImage = cardapioImagesByFilename.get(filename);
                            const urls = buildGalleryUrls(filename);
                            imageMap.set(filename, {
                                imageId: cardapioImage?.id || null,
                                filename: filename,
                                url: directUrl || urls.thumbUrl,
                                thumbUrl: urls.thumbUrl,
                                mediumUrl: urls.mediumUrl,
                                fullUrl: urls.fullUrl,
                                sourceType: 'bar',
                                imageType: 'bar_logo',
                                usageCount: 1,
                                barIds: [{ id: row.bar_id, name: row.bar_name, type: 'bar_logo' }],
                                isFromCardapioImages: false
                            });
                        }
                    }
                }
                // Processar coverImageUrl
                if (row.coverimageurl && row.coverimageurl !== 'null' && row.coverimageurl.trim() !== '') {
                    const rawValue = String(row.coverimageurl).trim();
                    const filename = extractFilename(rawValue);
                    const directUrl = safeGalleryDirectUrl(rawValue);
                    if (filename) {
                        if (imageMap.has(filename)) {
                            const existing = imageMap.get(filename);
                            existing.usageCount = (existing.usageCount || 0) + 1;
                            if (!existing.barIds) existing.barIds = [];
                            existing.barIds.push({
                                id: row.bar_id,
                                name: row.bar_name,
                                type: 'bar_cover'
                            });
                            // Atualizar URL se não tiver e encontrar na tabela
                            if (!existing.url) {
                                const urls = buildGalleryUrls(filename);
                                existing.url = directUrl || urls.thumbUrl;
                            }
                        } else {
                            const cardapioImage = cardapioImagesByFilename.get(filename);
                            const urls = buildGalleryUrls(filename);
                            imageMap.set(filename, {
                                imageId: cardapioImage?.id || null,
                                filename: filename,
                                url: directUrl || urls.thumbUrl,
                                thumbUrl: urls.thumbUrl,
                                mediumUrl: urls.mediumUrl,
                                fullUrl: urls.fullUrl,
                                sourceType: 'bar',
                                imageType: 'bar_cover',
                                usageCount: 1,
                                barIds: [{ id: row.bar_id, name: row.bar_name, type: 'bar_cover' }],
                                isFromCardapioImages: false
                            });
                        }
                    }
                }
                // Processar popupImageUrl
                if (row.popupimageurl && row.popupimageurl !== 'null' && row.popupimageurl.trim() !== '') {
                    const rawValue = String(row.popupimageurl).trim();
                    const filename = extractFilename(rawValue);
                    const directUrl = safeGalleryDirectUrl(rawValue);
                    if (filename) {
                        if (imageMap.has(filename)) {
                            const existing = imageMap.get(filename);
                            existing.usageCount = (existing.usageCount || 0) + 1;
                            if (!existing.barIds) existing.barIds = [];
                            existing.barIds.push({
                                id: row.bar_id,
                                name: row.bar_name,
                                type: 'bar_popup'
                            });
                            // Atualizar URL se não tiver e encontrar na tabela
                            if (!existing.url) {
                                const urls = buildGalleryUrls(filename);
                                existing.url = directUrl || urls.thumbUrl;
                            }
                        } else {
                            const cardapioImage = cardapioImagesByFilename.get(filename);
                            const urls = buildGalleryUrls(filename);
                            imageMap.set(filename, {
                                imageId: cardapioImage?.id || null,
                                filename: filename,
                                url: directUrl || urls.thumbUrl,
                                thumbUrl: urls.thumbUrl,
                                mediumUrl: urls.mediumUrl,
                                fullUrl: urls.fullUrl,
                                sourceType: 'bar',
                                imageType: 'bar_popup',
                                usageCount: 1,
                                barIds: [{ id: row.bar_id, name: row.bar_name, type: 'bar_popup' }],
                                isFromCardapioImages: false
                            });
                        }
                    }
                }
            });

            // Incluir todos os objetos em cardapio/items/ do Firebase Storage (não só os referenciados no DB)
            try {
                if (!scoped.actor.isSuperAdmin) {
                    throw new Error('lista global do storage omitida para acervo isolado por tenant');
                }
                const firebaseStorage = require('../services/firebaseStorageAdminService');
                const maxList = Math.min(10000, Math.max(limit * 10, 5000));
                const firebasePaths = await firebaseStorage.listCardapioItemObjectPaths({
                    maxResults: maxList,
                });
                const seenCanonical = new Set();
                for (const entry of imageMap.values()) {
                    const canon = toGalleryObjectPath(entry.filename);
                    if (canon) seenCanonical.add(canon);
                }
                for (const objectPath of firebasePaths) {
                    const canon = String(objectPath || '').replace(/^\/+/, '');
                    if (!canon || seenCanonical.has(canon)) continue;
                    seenCanonical.add(canon);
                    const urls = buildImageUrls(apiBaseUrl, canon);
                    imageMap.set(canon, {
                        imageId: null,
                        filename: canon,
                        url: urls.thumbUrl,
                        thumbUrl: urls.thumbUrl,
                        mediumUrl: urls.mediumUrl,
                        fullUrl: urls.fullUrl,
                        sourceType: 'firebase_storage',
                        imageType: 'item',
                        usageCount: 0,
                        isFromCardapioImages: false,
                    });
                }
                console.log(
                    `📦 [GALLERY] Mesclados ${firebasePaths.length} paths do Firebase (prefixo cardapio/items/)`,
                );
            } catch (firebaseListErr) {
                console.warn(
                    '⚠️ [GALLERY] Lista Firebase cardapio/items ignorada (credenciais ou rede):',
                    firebaseListErr.message,
                );
            }

            // Converter Map para array
            const imageArray = Array.from(imageMap.values());
            images.push(...imageArray);

            // Ordenar por data de criação (mais recente primeiro), depois por nome
            images.sort((a, b) => {
                // Se ambas têm createdAt, ordenar por data (mais recente primeiro)
                if (a.createdAt && b.createdAt) {
                    return new Date(b.createdAt) - new Date(a.createdAt);
                }
                // Se apenas uma tem createdAt, ela vem primeiro
                if (a.createdAt && !b.createdAt) return -1;
                if (!a.createdAt && b.createdAt) return 1;
                // Se nenhuma tem createdAt, ordenar por nome
                const nameA = (a.filename || '').toLowerCase();
                const nameB = (b.filename || '').toLowerCase();
                return nameA.localeCompare(nameB);
            });

            console.log(`✅ [GALLERY] Total de ${images.length} imagens únicas encontradas`);

            const total = images.length;
            const totalPages = Math.max(Math.ceil(total / limit), 1);
            const start = (page - 1) * limit;
            const data = images.slice(start, start + limit);

            // Resposta cacheável por pouco tempo (a lista muda com alguma frequência no admin).
            res.setHeader('Cache-Control', 'private, no-store');

            // Formato novo + compatibilidade (images)
            res.json({
                data,
                page,
                limit,
                total,
                totalPages,
                images: data,
                success: true,
            });
        } catch (error) {
            console.error('❌ [GALLERY] Erro ao listar imagens da galeria:', error);
            console.error('❌ [GALLERY] Stack trace:', error.stack);
            res.status(500).json({ error: 'Erro ao listar imagens da galeria.', details: error.message });
        }
    });

    // Detalhar onde uma imagem está sendo usada (itens + bares)
    // Aceita filename (objectPath) OU URL (Firebase/Cloudinary) OU pedaço (contém)
    router.get('/gallery/usage/:value', requireLegacyMediaUser, async (req, res) => {
        try {
            const raw = String(req.params.value || '').trim();
            if (!raw) return res.status(400).json({ error: 'value é obrigatório' });

            const value = raw;
            const valueEncoded = encodeURIComponent(value);
            const likeValue = escapeLikePattern(value);
            const likeEncoded = escapeLikePattern(valueEncoded);
            const likeFilename = escapeLikePattern(extractFilename(value) || '');
            const scopedUsage = await resolveActorBarIds(pool, req.user);
            const usageBarIds = scopedUsage.barIds;
            if (Array.isArray(usageBarIds) && !usageBarIds.length) {
                return res.json({
                    success: true,
                    value,
                    matches: { items: [], bars: [] },
                    counts: { items: 0, bars: 0, total: 0 },
                });
            }

            // Itens do cardápio
            const items = await pool.query(
                `
                SELECT mi.id, mi.name, mi.barid as "barId", b.name as "barName", mi.imageurl as "imageUrl"
                FROM menu_items mi
                LEFT JOIN bars b ON b.id = mi.barid
                WHERE mi.deleted_at IS NULL
                  AND mi.imageurl IS NOT NULL
                  AND (
                    mi.imageurl = $1
                    OR mi.imageurl LIKE '%' || $2 || '%' ESCAPE '\\'
                    OR mi.imageurl LIKE '%' || $3 || '%' ESCAPE '\\'
                    OR mi.imageurl LIKE '%' || $4 || '%' ESCAPE '\\'
                  )
                  ${Array.isArray(usageBarIds) ? 'AND mi.barid = ANY($5::int[])' : ''}
                ORDER BY mi.id DESC
                LIMIT 500
                `,
                Array.isArray(usageBarIds)
                    ? [value, likeValue, likeEncoded, likeFilename, usageBarIds]
                    : [value, likeValue, likeEncoded, likeFilename],
            );

            // Bares (logo/capa/popup)
            const bars = await pool.query(
                `
                SELECT id as "barId", name as "barName",
                       logourl as "logoUrl",
                       coverimageurl as "coverImageUrl",
                       popupimageurl as "popupImageUrl"
                FROM bars
                WHERE (
                  (logourl IS NOT NULL AND (logourl = $1 OR logourl LIKE '%' || $2 || '%' ESCAPE '\\' OR logourl LIKE '%' || $3 || '%' ESCAPE '\\' OR logourl LIKE '%' || $4 || '%' ESCAPE '\\'))
                  OR
                  (coverimageurl IS NOT NULL AND (coverimageurl = $1 OR coverimageurl LIKE '%' || $2 || '%' ESCAPE '\\' OR coverimageurl LIKE '%' || $3 || '%' ESCAPE '\\' OR coverimageurl LIKE '%' || $4 || '%' ESCAPE '\\'))
                  OR
                  (popupimageurl IS NOT NULL AND (popupimageurl = $1 OR popupimageurl LIKE '%' || $2 || '%' ESCAPE '\\' OR popupimageurl LIKE '%' || $3 || '%' ESCAPE '\\' OR popupimageurl LIKE '%' || $4 || '%' ESCAPE '\\'))
                )
                  ${Array.isArray(usageBarIds) ? 'AND id = ANY($5::int[])' : ''}
                ORDER BY id DESC
                LIMIT 200
                `,
                Array.isArray(usageBarIds)
                    ? [value, likeValue, likeEncoded, likeFilename, usageBarIds]
                    : [value, likeValue, likeEncoded, likeFilename],
            );

            return res.json({
                success: true,
                value,
                matches: {
                    items: items.rows,
                    bars: bars.rows,
                },
                counts: {
                    items: items.rows.length,
                    bars: bars.rows.length,
                    total: items.rows.length + bars.rows.length,
                },
            });
        } catch (error) {
            console.error('❌ [GALLERY] Erro ao buscar uso da imagem:', error);
            return res.status(500).json({ error: 'Erro ao buscar uso da imagem.', details: error.message });
        }
    });

    // Substituir uma imagem por outra no banco (atualiza referências em menu_items e bars)
    // from/to podem ser URL completa ou filename/objectPath.
    router.post('/gallery/replace', requireLegacyMediaUser, requireLegacyMediaWrite, async (req, res) => {
        const { from, to } = req.body || {};
        const fromVal = String(from || '').trim();
        const toVal = String(to || '').trim();

        if (!fromVal || !toVal) {
            return res.status(400).json({ error: '`from` e `to` são obrigatórios.' });
        }
        const extractedTo = extractFilename(toVal) || toVal;
        const toPath = normalizePublicImagePath(
            String(toVal).includes('/') && !String(toVal).includes('://') ? toVal : extractedTo,
        );
        if (!toPath) {
            return res.status(400).json({ error: 'Destino de substituição inválido.' });
        }
        const toFolder = toPath.includes('/') ? toPath.slice(0, toPath.lastIndexOf('/')) : '';
        if (toFolder && !normalizeSharedMediaFolder(toFolder)) {
            return res.status(400).json({ error: 'Destino fora do acervo compartilhado.' });
        }

        const scopedReplace = await resolveActorBarIds(pool, req.user);
        const replaceBarIds = scopedReplace.barIds;
        if (Array.isArray(replaceBarIds) && !replaceBarIds.length) {
            return res.status(403).json({ error: 'Acesso negado ao acervo.' });
        }

        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            // Atualizar menu_items.imageurl (match exato ou contém filename)
            const fromFilename = extractFilename(fromVal);
            const fromEncoded = encodeURIComponent(fromFilename || fromVal);
            const likeFilename = escapeLikePattern(fromFilename || fromVal);
            const likeEncoded = escapeLikePattern(fromEncoded);

            const replaceScopeSql = Array.isArray(replaceBarIds) ? ' AND barid = ANY($5::int[])' : '';
            const replaceBarScopeSql = Array.isArray(replaceBarIds) ? ' AND id = ANY($5::int[])' : '';
            const replaceParams = Array.isArray(replaceBarIds)
                ? [toVal, fromVal, likeFilename, likeEncoded, replaceBarIds]
                : [toVal, fromVal, likeFilename, likeEncoded];

            const itemsResult = await client.query(
                `
                UPDATE menu_items
                SET imageurl = $1
                WHERE deleted_at IS NULL
                  AND imageurl IS NOT NULL
                  AND (
                    imageurl = $2
                    OR imageurl LIKE '%' || $3 || '%' ESCAPE '\\'
                    OR imageurl LIKE '%' || $4 || '%' ESCAPE '\\'
                  )${replaceScopeSql}
                `,
                replaceParams,
            );

            // Atualizar bars (logo/capa/popup)
            const barsLogo = await client.query(
                `
                UPDATE bars
                SET logourl = $1
                WHERE logourl IS NOT NULL
                  AND (logourl = $2 OR logourl LIKE '%' || $3 || '%' ESCAPE '\\' OR logourl LIKE '%' || $4 || '%' ESCAPE '\\')${replaceBarScopeSql}
                `,
                replaceParams,
            );
            const barsCover = await client.query(
                `
                UPDATE bars
                SET coverimageurl = $1
                WHERE coverimageurl IS NOT NULL
                  AND (coverimageurl = $2 OR coverimageurl LIKE '%' || $3 || '%' ESCAPE '\\' OR coverimageurl LIKE '%' || $4 || '%' ESCAPE '\\')${replaceBarScopeSql}
                `,
                replaceParams,
            );
            const barsPopup = await client.query(
                `
                UPDATE bars
                SET popupimageurl = $1
                WHERE popupimageurl IS NOT NULL
                  AND (popupimageurl = $2 OR popupimageurl LIKE '%' || $3 || '%' ESCAPE '\\' OR popupimageurl LIKE '%' || $4 || '%' ESCAPE '\\')${replaceBarScopeSql}
                `,
                replaceParams,
            );

            await client.query('COMMIT');

            return res.json({
                success: true,
                from: fromVal,
                to: toVal,
                updated: {
                    menuItems: itemsResult.rowCount || 0,
                    barsLogo: barsLogo.rowCount || 0,
                    barsCover: barsCover.rowCount || 0,
                    barsPopup: barsPopup.rowCount || 0,
                    total:
                        (itemsResult.rowCount || 0) +
                        (barsLogo.rowCount || 0) +
                        (barsCover.rowCount || 0) +
                        (barsPopup.rowCount || 0),
                },
            });
        } catch (error) {
            await client.query('ROLLBACK');
            console.error('❌ [GALLERY] Erro ao substituir imagem:', error);
            return res.status(500).json({ error: 'Erro ao substituir imagem.', details: error.message });
        } finally {
            client.release();
        }
    });

    router.post('/bars', authenticateToken, requireCardapioWrite, async (req, res) => {
        if (!(await actorCanCreateHouse(pool, req))) {
            return res.status(403).json({ error: 'Somente administrador da organização pode criar casas.' });
        }
        const { 
            name, slug, description, logoUrl, coverImageUrl, coverImages, address, rating, 
            reviewsCount, latitude, longitude, amenities, popupImageUrl,
            // ✨ Adicionados os novos campos
            facebook, instagram, whatsapp,
            // 🎨 Campos de personalização de cores
            menu_category_bg_color, menu_category_text_color,
            menu_subcategory_bg_color, menu_subcategory_text_color,
            mobile_sidebar_bg_color, mobile_sidebar_text_color,
            custom_seals,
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
            
            let customSealsValue = null;
            if (custom_seals) {
                if (Array.isArray(custom_seals)) {
                    customSealsValue = JSON.stringify(custom_seals);
                } else if (typeof custom_seals === 'string') {
                    customSealsValue = custom_seals;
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
                'INSERT INTO bars (name, slug, description, logoUrl, coverImageUrl, coverImages, address, rating, reviewsCount, latitude, longitude, amenities, popupImageUrl, facebook, instagram, whatsapp, menu_category_bg_color, menu_category_text_color, menu_subcategory_bg_color, menu_subcategory_text_color, mobile_sidebar_bg_color, mobile_sidebar_text_color, custom_seals, partner_logos) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24) RETURNING id',
                [
                    name, slug, description, logoUrl, coverImageUrl, coverImagesValue, 
                    address, ratingValue, reviewsCountValue, latitudeValue, longitudeValue, 
                    JSON.stringify(amenities), popupImageUrl, 
                    // ✨ Adicionados os valores dos novos campos
                    facebook || null, instagram || null, whatsapp || null,
                    // 🎨 Valores dos campos de cores
                    menu_category_bg_color || null, menu_category_text_color || null,
                    menu_subcategory_bg_color || null, menu_subcategory_text_color || null,
                    mobile_sidebar_bg_color || null, mobile_sidebar_text_color || null,
                    customSealsValue,
                    partnerLogosValue
                ]
            );
            
            const newBarId = result.rows[0].id;
            if (Object.prototype.hasOwnProperty.call(req.body, 'ad_images')) {
                await persistBarAdImages(newBarId, req.body.ad_images);
            }
            const newBar = { id: newBarId, ...req.body };
            res.status(201).json(newBar);
        } catch (error) {
            console.error('Erro ao criar estabelecimento:', error);
            res.status(500).json({ error: 'Erro ao criar estabelecimento.' });
        }
    });

    function isCloudinaryUrl(value) {
        return String(value || '').toLowerCase().includes('cloudinary.com');
    }

    async function lookupCardapioImageUrl(filename) {
        if (!filename) return null;
        try {
            const result = await pool.query(
                `SELECT url FROM cardapio_images
                  WHERE filename = $1 OR filename LIKE $2
                  ORDER BY updated_at DESC NULLS LAST, id DESC
                  LIMIT 1`,
                [filename, `%${filename}`]
            );
            const url = result.rows[0]?.url;
            if (url && !isCloudinaryUrl(url)) return url;
        } catch (_error) {
            // Tabela pode não existir em alguns ambientes.
        }
        return null;
    }

    /**
     * Resolve referência de imagem para o cliente (Firebase/proxy).
     * Nunca devolve URL Cloudinary (conta removida → evita 404 no admin).
     */
    async function resolveImageFieldForClient(apiBaseUrl, raw) {
        if (!raw || typeof raw !== 'string') return null;
        const trimmed = raw.trim();
        if (!trimmed || trimmed === 'null' || trimmed === 'undefined') return null;

        if (isCloudinaryUrl(trimmed)) {
            const filename = extractFilename(trimmed);
            if (!filename) return null;
            const fromTable = await lookupCardapioImageUrl(filename);
            if (fromTable) return fromTable;
            const objectPath = expandBasenameToCardapioItemsObjectPath(filename);
            const urls = buildImageUrls(apiBaseUrl, objectPath);
            return urls.mediumUrl || urls.fullUrl || urls.thumbUrl;
        }

        if (trimmed.includes('firebasestorage.googleapis.com')) {
            return trimmed;
        }

        if (/^https?:\/\//i.test(trimmed)) {
            return trimmed;
        }

        const fromTable = await lookupCardapioImageUrl(trimmed);
        if (fromTable) return fromTable;

        const candidates = [
            expandBasenameToCardapioItemsObjectPath(trimmed),
            trimmed.includes('/') ? trimmed : null,
            `cardapio/bars/${trimmed}`,
        ].filter(Boolean);

        const uniqueCandidates = [...new Set(candidates)];
        for (const objectPath of uniqueCandidates) {
            const urls = buildImageUrls(apiBaseUrl, objectPath);
            const resolved = urls.mediumUrl || urls.fullUrl || urls.thumbUrl;
            if (resolved) return resolved;
        }
        return null;
    }

    async function resolveBarImagesForClient(apiBaseUrl, bar) {
        const normalized = normalizeBarFields(bar);
        normalized.logoUrl = (await resolveImageFieldForClient(apiBaseUrl, normalized.logoUrl)) || null;
        normalized.coverImageUrl =
            (await resolveImageFieldForClient(apiBaseUrl, normalized.coverImageUrl)) || null;
        normalized.popupImageUrl =
            (await resolveImageFieldForClient(apiBaseUrl, normalized.popupImageUrl)) || null;

        if (Array.isArray(normalized.coverImages) && normalized.coverImages.length > 0) {
            const resolved = await Promise.all(
                normalized.coverImages.map((url) => resolveImageFieldForClient(apiBaseUrl, url))
            );
            normalized.coverImages = resolved.filter(Boolean);
        }

        if (Array.isArray(normalized.ad_images) && normalized.ad_images.length > 0) {
            const resolvedAds = await Promise.all(
                normalized.ad_images.map(async (item) => {
                    const url = typeof item === 'string' ? item : item && item.url;
                    const link = normalizeAdLink(typeof item === 'object' && item ? item.link : '');
                    const resolved = await resolveImageFieldForClient(apiBaseUrl, url);
                    if (!resolved) return null;
                    return { url: resolved, link };
                })
            );
            normalized.ad_images = resolvedAds.filter(Boolean);
        }

        return normalized;
    }

    const MAX_AD_IMAGES = 10;

    function normalizeAdLink(raw) {
        const t = String(raw || '').trim();
        if (!t) return '';
        if (/^(javascript|data):/i.test(t)) return '';
        if (/^https?:\/\//i.test(t)) return t.slice(0, 500);
        if (/^\/\//.test(t)) return `https:${t}`.slice(0, 500);
        if (/^[\w.-]+\.[a-z]{2,}([/?#].*)?$/i.test(t)) return `https://${t}`.slice(0, 500);
        return '';
    }

    function serializeAdImages(raw) {
        let list = [];
        if (Array.isArray(raw)) {
            list = raw;
        } else if (typeof raw === 'string' && raw.trim()) {
            try {
                const parsed = JSON.parse(raw);
                list = Array.isArray(parsed) ? parsed : [];
            } catch (_error) {
                list = [];
            }
        }
        return JSON.stringify(
            list
                .map((item) => {
                    if (typeof item === 'string') {
                        const url = item.trim();
                        return url ? { url, link: '' } : null;
                    }
                    if (item && typeof item === 'object') {
                        const url = String(item.url || item.image || '').trim();
                        if (!url) return null;
                        return { url, link: normalizeAdLink(item.link) };
                    }
                    return null;
                })
                .filter(Boolean)
                .slice(0, MAX_AD_IMAGES),
        );
    }

    async function persistBarAdImages(barId, raw) {
        const json = serializeAdImages(raw);
        const writeBars = () => pool.query(
            'UPDATE bars SET ad_images = $1::jsonb WHERE id = $2',
            [json, barId],
        );
        try {
            await writeBars();
        } catch (err) {
            if (!err || err.code !== '42703') {
                console.warn('[cardapio] ad_images não persistido:', err && err.message);
                return;
            }
            try {
                await pool.query(
                    `ALTER TABLE bars ADD COLUMN IF NOT EXISTS ad_images JSONB NOT NULL DEFAULT '[]'::jsonb`,
                );
                await writeBars();
            } catch (alterErr) {
                console.warn('[cardapio] coluna bars.ad_images ausente:', alterErr && alterErr.message);
                return;
            }
        }
        try {
            await pool.query(
                'UPDATE establishments SET ad_images = $1::jsonb WHERE legacy_bar_id = $2',
                [json, barId],
            );
        } catch (err) {
            if (!err || err.code === '42P01') return;
            if (err.code === '42703') {
                try {
                    await pool.query(
                        `ALTER TABLE establishments ADD COLUMN IF NOT EXISTS ad_images JSONB NOT NULL DEFAULT '[]'::jsonb`,
                    );
                    await pool.query(
                        'UPDATE establishments SET ad_images = $1::jsonb WHERE legacy_bar_id = $2',
                        [json, barId],
                    );
                } catch (alterErr) {
                    console.warn('[cardapio] establishments.ad_images não atualizado:', alterErr && alterErr.message);
                }
                return;
            }
            console.warn('[cardapio] establishments.ad_images não atualizado:', err.message);
        }
    }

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
        
        // Parse custom_seals se existir
        const customSealsValue = bar.custom_seals || bar.customSeals;
        if (customSealsValue) {
            try {
                normalized.custom_seals = typeof customSealsValue === 'string' ? JSON.parse(customSealsValue) : customSealsValue;
            } catch (e) {
                normalized.custom_seals = [];
            }
        } else {
            normalized.custom_seals = [];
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

        const adImagesRaw = bar.ad_images !== undefined ? bar.ad_images : bar.adImages;
        if (adImagesRaw !== undefined && adImagesRaw !== null && adImagesRaw !== '') {
            try {
                normalized.ad_images =
                    typeof adImagesRaw === 'string' ? JSON.parse(adImagesRaw) : adImagesRaw;
                if (!Array.isArray(normalized.ad_images)) {
                    normalized.ad_images = [];
                }
            } catch (_error) {
                normalized.ad_images = [];
            }
        } else {
            normalized.ad_images = [];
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
    router.get('/bars', async (req, res) => {
        try {
            const apiBaseUrl = getPublicApiBaseUrl(req);
            const {
              loadListFilterForRequest,
              sqlBarIsolation,
            } = require('../tenancy/establishmentListIsolation');
            const listFilter = await loadListFilterForRequest(pool, req);
            const isolation = sqlBarIsolation(listFilter, 1);
            const result = await pool.query(
              `
                SELECT * FROM bars b
                WHERE NOT EXISTS (
                  SELECT 1 FROM meu_backup_db.establishments e
                   WHERE e.legacy_bar_id = b.id AND e.status = 'archived'
                )
                ${isolation.sql}
            `,
              isolation.params,
            );
            const barsFormatted = await Promise.all(
                result.rows.map((bar) => resolveBarImagesForClient(apiBaseUrl, bar))
            );
            res.json(barsFormatted);
        } catch (error) {
            console.error('Erro ao listar estabelecimentos:', error);
            res.status(500).json({ error: 'Erro ao listar estabelecimentos.' });
        }
    });

    // Rota para buscar um estabelecimento específico
    router.get('/bars/:id', async (req, res) => {
        const { id } = req.params;
        const apiBaseUrl = getPublicApiBaseUrl(req);
        try {
            // ✨ Query de SELECT atualizada para buscar as novas colunas
            const result = await pool.query('SELECT * FROM bars WHERE id = $1', [id]);
            if (result.rows.length === 0) {
                return res.status(404).json({ error: 'Estabelecimento não encontrado.' });
            }
            const bar = await resolveBarImagesForClient(apiBaseUrl, result.rows[0]);
            res.json(bar);
        } catch (error) {
            console.error('Erro ao buscar estabelecimento:', error);
            res.status(500).json({ error: 'Erro ao buscar estabelecimento.' });
        }
    });

    // Rota para atualizar um estabelecimento
    router.put('/bars/:id', authenticateToken, requireCardapioWrite, async (req, res) => {
        const { id } = req.params;
        const { 
            name, slug, description, logoUrl, coverImageUrl, coverImages, address, rating, 
            reviewsCount, latitude, longitude, amenities, popupImageUrl,
            facebook, instagram, whatsapp,
            menu_category_bg_color, menu_category_text_color,
            menu_subcategory_bg_color, menu_subcategory_text_color,
            mobile_sidebar_bg_color, mobile_sidebar_text_color,
            custom_seals,
            partner_logos,
            menu_display_style,
        } = req.body;
        
        try {
            if (!(await assertBarInActorScope(req, res, id))) return;

            const ratingValue = toFiniteOrNull(rating);
            const reviewsCountValue = toIntOrNull(reviewsCount);
            const latitudeValue = toFiniteOrNull(latitude);
            const longitudeValue = toFiniteOrNull(longitude);
            const coverImagesValue = toJsonbParam(coverImages, '[]');
            const customSealsValue = toJsonbParam(custom_seals, null);
            const partnerLogosValue = toJsonbParam(
                Array.isArray(partner_logos) ? partner_logos.slice(0, 5) : partner_logos,
                '[]',
            );
            const amenitiesValue = toJsonbParam(amenities, '[]');
            const displayStyle =
                menu_display_style === 'clean' || menu_display_style === 'normal'
                    ? menu_display_style
                    : null;

            const baseParams = [
                emptyToNull(name),
                emptyToNull(slug),
                emptyToNull(description),
                emptyToNull(logoUrl),
                emptyToNull(coverImageUrl),
                coverImagesValue,
                emptyToNull(address),
                ratingValue,
                reviewsCountValue,
                latitudeValue,
                longitudeValue,
                amenitiesValue,
                emptyToNull(popupImageUrl),
                emptyToNull(facebook),
                emptyToNull(instagram),
                emptyToNull(whatsapp),
                emptyToNull(menu_category_bg_color),
                emptyToNull(menu_category_text_color),
                emptyToNull(menu_subcategory_bg_color),
                emptyToNull(menu_subcategory_text_color),
                emptyToNull(mobile_sidebar_bg_color),
                emptyToNull(mobile_sidebar_text_color),
                customSealsValue,
                partnerLogosValue,
            ];

            try {
                if (displayStyle) {
                    await pool.query(
                        `UPDATE bars SET name = $1, slug = $2, description = $3, logoUrl = $4, coverImageUrl = $5,
                          coverImages = $6, address = $7, rating = $8, reviewsCount = $9, latitude = $10,
                          longitude = $11, amenities = $12, popupImageUrl = $13, facebook = $14, instagram = $15,
                          whatsapp = $16, menu_category_bg_color = $17, menu_category_text_color = $18,
                          menu_subcategory_bg_color = $19, menu_subcategory_text_color = $20,
                          mobile_sidebar_bg_color = $21, mobile_sidebar_text_color = $22,
                          custom_seals = $23, partner_logos = $24, menu_display_style = $25
                         WHERE id = $26`,
                        [...baseParams, displayStyle, id],
                    );
                } else {
                    await pool.query(
                        `UPDATE bars SET name = $1, slug = $2, description = $3, logoUrl = $4, coverImageUrl = $5,
                          coverImages = $6, address = $7, rating = $8, reviewsCount = $9, latitude = $10,
                          longitude = $11, amenities = $12, popupImageUrl = $13, facebook = $14, instagram = $15,
                          whatsapp = $16, menu_category_bg_color = $17, menu_category_text_color = $18,
                          menu_subcategory_bg_color = $19, menu_subcategory_text_color = $20,
                          mobile_sidebar_bg_color = $21, mobile_sidebar_text_color = $22,
                          custom_seals = $23, partner_logos = $24
                         WHERE id = $25`,
                        [...baseParams, id],
                    );
                }
            } catch (updateErr) {
                // Ambiente sem coluna menu_display_style: tenta de novo sem ela.
                if (
                    displayStyle &&
                    updateErr &&
                    (String(updateErr.message || '').includes('menu_display_style') ||
                        updateErr.code === '42703')
                ) {
                    await pool.query(
                        `UPDATE bars SET name = $1, slug = $2, description = $3, logoUrl = $4, coverImageUrl = $5,
                          coverImages = $6, address = $7, rating = $8, reviewsCount = $9, latitude = $10,
                          longitude = $11, amenities = $12, popupImageUrl = $13, facebook = $14, instagram = $15,
                          whatsapp = $16, menu_category_bg_color = $17, menu_category_text_color = $18,
                          menu_subcategory_bg_color = $19, menu_subcategory_text_color = $20,
                          mobile_sidebar_bg_color = $21, mobile_sidebar_text_color = $22,
                          custom_seals = $23, partner_logos = $24
                         WHERE id = $25`,
                        [...baseParams, id],
                    );
                } else {
                    throw updateErr;
                }
            }

            if (Object.prototype.hasOwnProperty.call(req.body, 'ad_images')) {
                await persistBarAdImages(id, req.body.ad_images);
            }
            
            res.json({ message: 'Estabelecimento atualizado com sucesso.' });
        } catch (error) {
            console.error('Erro ao atualizar estabelecimento:', {
                barId: id,
                code: error && error.code,
                message: error && error.message,
                detail: error && error.detail,
            });
            if (error && error.code === '23505') {
                return res.status(409).json({
                    error: 'Já existe um estabelecimento com este slug. Escolha outro.',
                    code: 'SLUG_CONFLICT',
                });
            }
            res.status(500).json({
                error: 'Erro ao atualizar estabelecimento.',
                details: error && error.message ? String(error.message) : undefined,
                code: error && error.code ? String(error.code) : undefined,
            });
        }
    });

    // Rota para deletar um estabelecimento
    router.delete('/bars/:id', authenticateToken, requireCardapioWrite, async (req, res) => {
        const { id } = req.params;
        try {
            if (!(await assertBarInActorScope(req, res, id))) return;
            await pool.query('DELETE FROM bars WHERE id = $1', [id]);
            res.json({ message: 'Estabelecimento deletado com sucesso.' });
        } catch (error) {
            console.error('Erro ao deletar estabelecimento:', error);
            res.status(500).json({ error: 'Erro ao deletar estabelecimento.' });
        }
    });

    // Rotas para Categorias
    router.post('/categories', authenticateToken, requireCardapioWrite, async (req, res) => {
        const { barId, name, order } = req.body;
        try {
            if (!(await assertBarInActorScope(req, res, barId))) return;
            const organizationId = await resolveOrganizationIdForBar(
                pool,
                barId,
                req.tenant?.primaryOrganizationId,
            );
            let result;
            if (organizationId != null) {
                try {
                    result = await pool.query(
                        'INSERT INTO menu_categories (barId, name, "order", organization_id) VALUES ($1, $2, $3, $4) RETURNING id',
                        [barId, name, order, organizationId],
                    );
                } catch (orgErr) {
                    // Coluna organization_id pode não existir em ambientes legados.
                    if (!/organization_id/i.test(String(orgErr.message || ''))) throw orgErr;
                    result = await pool.query(
                        'INSERT INTO menu_categories (barId, name, "order") VALUES ($1, $2, $3) RETURNING id',
                        [barId, name, order],
                    );
                }
            } else {
                result = await pool.query(
                    'INSERT INTO menu_categories (barId, name, "order") VALUES ($1, $2, $3) RETURNING id',
                    [barId, name, order],
                );
            }
            res.status(201).json({ id: result.rows[0].id, ...req.body });
        } catch (error) {
            res.status(500).json({ error: 'Erro ao criar categoria.' });
        }
    });

    router.get('/categories', async (req, res) => {
        try {
            const { barId } = req.query;
            let query = 'SELECT id, name, barid as "barId", "order" FROM menu_categories WHERE 1=1';
            let params = [];
            let paramIndex = 1;

            if (barId) {
                if (req.user) {
                    const actor = await resolveActorScope(pool, req.user);
                    if (!(await canAccessBarId(pool, actor, barId))) {
                        return res.status(404).json({ error: 'Não encontrado' });
                    }
                }
                query += ` AND barid = $${paramIndex++}`;
                params.push(barId);
            } else if (req.user) {
                // Admin autenticado: isola por bars da org (place id ≠ bar id).
                const actor = await resolveActorScope(pool, req.user);
                const barIds = await resolveAccessibleBarIds(pool, actor);
                const scopeSql = sqlBarIdsInScope(barIds, 'barid', paramIndex);
                query += scopeSql.sql;
                params.push(...scopeSql.params);
            }
            // Anônimo sem barId: listagem pública completa (páginas /cardapio/[slug]
            // filtram no client). NÃO retornar [].

            query += ' ORDER BY barid, "order"';

            const result = await pool.query(query, params);

            const categories = result.rows.map(cat => ({
                id: cat.id,
                name: cat.name,
                barId: cat.barId !== undefined ? cat.barId : (cat.barid !== undefined ? cat.barid : null),
                order: cat.order
            }));

            res.json(categories);
        } catch (error) {
            console.error('Erro ao listar categorias:', error);
            res.status(500).json({ error: 'Erro ao listar categorias.' });
        }
    });

    router.get('/categories/:id', async (req, res) => {
        const { id } = req.params;
        try {
            const result = await pool.query('SELECT * FROM menu_categories WHERE id = $1', [id]);
            if (result.rows.length === 0) {
                return res.status(404).json({ error: 'Categoria não encontrada.' });
            }
            const row = result.rows[0];
            if (req.user) {
                const actor = await resolveActorScope(pool, req.user);
                if (!(await canAccessBarId(pool, actor, row.barid ?? row.barId))) {
                    return res.status(404).json({ error: 'Categoria não encontrada.' });
                }
            }
            res.json(row);
        } catch (error) {
            console.error('Erro ao buscar categoria:', error);
            res.status(500).json({ error: 'Erro ao buscar categoria.' });
        }
    });

    router.put('/categories/:id', authenticateToken, requireCardapioWrite, async (req, res) => {
        const { id } = req.params;
        const { barId, name, order } = req.body;
        const cleanName = emptyToNull(name);
        if (!cleanName) {
            return res.status(400).json({ error: 'Nome da categoria é obrigatório.' });
        }
        try {
            const existing = await pool.query(
                'SELECT barid, "order" FROM menu_categories WHERE id = $1',
                [id]
            );
            if (existing.rows.length === 0) {
                return res.status(404).json({ error: 'Categoria não encontrada.' });
            }
            const currentBarId = existing.rows[0].barid;
            if (!(await assertBarInActorScope(req, res, currentBarId))) return;
            if (barId != null && !(await assertBarInActorScope(req, res, barId))) return;
            // Sem order no payload: preserva a ordem atual em vez de gravar NULL.
            const nextOrder = toIntOrNull(order) !== null ? toIntOrNull(order) : existing.rows[0].order;
            await pool.query(
                'UPDATE menu_categories SET barId = $1, name = $2, "order" = $3 WHERE id = $4',
                [barId != null ? barId : currentBarId, cleanName, nextOrder, id]
            );
            res.json({ id: Number(id), name: cleanName, message: 'Categoria atualizada com sucesso.' });
        } catch (error) {
            console.error('Erro ao atualizar categoria:', error);
            res.status(500).json({ error: 'Erro ao atualizar categoria.' });
        }
    });

    router.delete('/categories/:id', authenticateToken, requireCardapioWrite, async (req, res) => {
        const { id } = req.params;
        try {
            const existing = await pool.query('SELECT barid FROM menu_categories WHERE id = $1', [id]);
            if (existing.rows.length === 0) {
                return res.status(404).json({ error: 'Categoria não encontrada.' });
            }
            if (!(await assertBarInActorScope(req, res, existing.rows[0].barid))) return;
            await pool.query('DELETE FROM menu_categories WHERE id = $1', [id]);
            res.json({ message: 'Categoria deletada com sucesso.' });
        } catch (error) {
            console.error('Erro ao deletar categoria:', error);
            res.status(500).json({ error: 'Erro ao deletar categoria.' });
        }
    });

    // ============================================
    // ROTAS PARA SUB-CATEGORIAS (Sistema simples com varchar)
    // ============================================

    // Listar todas as sub-categorias únicas
    router.get('/subcategories', async (req, res) => {
        try {
            const result = await pool.query(`
                SELECT DISTINCT 
                    mi.subCategory as name,
                    mi.categoryId,
                    mi.barId,
                    mc.name as categoryName,
                    b.name as barName,
                    COUNT(mi.id) as itemsCount,
                    MIN(mi.id) as id
                FROM menu_items mi
                LEFT JOIN menu_categories mc ON mi.categoryId = mc.id
                LEFT JOIN bars b ON mi.barId = b.id
                WHERE mi.subCategory IS NOT NULL 
                  AND mi.subCategory != ''
                  AND mi.subCategory != ' '
                GROUP BY mi.subCategory, mi.categoryId, mi.barId, mc.name, b.name, mc."order"
                ORDER BY b.name, mc."order", mi.subCategory
            `);
            res.json(result.rows);
        } catch (error) {
            console.error('Erro ao listar sub-categorias:', error);
            res.status(500).json({ error: 'Erro ao listar sub-categorias.', details: error.message });
        }
    });

    // Listar subcategorias de uma categoria específica (com ordem para Edição Rápida e modais)
    router.get('/subcategories/category/:categoryId', async (req, res) => {
        const { categoryId } = req.params;
        try {
            let hasSubcategoryOrder = false;
            try {
                const col = await pool.query(
                    "SELECT 1 FROM information_schema.columns WHERE table_name = 'menu_items' AND column_name = 'subcategory_order'"
                );
                hasSubcategoryOrder = col.rows.length > 0;
            } catch (e) { /* ignorar */ }

            if (hasSubcategoryOrder) {
                const result = await pool.query(`
                    SELECT DISTINCT 
                        mi.subcategory as name,
                        mi.categoryid as "categoryId",
                        mi.barid as "barId",
                        COUNT(mi.id) as "itemsCount",
                        MIN(mi.id) as id,
                        MIN(COALESCE(mi.subcategory_order, mi."order")) as "order"
                    FROM menu_items mi
                    WHERE mi.categoryid = $1 
                      AND mi.subcategory IS NOT NULL 
                      AND mi.subcategory != ''
                      AND TRIM(mi.subcategory) != ''
                    GROUP BY mi.subcategory, mi.categoryid, mi.barid
                    ORDER BY MIN(COALESCE(mi.subcategory_order, mi."order")), mi.subcategory
                `, [categoryId]);
                return res.json(result.rows);
            }

            // Sem coluna subcategory_order: retornar ordenado por "order" e nome
            const result = await pool.query(`
                SELECT DISTINCT 
                    mi.subcategory as name,
                    mi.categoryid as "categoryId",
                    mi.barid as "barId",
                    COUNT(mi.id) as "itemsCount",
                    MIN(mi.id) as id,
                    MIN(mi."order") as "order"
                FROM menu_items mi
                WHERE mi.categoryid = $1 
                  AND mi.subcategory IS NOT NULL 
                  AND mi.subcategory != ''
                  AND TRIM(mi.subcategory) != ''
                GROUP BY mi.subcategory, mi.categoryid, mi.barid
                ORDER BY MIN(mi."order"), mi.subcategory
            `, [categoryId]);
            res.json(result.rows);
        } catch (error) {
            console.error('Erro ao listar sub-categorias da categoria:', error);
            res.status(500).json({ error: 'Erro ao listar sub-categorias da categoria.' });
        }
    });

    // Listar subcategorias de um bar específico
    router.get('/subcategories/bar/:barId', async (req, res) => {
        const { barId } = req.params;
        try {
            const result = await pool.query(`
                SELECT 
                    mi.subcategory as name,
                    mi.categoryid as "categoryId",
                    mi.barid as "barId",
                    mc.name as categoryName,
                    COUNT(mi.id) as itemsCount,
                    MIN(mi.id) as id,
                    mc."order" as categoryOrder
                FROM meu_backup_db.menu_items mi
                JOIN meu_backup_db.menu_categories mc ON mi.categoryid = mc.id
                WHERE mi.barid = $1 
                  AND mi.subcategory IS NOT NULL 
                  AND mi.subcategory != ''
                  AND mi.subcategory != ' '
                GROUP BY mi.subcategory, mi.categoryid, mi.barid, mc.name, mc."order"
                ORDER BY mc."order", mi.subcategory
            `, [barId]);
            res.json(result.rows);
        } catch (error) {
            console.error('❌ Erro ao listar sub-categorias do bar:', error);
            console.error('❌ Stack trace:', error.stack);
            res.status(500).json({ 
                error: 'Erro ao listar sub-categorias do bar.',
                details: error.message 
            });
        }
    });

    // Criar nova subcategoria (atualizando itens existentes ou criando novos)
    router.post('/subcategories', authenticateToken, requireCardapioWrite, async (req, res) => {
        const { name, categoryId, barId, order } = req.body;
        const trimmedName = String(name || '').trim();
        
        if (!trimmedName || !categoryId || !barId) {
            return res.status(400).json({ error: 'Nome, categoryId e barId são obrigatórios.' });
        }

        try {
            if (!(await assertBarInActorScope(req, res, barId))) return;

            // Verificar se a categoria existe
            const categoriesResult = await pool.query('SELECT id FROM menu_categories WHERE id = $1 AND barId = $2', [categoryId, barId]);
            if (categoriesResult.rows.length === 0) {
                return res.status(404).json({ error: 'Categoria não encontrada.' });
            }

            // Verificar se o bar existe
            const barsResult = await pool.query('SELECT id FROM bars WHERE id = $1', [barId]);
            if (barsResult.rows.length === 0) {
                return res.status(404).json({ error: 'Bar não encontrado.' });
            }

            const organizationId = await resolveOrganizationIdForBar(
                pool,
                barId,
                req.tenant?.primaryOrganizationId,
            );

            let hasSealsField = false;
            let hasVisibleField = false;
            try {
                const columnsResult = await pool.query(
                    "SELECT column_name FROM information_schema.columns WHERE table_name = 'menu_items' AND column_name IN ('seals', 'visible')"
                );
                const columns = columnsResult.rows.map((row) => row.column_name);
                hasSealsField = columns.includes('seals');
                hasVisibleField = columns.includes('visible');
            } catch (e) {
                console.log('Campo seals/visible não encontrado, seguindo sem eles');
            }

            // Transação própria: pool.query aplicaria o org do usuário e o INSERT
            // sem organization_id viola o RLS (new row violates row-level security policy).
            const client = await pool.connect();
            let result;
            try {
                await client.query('BEGIN');
                if (organizationId != null) {
                    await client.query(`SELECT set_config('app.current_org', $1, true)`, [
                        String(organizationId),
                    ]);
                } else if (req.tenant?.isAdmin) {
                    await client.query(`SELECT set_config('app.bypass_rls', 'on', true)`);
                }

                const existingResult = await client.query(
                    'SELECT COUNT(*) as count FROM menu_items WHERE subCategory = $1 AND categoryId = $2 AND barId = $3',
                    [trimmedName, categoryId, barId]
                );

                if (parseInt(existingResult.rows[0].count, 10) > 0) {
                    await client.query('ROLLBACK');
                    return res.status(409).json({ error: 'Já existe uma subcategoria com este nome nesta categoria.' });
                }

                const insert = buildSubcategoryPlaceholderInsert({
                    name: trimmedName,
                    categoryId,
                    barId,
                    order,
                    organizationId,
                    hasSeals: hasSealsField,
                    hidden: hasVisibleField,
                });

                await client.query('SAVEPOINT subcat_insert');
                try {
                    result = await client.query(insert.sql, insert.params);
                } catch (insertErr) {
                    await client.query('ROLLBACK TO SAVEPOINT subcat_insert');
                    const missingOrgColumn = insertErr && insertErr.code === '42703'
                        && /organization_id/i.test(String(insertErr.message || ''));
                    if (!missingOrgColumn) throw insertErr;
                    const fallback = buildSubcategoryPlaceholderInsert({
                        name: trimmedName,
                        categoryId,
                        barId,
                        order,
                        organizationId: null,
                        hasSeals: hasSealsField,
                        hidden: hasVisibleField,
                    });
                    result = await client.query(fallback.sql, fallback.params);
                }
                await client.query('RELEASE SAVEPOINT subcat_insert');

                if (!result || !result.rows[0] || result.rows[0].id == null) {
                    throw new Error('Insert de subcategoria não devolveu id');
                }

                await client.query('COMMIT');
            } catch (insertError) {
                await client.query('ROLLBACK').catch(() => {});
                throw insertError;
            } finally {
                client.release();
            }

            const newSubCategory = {
                id: result.rows[0].id,
                name: trimmedName,
                categoryId,
                barId,
                order: order || 0,
                itemsCount: 1
            };

            res.status(201).json(newSubCategory);
        } catch (error) {
            console.error('Erro ao criar subcategoria:', error);
            res.status(500).json({ error: 'Erro ao criar subcategoria.' });
        }
    });

    // Atualizar subcategoria (renomear): mantém os itens, só troca o nome em todos eles.
    router.put('/subcategories/:id', authenticateToken, requireCardapioWrite, async (req, res) => {
        const { id } = req.params;
        const { name, order } = req.body;

        const newName = String(name || '').trim();
        if (!newName) {
            return res.status(400).json({ error: 'Nome é obrigatório.' });
        }

        try {
            const ref = await findSubcategoryRef(pool, id);
            if (!ref) {
                return res.status(404).json({ error: 'Subcategoria não encontrada.' });
            }

            if (!(await assertBarInActorScope(req, res, ref.barId))) return;

            const result = await renameSubcategory(pool, ref, { newName, order });

            if (!result.ok) {
                if (result.code === 'DUPLICATE_NAME') {
                    return res.status(409).json({
                        error: `Já existe a subcategoria "${result.conflictName}" nesta categoria. Mova ou renomeie os itens dela antes.`,
                    });
                }
                if (result.code === 'REF_WITHOUT_SUBCATEGORY') {
                    return res.status(409).json({
                        error: 'O item de referência não tem subcategoria. Recarregue a página e tente novamente.',
                    });
                }
                return res.status(400).json({ error: 'Nome inválido para a subcategoria.' });
            }

            console.log(
                `[cardapio] subcategoria renomeada bar=${ref.barId} categoria=${ref.categoryId} ` +
                `"${result.previousName}" -> "${result.name}" itens=${result.updatedItems}`
            );

            res.json({
                id: ref.id,
                name: result.name,
                previousName: result.previousName,
                categoryId: ref.categoryId,
                barId: ref.barId,
                updatedItems: result.updatedItems,
                message: `Subcategoria renomeada para "${result.name}" em ${result.updatedItems} item(ns).`,
            });
        } catch (error) {
            console.error('Erro ao atualizar subcategoria:', error);
            res.status(500).json({ error: 'Erro ao atualizar subcategoria.' });
        }
    });

    // Excluir subcategoria
    router.delete('/subcategories/:id', authenticateToken, requireCardapioWrite, async (req, res) => {
        const { id } = req.params;

        try {
            const ref = await findSubcategoryRef(pool, id);
            if (!ref) {
                return res.status(404).json({ error: 'Subcategoria não encontrada.' });
            }

            const subCategoryName = ref.name;
            const categoryId = ref.categoryId;
            const barId = ref.barId;

            if (!(await assertBarInActorScope(req, res, barId))) return;

            // Verificar se há outros itens usando esta subcategoria
            const otherItemsResult = await pool.query(
                `SELECT COUNT(*) AS count FROM menu_items
                  WHERE LOWER(TRIM(subcategory)) = LOWER($1)
                    AND categoryid = $2
                    AND barid = $3
                    AND id != $4`,
                [subCategoryName, categoryId, barId, id]
            );

            const otherItems = parseInt(otherItemsResult.rows[0].count, 10);
            if (otherItems > 0) {
                return res.status(400).json({
                    error: `Não é possível excluir esta subcategoria. Ela está sendo usada por ${otherItems} outro(s) item(s).`,
                    itemsCount: otherItems
                });
            }

            // Excluir o item que representa a subcategoria
            await pool.query('DELETE FROM menu_items WHERE id = $1', [id]);

            res.json({ 
                message: 'Subcategoria excluída com sucesso.',
                deletedSubCategory: {
                    name: subCategoryName,
                    categoryId,
                    barId
                }
            });
        } catch (error) {
            console.error('Erro ao excluir subcategoria:', error);
            res.status(500).json({ error: 'Erro ao excluir subcategoria.' });
        }
    });

    // Reordenar subcategorias de uma categoria (atualiza apenas subcategory_order; não mexe em "order" dos itens)
    router.put('/subcategories/reorder/:categoryId', authenticateToken, requireCardapioWrite, async (req, res) => {
        const { categoryId } = req.params;
        const { subcategoryNames } = req.body; // Array de nomes na nova ordem

        if (!Array.isArray(subcategoryNames) || subcategoryNames.length === 0) {
            return res.status(400).json({ error: 'Array de nomes de subcategorias é obrigatório.' });
        }

        try {
            // Verificar se a categoria existe
            const categoriesResult = await pool.query('SELECT id, barid FROM menu_categories WHERE id = $1', [categoryId]);
            if (categoriesResult.rows.length === 0) {
                return res.status(404).json({ error: 'Categoria não encontrada.' });
            }

            if (!(await assertBarInActorScope(req, res, categoriesResult.rows[0].barid))) return;

            // Verificar se a coluna subcategory_order existe (compatível antes da migration)
            let useSubcategoryOrder = false;
            try {
                const colResult = await pool.query(
                    "SELECT 1 FROM information_schema.columns WHERE table_name = 'menu_items' AND column_name = 'subcategory_order'"
                );
                useSubcategoryOrder = colResult.rows.length > 0;
            } catch (e) { /* ignorar */ }

            for (let i = 0; i < subcategoryNames.length; i++) {
                const targetName = String(subcategoryNames[i] || '').trim();
                if (!targetName) continue;
                if (useSubcategoryOrder) {
                    // Atualiza ordem e normaliza o nome (trim/case-insensitive) para evitar
                    // "perda" de ordem quando existem variações de espaços/letras.
                    await pool.query(
                        `UPDATE menu_items
                         SET subcategory_order = $1,
                             subcategory = $2
                         WHERE categoryid = $3
                           AND LOWER(TRIM(subcategory)) = LOWER(TRIM($2))`,
                        [i, targetName, categoryId]
                    );
                } else {
                    // Fallback antes da migration: usar "order" como antes
                    await pool.query(
                        `UPDATE menu_items
                         SET "order" = $1,
                             subcategory = $2
                         WHERE categoryid = $3
                           AND LOWER(TRIM(subcategory)) = LOWER(TRIM($2))`,
                        [i, targetName, categoryId]
                    );
                }
            }

            // Buscar subcategorias atualizadas
            const orderExpr = useSubcategoryOrder
                ? 'COALESCE(subcategory_order, "order")'
                : '"order"';
            const updatedResult = await pool.query(`
                SELECT DISTINCT 
                    subcategory as name,
                    categoryid as "categoryId",
                    barid as "barId",
                    COUNT(*) as "itemsCount",
                    MIN(${orderExpr}) as "order"
                FROM menu_items 
                WHERE categoryid = $1 AND subcategory IS NOT NULL AND TRIM(subcategory) != ''
                GROUP BY subcategory, categoryid, barid
                ORDER BY MIN(${orderExpr}), name
            `, [categoryId]);

            res.json({
                message: 'Ordem das subcategorias atualizada com sucesso.',
                subcategories: updatedResult.rows
            });
        } catch (error) {
            console.error('Erro ao reordenar subcategorias:', error);
            res.status(500).json({ error: 'Erro ao reordenar subcategorias.' });
        }
    });

    // ============================================
    // ROTAS PARA ITENS (ATUALIZADAS)
    // ============================================

    // Rotas para Itens
    router.post('/items', authenticateToken, requireCardapioWrite, async (req, res) => {
        const { name, description, price, imageUrl, categoryId, barId, subCategory, order, toppings, seals } = req.body;
        if (!(await assertBarInActorScope(req, res, barId))) return;
        const organizationId = await resolveOrganizationIdForBar(
            pool,
            barId,
            req.tenant?.primaryOrganizationId,
        );
        try {
            await ensureMenuItemPriceRangeColumns(pool);
        } catch (error) {
            console.warn('⚠️ Faixa de preço do cardápio:', error.message);
        }
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            if (organizationId != null) {
                await client.query(`SELECT set_config('app.current_org', $1, true)`, [
                    String(organizationId),
                ]);
            }

            // Tentar sempre usar o campo seals, se falhar, usar versão sem seals
            let hasSealsField = false;
            let itemId;

            try {
                // Tentar com seals + organization_id
                const sealsJson = seals && Array.isArray(seals) ? JSON.stringify(seals) : null;
                if (organizationId != null) {
                    const query =
                        'INSERT INTO menu_items (name, description, price, imageUrl, categoryId, barId, subCategory, "order", seals, organization_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id';
                    const values = [
                        name,
                        description,
                        price,
                        imageUrl,
                        categoryId,
                        barId,
                        subCategory || null,
                        order,
                        sealsJson,
                        organizationId,
                    ];
                    const result = await client.query(query, values);
                    hasSealsField = true;
                    itemId = result.rows[0].id;
                    console.log('✅ Item criado com selos e organization_id');
                } else {
                    const query =
                        'INSERT INTO menu_items (name, description, price, imageUrl, categoryId, barId, subCategory, "order", seals) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id';
                    const values = [
                        name,
                        description,
                        price,
                        imageUrl,
                        categoryId,
                        barId,
                        subCategory || null,
                        order,
                        sealsJson,
                    ];
                    const result = await client.query(query, values);
                    hasSealsField = true;
                    itemId = result.rows[0].id;
                    console.log('✅ Item criado com selos');
                }
            } catch (e) {
                // Se falhar, usar versão sem seals (mantém organization_id se disponível)
                console.log('⚠️ Campo seals não disponível, criando item sem selos:', e.message);
                if (organizationId != null) {
                    const query =
                        'INSERT INTO menu_items (name, description, price, imageUrl, categoryId, barId, subCategory, "order", organization_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id';
                    const values = [
                        name,
                        description,
                        price,
                        imageUrl,
                        categoryId,
                        barId,
                        subCategory || null,
                        order,
                        organizationId,
                    ];
                    const result = await client.query(query, values);
                    itemId = result.rows[0].id;
                } else {
                    const query =
                        'INSERT INTO menu_items (name, description, price, imageUrl, categoryId, barId, subCategory, "order") VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id';
                    const values = [
                        name,
                        description,
                        price,
                        imageUrl,
                        categoryId,
                        barId,
                        subCategory || null,
                        order,
                    ];
                    const result = await client.query(query, values);
                    itemId = result.rows[0].id;
                }
            }

            if (toppings && toppings.length > 0) {
                const toppingIds = [];
                for (const topping of toppings) {
                    const toppingResult = await client.query('INSERT INTO toppings (name, price) VALUES ($1, $2) RETURNING id', [topping.name, topping.price]);
                    toppingIds.push(toppingResult.rows[0].id);
                }

                for (const toppingId of toppingIds) {
                    await client.query('INSERT INTO item_toppings (item_id, topping_id) VALUES ($1, $2)', [itemId, toppingId]);
                }
            }

            await saveMenuItemFeatured(client, itemId, req.body.featured);
            await saveMenuItemPriceRange(client, itemId, req.body);

            await client.query('COMMIT');

            if (req.user) {
                try {
                    const u = await pool.query('SELECT id, name, email, role FROM users WHERE id = $1', [req.user.id]);
                    const barRow = await pool.query('SELECT name FROM bars WHERE id = $1', [barId]);
                    if (u.rows.length > 0) {
                        const user = u.rows[0];
                        const afterRow = await pool.query(
                            `SELECT mi.id, mi.name, mi.description, mi.price, mi.categoryid, mi.barid, mi.subcategory, mi."order"
                             FROM menu_items mi WHERE mi.id = $1`,
                            [itemId]
                        );
                        await logAction(pool, {
                            userId: user.id,
                            userName: user.name,
                            userEmail: user.email,
                            userRole: user.role,
                            actionType: 'create_cardapio_item',
                            actionDescription: `Criou item do cardápio: ${name}`,
                            resourceType: 'menu_item',
                            resourceId: itemId,
                            establishmentId: barId,
                            establishmentName: barRow.rows[0]?.name || null,
                            status: 'success',
                            additionalData: {
                                audit: {
                                    before: null,
                                    after: auditMenuItemSnapshot(afterRow.rows[0]),
                                },
                            },
                        });
                    }
                } catch (e) {
                    console.warn('⚠️ Log cardápio (create item):', e.message);
                }
            }

            res.status(201).json({ id: itemId, ...req.body });
        } catch (error) {
            await client.query('ROLLBACK');
            console.error('Erro ao criar item:', error);
            res.status(500).json({ error: 'Erro ao criar item.' });
        } finally {
            if (client) client.release();
        }
    });

    router.get('/items', async (req, res) => {
        try {
            const { releaseExpiredMenuPauses } = require('../services/staffAgent/menuActions');
            await releaseExpiredMenuPauses(pool);
            const { barId } = req.query;
            
            // Verificar quais campos existem na tabela
            let hasSealsField = false;
            let hasVisibleField = false;
            let hasSubcategoryOrderField = false;
            let hasFeaturedField = false;
            let hasPriceRangeField = false;
            try {
                await ensureMenuItemPriceRangeColumns(pool);
            } catch (error) {
                console.warn('⚠️ Faixa de preço do cardápio:', error.message);
            }
            try {
                const columnsResult = await pool.query(
                    "SELECT column_name FROM information_schema.columns WHERE table_name = 'menu_items' AND column_name IN ('seals', 'visible', 'subcategory_order', 'featured', 'price_from', 'price_to')"
                );
                const columns = columnsResult.rows.map(row => row.column_name);
                hasSealsField = columns.includes('seals');
                hasVisibleField = columns.includes('visible');
                hasSubcategoryOrderField = columns.includes('subcategory_order');
                hasFeaturedField = columns.includes('featured');
                hasPriceRangeField = columns.includes('price_from') && columns.includes('price_to');
            } catch (e) {
                console.log('⚠️ Erro ao verificar colunas, usando versão compatível');
            }
            
            // Construir query baseada nos campos disponíveis (colunas estão em minúsculas no PostgreSQL)
            // IMPORTANTE: Todos os campos no SELECT devem estar no GROUP BY
            const groupByFields = [
                'mi.id', 'mi.name', 'mi.description', 'mi.price', 'mi.imageurl',
                'mi.categoryid', 'mi.barid', 'mi."order"', 'mc.name', 'mc.id', 'mi.subcategory',
                'category_ref_id'
            ];
            
            if (hasSealsField) {
                groupByFields.push('mi.seals');
            }
            if (hasVisibleField) {
                groupByFields.push('mi.visible');
            }
            if (hasFeaturedField) {
                groupByFields.push('mi.featured');
            }
            if (hasPriceRangeField) {
                groupByFields.push('mi.price_from', 'mi.price_to');
            }
            if (hasSubcategoryOrderField) {
                groupByFields.push('mi.subcategory_order');
            }
            
            const sealsSelect = hasSealsField ? 'mi.seals,' : '';
            const visibleSelect = hasVisibleField 
                ? `CASE 
                    WHEN mi.visible IS NULL THEN 1
                    ELSE (mi.visible::int)
                   END AS visible,`
                : '1 AS visible,';

            let barFilterSql = '';
            let queryParams = [];
            if (barId) {
                if (req.user) {
                    const actor = await resolveActorScope(pool, req.user);
                    if (!(await canAccessBarId(pool, actor, barId))) {
                        return res.status(404).json({ error: 'Não encontrado' });
                    }
                }
                barFilterSql = 'AND mi.barid = $1';
                queryParams = [barId];
            } else if (req.user) {
                // Admin autenticado: isola por bars da org (place id ≠ bar id).
                const actor = await resolveActorScope(pool, req.user);
                const barIds = await resolveAccessibleBarIds(pool, actor);
                if (barIds == null) {
                    barFilterSql = '';
                    queryParams = [];
                } else if (barIds.length === 0) {
                    return res.json([]);
                } else {
                    barFilterSql = 'AND mi.barid = ANY($1::int[])';
                    queryParams = [barIds];
                }
            }
            // Anônimo sem barId: listagem pública completa (páginas /cardapio/[slug]).
            
            const query = `
                SELECT 
                    mi.id, 
                    mi.name, 
                    mi.description, 
                    mi.price, 
                    mi.imageurl as "imageUrl",
                    mi.categoryid as "categoryId", 
                    mi.barid as "barId", 
                    mi."order", 
                    mc.name as category,
                    mc.id as category_ref_id,
                    mi.subcategory as "subCategoryName",
                    ${sealsSelect}
                    ${visibleSelect}
                    ${hasFeaturedField ? 'COALESCE(mi.featured, false) AS featured,' : 'false AS featured,'}
                    ${hasPriceRangeField ? 'mi.price_from AS "priceFrom", mi.price_to AS "priceTo",' : 'NULL::numeric AS "priceFrom", NULL::numeric AS "priceTo",'}
                    ${hasSubcategoryOrderField ? 'mi.subcategory_order AS "subcategoryOrder",' : 'NULL::int AS "subcategoryOrder",'}
                    string_agg(
                        t.id::text || ':' || t.name || ':' || t.price::text, 
                        '|'
                    ) as toppings
                FROM menu_items mi 
                JOIN menu_categories mc ON mi.categoryid = mc.id
                LEFT JOIN item_toppings it ON mi.id = it.item_id
                LEFT JOIN toppings t ON it.topping_id = t.id
                WHERE mi.deleted_at IS NULL
                ${barFilterSql}
                GROUP BY ${groupByFields.join(', ')}
                ORDER BY mi.barid, mi.categoryid, ${hasSubcategoryOrderField ? 'COALESCE(mi.subcategory_order, mi."order"), ' : ''}mi."order"
            `;
            
            const result = await pool.query(query, queryParams);
            const apiBase = getPublicApiBaseUrl(req);

            const itemsWithToppings = result.rows.map((item) => {
                // Processar toppings do GROUP_CONCAT
                let toppings = [];
                if (item.toppings) {
                    toppings = item.toppings.split('|')
                        .filter(t => t.trim() !== '')
                        .map(t => {
                            const [id, name, price] = t.split(':');
                            return { id: parseInt(id), name, price: parseFloat(price) };
                        });
                }
                
                // Converter seals de JSON para array (apenas se o campo existir)
                let seals = [];
                if (hasSealsField && item.seals) {
                    try {
                        seals = JSON.parse(item.seals);
                    } catch (e) {
                        console.error('Erro ao parsear seals:', e);
                        seals = [];
                    }
                }
                
                // Normalizar imageUrl → Firebase direto (ou proxy se sem FIREBASE_STORAGE_BUCKET)
                let imageUrl = item.imageUrl || null;
                if (imageUrl && typeof imageUrl === 'string') {
                    if (!imageUrl.startsWith('http://') && !imageUrl.startsWith('https://')) {
                        const cleanFilename = imageUrl.startsWith('/') ? imageUrl.substring(1) : imageUrl;
                        imageUrl = normalizeMenuItemImageUrlForPublic(apiBase, cleanFilename);
                    } else {
                        imageUrl = normalizeMenuItemImageUrlForPublic(apiBase, imageUrl);
                    }
                } else {
                    imageUrl = null;
                }
                
                // Verificar se o preço é -1 (Sob Consulta)
                const isPriceOnRequest = item.price === -1 || item.price === '-1';
                
                return { 
                    ...item,
                    imageUrl, 
                    toppings, 
                    seals,
                    isPriceOnRequest: isPriceOnRequest,
                    featured: isFeaturedFlag(item.featured),
                    priceFrom: normalizeOptionalPrice(item.priceFrom),
                    priceTo: normalizeOptionalPrice(item.priceTo),
                };
            });

            let schedules = [];
            try {
                schedules = await listPauseSchedules(pool, barId ? { barId } : {});
            } catch (scheduleError) {
                console.warn('⚠️ Pausas agendadas indisponíveis:', scheduleError.message);
            }
            const itemsWithSchedule = applySchedulesToMenuItems(itemsWithToppings, schedules)
                .filter((item) => !isSubcategoryPlaceholderName(item.name));

            res.set('Cache-Control', 'private, no-store');
            res.json(itemsWithSchedule);
        } catch (error) {
            console.error('Erro ao listar itens:', error);
            res.status(500).json({ error: 'Erro ao listar itens.' });
        }
    });

    // Rota para buscar um item específico
    // Lixeira precisa vir antes de /items/:id para não tratar "trash" como id.
    router.get('/items/trash', authenticateToken, async (req, res) => {
        try {
            const actor = await resolveActorScope(pool, req.user);
            const barIds = await resolveAccessibleBarIds(pool, actor);
            const params = [];
            let scopeSql = '';
            if (Array.isArray(barIds)) {
                if (!barIds.length) {
                    return res.json({
                        success: true,
                        items: [],
                        total: 0,
                        itemsExpiringSoon: 0,
                    });
                }
                params.push(barIds);
                scopeSql = ' AND mi.barid = ANY($1::int[])';
            }
            const query = `
                SELECT 
                    mi.id, 
                    mi.name, 
                    mi.description, 
                    mi.price, 
                    mi.imageurl as "imageUrl",
                    mi.categoryid as "categoryId", 
                    mi.barid as "barId", 
                    mi."order", 
                    mc.name as category,
                    mi.subcategory as "subCategoryName",
                    mi.deleted_at,
                    CASE 
                        WHEN mi.deleted_at IS NULL THEN NULL
                        ELSE EXTRACT(EPOCH FROM (NOW() - mi.deleted_at)) / 86400
                    END as days_deleted,
                    CASE 
                        WHEN mi.visible IS NULL THEN 1
                        ELSE (mi.visible::int)
                    END AS visible
                FROM menu_items mi 
                LEFT JOIN menu_categories mc ON mi.categoryid = mc.id
                WHERE mi.deleted_at IS NOT NULL${scopeSql}
                ORDER BY mi.deleted_at DESC
            `;

            const result = await pool.query(query, params);

            const items = result.rows.map((item) => ({
                ...item,
                daysDeleted: item.days_deleted ? Math.floor(item.days_deleted) : 0,
                canRestore: item.days_deleted ? item.days_deleted < 30 : true
            }));

            res.json({
                success: true,
                items: items,
                total: items.length,
                itemsExpiringSoon: items.filter(item => item.daysDeleted >= 25 && item.daysDeleted < 30).length
            });
        } catch (error) {
            console.error('Erro ao listar itens da lixeira:', error);
            res.status(500).json({ error: 'Erro ao listar itens da lixeira.', details: error.message });
        }
    });

    router.get('/items/:id', async (req, res) => {
        const { id } = req.params;
        try {
            // Verificar se o campo seals existe
            let hasSealsField = false;
            try {
                const columnsResult = await pool.query(
                    "SELECT column_name FROM information_schema.columns WHERE table_name = 'menu_items' AND column_name = 'seals'"
                );
                hasSealsField = columnsResult.rows.length > 0;
            } catch (e) {
                console.log('Campo seals não encontrado, usando versão compatível');
            }

            const query = hasSealsField ? `
                SELECT 
                    mi.id, 
                    mi.name, 
                    mi.description, 
                    mi.price, 
                    mi.imageurl as "imageUrl", 
                    mi.categoryid as "categoryId", 
                    mi.barid as "barId", 
                    mi."order", 
                    mc.name as category,
                    mi.subcategory as "subCategoryName",
                    mi.seals,
                    mi.deleted_at,
                    mi.visible
                FROM menu_items mi 
                JOIN menu_categories mc ON mi.categoryid = mc.id
                WHERE mi.id = $1
            ` : `
                SELECT 
                    mi.id, 
                    mi.name, 
                    mi.description, 
                    mi.price, 
                    mi.imageurl as "imageUrl", 
                    mi.categoryid as "categoryId", 
                    mi.barid as "barId", 
                    mi."order", 
                    mc.name as category,
                    mi.subcategory as "subCategoryName",
                    mi.deleted_at,
                    mi.visible
                FROM menu_items mi 
                JOIN menu_categories mc ON mi.categoryid = mc.id
                WHERE mi.id = $1
            `;

            const itemsResult = await pool.query(query, [id]);
            if (itemsResult.rows.length === 0) {
                return res.status(404).json({ error: 'Item não encontrado.' });
            }
            const item = itemsResult.rows[0];
            const isDeleted = item.deleted_at != null;
            const isHidden = item.visible === false || item.visible === 0;
            if (isDeleted || isHidden) {
                if (!req.user) {
                    return res.status(404).json({ error: 'Item não encontrado.' });
                }
                if (!(await assertBarInActorScope(req, res, item.barId))) return;
            }
            const apiBase = getPublicApiBaseUrl(req);
            const toppingsResult = await pool.query('SELECT t.id, t.name, t.price FROM toppings t JOIN item_toppings it ON t.id = it.topping_id WHERE it.item_id = $1', [id]);
            
            // Converter seals de JSON para array (apenas se o campo existir)
            let seals = [];
            if (hasSealsField && item.seals) {
                try {
                    seals = JSON.parse(item.seals);
                } catch (e) {
                    console.error('Erro ao parsear seals:', e);
                    seals = [];
                }
            }
            
            let imageUrl = item.imageUrl || null;
            if (imageUrl && typeof imageUrl === 'string') {
                if (!imageUrl.startsWith('http://') && !imageUrl.startsWith('https://')) {
                    const cleanFilename = imageUrl.startsWith('/') ? imageUrl.substring(1) : imageUrl;
                    imageUrl = normalizeMenuItemImageUrlForPublic(apiBase, cleanFilename);
                } else {
                    imageUrl = normalizeMenuItemImageUrlForPublic(apiBase, imageUrl);
                }
            } else {
                imageUrl = null;
            }
            
            // Verificar se o preço é -1 (Sob Consulta)
            const isPriceOnRequest = item.price === -1 || item.price === '-1';
            
            const normalizedItem = {
                ...item,
                imageUrl,
                toppings: toppingsResult.rows,
                seals,
                isPriceOnRequest: isPriceOnRequest,
                priceFrom: null,
                priceTo: null,
            };

            try {
                await ensureMenuItemPriceRangeColumns(pool);
                const rangeResult = await pool.query(
                    'SELECT price_from AS "priceFrom", price_to AS "priceTo" FROM menu_items WHERE id = $1',
                    [id],
                );
                normalizedItem.priceFrom = normalizeOptionalPrice(rangeResult.rows[0]?.priceFrom);
                normalizedItem.priceTo = normalizeOptionalPrice(rangeResult.rows[0]?.priceTo);
            } catch (rangeError) {
                console.warn('⚠️ Faixa de preço do item:', rangeError.message);
            }
            
            res.set('Cache-Control', 'private, no-store');
            res.json(normalizedItem);
        } catch (error) {
            console.error('Erro ao buscar item:', error);
            res.status(500).json({ error: 'Erro ao buscar item.' });
        }
    });

    // Rota para atualizar um item
    router.put('/items/:id', authenticateToken, requireCardapioWrite, async (req, res) => {
        const { id } = req.params;
        const { name, description, price, imageUrl, categoryId, barId, subCategory, order, toppings, seals } = req.body;

        const beforeSnapResult = await pool.query(
            `SELECT mi.id, mi.name, mi.description, mi.price, mi.categoryid, mi.barid, mi.subcategory, mi."order"
             FROM menu_items mi WHERE mi.id = $1`,
            [id]
        );
        if (beforeSnapResult.rows.length === 0) {
            return res.status(404).json({ error: 'Item não encontrado.' });
        }
        const beforeAudit = auditMenuItemSnapshot(beforeSnapResult.rows[0]);
        const currentBarId = beforeSnapResult.rows[0].barid;
        if (!(await assertBarInActorScope(req, res, currentBarId))) return;
        if (barId != null && !(await assertBarInActorScope(req, res, barId))) return;

        try {
            await ensureMenuItemPriceRangeColumns(pool);
        } catch (error) {
            console.warn('⚠️ Faixa de preço do cardápio:', error.message);
        }
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            if (req.tenant?.isAdmin) {
                await client.query(`SELECT set_config('app.bypass_rls', 'on', true)`);
            } else if (req.tenant?.primaryOrganizationId != null) {
                await client.query(`SELECT set_config('app.current_org', $1, true)`, [
                    String(req.tenant.primaryOrganizationId),
                ]);
            }

            const effectiveBarId = barId != null ? barId : currentBarId;
            const organizationId = await resolveOrganizationIdForBar(
                client,
                effectiveBarId,
                req.tenant?.primaryOrganizationId,
            );
            const sameOrg =
                organizationId != null &&
                String(organizationId) === String(req.tenant?.primaryOrganizationId);
            if (organizationId != null && (req.tenant?.isAdmin || sameOrg || req.tenant?.primaryOrganizationId == null)) {
                await client.query(`SELECT set_config('app.current_org', $1, true)`, [
                    String(organizationId),
                ]);
                await client.query(
                    `UPDATE menu_items
                        SET organization_id = $1
                      WHERE id = $2
                        AND (organization_id IS NULL OR organization_id IS DISTINCT FROM $1)`,
                    [organizationId, id],
                );
            }

            // Tentar sempre usar o campo seals, se falhar, usar versão sem seals
            let hasSealsField = false;

            await client.query('SAVEPOINT item_seals');
            try {
                // Tentar com seals primeiro
                const sealsJson = seals && Array.isArray(seals) ? JSON.stringify(seals) : null;
                const query = 'UPDATE menu_items SET name = $1, description = $2, price = $3, imageUrl = $4, categoryId = $5, barId = $6, subCategory = $7, "order" = $8, seals = $9 WHERE id = $10';
                const values = [name, description, price, imageUrl, categoryId, effectiveBarId, subCategory || null, order, sealsJson, id];
                
                await client.query(query, values);
                await client.query('RELEASE SAVEPOINT item_seals');
                hasSealsField = true;
                console.log('✅ Item atualizado com selos');
            } catch (e) {
                await client.query('ROLLBACK TO SAVEPOINT item_seals');
                // Se falhar, usar versão sem seals
                console.log('⚠️ Campo seals não disponível, atualizando item sem selos:', e.message);
                const query = 'UPDATE menu_items SET name = $1, description = $2, price = $3, imageUrl = $4, categoryId = $5, barId = $6, subCategory = $7, "order" = $8 WHERE id = $9';
                const values = [name, description, price, imageUrl, categoryId, effectiveBarId, subCategory || null, order, id];
                
                await client.query(query, values);
            }

            await saveMenuItemFeatured(client, id, req.body.featured);
            await saveMenuItemPriceRange(client, id, req.body);
            
            await client.query('DELETE FROM item_toppings WHERE item_id = $1', [id]);
            
            if (toppings && toppings.length > 0) {
                const toppingIds = [];
                for (const topping of toppings) {
                    let toppingId;
                    // Tenta encontrar o topping existente pelo nome e preço
                    const existingToppingsResult = await client.query('SELECT id FROM toppings WHERE name = $1 AND price = $2', [topping.name, topping.price]);
                    if (existingToppingsResult.rows.length > 0) {
                        toppingId = existingToppingsResult.rows[0].id;
                    } else {
                        // Se não encontrar, insere um novo
                        const toppingResult = await client.query('INSERT INTO toppings (name, price) VALUES ($1, $2) RETURNING id', [topping.name, topping.price]);
                        toppingId = toppingResult.rows[0].id;
                    }
                    toppingIds.push(toppingId);
                }

                for (const toppingId of toppingIds) {
                    await client.query('INSERT INTO item_toppings (item_id, topping_id) VALUES ($1, $2)', [id, toppingId]);
                }
            }
            
            await client.query('COMMIT');

            if (req.user) {
                try {
                    const u = await pool.query('SELECT id, name, email, role FROM users WHERE id = $1', [req.user.id]);
                    const barRow = await pool.query('SELECT name FROM bars WHERE id = $1', [barId]);
                    const afterRow = await pool.query(
                        `SELECT mi.id, mi.name, mi.description, mi.price, mi.categoryid, mi.barid, mi.subcategory, mi."order"
                         FROM menu_items mi WHERE mi.id = $1`,
                        [id]
                    );
                    if (u.rows.length > 0 && afterRow.rows.length > 0) {
                        const user = u.rows[0];
                        await logAction(pool, {
                            userId: user.id,
                            userName: user.name,
                            userEmail: user.email,
                            userRole: user.role,
                            actionType: 'update_cardapio_item',
                            actionDescription: `Atualizou item do cardápio #${id}: ${name}`,
                            resourceType: 'menu_item',
                            resourceId: parseInt(id, 10),
                            establishmentId: barId,
                            establishmentName: barRow.rows[0]?.name || null,
                            status: 'success',
                            additionalData: {
                                audit: {
                                    before: beforeAudit,
                                    after: auditMenuItemSnapshot(afterRow.rows[0]),
                                },
                            },
                        });
                    }
                } catch (e) {
                    console.warn('⚠️ Log cardápio (update item):', e.message);
                }
            }

            res.json({
                message: 'Item atualizado com sucesso.',
                priceFrom: Object.prototype.hasOwnProperty.call(req.body, 'priceFrom')
                    ? parseStoredMenuPrice(req.body.priceFrom)
                    : undefined,
                priceTo: Object.prototype.hasOwnProperty.call(req.body, 'priceTo')
                    ? parseStoredMenuPrice(req.body.priceTo)
                    : undefined,
            });
        } catch (error) {
            await client.query('ROLLBACK');
            console.error('Erro ao atualizar item:', error);
            res.status(500).json({ error: 'Erro ao atualizar item.' });
        } finally {
            if (client) client.release();
        }
    });

    // ============================================
    // NOVO: Rota para alternar visibilidade de um item (ocultar/mostrar)
    // ============================================
    router.patch('/items/:id/visibility', authenticateToken, requireCardapioWrite, async (req, res) => {
        const { id } = req.params;
        const { visible } = req.body; // true (1) ou false (0)
        
        try {
            // Verificar se o item existe
            const itemsResult = await pool.query('SELECT id, name, visible, barid FROM menu_items WHERE id = $1', [id]);
            
            if (itemsResult.rows.length === 0) {
                return res.status(404).json({ error: 'Item não encontrado.' });
            }
            
            const currentItem = itemsResult.rows[0];
            if (!(await assertBarInActorScope(req, res, currentItem.barid))) return;
            const currentVisible = currentItem.visible === true || currentItem.visible === 1;
            const newVisibility = visible !== undefined ? Boolean(visible) : !currentVisible;
            
            // Atualizar visibilidade
            await pool.query('UPDATE menu_items SET visible = $1 WHERE id = $2', [newVisibility, id]);

            try {
                const barRes = await pool.query('SELECT barid FROM menu_items WHERE id = $1', [id]);
                const barId = barRes.rows[0]?.barid;
                const { emitMenuItemVisibilityChanged } = require('../utils/menuRealtime');
                emitMenuItemVisibilityChanged({
                    barId,
                    itemId: Number(id),
                    name: currentItem.name,
                    visible: newVisibility,
                });
            } catch (_) {
                /* realtime opcional */
            }
            
            res.json({ 
                message: newVisibility ? 'Item tornado visível com sucesso.' : 'Item ocultado com sucesso.',
                item: {
                    id,
                    name: currentItem.name,
                    visible: newVisibility,
                    status: newVisibility ? 'visível' : 'oculto'
                }
            });
        } catch (error) {
            console.error('Erro ao alternar visibilidade do item:', error);
            res.status(500).json({ error: 'Erro ao alternar visibilidade do item.' });
        }
    });
    
    // Rota para deletar um item (soft delete - vai para lixeira)
    router.delete('/items/:id', authenticateToken, requireCardapioWrite, async (req, res) => {
        const { id } = req.params;
        const { permanent } = req.query; // Se permanent=true, exclui permanentemente
        
        const existing = await pool.query('SELECT barid FROM menu_items WHERE id = $1', [id]);
        if (existing.rows.length === 0) {
            return res.status(404).json({ error: 'Item não encontrado.' });
        }
        if (!(await assertBarInActorScope(req, res, existing.rows[0].barid))) return;

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            
            if (permanent === 'true') {
                // Exclusão permanente (para limpeza após 30 dias ou admin)
                await client.query('DELETE FROM item_toppings WHERE item_id = $1', [id]);
                await client.query('DELETE FROM menu_items WHERE id = $1', [id]);
                await client.query('COMMIT');
                res.json({ message: 'Item deletado permanentemente com sucesso.' });
            } else {
                // Soft delete (marca como deletado)
                await client.query(
                    'UPDATE menu_items SET deleted_at = NOW() WHERE id = $1',
                    [id]
                );
                await client.query('COMMIT');
                res.json({ 
                    message: 'Item movido para a lixeira. Você pode restaurá-lo dentro de 30 dias.',
                    deletedAt: new Date().toISOString()
                });
            }
        } catch (error) {
            await client.query('ROLLBACK');
            console.error('Erro ao deletar item:', error);
            res.status(500).json({ error: 'Erro ao deletar item.', details: error.message });
        } finally {
            if (client) client.release();
        }
    });

    // Rota para restaurar item da lixeira
    router.patch('/items/:id/restore', authenticateToken, requireCardapioWrite, async (req, res) => {
        const { id } = req.params;
        
        try {
            // Verificar se o item existe e está deletado
            const checkResult = await pool.query(
                'SELECT id, name, deleted_at, barid FROM menu_items WHERE id = $1',
                [id]
            );
            
            if (checkResult.rows.length === 0) {
                return res.status(404).json({ error: 'Item não encontrado.' });
            }
            
            const item = checkResult.rows[0];
            if (!(await assertBarInActorScope(req, res, item.barid))) return;
            
            if (item.deleted_at === null) {
                return res.status(400).json({ error: 'Item não está na lixeira. Ele já está ativo.' });
            }
            
            // Verificar se já passou de 30 dias
            const daysDeleted = (new Date().getTime() - new Date(item.deleted_at).getTime()) / (1000 * 60 * 60 * 24);
            
            if (daysDeleted >= 30) {
                return res.status(400).json({ 
                    error: 'Item não pode ser restaurado. Passou mais de 30 dias desde a exclusão.',
                    daysDeleted: Math.floor(daysDeleted)
                });
            }
            
            // Restaurar item (remover deleted_at)
            await pool.query(
                'UPDATE menu_items SET deleted_at = NULL WHERE id = $1',
                [id]
            );
            
            res.json({
                success: true,
                message: 'Item restaurado com sucesso!',
                item: {
                    id: item.id,
                    name: item.name
                }
            });
        } catch (error) {
            console.error('Erro ao restaurar item:', error);
            res.status(500).json({ error: 'Erro ao restaurar item.', details: error.message });
        }
    });

    // ============================================
    // Pausa agendada por categoria (global — cardápio público + admin)
    // ============================================
    router.get('/pause-schedules', async (req, res) => {
        try {
            const barId = req.query.barId || req.query.bar_id || null;
            const categoryId = req.query.categoryId || req.query.category_id || null;
            if (!req.user && !barId) {
                return res.status(403).json({ error: 'Não autenticado' });
            }
            if (req.user && barId && !(await assertBarInActorScope(req, res, barId))) return;
            let rows = await listPauseSchedules(pool, {
                barId: barId ? Number(barId) : undefined,
                categoryId: categoryId ? Number(categoryId) : undefined,
            });
            if (req.user && !barId) {
                const actor = await resolveActorScope(pool, req.user);
                const barIds = await resolveAccessibleBarIds(pool, actor);
                if (Array.isArray(barIds)) {
                    const allowed = new Set(barIds.map(Number));
                    rows = rows.filter((row) => allowed.has(Number(row.bar_id)));
                }
            }
            res.json(rows);
        } catch (error) {
            console.error('Erro ao listar pausas agendadas:', error);
            res.status(500).json({ error: 'Erro ao listar pausas agendadas.' });
        }
    });

    router.post('/pause-schedules', authenticateToken, requireCardapioWrite, async (req, res) => {
        try {
            const barId = Number(req.body?.bar_id ?? req.body?.barId);
            if (!(await assertBarInActorScope(req, res, barId))) return;
            const created = await createPauseSchedules(pool, req.body);
            res.status(201).json({ schedules: created });
        } catch (error) {
            console.error('Erro ao criar pausa agendada:', error);
            res.status(400).json({ error: error.message || 'Erro ao criar pausa agendada.' });
        }
    });

    router.delete('/pause-schedules/:id', authenticateToken, requireCardapioWrite, async (req, res) => {
        try {
            const id = Number(req.params.id);
            const existing = await pool.query(
                'SELECT id, bar_id FROM menu_pause_schedules WHERE id = $1',
                [id],
            );
            if (!existing.rows.length) {
                return res.status(404).json({ error: 'Regra não encontrada.' });
            }
            if (!(await assertBarInActorScope(req, res, existing.rows[0].bar_id))) return;
            const result = await pool.query(
                'UPDATE menu_pause_schedules SET is_enabled = FALSE, updated_at = NOW() WHERE id = $1 RETURNING id',
                [id],
            );
            if (!result.rows.length) {
                return res.status(404).json({ error: 'Regra não encontrada.' });
            }
            res.json({ ok: true, id });
        } catch (error) {
            console.error('Erro ao remover pausa agendada:', error);
            res.status(500).json({ error: 'Erro ao remover pausa agendada.' });
        }
    });

    router.post('/pause-schedules/apply', authenticateToken, requireCardapioWrite, async (req, res) => {
        const { mode, itemIds, windows } = req.body || {};
        const ids = Array.isArray(itemIds) ? itemIds.map(Number).filter((n) => n > 0) : [];

        if (!ids.length) {
            return res.status(400).json({ error: 'itemIds é obrigatório.' });
        }
        if (mode !== 'permanent' && mode !== 'scheduled') {
            return res.status(400).json({ error: 'mode deve ser permanent ou scheduled.' });
        }
        if (!(await assertMenuItemIdsInActorScope(req, res, ids))) return;

        try {
            const itemsResult = await pool.query(
                `SELECT id, barid AS "barId", categoryid AS "categoryId",
                        subcategory AS "subCategoryName", visible
                   FROM menu_items
                  WHERE id = ANY($1::int[]) AND deleted_at IS NULL`,
                [ids],
            );
            const items = itemsResult.rows;
            if (!items.length) {
                return res.status(404).json({ error: 'Nenhum item encontrado.' });
            }

            const groups = new Map();
            for (const item of items) {
                const sub = String(item.subCategoryName || '').trim();
                const key = `${item.barId}:${item.categoryId}:${sub.toLowerCase()}`;
                if (!groups.has(key)) {
                    groups.set(key, {
                        bar_id: item.barId,
                        category_id: item.categoryId,
                        sub_category_name: sub || null,
                        itemIds: [],
                    });
                }
                groups.get(key).itemIds.push(item.id);
            }

            if (mode === 'permanent') {
                await pool.query(
                    'UPDATE menu_items SET visible = FALSE WHERE id = ANY($1::int[])',
                    [ids],
                );
                for (const group of groups.values()) {
                    await deletePauseSchedulesForScope(pool, {
                        barId: group.bar_id,
                        categoryId: group.category_id,
                        subCategoryName: group.sub_category_name,
                    });
                }
                return res.json({
                    ok: true,
                    mode: 'permanent',
                    updatedItems: ids.length,
                    message: `${ids.length} item(ns) pausado(s) imediatamente.`,
                });
            }

            const windowList = Array.isArray(windows) ? windows : [];
            if (!windowList.length) {
                return res.status(400).json({ error: 'Informe ao menos um período (dias e horários).' });
            }

            const createdSchedules = [];
            for (const group of groups.values()) {
                await deletePauseSchedulesForScope(pool, {
                    barId: group.bar_id,
                    categoryId: group.category_id,
                    subCategoryName: group.sub_category_name,
                });
                const created = await createPauseSchedules(pool, {
                    bar_id: group.bar_id,
                    category_id: group.category_id,
                    sub_category_name: group.sub_category_name,
                    windows: windowList,
                });
                createdSchedules.push(...created);
                await pool.query(
                    'UPDATE menu_items SET visible = TRUE WHERE id = ANY($1::int[])',
                    [group.itemIds],
                );
            }

            return res.json({
                ok: true,
                mode: 'scheduled',
                schedules: createdSchedules,
                message: `Pausa por horário ativa em ${createdSchedules.length} regra(s). Itens somem do cardápio público nos períodos configurados.`,
            });
        } catch (error) {
            console.error('Erro ao aplicar pausa:', error);
            res.status(500).json({ error: error.message || 'Erro ao aplicar pausa.' });
        }
    });

    router.post('/pause-schedules/clear-for-items', authenticateToken, requireCardapioWrite, async (req, res) => {
        const ids = Array.isArray(req.body?.itemIds)
            ? req.body.itemIds.map(Number).filter((n) => n > 0)
            : [];
        if (!ids.length) {
            return res.status(400).json({ error: 'itemIds é obrigatório.' });
        }
        if (!(await assertMenuItemIdsInActorScope(req, res, ids))) return;
        try {
            const itemsResult = await pool.query(
                `SELECT DISTINCT barid AS "barId", categoryid AS "categoryId",
                        subcategory AS "subCategoryName"
                   FROM menu_items WHERE id = ANY($1::int[])`,
                [ids],
            );
            let removed = 0;
            for (const row of itemsResult.rows) {
                removed += await deletePauseSchedulesForScope(pool, {
                    barId: row.barId,
                    categoryId: row.categoryId,
                    subCategoryName: row.subCategoryName,
                });
            }
            await pool.query(
                'UPDATE menu_items SET visible = TRUE WHERE id = ANY($1::int[])',
                [ids],
            );
            res.json({
                ok: true,
                removedRules: removed,
                activatedItems: ids.length,
                message: 'Agenda removida e itens ativados.',
            });
        } catch (error) {
            console.error('Erro ao limpar pausa agendada:', error);
            res.status(500).json({ error: 'Erro ao limpar pausa agendada.' });
        }
    });

    function sendMenuConfigError(res, error, fallback) {
        const status = Number(error.status) || 500;
        if (status >= 500) console.error(fallback, error);
        const message = status >= 500 ? fallback : error.message;
        res.status(status).json({ error: message });
    }

    async function backupActor(req) {
        const userId = req.user?.id || null;
        if (!userId) return { userId: null, userName: null };
        const result = await pool.query('SELECT name, email FROM users WHERE id = $1', [userId]);
        const row = result.rows[0] || {};
        return { userId, userName: row.name || row.email || null };
    }

    async function assertConfigHouse(req, res, barId) {
        if (!(await assertBarInActorScope(req, res, barId))) return false;
        try {
            await assertSitioIlhaConfigAccess(pool, req, barId);
            return true;
        } catch (error) {
            sendMenuConfigError(res, error, 'Não encontrado.');
            return false;
        }
    }

    router.get('/config/houses', authenticateToken, async (req, res) => {
        try {
            const organizations = await listMenuHouses(pool, req);
            res.json({ organizations });
        } catch (error) {
            sendMenuConfigError(res, error, 'Erro ao carregar as configurações do cardápio.');
        }
    });

    router.put('/config/houses/:barId', authenticateToken, requireCardapioWrite, async (req, res) => {
        const barId = Number(req.params.barId);
        if (!Number.isFinite(barId) || barId <= 0) {
            return res.status(400).json({ error: 'Casa inválida.' });
        }
        try {
            if (!(await assertConfigHouse(req, res, barId))) return;
            const settings = await updateMenuHouseSettings(pool, barId, req.body || {});
            res.json({ settings });
        } catch (error) {
            sendMenuConfigError(res, error, 'Erro ao salvar a configuração da casa.');
        }
    });

    router.post('/config/backups', authenticateToken, requireCardapioWrite, async (req, res) => {
        try {
            const organizations = await listMenuHouses(pool, req);
            const actor = await backupActor(req);
            const created = [];
            const failed = [];
            for (const organization of organizations) {
                for (const house of organization.houses) {
                    try {
                        const backup = await createMenuBackup(pool, {
                            barId: house.barId,
                            userId: actor.userId,
                            userName: actor.userName,
                            label: `Backup de segurança — ${house.name}`,
                        });
                        created.push({ name: house.name, ...backup });
                    } catch (error) {
                        failed.push({ name: house.name, error: error.message || 'falhou' });
                    }
                }
            }
            res.status(created.length ? 201 : 500).json({ created, failed });
        } catch (error) {
            sendMenuConfigError(res, error, 'Erro ao criar os backups.');
        }
    });

    router.get('/config/houses/:barId/backups', authenticateToken, async (req, res) => {
        const barId = Number(req.params.barId);
        try {
            if (!(await assertConfigHouse(req, res, barId))) return;
            const backups = await listMenuBackups(pool, barId);
            res.json({ backups });
        } catch (error) {
            sendMenuConfigError(res, error, 'Erro ao listar os backups.');
        }
    });

    router.post('/config/houses/:barId/backups', authenticateToken, requireCardapioWrite, async (req, res) => {
        const barId = Number(req.params.barId);
        try {
            if (!(await assertConfigHouse(req, res, barId))) return;
            const actor = await backupActor(req);
            const backup = await createMenuBackup(pool, {
                barId,
                userId: actor.userId,
                userName: actor.userName,
                label: req.body?.label,
            });
            res.status(201).json({ backup });
        } catch (error) {
            sendMenuConfigError(res, error, 'Erro ao criar o backup.');
        }
    });

    router.get('/config/houses/:barId/backups/:backupId/diff', authenticateToken, async (req, res) => {
        const barId = Number(req.params.barId);
        const backupId = Number(req.params.backupId);
        try {
            if (!(await assertConfigHouse(req, res, barId))) return;
            const result = await diffMenuBackup(pool, barId, backupId);
            res.json(result);
        } catch (error) {
            sendMenuConfigError(res, error, 'Erro ao comparar o backup com o cardápio atual.');
        }
    });

    router.post('/config/houses/:barId/backups/:backupId/restore', authenticateToken, requireCardapioWrite, async (req, res) => {
        const barId = Number(req.params.barId);
        const backupId = Number(req.params.backupId);
        if (req.body?.confirm !== true) {
            return res.status(400).json({ error: 'Confirme a restauração para continuar.' });
        }
        try {
            if (!(await assertConfigHouse(req, res, barId))) return;
            const actor = await backupActor(req);
            const result = await restoreMenuBackup(pool, {
                barId,
                backupId,
                userId: actor.userId,
                userName: actor.userName,
            });
            res.json(result);
        } catch (error) {
            sendMenuConfigError(res, error, 'Erro ao restaurar o cardápio.');
        }
    });

    router.get('/bars/:barId/item-likes', limiter60PerMin, async (req, res) => {
        try {
            const result = await listMenuItemLikes(pool, {
                barId: req.params.barId,
                visitorKey: req.query.visitorKey,
            });
            res.json(result);
        } catch (error) {
            sendMenuConfigError(res, error, 'Erro ao carregar as curtidas do cardápio.');
        }
    });

    router.post('/bars/:barId/item-likes/sync', limiter60PerMin, async (req, res) => {
        try {
            const result = await syncMenuItemLikes(pool, {
                barId: req.params.barId,
                visitorKey: req.body?.visitorKey,
                itemIds: req.body?.itemIds,
            });
            res.json(result);
        } catch (error) {
            sendMenuConfigError(res, error, 'Erro ao sincronizar as curtidas do cardápio.');
        }
    });

    router.post('/items/:id/like', limiter60PerMin, async (req, res) => {
        try {
            const result = await setMenuItemLike(pool, {
                itemId: req.params.id,
                visitorKey: req.body?.visitorKey,
                liked: req.body?.liked,
            });
            res.json(result);
        } catch (error) {
            sendMenuConfigError(res, error, 'Erro ao registrar a curtida.');
        }
    });

    return router;
};