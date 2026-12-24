/**
 * @module schema
 * Declarative table schema builder, DDL generator, and automatic row codecs
 * for SQLite columns (including `boolean` and `json`).
 */

import { assertFkAction, assertIdentifier, sanitizePayload } from './security.js';

/**
 * Escapes a JavaScript value as a SQLite DEFAULT literal.
 *
 * @param {unknown} value - Default value to serialize.
 * @param {string} logicalType - Logical column type.
 * @returns {string} SQLite DEFAULT clause fragment.
 */
function formatDefaultLiteral(value, logicalType) {
  if (value === null) {
    return 'NULL';
  }
  if (typeof value === 'boolean') {
    return value ? '1' : '0';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RangeError('Numeric DEFAULT value must be finite.');
    }
    return String(value);
  }
  if (typeof value === 'string') {
    if (logicalType === 'timestamp' && value.trim().toUpperCase() === 'CURRENT_TIMESTAMP') {
      return 'CURRENT_TIMESTAMP';
    }
    return `'${value.replace(/'/g, "''")}'`;
  }
  if (logicalType === 'json' && typeof value === 'object') {
    const serialized = JSON.stringify(value);
    return `'${serialized.replace(/'/g, "''")}'`;
  }
  throw new TypeError(`Unsupported DEFAULT value for column type "${logicalType}".`);
}

/**
 * Fluent column definition builder for SQLite tables.
 */
export class ColumnBuilder {
  /**
   * Creates a new ColumnBuilder instance.
   *
   * @param {'id'|'text'|'integer'|'real'|'boolean'|'json'|'timestamp'} logicalType - Logical column type.
   * @param {string} sqlType - Underlying SQLite storage affinity type.
   */
  constructor(logicalType, sqlType) {
    /** @type {'id'|'text'|'integer'|'real'|'boolean'|'json'|'timestamp'} */
    this.logicalType = logicalType;
    /** @type {string} */
    this.sqlType = sqlType;
    /** @type {boolean} */
    this.isPrimaryKey = logicalType === 'id';
    /** @type {boolean} */
    this.isAutoIncrement = logicalType === 'id';
    /** @type {boolean} */
    this.isNotNull = false;
    /** @type {boolean} */
    this.isUnique = false;
    /** @type {boolean} */
    this.hasDefault = false;
    /** @type {unknown} */
    this.defaultValue = undefined;
    /** @type {{ table: string, column: string, onDelete?: string, onUpdate?: string } | null} */
    this.foreignKey = null;
  }

  /**
   * Marks the column as `NOT NULL`.
   *
   * @returns {this} Current ColumnBuilder for chaining.
   */
  notNull() {
    this.isNotNull = true;
    return this;
  }

  /**
   * Adds a `UNIQUE` constraint to the column.
   *
   * @returns {this} Current ColumnBuilder for chaining.
   */
  unique() {
    this.isUnique = true;
    return this;
  }

  /**
   * Sets a SQL `DEFAULT` value for the column.
   *
   * @param {unknown} val - Default value (or `'CURRENT_TIMESTAMP'` for timestamps).
   * @returns {this} Current ColumnBuilder for chaining.
   */
  default(val) {
    this.hasDefault = true;
    this.defaultValue = val;
    return this;
  }

  /**
   * Defines a `FOREIGN KEY` reference to `table.column`.
   *
   * @param {string} target - Reference target in `'table.column'` format.
   * @param {{ onDelete?: string, onUpdate?: string }} [options={}] - Optional referential actions.
   * @returns {this} Current ColumnBuilder for chaining.
   * @throws {Error} When `target` or referential actions are invalid.
   */
  references(target, options = {}) {
    if (typeof target !== 'string') {
      throw new TypeError('Foreign key reference target must be a string in "table.column" format.');
    }
    const parts = target.split('.');
    if (parts.length !== 2) {
      throw new Error(`Invalid foreign key target ${JSON.stringify(target)}. Expected "table.column".`);
    }
    const table = assertIdentifier(parts[0]);
    const column = assertIdentifier(parts[1]);
    /** @type {{ table: string, column: string, onDelete?: string, onUpdate?: string }} */
    const fk = { table, column };
    if (options.onDelete !== undefined) {
      fk.onDelete = assertFkAction(options.onDelete);
    }
    if (options.onUpdate !== undefined) {
      fk.onUpdate = assertFkAction(options.onUpdate);
    }
    this.foreignKey = fk;
    return this;
  }

  /**
   * Renders the SQLite column definition clause.
   *
   * @param {string} columnName - Validated column name.
   * @returns {string} SQL column definition snippet.
   */
  toColumnSql(columnName) {
    const safeName = assertIdentifier(columnName);
    const parts = [`"${safeName}"`, this.sqlType];

    if (this.isPrimaryKey) {
      parts.push('PRIMARY KEY');
      if (this.isAutoIncrement) {
        parts.push('AUTOINCREMENT');
      }
    }
    if (this.isNotNull) {
      parts.push('NOT NULL');
    }
    if (this.isUnique) {
      parts.push('UNIQUE');
    }
    if (this.hasDefault) {
      parts.push(`DEFAULT ${formatDefaultLiteral(this.defaultValue, this.logicalType)}`);
    }
    if (this.foreignKey) {
      let fkSql = `REFERENCES "${this.foreignKey.table}"("${this.foreignKey.column}")`;
      if (this.foreignKey.onDelete) {
        fkSql += ` ON DELETE ${this.foreignKey.onDelete}`;
      }
      if (this.foreignKey.onUpdate) {
        fkSql += ` ON UPDATE ${this.foreignKey.onUpdate}`;
      }
      parts.push(fkSql);
    }

    return parts.join(' ');
  }
}

/**
 * Column factory helpers for building SQLite table schemas.
 */
export const col = {
  /**
   * Creates an auto-incrementing `INTEGER PRIMARY KEY AUTOINCREMENT` column.
   *
   * @returns {ColumnBuilder} Column builder.
   */
  id() {
    return new ColumnBuilder('id', 'INTEGER');
  },

  /**
   * Creates a `TEXT` column.
   *
   * @returns {ColumnBuilder} Column builder.
   */
  text() {
    return new ColumnBuilder('text', 'TEXT');
  },

  /**
   * Creates an `INTEGER` column.
   *
   * @returns {ColumnBuilder} Column builder.
   */
  integer() {
    return new ColumnBuilder('integer', 'INTEGER');
  },

  /**
   * Creates a `REAL` floating-point column.
   *
   * @returns {ColumnBuilder} Column builder.
   */
  real() {
    return new ColumnBuilder('real', 'REAL');
  },

  /**
   * Creates a boolean column stored as SQLite `INTEGER` (`0`/`1`) and
   * automatically encoded/decoded as JavaScript `boolean`.
   *
   * @returns {ColumnBuilder} Column builder.
   */
  boolean() {
    return new ColumnBuilder('boolean', 'INTEGER');
  },

  /**
   * Creates a JSON column stored as SQLite `TEXT` and automatically
   * serialized/parsed via `JSON.stringify` / `JSON.parse`.
   *
   * @returns {ColumnBuilder} Column builder.
   */
  json() {
    return new ColumnBuilder('json', 'TEXT');
  },

  /**
   * Creates a timestamp column stored as ISO-8601 `TEXT`.
   *
   * @returns {ColumnBuilder} Column builder.
   */
  timestamp() {
    return new ColumnBuilder('timestamp', 'TEXT');
  },
};

/**
 * Represents a validated table schema with indexes, relations, DDL generation,
 * and automatic value encoding/decoding.
 */
export class TableDefinition {
  /**
   * Creates a new TableDefinition.
   *
   * @param {string} name - Table name.
   * @param {Record<string, ColumnBuilder>} columns - Map of column names to ColumnBuilder instances.
   * @param {{
   *   indexes?: Array<string | { name?: string, columns: string[], unique?: boolean }>,
   *   relations?: Record<string, { type: 'hasMany' | 'belongsTo', table: string, foreignKey: string, localKey?: string }>
   * }} [options={}] - Optional indexes and relations metadata.
   */
  constructor(name, columns, options = {}) {
    /** @type {string} */
    this.name = assertIdentifier(name);

    const safeCols = sanitizePayload(columns);
    const entries = Object.entries(safeCols);
    if (entries.length === 0) {
      throw new Error(`Table "${this.name}" must define at least one column.`);
    }

    /** @type {Record<string, ColumnBuilder>} */
    this.columns = {};
    /** @type {string} */
    this.primaryKey = 'id';

    let foundPk = false;
    for (const [colName, builder] of entries) {
      assertIdentifier(colName);
      if (!(builder instanceof ColumnBuilder)) {
        throw new TypeError(`Column "${colName}" on table "${this.name}" must be a ColumnBuilder.`);
      }
      this.columns[colName] = builder;
      if (builder.isPrimaryKey && !foundPk) {
        this.primaryKey = colName;
        foundPk = true;
      }
    }

    /** @type {Array<{ name: string, columns: string[], unique: boolean }>} */
    this.indexes = [];
    for (const rawIdx of options.indexes ?? []) {
      const idxObj = typeof rawIdx === 'string'
        ? { columns: [rawIdx], unique: false }
        : rawIdx;
      if (!idxObj || !Array.isArray(idxObj.columns) || idxObj.columns.length === 0) {
        throw new Error(`Invalid index definition on table "${this.name}".`);
      }
      const idxCols = idxObj.columns.map((c) => assertIdentifier(c));
      const idxName = idxObj.name
        ? assertIdentifier(idxObj.name)
        : assertIdentifier(`idx_${this.name}_${idxCols.join('_')}`);
      this.indexes.push({
        name: idxName,
        columns: idxCols,
        unique: Boolean(idxObj.unique),
      });
    }

    /** @type {Record<string, { type: 'hasMany' | 'belongsTo', table: string, foreignKey: string, localKey?: string }>} */
    this.relations = {};
    if (options.relations) {
      const safeRelations = sanitizePayload(options.relations);
      for (const [relName, relDef] of Object.entries(safeRelations)) {
        assertIdentifier(relName);
        if (
          !relDef ||
          typeof relDef !== 'object' ||
          (relDef.type !== 'hasMany' && relDef.type !== 'belongsTo')
        ) {
          throw new Error(
            `Invalid relation "${relName}" on table "${this.name}". Type must be "hasMany" or "belongsTo".`
          );
        }
        const rel = /** @type {{ type: 'hasMany' | 'belongsTo', table: string, foreignKey: string, localKey?: string }} */ (relDef);
        this.relations[relName] = {
          type: rel.type,
          table: assertIdentifier(rel.table),
          foreignKey: assertIdentifier(rel.foreignKey),
          ...(rel.localKey !== undefined ? { localKey: assertIdentifier(rel.localKey) } : {}),
        };
      }
    }
  }

  /**
   * Generates `CREATE TABLE IF NOT EXISTS` and any `CREATE [UNIQUE] INDEX IF NOT EXISTS`
   * statements for this table.
   *
   * @returns {string} Semicolon-terminated SQL DDL script.
   */
  toCreateSql() {
    const colLines = Object.entries(this.columns).map(
      ([colName, builder]) => `  ${builder.toColumnSql(colName)}`
    );
    const statements = [
      `CREATE TABLE IF NOT EXISTS "${this.name}" (\n${colLines.join(',\n')}\n);`,
    ];

    for (const idx of this.indexes) {
      const uniqueSql = idx.unique ? 'UNIQUE ' : '';
      const colsSql = idx.columns.map((c) => `"${c}"`).join(', ');
      statements.push(
        `CREATE ${uniqueSql}INDEX IF NOT EXISTS "${idx.name}" ON "${this.name}" (${colsSql});`
      );
    }

    return statements.join('\n');
  }

  /**
   * Encodes a single column value for SQLite storage.
   *
   * @param {string} columnName - Column name.
   * @param {unknown} value - JavaScript value.
   * @returns {unknown} SQLite-compatible parameter value.
   */
  encodeValue(columnName, value) {
    const bareName = columnName.includes('.') ? columnName.split('.').pop() : columnName;
    const colDef = bareName ? this.columns[bareName] : undefined;
    if (value === undefined || value === null) {
      return null;
    }
    if (!colDef) {
      return value;
    }
    if (colDef.logicalType === 'boolean') {
      return value ? 1 : 0;
    }
    if (colDef.logicalType === 'json') {
      return JSON.stringify(value);
    }
    if (colDef.logicalType === 'timestamp' && value instanceof Date) {
      return value.toISOString();
    }
    return value;
  }

  /**
   * Sanitizes and encodes an input row object for SQLite writes.
   *
   * @param {Record<string, unknown>} row - Input row object.
   * @returns {Record<string, unknown>} Encoded row object.
   */
  encodeRow(row) {
    const clean = sanitizePayload(row);
    /** @type {Record<string, unknown>} */
    const encoded = {};
    for (const [key, value] of Object.entries(clean)) {
      if (value === undefined) {
        continue;
      }
      assertIdentifier(key);
      encoded[key] = this.encodeValue(key, value);
    }
    return encoded;
  }

  /**
   * Decodes a SQLite result row into JavaScript types (`boolean`, `json`).
   *
   * @param {Record<string, unknown> | null | undefined} row - Raw SQLite row.
   * @returns {Record<string, unknown> | null} Decoded plain object or `null`.
   */
  decodeRow(row) {
    if (row === null || row === undefined) {
      return null;
    }
    /** @type {Record<string, unknown>} */
    const decoded = {};
    for (const [key, value] of Object.entries(row)) {
      const colDef = this.columns[key];
      if (!colDef || value === null || value === undefined) {
        decoded[key] = value;
        continue;
      }
      if (colDef.logicalType === 'boolean') {
        decoded[key] = Boolean(value);
      } else if (colDef.logicalType === 'json' && typeof value === 'string') {
        decoded[key] = JSON.parse(value);
      } else {
        decoded[key] = value;
      }
    }
    return decoded;
  }
}

/**
 * Defines a SQLite table schema with columns, indexes, and relations.
 *
 * @param {string} name - Table name.
 * @param {Record<string, ColumnBuilder>} columns - Column definitions created via `col.*`.
 * @param {{
 *   indexes?: Array<string | { name?: string, columns: string[], unique?: boolean }>,
 *   relations?: Record<string, { type: 'hasMany' | 'belongsTo', table: string, foreignKey: string, localKey?: string }>
 * }} [options={}] - Optional indexes and relation definitions.
 * @returns {TableDefinition} Configured TableDefinition instance.
 */
export function defineTable(name, columns, options = {}) {
  return new TableDefinition(name, columns, options);
}
