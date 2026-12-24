/**
 * @module security
 * Strict SQL identifier validation, operator allowlisting, and prototype
 * pollution defenses for @djong/orm.
 */

const IDENT_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const ALLOWED_OPERATORS = new Set([
  '=',
  '!=',
  '<>',
  '<',
  '<=',
  '>',
  '>=',
  'LIKE',
  'NOT LIKE',
  'GLOB',
]);

const ALLOWED_DIRECTIONS = new Set(['ASC', 'DESC']);

const ALLOWED_FK_ACTIONS = new Set([
  'CASCADE',
  'SET NULL',
  'SET DEFAULT',
  'RESTRICT',
  'NO ACTION',
]);

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Validates that a string is a safe SQL identifier matching
 * `/^[a-zA-Z_][a-zA-Z0-9_]*$/`. Rejects non-strings, empty strings, quotes,
 * spaces, semicolons, and newline characters.
 *
 * @param {string} name - Candidate SQL identifier.
 * @returns {string} The validated identifier.
 * @throws {TypeError} When `name` is not a string.
 * @throws {Error} When `name` violates the identifier pattern.
 */
export function assertIdentifier(name) {
  if (typeof name !== 'string') {
    throw new TypeError(`SQL identifier must be a string, received ${typeof name}.`);
  }
  if (name.includes('\n') || name.includes('\r') || !IDENT_PATTERN.test(name)) {
    throw new Error(`Invalid SQL identifier: ${JSON.stringify(name)}.`);
  }
  return name;
}

/**
 * Validates and double-quotes a `table` or `table.column` identifier for SQLite.
 *
 * @param {string} name - Identifier (`column` or `table.column`).
 * @returns {string} Quoted SQL identifier (`"column"` or `"table"."column"`).
 * @throws {TypeError|Error} When `name` is not a valid 1- or 2-part identifier.
 */
export function quoteIdent(name) {
  if (typeof name !== 'string') {
    throw new TypeError(`SQL identifier must be a string, received ${typeof name}.`);
  }
  const parts = name.split('.');
  if (parts.length < 1 || parts.length > 2) {
    throw new Error(`Invalid SQL identifier: ${JSON.stringify(name)}.`);
  }
  return parts.map((part) => `"${assertIdentifier(part)}"`).join('.');
}

/**
 * Validates and quotes a SELECT column expression. Supports `*`, `table.*`,
 * `column`, `table.column`, and optional `AS alias` forms.
 *
 * @param {string} expr - Column selection expression.
 * @returns {string} Safe SQL selection expression.
 * @throws {TypeError|Error} When the expression is malformed or unsafe.
 */
export function quoteSelectExpr(expr) {
  if (typeof expr !== 'string') {
    throw new TypeError(`Select expression must be a string, received ${typeof expr}.`);
  }
  const trimmed = expr.trim();
  if (trimmed === '*') {
    return '*';
  }
  if (trimmed.endsWith('.*')) {
    const tableName = trimmed.slice(0, -2);
    return `"${assertIdentifier(tableName)}".*`;
  }

  const aliasMatch = /^(.+?)\s+[Aa][Ss]\s+([a-zA-Z_][a-zA-Z0-9_]*)$/.exec(trimmed);
  if (aliasMatch) {
    const [, colPart, aliasPart] = aliasMatch;
    return `${quoteIdent(colPart.trim())} AS "${assertIdentifier(aliasPart)}"`;
  }

  return quoteIdent(trimmed);
}

/**
 * Validates a SQL comparison operator against the strict allowlist.
 *
 * @param {string} op - Comparison operator.
 * @returns {string} Normalized uppercase operator.
 * @throws {TypeError|Error} When the operator is not in the allowlist.
 */
export function assertOperator(op) {
  if (typeof op !== 'string') {
    throw new TypeError(`SQL operator must be a string, received ${typeof op}.`);
  }
  const normalized = op.trim().replace(/\s+/g, ' ').toUpperCase();
  if (!ALLOWED_OPERATORS.has(normalized)) {
    throw new Error(`Unsupported or unsafe SQL operator: ${JSON.stringify(op)}.`);
  }
  return normalized;
}

/**
 * Validates a sort direction (`ASC` or `DESC`).
 *
 * @param {string} dir - Sort direction.
 * @returns {'ASC'|'DESC'} Normalized sort direction.
 * @throws {TypeError|Error} When `dir` is not `ASC` or `DESC`.
 */
export function assertDirection(dir) {
  if (typeof dir !== 'string') {
    throw new TypeError(`Sort direction must be a string, received ${typeof dir}.`);
  }
  const normalized = dir.trim().toUpperCase();
  if (!ALLOWED_DIRECTIONS.has(normalized)) {
    throw new Error(`Invalid sort direction: ${JSON.stringify(dir)}. Expected "ASC" or "DESC".`);
  }
  return /** @type {'ASC'|'DESC'} */ (normalized);
}

/**
 * Validates a SQLite foreign key referential action.
 *
 * @param {string} action - Referential action (e.g., `CASCADE`, `SET NULL`).
 * @returns {string} Normalized uppercase referential action.
 * @throws {TypeError|Error} When `action` is not allowed.
 */
export function assertFkAction(action) {
  if (typeof action !== 'string') {
    throw new TypeError(`Foreign key action must be a string, received ${typeof action}.`);
  }
  const normalized = action.trim().replace(/\s+/g, ' ').toUpperCase();
  if (!ALLOWED_FK_ACTIONS.has(normalized)) {
    throw new Error(`Invalid foreign key action: ${JSON.stringify(action)}.`);
  }
  return normalized;
}

/**
 * Validates and clones a plain key-value payload object, rejecting prototype
 * pollution keys (`__proto__`, `constructor`, `prototype`).
 *
 * @param {Record<string, unknown>} obj - Candidate payload object.
 * @returns {Record<string, unknown>} Clean shallow copy of safe own properties.
 * @throws {TypeError|Error} When `obj` is not a plain object or contains forbidden keys.
 */
export function sanitizePayload(obj) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new TypeError('Payload must be a non-null plain object.');
  }

  const ownNames = Object.getOwnPropertyNames(obj);
  for (const key of ownNames) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`Forbidden key in payload: ${JSON.stringify(key)}.`);
    }
  }

  /** @type {Record<string, unknown>} */
  const clean = {};
  for (const key of Object.keys(obj)) {
    clean[key] = obj[key];
  }
  return clean;
}
