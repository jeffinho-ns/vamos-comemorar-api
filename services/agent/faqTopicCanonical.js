/**
 * Tópicos canônicos da base de conhecimento (establishment_faq).
 * Devem coincidir com as rotas em agentTools.js (RICH_FAQ_TOPIC_ROUTES / LEGACY_FAQ_ALIASES).
 */

const ADMIN_TOPIC_CANONICAL = {
  horario: 'dias_horarios_funcionamento',
  horarios: 'dias_horarios_funcionamento',
  funcionamento: 'dias_horarios_funcionamento',
  horario_funcionamento: 'dias_horarios_funcionamento',
  horario_de_funcionamento: 'dias_horarios_funcionamento',
  dias_horarios: 'dias_horarios_funcionamento',
  como_que_funciona_aos_sabados: 'dias_horarios_funcionamento',
  sabados: 'dias_horarios_funcionamento',
  qual_e_a_data_da_comemoracao: 'dias_horarios_funcionamento',

  entrada: 'valores_entrada',
  entradas: 'valores_entrada',
  preco: 'valores_entrada',
  precos: 'valores_entrada',
  valores: 'valores_entrada',
  cover: 'valores_entrada',
  ingresso: 'valores_entrada',
  ingressos: 'valores_entrada',

  consumo: 'consumacao',
  consumacao: 'consumacao',

  aniversario: 'beneficios_aniversario',
  aniversarios: 'beneficios_aniversario',
  niver: 'beneficios_aniversario',
  vantagens_aniversariante: 'beneficios_aniversario',
  beneficios_aniversariante: 'beneficios_aniversario',
  vai_ser_alguma_comemoracao: 'beneficios_aniversario',

  area: 'areas_mesas_camarotes_diferenca',
  areas: 'areas_mesas_camarotes_diferenca',
  reserva_areas: 'reserva_areas_operacional_highline',
  areas_reserva: 'reserva_areas_operacional_highline',
  lista_espera: 'reserva_areas_operacional_highline',
  camarote: 'areas_mesas_camarotes_diferenca',
  camarotes: 'areas_mesas_camarotes_diferenca',
  mesa: 'areas_mesas_camarotes_diferenca',
  mesas: 'areas_mesas_camarotes_diferenca',
  subareas: 'subareas_canonicas_highline',
  subarea: 'subareas_canonicas_highline',
  deck: 'subareas_canonicas_highline',
  rooftop: 'subareas_canonicas_highline',

  pet: 'pet',
  pets: 'pet',
  cachorro: 'pet',
  animal: 'pet',
  animais: 'pet',

  bolo: 'regras_bolo',
  bolos: 'regras_bolo',
  instagram: 'redes_sociais_fotos',
  fotos: 'redes_sociais_fotos',
  redes_sociais: 'redes_sociais_fotos',
  menu: 'cardapio',
  cardapios: 'cardapio',

  // Comportamento / tom — todas as variações apontam para tom_atendimento_humano
  tom: 'tom_atendimento_humano',
  tom_de_voz: 'tom_atendimento_humano',
  tom_de_voz_e_atendimento: 'tom_atendimento_humano',
  estilo_atendimento: 'tom_atendimento_humano',
  emoji: 'tom_atendimento_humano',
  emojis: 'tom_atendimento_humano',

  // Coleta de dados — todas as variações apontam para o protocolo progressivo.
  coleta_dados: 'coleta_dados_progressiva_reserva',
  coletar_dados: 'coleta_dados_progressiva_reserva',
  solicitacao_de_dados: 'coleta_dados_progressiva_reserva',
  solicitacao_de_dados_de_reserva: 'coleta_dados_progressiva_reserva',
  template_reserva: 'coleta_dados_progressiva_reserva',
  campos_reserva: 'coleta_dados_progressiva_reserva',

  // Horário de corte para segurar mesa
  horario_corte: 'horario_corte_chegada_reserva',
  qual_horario_pretendem_chegar_na_casa: 'horario_corte_chegada_reserva',
  horario_chegada: 'horario_corte_chegada_reserva',
  corte_reserva: 'horario_corte_chegada_reserva',

  // Internos
  sao_quantos_convidados: 'coleta_dados_progressiva_reserva',
  quantidade_convidados: 'coleta_dados_progressiva_reserva',
  grupo_grande: 'reserva_grupos_grandes_highline',
  grupos_grandes: 'reserva_grupos_grandes_highline',
  reserva_grande: 'reserva_grupos_grandes_highline',
  mesa_grande: 'reserva_grupos_grandes_highline',

  // Capacidade
  capacidade: 'capacidade_diaria_highline',
  lotacao: 'capacidade_diaria_highline',

  // Valor x caução
  caucao: 'valor_entrada_vs_caucao',
  taxa_reserva: 'valor_entrada_vs_caucao',

  // Duplicidade
  duplicidade: 'controle_duplicidade_reservas',
  duplicada: 'controle_duplicidade_reservas',
  duplicadas: 'controle_duplicidade_reservas',

  // Variantes usadas no seedFaqs / casas legadas (mantém ambos reconhecíveis)
  dias_horarios_funcionamento: 'dias_horarios_funcionamento',
};

/** Variantes de tópico no banco (seedFaqs) para o mesmo assunto canônico. */
const FAQ_SEED_TOPIC_ALIASES = {
  dias_horarios_funcionamento: ['dias_horarios_funcionamento', 'horario_funcionamento'],
  horario_funcionamento: ['dias_horarios_funcionamento', 'horario_funcionamento'],
  beneficios_aniversario: ['beneficios_aniversario', 'aniversarios', 'aniversario'],
  areas_mesas_camarotes_diferenca: ['areas_mesas_camarotes_diferenca', 'areas', 'area'],
  pet: ['pet', 'pets'],
  cardapio: ['cardapio', 'menu'],
  dress_code: ['dress_code', 'traje', 'vestimenta'],
  estacionamento: ['estacionamento', 'valet'],
  musica: ['musica'],
  menores_criancas: ['menores_criancas', 'menores_de_idade', 'area_kids'],
  menores_de_idade: ['menores_de_idade', 'menores_criancas', 'area_kids'],
};

function expandFaqTopicSeedAliases(topics = []) {
  const expanded = [];
  for (const topic of topics || []) {
    const key = normalizeTopicKey(topic);
    if (!key) continue;
    const aliases = FAQ_SEED_TOPIC_ALIASES[key];
    if (aliases?.length) {
      for (const alias of aliases) {
        if (!expanded.includes(alias)) expanded.push(alias);
      }
    } else if (!expanded.includes(key)) {
      expanded.push(key);
    }
  }
  return expanded;
}

function normalizeTopicKey(topic) {
  return String(topic || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, '_');
}

function canonicalizeAdminFaqTopic(topic, establishmentId) {
  const normalized = normalizeTopicKey(topic);
  if (!normalized) return '';
  if (ADMIN_TOPIC_CANONICAL[normalized]) return ADMIN_TOPIC_CANONICAL[normalized];
  const { canonicalAliasFor, SEU_JUSTINO_ESTABLISHMENT_ID } = require('./seuJustinoFaqCatalog');
  const id = Number(establishmentId);
  if (Number.isFinite(id) && id > 0 && id !== SEU_JUSTINO_ESTABLISHMENT_ID) {
    return normalized;
  }
  return canonicalAliasFor(normalized) || normalized;
}

function normalizeInboundText(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function looksLikeBirthdayBenefitsQuestion(text) {
  const normalized = normalizeInboundText(text);
  return /\b(aniversari|aniversariante|niver|beneficio|beneficios|vantagem|vantagens)\b/.test(
    normalized
  ) || /\b(festa de anivers|reserva de anivers|comemorar (meu |o )?anivers|vou comemorar|e aniversario|e aniversário)\b/.test(
    normalized
  ) || (
    // "Como funciona? Gostaria de fazer meu aniversário" — dúvida sobre aniversário
    // na casa. Só em pergunta: "quero comemorar meu aniversário dia 20" é reserva.
    looksLikeCustomerQuestion(text) &&
    /\b(fazer|comemorar|festejar) (o |meu |um )?aniversario\b/.test(normalized)
  );
}

function looksLikeEntryPricingQuestion(text) {
  const normalized = normalizeInboundText(text);
  // "entrada com bebidas" é política de trazer bebida, não tabela de cover.
  if (
    /\bentrada com bebidas?\b/.test(normalized) &&
    !/\b(valor|preco|quanto|cover|ingresso|lista|vip|consumacao)\b/.test(normalized)
  ) {
    return false;
  }
  return /\b(entrada|entradas|vip|consome|consumacao|ingresso|preco|precos|valor|valores|lista)\b/.test(
    normalized
  );
}

function looksLikeSaturdayQuestion(text) {
  const normalized = normalizeInboundText(text);
  return /\bsabad[oa]s?\b/.test(normalized);
}

function looksLikeOperatingHoursQuestion(text) {
  const normalized = normalizeInboundText(text);
  if (looksLikeSaturdayQuestion(text)) return true;
  if (/\bhor[aá]ri|horarios?\b|funcionamento\b/.test(normalized)) return true;
  return /\b(abre|abrem|fecha|fecham|aberto|fechado)\b/.test(normalized);
}

function looksLikeMusicStyleQuestion(text) {
  const normalized = normalizeInboundText(text);
  return /\b(musica|dj|house|open format|brasilidades|programacao)\b/.test(normalized);
}

const HOUSE_PROFILE_RE =
  /\b(estilo|conceito|proposta|vibe|perfil) (da|do|de) (casa|bar|lugar|local)\b|\btipo de (casa|bar|lugar|local)\b|\bcomo (e|funciona) (a|o) (casa|bar|lugar|local)\b/;

function looksLikeHouseProfileQuestion(text) {
  return HOUSE_PROFILE_RE.test(normalizeInboundText(text));
}

function looksLikeFoodQuestion(text) {
  return /\b(comida|comidas|prato|pratos|petisco|petiscos|porcao|porcoes|feijoada|cozinha serve|o que tem (pra|para) comer)\b/.test(
    normalizeInboundText(text)
  );
}

const QUESTION_OPENER_RE =
  /^(e\s+)?(ai\s+)?(tem|teria|tera|vai ter|voces tem|vcs tem|vc tem|rola|serve|servem|aceita|aceitam|qual|quais|como e|como sao|como funciona|o que e|o que tem)\b/;

/** Dado de reserva ou pedido de vaga: precisa de funil/tools, não de ficha. */
const BOOKING_OR_AVAILABILITY_CUE_RE =
  /\d|\b(vaga|vagas|disponib\w*|livre|reserv\w*|pessoas?|convidados?|hoje|amanha)\b/;

/** Mensagem em forma de pergunta (ponto de interrogação ou abertura interrogativa). */
function looksLikeCustomerQuestion(text) {
  const raw = String(text || '').trim();
  if (!raw) return false;
  if (raw.includes('?')) return true;
  return QUESTION_OPENER_RE.test(normalizeInboundText(raw));
}

/** "Tem feijoada?", "Qual o estilo da casa?" — pergunta sobre a casa sem dado de reserva. */
function looksLikeGenericHouseQuestion(text) {
  const normalized = normalizeInboundText(text).trim();
  if (!normalized || BOOKING_OR_AVAILABILITY_CUE_RE.test(normalized)) return false;
  if (!QUESTION_OPENER_RE.test(normalized)) return false;
  const rest = normalized.replace(QUESTION_OPENER_RE, '');
  return /[a-z]{4,}/.test(rest);
}

/** Pergunta de ingresso/réveillon/valor de evento — não deve abrir funil de reserva. */
function looksLikeEventTicketQuestion(text) {
  const normalized = normalizeInboundText(text);
  if (!normalized) return false;
  const eventCue =
    /\b(reveillon|ano novo|virada|ingresso|ingressos|ingresse|sympla|bilheteria)\b/.test(
      normalized
    );
  if (!eventCue) return false;
  return /\b(valor|preco|quanto|custa|comprar|comprando|compra|vende|tem|link|onde)\b/.test(
    normalized
  );
}

/**
 * "Tem disponibilidade para o dia 11/12?", "tem vaga na sexta?" — o cliente quer
 * reservar, não saber a programação. Vaga de emprego/estacionamento não conta.
 */
function looksLikeAvailabilityAsk(text) {
  const normalized = normalizeInboundText(text);
  if (!normalized) return false;
  if (/\b(emprego|curriculo|freelancer|trabalhar|estacionamento|valet)\b/.test(normalized)) {
    return false;
  }
  return /\b(disponibilidade|disponivel|disponiveis|vaga|vagas|tem mesa|tem lugar|consigo reservar|da pra reservar)\b/.test(
    normalized
  );
}

/** Pergunta sobre programação/evento de um dia — sem intenção de reservar. */
function looksLikeEventProgramQuestion(text) {
  const normalized = normalizeInboundText(text);
  if (!normalized) return false;

  const asksProgram =
    /\b(o que vai ter|o que tem|o que rola|vai ter o que|tem o que|que vai ter|que tem|que vai rolar|programacao|atracao|atracoes|line[- ]?up|quem toca|qual (e )?o dj|dj da (noite|festa)|evento do dia|festa do dia|comemoracao do dia)\b/.test(
      normalized
    );
  if (asksProgram) return true;

  const hasDateMention =
    /\d{1,2}[\/\-]\d{1,2}(?:[\/\-]\d{2,4})?\b/.test(normalized) ||
    /\b(dia\s+\d{1,2}|no dia\s+\d{1,2})\b/.test(normalized);
  if (
    hasDateMention &&
    /\b(no dia|dia \d|para o dia|do dia|nesse dia|nessa data|em \d{1,2}[\/\-])\b/.test(
      normalized
    ) &&
    !looksLikeReservationPushOnly(text) &&
    !looksLikeAvailabilityAsk(text)
  ) {
    return true;
  }
  return false;
}

function extractPartySizeFromText(text) {
  const normalized = normalizeInboundText(text);
  if (!normalized) return null;

  const direct = normalized.match(/\b(\d{1,3})\s*(pessoas?|convidados?|gente|amigos?)\b/);
  if (direct) {
    const n = Number(direct[1]);
    if (n > 0 && n <= 200) return n;
  }
  const somos = normalized.match(/\b(somos|serao|seremos|vamos ser)\s*(\d{1,3})\b/);
  if (somos) {
    const n = Number(somos[2]);
    if (n > 0 && n <= 200) return n;
  }
  const grupo = normalized.match(/\bgrupo\s*(?:de|com)?\s*(\d{1,3})\b/);
  if (grupo) {
    const n = Number(grupo[1]);
    if (n > 0 && n <= 200) return n;
  }
  return null;
}

function houseFaqScopes(options = {}) {
  const id = Number(options.establishmentId);
  const hasId = Number.isFinite(id) && id > 0;
  const { SEU_JUSTINO_ESTABLISHMENT_ID } = require('./seuJustinoFaqCatalog');
  const { PRACINHA_ESTABLISHMENT_ID } = require('./pracinhaFaqCatalog');
  let highline = options.highline === true;
  if (hasId && !highline) {
    try {
      highline = require('./highlineReservationAreas').isHighlineEstablishment(id);
    } catch (_error) {
      highline = id === 7;
    }
  }
  return {
    justino: !hasId || id === SEU_JUSTINO_ESTABLISHMENT_ID,
    pracinha: !hasId || id === PRACINHA_ESTABLISHMENT_ID,
    highline: !hasId || highline,
  };
}

function detectFaqTopicsFromUserText(text, options = {}) {
  const normalized = normalizeInboundText(text);
  if (!normalized) return [];

  const scopes = houseFaqScopes(options);
  const topics = [];
  const partySize = extractPartySizeFromText(text);
  if (scopes.highline && Number.isFinite(partySize) && partySize >= 16) {
    topics.push('reserva_grupos_grandes_highline');
  }
  if (
    scopes.highline &&
    /\b(grupo grande|grupos grandes|muita gente|mesa grande|reserva grande)\b/.test(normalized)
  ) {
    topics.push('reserva_grupos_grandes_highline');
  }

  if (looksLikeBirthdayBenefitsQuestion(text)) {
    topics.push('beneficios_aniversario');
  }
  if (looksLikeEventProgramQuestion(text)) {
    topics.push('evento');
    topics.push('musica');
  }
  if (looksLikeHouseProfileQuestion(text)) {
    topics.push('sobre_a_casa');
    topics.push('musica');
  }
  if (looksLikeFoodQuestion(text)) {
    topics.push('cardapio');
  }
  if (looksLikeEventTicketQuestion(text) || /\b(reveillon|ano novo|virada)\b/.test(normalized)) {
    topics.push('reveillon');
    topics.push('valores_entrada');
  }
  if (/\b(vespera|véspera|pre[- ]?feriado|feriado|feriados)\b/.test(normalized)) {
    topics.push('evento');
    topics.push('valores_entrada');
  }
  if (looksLikeMusicStyleQuestion(text) || /\b(quem (e|é) o dj|dj na|dj no)\b/.test(normalized)) {
    topics.push('musica');
    topics.push('evento');
  }
  if (looksLikeOperatingHoursQuestion(text)) {
    topics.push('dias_horarios_funcionamento');
  }
  if (looksLikeEntryPricingQuestion(text) || looksLikeSaturdayQuestion(text)) {
    topics.push('valores_entrada');
  }
  if (/\b(bolo|doces?)\b/.test(normalized) && /\b(lev|levar|traz|pode)\b/.test(normalized)) {
    topics.push('regras_bolo');
  }
  if (/\b(estacionamento|valet)\b/.test(normalized)) {
    topics.push('estacionamento');
  }
  if (/\b(cardapio|menu)\b/.test(normalized)) {
    topics.push('cardapio');
  }
  if (/\b(pet|cachorro|animal)\b/.test(normalized)) {
    topics.push('pet');
  }
  if (
    /\b(camarote|camarotes|bangalo|lounge vip|area vip|pacote vip|vip consum)\b/.test(normalized) ||
    (/\b(camarote|vip)\b/.test(normalized) && /\b(valor|preco|quanto|consum)\b/.test(normalized))
  ) {
    topics.push('areas_mesas_camarotes_diferenca');
  }
  if (
    scopes.highline &&
    /\b(deck|lista de espera|hostess|mesa disponivel|mesas disponiveis|qual area|quais areas|areas disponiveis|area disponivel|onde sentar|subarea|bistro de espera|rotativo)\b/.test(
      normalized
    )
  ) {
    topics.push('reserva_areas_operacional_highline');
  }
  if (/\b(instagram|fotos?|ambiente|tour 360|tour virtual)\b/.test(normalized)) {
    topics.push('redes_sociais_fotos');
  }
  if (/\b(dress|traje|vestimenta|bermuda|chinelo)\b/.test(normalized)) {
    topics.push('dress_code');
  }
  if (
    /\bcomo funciona (a )?reserva\b|\bcomo reservar\b|\breserva de mesa\b|\btem taxa de reserva\b|\bcobra (alguma )?taxa (de |para )?reserva\b|\bcusto da reserva\b/.test(
      normalized
    )
  ) {
    topics.push('como_funciona_reserva');
    topics.push('areas_mesas_camarotes_diferenca');
  }
  if (
    /\b(pagamento|formas? de pagamento|cartao|pix|vale[- ]?refeicao|alelo|sodexo|pluxee|\bvr\b|dinheiro em especie)\b/.test(
      normalized
    )
  ) {
    topics.push('formas_pagamento');
  }
  if (/\b(endereco|como chegar|onde fica|localizacao)\b/.test(normalized)) {
    topics.push('como_chegar');
  }
  if (/\b(menor de idade|menores|crianca|criancas|eca|recreacao|area kids|espaco kids)\b/.test(normalized)) {
    topics.push('menores_criancas');
  }
  if (/\b(acessib|rampa|cadeirante|elevador|banheiro adaptado)\b/.test(normalized)) {
    topics.push('acessibilidade');
  }
  if (/\b(rolha|levar vinho|trazer vinho)\b/.test(normalized)) {
    topics.push('taxa_rolha');
  }
  if (/\b(promocao de vinho|garrafa de vinho|taca de vinho)\b/.test(normalized)) {
    topics.push('promocao_vinho');
  }
  if (/\b(prime gourmet|duo gourmet|mastercard surpreenda|surpreenda)\b/.test(normalized)) {
    topics.push('beneficios_programas');
  }
  if (/\b(natal|ceia de natal|24\s*[/\-]\s*12|25\s*[/\-]\s*12)\b/.test(normalized)) {
    topics.push('natal');
  }
  if (
    /\b(qual unidade|quais unidades|outra unidade|unidades|reserva pinheiros|perdizes ou pinheiros|pinheiros ou perdizes|unidade (em |de )?(pinheiros|perdizes))\b/.test(
      normalized
    )
  ) {
    topics.push('unidades');
  }
  if (/\b(aquecedor|aquecedores|cobertor|cobertores|dias? de frio)\b/.test(normalized)) {
    topics.push('dias_frio');
  }
  if (
    /\b(evento corporativo|confraterniz\w*|pacote fechado|pacote de comidas|pacotes? para evento|formatos? de evento|festa da empresa|fazer um evento|realizar um evento)\b/.test(
      normalized
    )
  ) {
    topics.push('eventos_corporativos');
  }
  if (/\b(curriculo|freelancer|vaga de emprego|trabalhar ai|trabalhar aqui)\b/.test(normalized)) {
    topics.push('vagas_emprego');
  }
  if (/\b(fornecedor|comprador|proposta comercial|contratar banda|e[- ]?shows)\b/.test(normalized)) {
    topics.push('compras_fornecedor');
  }
  if (/\b(parceria|parcerias|permuta|influenciador)\b/.test(normalized)) {
    topics.push('parcerias');
  }

  const aboutTopic = extractAboutSubjectTopic(text, options);
  if (aboutTopic) topics.push(aboutTopic);

  const { detectSeuJustinoFaqTopics } = require('./seuJustinoFaqCatalog');
  const { detectPracinhaFaqTopics } = require('./pracinhaFaqCatalog');
  const specific = [
    ...(scopes.justino ? detectSeuJustinoFaqTopics(normalized) : []),
    ...(scopes.pracinha ? detectPracinhaFaqTopics(normalized) : []),
  ];
  const merged = [];
  for (const topic of [...specific, ...topics]) {
    if (topic && !merged.includes(topic)) merged.push(topic);
  }
  return merged;
}

function extractAboutSubjectTopic(text, options = {}) {
  const normalized = normalizeInboundText(text);
  const match = normalized.match(/\bsobre\s+(.+?)[\s?!.]*$/);
  if (!match) return '';
  const slugStop = new Set(['o', 'a', 'os', 'as', 'de', 'da', 'do', 'das', 'dos', 'um', 'uma', 'e']);
  const tokens = match[1]
    .trim()
    .split(/\s+/)
    .map((token) => token.replace(/[^a-z0-9]+/g, ''))
    .filter((token) => token.length >= 2 && !slugStop.has(token));
  if (!tokens.length) return '';
  if (tokens.length === 1 && /^(isso|isto|aquilo|aqui|ai|la)$/.test(tokens[0])) return '';
  return canonicalizeAdminFaqTopic(tokens.join('_'), options.establishmentId);
}

function isInformationalFaqTurn(text) {
  const normalized = normalizeInboundText(text);
  if (!normalized) return false;
  // "Tem disponibilidade para o dia 11/12" pede vaga, mesmo que a data tenha ficha.
  if (looksLikeAvailabilityAsk(text)) return false;

  if (looksLikeEventProgramQuestion(text)) return true;
  if (looksLikeEventTicketQuestion(text)) return true;

  if (detectFaqTopicsFromUserText(text).length > 0) return true;

  if (
    /\b(como funciona|me conta|me fala|me explica|me explicar|explica(?:r)? sobre|falar sobre|quais? sao|o que tem|o que vai ter|o que rola|que vai ter|o que e|informac|duvida|programacao)\b/.test(
      normalized
    )
  ) {
    return true;
  }
  if (looksLikeSaturdayQuestion(text)) return true;
  return looksLikeGenericHouseQuestion(text);
}

/**
 * Pergunta dinâmica de disponibilidade de áreas/mesas em uma data.
 * NÃO deve ser respondida só com FAQ estática — exige consultar_areas_mesa_reserva.
 */
function looksLikeAreaAvailabilityQuestion(text) {
  const normalized = normalizeInboundText(text);
  if (!normalized) return false;
  const asksAreas =
    /\b(quais?\s+areas?|areas?\s+dispon|area\s+dispon|mesas?\s+dispon|onde\s+(sentar|ficar)|vaga\s+(na|nas|em)\s+area|disponibilidade\s+(de\s+)?(area|mesa)|qual\s+area\s+(tem|ta|esta))\b/.test(
      normalized
    );
  if (!asksAreas) return false;
  // Se for só preço de camarote/VIP, deixa no FAQ de pacotes.
  if (
    /\b(valor|preco|quanto custa|consumivel|pacote vip)\b/.test(normalized) &&
    !/\b(dispon|vaga|livre)\b/.test(normalized)
  ) {
    return false;
  }
  return true;
}

function looksLikeReservationPushOnly(text) {
  const normalized = normalizeInboundText(text);
  return /\b(reservar|fazer reserva|quero reserva|nova reserva)\b/.test(normalized);
}

/** Une tópicos detectados na mensagem atual e no histórico recente do usuário. */
function detectFaqTopicsFromConversation(messageHistory = [], currentText = '', options = {}) {
  const texts = [
    String(currentText || '').trim(),
    ...(messageHistory || [])
      .filter((m) => m?.role === 'user')
      .map((m) => String(m.content || '').trim())
      .slice(-4),
  ].filter(Boolean);

  const topics = [];
  for (const text of texts) {
    for (const topic of detectFaqTopicsFromUserText(text, options)) {
      if (!topics.includes(topic)) topics.push(topic);
    }
  }
  return topics;
}

module.exports = {
  canonicalizeAdminFaqTopic,
  expandFaqTopicSeedAliases,
  extractAboutSubjectTopic,
  extractPartySizeFromText,
  normalizeTopicKey,
  detectFaqTopicsFromUserText,
  detectFaqTopicsFromConversation,
  isInformationalFaqTurn,
  looksLikeCustomerQuestion,
  looksLikeGenericHouseQuestion,
  looksLikeHouseProfileQuestion,
  looksLikeAreaAvailabilityQuestion,
  looksLikeAvailabilityAsk,
  looksLikeBirthdayBenefitsQuestion,
  looksLikeOperatingHoursQuestion,
  looksLikeReservationPushOnly,
  looksLikeEventProgramQuestion,
  looksLikeEventTicketQuestion,
  looksLikeSaturdayQuestion,
  looksLikeEntryPricingQuestion,
  looksLikeMusicStyleQuestion,
  normalizeInboundText,
};
