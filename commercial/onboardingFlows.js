'use strict';

const FLOW_VERSION = 1;

const FLOW_STEPS = Object.freeze({
  conta: Object.freeze(['conferir_nome']),
  cardapio: Object.freeze(['identidade', 'categorias', 'precos', 'publicacao']),
  reservas: Object.freeze(['areas', 'mesas', 'horarios', 'publicacao']),
});

const STEP_TITLES = Object.freeze({
  conferir_nome: 'Nome comercial',
  identidade: 'Nome no cardápio',
  categorias: 'Categorias e produtos',
  precos: 'Preços',
  areas: 'Áreas',
  mesas: 'Mesas',
  horarios: 'Horários',
  publicacao: 'Publicação',
});

const FLOW_TITLES = Object.freeze({
  conta: 'Conta',
  cardapio: 'Cardápio',
  reservas: 'Reservas',
});

function refuse(status, message) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function cleanName(value) {
  const name = String(value || '').replace(/[<>]/g, '').trim();
  if (name.length < 2 || name.length > 80) refuse(400, 'nome_invalido');
  return name;
}

function clock(value) {
  const text = String(value || '');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(text)) refuse(400, 'horario_invalido');
  return text;
}

function priceCents(value) {
  if (!Number.isInteger(value) || value < 1 || value > 10000000) refuse(400, 'preco_invalido');
  return value;
}

function categoriesFrom(input) {
  const categories = Array.isArray(input.categories) ? input.categories : [];
  if (categories.length < 1 || categories.length > 30) refuse(400, 'cardapio_incompleto');
  return categories.map((category) => {
    const items = Array.isArray(category.items) ? category.items : [];
    if (items.length < 1 || items.length > 80) refuse(400, 'cardapio_incompleto');
    return { name: cleanName(category.name), items: items.map((item) => cleanName(item)) };
  });
}

function normalizePayload(flowKey, stepKey, body, previous) {
  const input = body && typeof body === 'object' ? body : {};
  if (flowKey === 'conta' && stepKey === 'conferir_nome') {
    return { tradeName: cleanName(input.tradeName) };
  }
  if (flowKey === 'cardapio' && stepKey === 'identidade') {
    return { displayName: cleanName(input.displayName) };
  }
  if (flowKey === 'cardapio' && stepKey === 'categorias') return { categories: categoriesFrom(input) };
  if (flowKey === 'cardapio' && stepKey === 'precos') {
    const expected = [];
    for (const category of (previous.categories || [])) {
      for (const item of category.items) expected.push(`${category.name}\u0000${item}`);
    }
    const received = Array.isArray(input.items) ? input.items : [];
    const priced = received.map((item) => ({
      category: cleanName(item.category),
      name: cleanName(item.name),
      priceCents: priceCents(item.priceCents),
    }));
    const keys = priced.map((item) => `${item.category}\u0000${item.name}`);
    const same = expected.length === keys.length && expected.every((key) => keys.includes(key));
    if (!same || new Set(keys).size !== keys.length) refuse(400, 'preco_incompleto');
    return { items: priced };
  }
  if (flowKey === 'reservas' && stepKey === 'areas') {
    const areas = Array.isArray(input.areas) ? input.areas.map((area) => cleanName(area.name)) : [];
    if (areas.length < 1 || new Set(areas).size !== areas.length) refuse(400, 'areas_invalidas');
    return { areas };
  }
  if (flowKey === 'reservas' && stepKey === 'mesas') {
    const known = new Set(previous.areas || []);
    const tables = Array.isArray(input.tables) ? input.tables : [];
    if (tables.length < 1) refuse(400, 'mesas_invalidas');
    return {
      tables: tables.map((table) => {
        const area = cleanName(table.area);
        if (!known.has(area)) refuse(400, 'area_desconhecida');
        if (!Number.isInteger(table.seats) || table.seats < 1 || table.seats > 200) refuse(400, 'capacidade_invalida');
        return { area, name: cleanName(table.name), seats: table.seats };
      }),
    };
  }
  if (flowKey === 'reservas' && stepKey === 'horarios') {
    const opensAt = clock(input.opensAt);
    const closesAt = clock(input.closesAt);
    if (closesAt <= opensAt) refuse(400, 'horario_invalido');
    return { opensAt, closesAt };
  }
  if (stepKey === 'publicacao') return { published: input.published === true };
  refuse(400, 'passo_desconhecido');
}

module.exports = {
  FLOW_VERSION,
  FLOW_STEPS,
  FLOW_TITLES,
  STEP_TITLES,
  normalizePayload,
};
