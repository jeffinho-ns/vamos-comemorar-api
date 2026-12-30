// server.js CORRIGIDO E SIMPLIFICADO

require('dotenv').config();
// Antes de qualquer rota/pool: timeout do Postgres não pode derrubar o processo.
require('./utils/processGuards').installProcessGuards();

const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const passport = require('passport');
const http = require('http');
const { Server } = require("socket.io");

// Configuração baseada no ambiente
const isDevelopment = process.env.NODE_ENV !== 'production';
const config = require(isDevelopment ? './config/development' : './config/production');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: config.server.cors
});

// Importante para rate limiting e logging correto de IP quando atrás de proxy/CDN (Render/Cloudflare)
app.set('trust proxy', 1);

app.set('socketio', io);
try {
  require('./utils/menuRealtime').attachMenuRealtime(io);
} catch (e) {
  console.warn('[menuRealtime] attach falhou:', e.message);
}
try {
  require('./utils/agendaRealtime').attachAgendaRealtime(io);
} catch (e) {
  console.warn('[agendaRealtime] attach falhou:', e.message);
}
try {
  require('./utils/osRealtime').attachOsRealtime(io);
} catch (e) {
  console.warn('[osRealtime] attach falhou:', e.message);
}
try {
  require('./utils/biLiveRealtime').attachBiLiveRealtime(io);
} catch (e) {
  console.warn('[biLive] attach falhou:', e.message);
}

/** Render exige porta aberta rápido; rotas pesadas carregam depois do listen. */
const BIND_HOST = process.env.HOST || config.server.host || '0.0.0.0';
const BIND_PORT = Number(process.env.PORT || config.server.port || 10000);
let applicationBootComplete = false;

function buildHealthPayload() {
  const { saasMode, saasRlsMode } = require('./tenancy/featureFlags');
  const hasAppSecret = Boolean(process.env.WHATSAPP_APP_SECRET || process.env.META_APP_SECRET);
  const hasVerifyToken = Boolean(process.env.WHATSAPP_VERIFY_TOKEN);
  const hasOutboundConfig = Boolean(
    process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID
  );
  const hasOpenAi = Boolean(process.env.OPENAI_API_KEY);
  const { isWameConfigured, isWameOutboundEnabled } = require('./services/wame/wameConfig');

  return {
    status: applicationBootComplete ? 'OK' : 'starting',
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || 'development',
    bootComplete: applicationBootComplete,
    whatsapp: {
      webhookReady: hasVerifyToken && hasAppSecret,
      outboundReady: hasOutboundConfig || isWameConfigured(),
      aiReady: hasOpenAi,
      queueEnabled: Boolean(process.env.REDIS_URL || process.env.REDIS_HOST),
      wameConfigured: isWameConfigured(),
      wameOutbound: isWameOutboundEnabled(),
    },
    saas: {
      mode: saasMode(),
      rlsMode: saasRlsMode(),
    },
  };
}

app.get('/health', (req, res) => {
  res.status(200).json(buildHealthPayload());
});

server.listen(BIND_PORT, BIND_HOST, () => {
  console.log(`🚀 Server is running on port ${BIND_PORT}`);
  console.log(`🌐 Listening on ${BIND_HOST}:${BIND_PORT}`);
});

const pool = require('./config/database');
const { warmOperationalProfileIds } = require('./tenancy/operationalProfileIds');

// Disponibilizar pool para as rotas
app.set('pool', pool);
app.set('ftpConfig', config.ftp);

warmOperationalProfileIds(pool)
  .then((map) => {
    const keys = Object.keys(map || {});
    if (keys.length) {
      console.log('[startup] operational profile IDs:', map);
    }
  })
  .catch((err) => {
    console.warn('[startup] operational profile IDs warm falhou:', err.message);
  });

try {
  const { ensureConversationHouseScope } = require('./services/whatsapp/conversationHouseScope');
  ensureConversationHouseScope(pool)
    .then(() => {
      console.log('[startup] inbox isolado por casa (wa_id + establishment_id)');
    })
    .catch((err) => {
      console.warn('[startup] isolamento de conversa por casa falhou:', err.message);
    });
} catch (err) {
  console.warn('[startup] isolamento de conversa por casa indisponível:', err.message);
}

try {
  const { ensureFlyerAssetColumns } = require('./services/flyer/flyerAssetSchema');
  ensureFlyerAssetColumns(pool)
    .then(() => {
      console.log('[startup] colunas de artes (asset_kind, usage_hint) ok');
    })
    .catch((err) => {
      console.warn('[startup] colunas de artes falharam:', err.message);
    });
} catch (err) {
  console.warn('[startup] schema de artes indisponível:', err.message);
}

if (process.env.NODE_ENV === 'production') {
  const missingWhatsAppEnv = [];
  if (!process.env.WHATSAPP_VERIFY_TOKEN) missingWhatsAppEnv.push('WHATSAPP_VERIFY_TOKEN');
  if (!process.env.WHATSAPP_APP_SECRET && !process.env.META_APP_SECRET) {
    missingWhatsAppEnv.push('WHATSAPP_APP_SECRET ou META_APP_SECRET');
  }
  if (!process.env.WHATSAPP_ACCESS_TOKEN) missingWhatsAppEnv.push('WHATSAPP_ACCESS_TOKEN');
  if (!process.env.WHATSAPP_PHONE_NUMBER_ID) missingWhatsAppEnv.push('WHATSAPP_PHONE_NUMBER_ID');
  if (!process.env.OPENAI_API_KEY) missingWhatsAppEnv.push('OPENAI_API_KEY');
  if (!process.env.IG_ACCESS_TOKEN && !process.env.INSTAGRAM_ACCESS_TOKEN) {
    console.warn(
      '[startup] Instagram Direct: sem token global. Cada casa precisa do cadastro em Configurações de IA > Instagram.'
    );
  }
  if (missingWhatsAppEnv.length > 0) {
    console.error(
      '[startup] WhatsApp/IA incompleto em produção. Variáveis ausentes:',
      missingWhatsAppEnv.join(', ')
    );
  }
}

// Middleware: responder preflight OPTIONS ANTES do cors() para garantir Access-Control-Max-Age (cache no browser)
const allowedOrigins = config.server.cors.origin || [];
app.use((req, res, next) => {
  if (req.method === 'OPTIONS') {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', (config.server.cors.methods || ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']).join(', '));
      res.setHeader('Access-Control-Allow-Headers', (config.server.cors.allowedHeaders || ['Content-Type', 'Authorization', 'X-Requested-With', 'Content-Length']).join(', '));
      res.setHeader('Access-Control-Max-Age', String(config.server.cors.maxAge || 86400));
    }
    return res.status(204).end();
  }
  next();
});

app.use(cors(config.server.cors));

const validateMetaWebhookSignature = require('./middleware/validateMetaWebhookSignature');
const whatsappWebhookRoutes = require('./routes/whatsappWebhook');
const instagramWebhookRoutes = require('./routes/instagramWebhook');

app.use(
  '/api/webhooks/whatsapp',
  express.raw({ type: 'application/json', limit: '5mb' }),
  validateMetaWebhookSignature,
  (req, res, next) => {
    if (req.method === 'GET') {
      return next();
    }
    if (Buffer.isBuffer(req.body)) {
      try {
        req.body = JSON.parse(req.body.toString('utf8'));
      } catch (_parseError) {
        return res.status(400).send('Invalid JSON');
      }
    }
    return next();
  },
  whatsappWebhookRoutes(pool, app)
);

const wameWebhookRoutes = require('./routes/wameWebhook');
app.use(
  '/api/webhooks/wame',
  express.json({ limit: '5mb' }),
  wameWebhookRoutes(pool, app)
);

app.use(
  '/api/webhooks/instagram',
  express.raw({ type: 'application/json', limit: '5mb' }),
  validateMetaWebhookSignature,
  (req, res, next) => {
    if (req.method === 'GET') {
      return next();
    }
    if (Buffer.isBuffer(req.body)) {
      try {
        req.body = JSON.parse(req.body.toString('utf8'));
      } catch (_parseError) {
        return res.status(400).send('Invalid JSON');
      }
    }
    return next();
  },
  instagramWebhookRoutes(pool, app)
);

app.use(express.json({ limit: '100mb' }));
app.use(bodyParser.urlencoded({ extended: true, limit: '100mb' }));

// Middleware para logs de requisições
app.use((req, res, next) => {
  if (process.env.NODE_ENV !== 'production') {
    console.log(`${new Date().toISOString()} - ${req.method} ${req.path}`);
  }
  next();
});

// Configuração de Uploads e Diretório Estático
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}
app.use('/uploads', express.static(uploadDir));
const generalUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
      const timestamp = Date.now();
      const ext = path.extname(file.originalname);
      const filename = `${timestamp}${ext}`;
      cb(null, filename);
    },
  }),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB
});


// Importando e Inicializando as Rotas com suas dependências
const authRoutes = require('./routes/auth');
const userRoutes = require('./routes/users')(pool, generalUpload);
const placeRoutes = require('./routes/places')(pool, generalUpload);

const { router: reservasRouter, checkAndAwardBrindes } = require('./routes/reservas')(pool);
const eventsRoutes = require('./routes/events')(pool, checkAndAwardBrindes); 

const qrcodeRoutes = require('./routes/qrcode');
const checkinRoutes = require('./routes/checkin')(pool);
const inviteRoutes = require('./routes/invite')(pool);
const convidadosRoutes = require('./routes/convidados')(pool);
const rulesRoutes = require('./routes/rules')(pool);
const birthdayReservationsRouter = require('./routes/birthdayReservations')(pool);

// AQUI ESTÁ A CORREÇÃO MAIS IMPORTANTE:
// 1. A rota de upload de imagens está no arquivo images.js, que exporta uma função que espera o pool.
// 2. A rota de CRUD do cardápio está no arquivo cardapio.js, que também espera o pool.
// 3. A rota de bares/estabelecimentos está no arquivo bars.js, que também espera o pool.
const imagesRouter = require('./routes/images');
const cardapioRoutes = require('./routes/cardapio');
const barsRoutes = require('./routes/bars');
const restaurantReservationsRoutes = require('./routes/restaurantReservations');
const restaurantReservationBlocksRoutes = require('./routes/restaurantReservationBlocks');
const restaurantReservationSettingsRoutes = require('./routes/restaurantReservationSettings');
const walkInsRoutes = require('./routes/walkIns');
const waitlistRoutes = require('./routes/waitlist');
const restaurantAreasRoutes = require('./routes/restaurantAreas');
const restaurantTablesRoutes = require('./routes/restaurantTables');
const largeReservationsRoutes = require('./routes/largeReservations');
const guestListPublicRoutes = require('./routes/guestListPublic');
const guestListsAdminRoutes = require('./routes/guestListsAdmin');
const giftRulesModule = require('./routes/giftRules');
const actionLogsRoutes = require('./routes/actionLogs');
const eventosRoutes = require('./routes/eventos');
const adminDashboardRoutes = require('./routes/adminDashboard');
const operationalDetailsRoutes = require('./routes/operationalDetails');
const checkinsSelfValidateRoutes = require('./routes/checkinsSelfValidate');
const executiveEventsRoutes = require('./routes/executiveEvents');
const establishmentPermissionsRoutes = require('./routes/establishmentPermissions');
const rooftopConductionRoutes = require('./routes/rooftopConduction');
const relatoriosRoutes = require('./routes/relatorios')(pool);
const publicImagesRoutes = require('./routes/publicImages');
const whatsappAdminRoutes = require('./routes/whatsappAdmin');
const birthdayCampaignsAdminRoutes = require('./routes/birthdayCampaignsAdmin');
const conversationMetricsRoutes = require('./routes/conversationMetrics');
const establishmentFaqsAdminRoutes = require('./routes/establishmentFaqsAdmin');
const aiAssistantSettingsAdminRoutes = require('./routes/aiAssistantSettingsAdmin');
const instagramAccountsAdminRoutes = require('./routes/instagramAccountsAdmin');
const whatsappPhoneLinesAdminRoutes = require('./routes/whatsappPhoneLinesAdmin');
const aiAssistantConfigAdminRoutes = require('./routes/aiAssistantConfigAdmin');
const aiFlyersAdminRoutes = require('./routes/aiFlyersAdmin');
const privacyLgpdRoutes = require('./routes/privacyLgpd');


// Usando as Rotas
app.use('/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/commercial', require('./routes/commercialPortal')(pool));
app.use('/api/places', placeRoutes);
app.use('/api/events', eventsRoutes);
app.use('/api/reservas', reservasRouter);
app.use('/api/qrcode', qrcodeRoutes);
app.use('/api/convidados', convidadosRoutes);
app.use('/api/checkin', checkinRoutes);
app.use('/convite', inviteRoutes);
app.use('/api/events/:eventId/rules', rulesRoutes);
app.use('/api/birthday-reservations', birthdayReservationsRouter);

// Montando as rotas de forma correta e separada
// A rota de upload agora está em /api/images, como você sugeriu
app.use('/api/images', imagesRouter(pool));
// New media catalog is opt-in. Legacy management routes isolate tenant independently of this flag.
if (process.env.ESTABLISHMENT_MEDIA_ENABLED === 'true') {
  app.use('/api/media', require('./routes/establishmentMedia')(pool));
}
// A rota do cardápio está em /api/cardapio
app.use('/api/cardapio', cardapioRoutes(pool));
// A rota de bares/estabelecimentos está em /api/bars
app.use('/api/bars', barsRoutes(pool));
// A rota de reservas de restaurante está em /api/restaurant-reservations
app.use('/api/restaurant-reservations', restaurantReservationsRoutes(pool));
// Entitlements do usuário logado (SaaS multi-tenant; read-only, fail-open). Inerte com SAAS_MODE off.
app.use('/api/me', require('./tenancy/meEntitlementsRouter')(pool));
app.use('/api/org', require('./routes/orgTeam')(pool));
app.use('/api/establishments', require('./routes/establishmentRules')(pool));
app.use('/api/superadmin', require('./routes/superadmin')(pool));
// Rotas de bloqueio de agenda de reservas de restaurante
app.use('/api/restaurant-reservation-blocks', restaurantReservationBlocksRoutes(pool));
// Configurações de funcionamento de reservas (semanal + exceções por data)
app.use('/api/restaurant-reservation-settings', restaurantReservationSettingsRoutes(pool));
// A rota de walk-ins está em /api/walk-ins
app.use('/api/walk-ins', walkInsRoutes(pool));
// A rota de waitlist está em /api/waitlist
app.use('/api/waitlist', waitlistRoutes(pool));
// A rota de áreas do restaurante está em /api/restaurant-areas
app.use('/api/restaurant-areas', restaurantAreasRoutes(pool));
// A rota de mesas do restaurante está em /api/restaurant-tables
app.use('/api/restaurant-tables', restaurantTablesRoutes(pool));
// A rota de reservas grandes está em /api/large-reservations
app.use('/api/large-reservations', largeReservationsRoutes(pool));
// Rotas de lista de convidados
app.use('/api/guest-list', guestListPublicRoutes(pool));
// Rotas de check-in automático via QR Code
app.use('/api/checkins', checkinsSelfValidateRoutes(pool));
// Rotas de regras de brindes - precisa ser importado antes de guestListsAdminRoutes
const { router: giftRulesRouter, checkAndAwardGifts, checkAndAwardPromoterGifts } = giftRulesModule(pool);
app.use('/api/gift-rules', giftRulesRouter);
// Passar checkAndAwardGifts para guestListsAdminRoutes
app.use('/api/admin', guestListsAdminRoutes(pool, checkAndAwardGifts));
// Central WhatsApp (inbox + envio manual) — autenticado
app.use('/api/admin/whatsapp', whatsappAdminRoutes(pool, app));
app.use('/api/admin/whatsapp/birthday', birthdayCampaignsAdminRoutes(pool));
app.use('/api/admin/conversation-metrics', conversationMetricsRoutes(pool));
app.use('/api/admin', establishmentFaqsAdminRoutes(pool));
app.use('/api/admin', aiAssistantSettingsAdminRoutes(pool, app));
app.use('/api/admin', instagramAccountsAdminRoutes(pool));
app.use('/api/admin', whatsappPhoneLinesAdminRoutes(pool));
app.use('/api/admin', aiAssistantConfigAdminRoutes(pool));
app.use('/api/admin', aiFlyersAdminRoutes(pool));
app.use('/api/privacy/lgpd', privacyLgpdRoutes(pool));
// Disponibilizar checkAndAwardPromoterGifts para uso em outras rotas
app.set('checkAndAwardPromoterGifts', checkAndAwardPromoterGifts);
// Rota de logs de ações
app.use('/api/action-logs', actionLogsRoutes(pool));
// Rotas do módulo de Eventos e Listas
// Nota: Todas as rotas estão no mesmo router com prefixo /api/v1/eventos
// Passar checkAndAwardPromoterGifts para verificar brindes após check-in de promoters
app.use('/api/v1/eventos', eventosRoutes(pool, checkAndAwardPromoterGifts));
app.use('/api/v1/admin-dashboard', adminDashboardRoutes(pool));
// Rotas de Detalhes Operacionais
app.use('/api/v1/operational-details', operationalDetailsRoutes(pool));
// Rota adicional sem /v1 para compatibilidade
app.use('/api/operational-details', operationalDetailsRoutes(pool));
// Rotas de Executive Event Menus
app.use('/api/executive-events', executiveEventsRoutes(pool));
// Rotas de Permissões por Estabelecimento
app.use('/api/establishment-permissions', establishmentPermissionsRoutes(pool));
// Justino360 — operação Seu Justino (concepção Isa)
app.use('/api/justino360', require('./routes/justino360')(pool));
// BI Seu Justino — cópia das leituras externas. Não altera o painel do Renato.
app.use('/api/bi', require('./routes/biJustinoSync')(pool));
// Ideia RH — people ops Grupo Ideia Um
app.use('/api/rh-ideia', require('./routes/rhIdeia')(pool));
// Staff Agent (xAI/Grok + tools — feature flag por casa; WhatsApp permanece OpenAI)
app.use('/api/staff-agent', require('./routes/staffAgent')(pool));
// Condução Fluxo Rooftop (GET/POST /api/rooftop/conduction)
app.use('/api/rooftop', rooftopConductionRoutes(pool));
app.use('/api/relatorios', relatoriosRoutes);
// Conteúdo público de imagens (para permitir CDN/cache sem vazar tokens de download)
app.use('/public', publicImagesRoutes);
// Rotas do sistema avançado de Promoters
const promotersAdvancedRoutes = require('./routes/promotersAdvanced');
app.use('/api/v1/promoters', promotersAdvancedRoutes(pool));

// Rotas públicas de Promoters (para convidados)
const promoterPublicRoutes = require('./routes/promoterPublic');
app.use('/api/promoter', promoterPublicRoutes(pool));

// Rotas de relacionamento promoter-eventos
const promoterEventosRoutes = require('./routes/promoterEventos');
app.use('/api/promoter-eventos', promoterEventosRoutes(pool));

// Endpoint de teste do Cloudinary (apenas para diagnóstico)
app.get('/test-cloudinary', async (req, res) => {
  if (require('./security/diagnosticGate').denyDiagnostic(req, res)) return;
  try {
    const cloudinaryService = require('./services/cloudinaryService');
    
    // Verificar variáveis de ambiente
    const hasCloudName = !!process.env.CLOUDINARY_CLOUD_NAME;
    const hasApiKey = !!process.env.CLOUDINARY_API_KEY;
    const hasApiSecret = !!process.env.CLOUDINARY_API_SECRET;
    
    if (!hasCloudName || !hasApiKey || !hasApiSecret) {
      return res.status(500).json({
        success: false,
        error: 'Variáveis de ambiente não configuradas',
        details: {
          CLOUDINARY_CLOUD_NAME: hasCloudName ? '✅ Configurado' : '❌ Não configurado',
          CLOUDINARY_API_KEY: hasApiKey ? '✅ Configurado' : '❌ Não configurado',
          CLOUDINARY_API_SECRET: hasApiSecret ? '✅ Configurado' : '❌ Não configurado'
        }
      });
    }
    
    // Testar upload de arquivo de teste
    console.log('🧪 Testando Cloudinary...');
    const testBuffer = Buffer.from('Teste Cloudinary - ' + new Date().toISOString());
    const testFileName = `test-${Date.now()}.txt`;
    
    const uploadResult = await cloudinaryService.uploadFile(testFileName, testBuffer, {
      folder: 'test',
      resource_type: 'raw'
    });
    
    if (uploadResult && uploadResult.secureUrl) {
      // Deletar arquivo de teste
      try {
        await cloudinaryService.deleteFile(uploadResult.publicId, { resource_type: 'raw' });
      } catch (deleteError) {
        console.warn('⚠️ Erro ao deletar arquivo de teste:', deleteError.message);
      }
      
      return res.status(200).json({
        success: true,
        message: '✅ Cloudinary funcionando!',
        details: {
          cloudName: process.env.CLOUDINARY_CLOUD_NAME,
          uploadTest: '✅ Sucesso',
          timestamp: new Date().toISOString()
        }
      });
    } else {
      return res.status(500).json({
        success: false,
        error: 'Upload de teste não retornou URL'
      });
    }
  } catch (error) {
    console.error('❌ Erro no teste Cloudinary:', error);
    return res.status(500).json({
      success: false,
      error: 'Erro no Cloudinary',
      details: {
        message: error.message,
        stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
      }
    });
  }
});

// Endpoint de teste do Firebase Storage (Admin) - útil para validar env no Render
app.get('/test-firebase-storage', async (req, res) => {
  if (require('./security/diagnosticGate').denyDiagnostic(req, res)) return;
  try {
    const firebaseStorage = require('./services/firebaseStorageAdminService');

    const bucket = process.env.FIREBASE_STORAGE_BUCKET;
    if (!bucket) {
      return res.status(500).json({
        success: false,
        error: 'FIREBASE_STORAGE_BUCKET não configurado',
      });
    }

    const objectPath = `health/test-${Date.now()}.txt`;
    const buf = Buffer.from('Firebase Storage test - ' + new Date().toISOString());

    const upload = await firebaseStorage.uploadBuffer({
      objectPath,
      buffer: buf,
      contentType: 'text/plain',
    });

    // tentar deletar
    await firebaseStorage.deleteByUrlOrPath(upload.objectPath);

    return res.status(200).json({
      success: true,
      message: '✅ Firebase Storage (Admin) funcionando!',
      details: {
        bucket,
        objectPath: upload.objectPath,
        url: upload.url,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error) {
    console.error('❌ Erro no teste Firebase Storage:', error);
    return res.status(500).json({
      success: false,
      error: 'Erro no Firebase Storage',
      details: {
        message: error.message,
        stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
      }
    });
  }
});


// Socket.IO: check-in e fluxo rooftop continuam nas salas já usadas pelas páginas.
// A inbox só entra em sala depois de um JWT válido e do escopo do usuário.
const { getRoomName } = require('./utils/rooftopFlowSocket');
const { verifySocketUser, joinInboxRooms } = require('./security/inboxRealtime');

io.on('connection', (socket) => {
  socket.on('join_guest_list', (guestListId) => {
    if (guestListId != null && guestListId !== '') {
      const room = 'guest_list_' + guestListId;
      socket.join(room);
    }
  });

  socket.on('join_rooftop_flow', (payload) => {
    const establishmentId = payload?.establishment_id;
    const flowDate = payload?.flow_date;
    if (establishmentId != null && flowDate && typeof flowDate === 'string') {
      const room = getRoomName(establishmentId, flowDate.trim());
      socket.join(room);
    }
  });

  socket.on('join_whatsapp_inbox', async () => {
    const user = verifySocketUser(socket);
    if (!user) return;
    socket.data.user = user;
    try {
      await joinInboxRooms(socket, pool);
    } catch (err) {
      console.error('[inbox] ingresso na sala recusado:', err.message);
    }
  });

  socket.on('join_cardapio', (payload) => {
    const barId = Number(payload?.barId ?? payload?.bar_id);
    const establishmentId = Number(payload?.establishmentId ?? payload?.establishment_id);
    if (Number.isFinite(barId) && barId > 0) {
      socket.join(`cardapio_bar_${barId}`);
    }
    if (Number.isFinite(establishmentId) && establishmentId > 0) {
      socket.join(`cardapio_est_${establishmentId}`);
    }
  });

  socket.on('join_agenda', (payload) => {
    const establishmentId = Number(payload?.establishmentId ?? payload?.establishment_id);
    if (Number.isFinite(establishmentId) && establishmentId > 0) {
      socket.join(`agenda_est_${establishmentId}`);
    }
  });

  socket.on('join_os', (payload) => {
    const establishmentId = Number(payload?.establishmentId ?? payload?.establishment_id);
    if (Number.isFinite(establishmentId) && establishmentId > 0) {
      socket.join(`os_est_${establishmentId}`);
    }
  });

  socket.on('join_bi_justino', () => {
    socket.join('bi_justino');
  });
});

applicationBootComplete = true;
console.log(`🌐 CORS origins: ${config.server.cors.origin.join(', ')}`);
console.log('✅ Application boot complete');

const { startConversationCommercialScheduler } = require('./workers/conversationCommercialScheduler');
const { startQueueWorkers } = require('./workers/queueWorkers');
const { startWhatsappMaintenanceScheduler } = require('./workers/whatsappMaintenanceScheduler');
const { startBiJustinoCollector } = require('./workers/biJustinoCollector');
const { startBirthdayMonthlyWorker } = require('./workers/birthdayMonthlyWorker');
setImmediate(() => {
  startConversationCommercialScheduler(pool, app);
  startQueueWorkers(pool, app);
  startWhatsappMaintenanceScheduler(pool, app);
  startBiJustinoCollector(pool);
  startBirthdayMonthlyWorker(pool);
});