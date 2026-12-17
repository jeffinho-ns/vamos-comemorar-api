'use strict';

const PUBLIC_COPY = Object.freeze({
  cardapio: {
    summary: 'Cardápio digital do estabelecimento, com publicação por casa.',
    benefits: ['Atualização do cardápio sem depender de um arquivo solto', 'Um endereço por estabelecimento'],
    features: ['Itens e categorias', 'Pausa de item', 'Link público quando o módulo estiver contratado'],
  },
  reservas: {
    summary: 'Agenda de reservas de mesas, áreas e capacidade.',
    benefits: ['Visão da ocupação do salão', 'Regras de horário por casa'],
    features: ['Reservas', 'Áreas e mesas', 'Bloqueios de horário'],
  },
  eventos: {
    summary: 'Eventos e listas. Disponível sob consulta, sem preço publicado.',
    benefits: ['Lista de convidados do evento'],
    features: ['Evento', 'Lista'],
  },
  checkin: {
    summary: 'Check-in de presença. Depende de reservas ou de eventos.',
    benefits: ['Confirmação de quem chegou'],
    features: ['Leitura de presença'],
  },
  promoters: {
    summary: 'Promoters de evento. Depende do módulo de eventos.',
    benefits: ['Acompanhamento de promoters'],
    features: ['Vínculo com evento'],
  },
  cortesias: {
    summary: 'Cortesias ligadas a promoters. Sem preço publicado.',
    benefits: ['Controle de cortesia'],
    features: ['Regra de cortesia'],
  },
  whatsapp: {
    summary: 'Canal de WhatsApp da casa. Contratação sob consulta.',
    benefits: ['Um canal por estabelecimento, quando contratado'],
    features: ['Inbox', 'Número da casa'],
  },
  sol: {
    summary: 'Atendimento com o agente SOL. Depende do canal WhatsApp e não tem preço publicado.',
    benefits: ['Respostas no canal já contratado'],
    features: ['Atendimento assistido'],
  },
  campanhas: {
    summary: 'Campanhas de WhatsApp. Dependem do canal e não têm preço publicado.',
    benefits: ['Envio a partir do canal da casa'],
    features: ['Templates'],
  },
});

const DEMO_REFERENCE = new Set(['cardapio', 'reservas']);

function presentItem(row, edges, mode) {
  const copy = PUBLIC_COPY[row.key] || {
    summary: row.description || row.commercial_name,
    benefits: [],
    features: [],
  };
  const selectable = mode === 'contract'
    ? row.availability === 'public'
    : mode === 'demonstration' && DEMO_REFERENCE.has(row.key);
  return {
    key: row.key,
    name: row.commercial_name,
    summary: copy.summary,
    description: copy.summary,
    category: row.category,
    availability: row.availability,
    billingModel: row.billing_model,
    selectable,
    limitations: selectable
      ? 'A cotação não ativa o módulo nem cria cobrança.'
      : 'Este item não está publicado para contratação.',
    price: row.price_version_id ? {
      priceVersionId: row.price_version_id,
      currency: row.currency,
      interval: row.interval,
      unitCents: row.amount_cents,
      label: row.label,
    } : null,
    dependencies: edges,
    benefits: copy.benefits,
    features: copy.features,
  };
}

async function loadCatalog(pool, mode) {
  const items = await pool.query(`
    SELECT i.key, i.commercial_name, i.description, i.category, i.availability, i.billing_model,
           p.id AS price_version_id, p.amount_cents, p.currency, p.interval, p.label
      FROM meu_backup_db.commercial_catalog_items i
      LEFT JOIN LATERAL (
        SELECT id, amount_cents, currency, interval, label
          FROM meu_backup_db.catalog_price_versions
         WHERE catalog_item_id = i.id
           AND effective_from <= CURRENT_DATE
           AND (effective_to IS NULL OR effective_to >= CURRENT_DATE)
         ORDER BY effective_from DESC
         LIMIT 1
      ) p ON TRUE
     WHERE i.status = 'active'
       AND i.availability <> 'internal'
     ORDER BY i.category, i.key
  `);
  const deps = await pool.query(`
    SELECT item.key AS item_key, parent.key AS depends_on_key, d.kind, NULLIF(d.alternative_group, '') AS alternative_group
      FROM meu_backup_db.catalog_dependencies d
      JOIN meu_backup_db.commercial_catalog_items item ON item.id = d.catalog_item_id
      JOIN meu_backup_db.commercial_catalog_items parent ON parent.id = d.depends_on_item_id
  `);
  const byKey = new Map();
  for (const edge of deps.rows) {
    if (!byKey.has(edge.item_key)) byKey.set(edge.item_key, []);
    byKey.get(edge.item_key).push({
      dependsOnKey: edge.depends_on_key,
      kind: edge.kind,
      alternativeGroup: edge.alternative_group,
    });
  }
  const visible = mode === 'contract'
    ? items.rows.filter((row) => row.availability === 'public')
    : items.rows;
  return visible.map((row) => presentItem(row, byKey.get(row.key) || [], mode));
}

module.exports = { loadCatalog, DEMO_REFERENCE };
