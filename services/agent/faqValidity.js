'use strict';

const TYPES = new Set(['legacy', 'permanent', 'period', 'specific', 'recurring']);
function date(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('Data inválida.');
  const parsed = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0,10) !== value) throw new Error('Data inválida.');
  return value;
}
function normalizeValidity(input = {}) {
  const validity_type = input.validity_type ?? 'legacy';
  if (!TYPES.has(validity_type)) throw new Error('Tipo de vigência inválido.');
  let valid_from = date(input.valid_from), valid_until = date(input.valid_until);
  let weekdays = input.weekdays ?? [];
  if (!Array.isArray(weekdays) || weekdays.some(d => !Number.isInteger(d) || d < 0 || d > 6)) throw new Error('Dias aplicáveis inválidos.');
  weekdays = [...new Set(weekdays)].sort();
  const priority = input.priority ?? 0;
  if (![0,1].includes(priority)) throw new Error('Prioridade inválida.');
  if (validity_type === 'legacy' || validity_type === 'permanent') {
    valid_from = null; valid_until = null; weekdays = [];
  }
  if (validity_type === 'specific') {
    if (!valid_from) throw new Error('Informe a data específica.');
    valid_until = valid_from; weekdays = [];
  }
  if (validity_type === 'period' && (!valid_from || !valid_until)) throw new Error('Informe início e fim da vigência.');
  if (validity_type === 'recurring' && !weekdays.length) throw new Error('Selecione os dias aplicáveis.');
  if (valid_from && valid_until && valid_from > valid_until) throw new Error('O fim deve ser posterior ou igual ao início.');
  return {validity_type, valid_from, valid_until, weekdays, priority};
}
function isFaqApplicable(row, targetDate) {
  if (row.is_active === false) return false;
  if (!row.validity_type || ['legacy','permanent'].includes(row.validity_type)) return true;
  try {
    const target = date(targetDate);
    if (!target) return false;
    const fmt = v => v instanceof Date ? v.toISOString().slice(0,10) : v;
    const rule = normalizeValidity({...row, valid_from:fmt(row.valid_from),valid_until:fmt(row.valid_until)});
    if (rule.valid_from && target < rule.valid_from || rule.valid_until && target > rule.valid_until) return false;
    return !rule.weekdays.length || rule.weekdays.includes(new Date(target+'T00:00:00Z').getUTCDay());
  } catch (_) { return false; }
}
module.exports = {normalizeValidity,isFaqApplicable};
