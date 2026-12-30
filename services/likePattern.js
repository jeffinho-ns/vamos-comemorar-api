'use strict';

/**
 * Escapa curingas de LIKE/ILIKE do PostgreSQL.
 * Use sempre com ESCAPE '\' para impedir substituição/deleção em massa
 * quando o filename contém % ou _.
 */
function escapeLikePattern(value) {
  return String(value == null ? '' : value)
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_');
}

module.exports = { escapeLikePattern };
