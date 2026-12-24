/**
 * @module query-builder
 * Fluent, strictly parameterized SQL query builder with batched eager loading
 * and full-table write guards.
 */

import {
  assertDirection,
  assertIdentifier,
  assertOperator,
  quoteIdent,
  quoteSelectExpr,
  sanitizePayload,
} from './security.js';
import { TableDefinition } from './schema.js';

/**
 * Fluent SQL query builder bound to a Database instance and a target table.
 */
export class QueryBuilder {
  /**
   * Creates a new QueryBuilder instance.
   *
   * @param {import('./database.js').Database} db - Parent Database instance.
   * @param {string | TableDefinition} tableOrName - Target table definition or name.
   */
  constructor(db, tableOrName) {
    /** @type {import('./database.js').Database} */
    this._db = db;

    if (tableOrName instanceof TableDefinition) {
      /** @type {TableDefinition | null} */
      this._tableDef = tableOrName;
      /** @type {string} */
      this._tableName = tableOrName.name;
    } else {
      const safeName = assertIdentifier(tableOrName);
      this._tableName = safeName;
      this._tableDef = db.getTable(safeName) ?? null;
    }

    /** @type {string[]} */
    this._selectCols = ['*'];
    /** @type {Array<{ connector: 'AND' | 'OR', sql: string, params: unknown[] }>} */
    this._wheres = [];
    /** @type {Array<{ type: 'INNER' | 'LEFT', table: string, leftCol: string, op: string, rightCol: string }>} */
    this._joins = [];
    /** @type {string[]} */
    this._groupByCols = [];
    /** @type {Array<{ col: string, dir: 'ASC' | 'DESC' }>} */
    this._orderByCols = [];
    /** @type {number | null} */
    this._limitVal = null;
    /** @type {number | null} */
    this._offsetVal = null;
    /** @type {string[]} */
    this._withRelations = [];
    /** @type {boolean} */
    this._allowFullTableWrite = false;
  }

  /**
   * Encodes a filter value using the table schema if available.
   *
   * @param {string} col - Column name.
   * @param {unknown} val - Value to encode.
   * @returns {unknown} Encoded SQLite parameter.
   */
  _encodeParam(col, val) {
    return this._tableDef ? this._tableDef.encodeValue(col, val) : val;
  }

  /**
   * Decodes a result row using the table schema if available.
   *
   * @param {Record<string, unknown> | null | undefined} row - Raw SQLite row.
   * @returns {Record<string, unknown> | null} Decoded row.
   */
  _decodeRow(row) {
    if (row === null || row === undefined) {
      return null;
    }
    return this._tableDef ? this._tableDef.decodeRow(row) : { ...row };
  }

  /**
   * Adds a WHERE condition with the given logical connector (`AND` or `OR`).
   *
   * @param {'AND' | 'OR'} connector - Logical connector.
   * @param {string | Record<string, unknown>} colOrObj - Column name or key-value map.
   * @param {unknown} [opOrVal] - Operator or equality value.
   * @param {unknown} [maybeVal] - Comparison value when operator is provided.
   * @param {number} argCount - Number of arguments passed by caller.
   * @returns {this} Current QueryBuilder for chaining.
   */
  _addWhere(connector, colOrObj, opOrVal, maybeVal, argCount) {
    if (colOrObj !== null && typeof colOrObj === 'object' && !Array.isArray(colOrObj)) {
      const clean = sanitizePayload(/** @type {Record<string, unknown>} */ (colOrObj));
      const entries = Object.entries(clean);
      if (entries.length === 0) {
        return this;
      }
      const subClauses = [];
      const params = [];
      for (const [k, v] of entries) {
        const quoted = quoteIdent(k);
        if (v === null) {
          subClauses.push(`${quoted} IS NULL`);
        } else {
          subClauses.push(`${quoted} = ?`);
          params.push(this._encodeParam(k, v));
        }
      }
      const sql = subClauses.length > 1 ? `(${subClauses.join(' AND ')})` : subClauses[0];
      this._wheres.push({ connector, sql, params });
      return this;
    }

    const colName = /** @type {string} */ (colOrObj);
    const quotedCol = quoteIdent(colName);

    if (argCount === 2) {
      if (opOrVal === null) {
        this._wheres.push({ connector, sql: `${quotedCol} IS NULL`, params: [] });
      } else {
        this._wheres.push({
          connector,
          sql: `${quotedCol} = ?`,
          params: [this._encodeParam(colName, opOrVal)],
        });
      }
      return this;
    }

    if (argCount >= 3) {
      const safeOp = assertOperator(/** @type {string} */ (opOrVal));
      this._wheres.push({
        connector,
        sql: `${quotedCol} ${safeOp} ?`,
        params: [this._encodeParam(colName, maybeVal)],
      });
      return this;
    }

    throw new TypeError('where() requires either an object or (column, value) / (column, op, value).');
  }

  /**
   * Builds the WHERE clause SQL fragment and parameter array.
   *
   * @returns {{ sql: string, params: unknown[] }} Compiled WHERE clause.
   */
  _compileWhere() {
    if (this._wheres.length === 0) {
      return { sql: '', params: [] };
    }
    const parts = [];
    const params = [];
    for (let i = 0; i < this._wheres.length; i += 1) {
      const clause = this._wheres[i];
      if (i === 0) {
        parts.push(clause.sql);
      } else {
        parts.push(`${clause.connector} ${clause.sql}`);
      }
      params.push(...clause.params);
    }
    return { sql: ` WHERE ${parts.join(' ')}`, params };
  }

  /**
   * Builds the JOIN clauses SQL fragment.
   *
   * @returns {string} Compiled JOIN clauses.
   */
  _compileJoins() {
    if (this._joins.length === 0) {
      return '';
    }
    return this._joins
      .map((j) => ` ${j.type} JOIN ${j.table} ON ${j.leftCol} ${j.op} ${j.rightCol}`)
      .join('');
  }

  /**
   * Specifies the columns to select.
   *
   * @param {...(string | string[])} cols - Column names or expressions (`*`, `table.*`, `col AS alias`).
   * @returns {this} Current QueryBuilder for chaining.
   */
  select(...cols) {
    const flat = cols.flat();
    if (flat.length === 0) {
      this._selectCols = ['*'];
      return this;
    }
    this._selectCols = flat.map((c) => quoteSelectExpr(c));
    return this;
  }

  /**
   * Adds an `AND` filter condition.
   * Supports `.where(col, op, val)`, `.where(col, val)`, or `.where({ col: val })`.
   *
   * @param {string | Record<string, unknown>} colOrObj - Column name or key-value filter map.
   * @param {unknown} [opOrVal] - SQL operator or value.
   * @param {unknown} [maybeVal] - Comparison value when operator is specified.
   * @returns {this} Current QueryBuilder for chaining.
   */
  where(colOrObj, opOrVal, maybeVal) {
    return this._addWhere('AND', colOrObj, opOrVal, maybeVal, arguments.length);
  }

  /**
   * Adds an `OR` filter condition.
   * Supports `.orWhere(col, op, val)`, `.orWhere(col, val)`, or `.orWhere({ col: val })`.
   *
   * @param {string | Record<string, unknown>} colOrObj - Column name or key-value filter map.
   * @param {unknown} [opOrVal] - SQL operator or value.
   * @param {unknown} [maybeVal] - Comparison value when operator is specified.
   * @returns {this} Current QueryBuilder for chaining.
   */
  orWhere(colOrObj, opOrVal, maybeVal) {
    return this._addWhere('OR', colOrObj, opOrVal, maybeVal, arguments.length);
  }

  /**
   * Adds an `AND column IN (...)` filter condition.
   * Safely emits `1 = 0` when `vals` is empty.
   *
   * @param {string} col - Column name.
   * @param {unknown[]} vals - List of values to match.
   * @returns {this} Current QueryBuilder for chaining.
   */
  whereIn(col, vals) {
    const quotedCol = quoteIdent(col);
    if (!Array.isArray(vals)) {
      throw new TypeError('whereIn() expects an array of values.');
    }
    if (vals.length === 0) {
      this._wheres.push({ connector: 'AND', sql: '1 = 0', params: [] });
      return this;
    }
    const placeholders = vals.map(() => '?').join(', ');
    const encoded = vals.map((v) => this._encodeParam(col, v));
    this._wheres.push({
      connector: 'AND',
      sql: `${quotedCol} IN (${placeholders})`,
      params: encoded,
    });
    return this;
  }

  /**
   * Adds an `AND column IS NULL` filter condition.
   *
   * @param {string} col - Column name.
   * @returns {this} Current QueryBuilder for chaining.
   */
  whereNull(col) {
    this._wheres.push({
      connector: 'AND',
      sql: `${quoteIdent(col)} IS NULL`,
      params: [],
    });
    return this;
  }

  /**
   * Adds an `AND column IS NOT NULL` filter condition.
   *
   * @param {string} col - Column name.
   * @returns {this} Current QueryBuilder for chaining.
   */
  whereNotNull(col) {
    this._wheres.push({
      connector: 'AND',
      sql: `${quoteIdent(col)} IS NOT NULL`,
      params: [],
    });
    return this;
  }

  /**
   * Adds an `AND column LIKE ?` filter condition.
   *
   * @param {string} col - Column name.
   * @param {string} pattern - SQL LIKE pattern (e.g., `'%alice%'`).
   * @returns {this} Current QueryBuilder for chaining.
   */
  whereLike(col, pattern) {
    this._wheres.push({
      connector: 'AND',
      sql: `${quoteIdent(col)} LIKE ?`,
      params: [String(pattern)],
    });
    return this;
  }

  /**
   * Adds an `INNER JOIN` clause.
   *
   * @param {string} table - Table name to join.
   * @param {string} leftCol - Left column identifier (`table.col`).
   * @param {string} op - Comparison operator.
   * @param {string} rightCol - Right column identifier (`table.col`).
   * @returns {this} Current QueryBuilder for chaining.
   */
  join(table, leftCol, op, rightCol) {
    this._joins.push({
      type: 'INNER',
      table: quoteIdent(table),
      leftCol: quoteIdent(leftCol),
      op: assertOperator(op),
      rightCol: quoteIdent(rightCol),
    });
    return this;
  }

  /**
   * Adds a `LEFT JOIN` clause.
   *
   * @param {string} table - Table name to join.
   * @param {string} leftCol - Left column identifier (`table.col`).
   * @param {string} op - Comparison operator.
   * @param {string} rightCol - Right column identifier (`table.col`).
   * @returns {this} Current QueryBuilder for chaining.
   */
  leftJoin(table, leftCol, op, rightCol) {
    this._joins.push({
      type: 'LEFT',
      table: quoteIdent(table),
      leftCol: quoteIdent(leftCol),
      op: assertOperator(op),
      rightCol: quoteIdent(rightCol),
    });
    return this;
  }

  /**
   * Adds an `ORDER BY` clause.
   *
   * @param {string} col - Column name.
   * @param {'ASC' | 'DESC'} [dir='ASC'] - Sort direction.
   * @returns {this} Current QueryBuilder for chaining.
   */
  orderBy(col, dir = 'ASC') {
    this._orderByCols.push({
      col: quoteIdent(col),
      dir: assertDirection(dir),
    });
    return this;
  }

  /**
   * Adds a `GROUP BY` clause.
   *
   * @param {...(string | string[])} cols - Column names to group by.
   * @returns {this} Current QueryBuilder for chaining.
   */
  groupBy(...cols) {
    for (const c of cols.flat()) {
      this._groupByCols.push(quoteIdent(c));
    }
    return this;
  }

  /**
   * Sets the maximum number of rows to return.
   *
   * @param {number} n - Non-negative integer limit.
   * @returns {this} Current QueryBuilder for chaining.
   */
  limit(n) {
    if (!Number.isInteger(n) || n < 0) {
      throw new RangeError(`limit() must be a non-negative integer, received ${n}.`);
    }
    this._limitVal = n;
    return this;
  }

  /**
   * Sets the number of rows to skip.
   *
   * @param {number} n - Non-negative integer offset.
   * @returns {this} Current QueryBuilder for chaining.
   */
  offset(n) {
    if (!Number.isInteger(n) || n < 0) {
      throw new RangeError(`offset() must be a non-negative integer, received ${n}.`);
    }
    this._offsetVal = n;
    return this;
  }

  /**
   * Schedules relation names for N+1-free batched `WHERE IN` eager loading.
   *
   * @param {...(string | string[])} relationNames - Relation names defined on the table.
   * @returns {this} Current QueryBuilder for chaining.
   */
  with(...relationNames) {
    for (const rel of relationNames.flat()) {
      this._withRelations.push(assertIdentifier(rel));
    }
    return this;
  }

  /**
   * Explicitly permits an `.update()` or `.delete()` call without a `.where()` clause.
   *
   * @returns {this} Current QueryBuilder for chaining.
   */
  allowFullTableWrite() {
    this._allowFullTableWrite = true;
    return this;
  }

  /**
   * Compiles the current SELECT query into SQL and ordered bind parameters
   * for inspection or debugging.
   *
   * @returns {{ sql: string, params: unknown[] }} Compiled SQL string and parameters.
   */
  toSql() {
    const where = this._compileWhere();
    let sql = `SELECT ${this._selectCols.join(', ')} FROM "${this._tableName}"`;
    sql += this._compileJoins();
    sql += where.sql;

    if (this._groupByCols.length > 0) {
      sql += ` GROUP BY ${this._groupByCols.join(', ')}`;
    }
    if (this._orderByCols.length > 0) {
      const orderParts = this._orderByCols.map((o) => `${o.col} ${o.dir}`);
      sql += ` ORDER BY ${orderParts.join(', ')}`;
    }
    const params = [...where.params];
    if (this._limitVal !== null) {
      sql += ' LIMIT ?';
      params.push(this._limitVal);
    }
    if (this._offsetVal !== null) {
      if (this._limitVal === null) {
        sql += ' LIMIT -1';
      }
      sql += ' OFFSET ?';
      params.push(this._offsetVal);
    }

    return { sql, params };
  }

  /**
   * Performs batched `WHERE IN` eager loading for all requested relations.
   *
   * @param {Array<Record<string, unknown>>} rows - Parent rows.
   * @returns {Array<Record<string, unknown>>} Parent rows with attached relation properties.
   */
  _loadRelations(rows) {
    if (rows.length === 0 || this._withRelations.length === 0) {
      return rows;
    }
    if (!this._tableDef) {
      throw new Error(
        `Cannot eager-load relations on unregistered table "${this._tableName}".`
      );
    }

    for (const relName of this._withRelations) {
      const rel = this._tableDef.relations[relName];
      if (!rel) {
        throw new Error(
          `Unknown relation "${relName}" on table "${this._tableName}".`
        );
      }

      if (rel.type === 'hasMany') {
        const localKey = rel.localKey ?? this._tableDef.primaryKey;
        const parentIds = [
          ...new Set(rows.map((r) => r[localKey]).filter((v) => v !== null && v !== undefined)),
        ];

        if (parentIds.length === 0) {
          for (const row of rows) {
            row[relName] = [];
          }
          continue;
        }

        const children = this._db.from(rel.table).whereIn(rel.foreignKey, parentIds).all();
        /** @type {Map<unknown, Array<Record<string, unknown>>>} */
        const grouped = new Map();
        for (const child of children) {
          const fkVal = child[rel.foreignKey];
          let list = grouped.get(fkVal);
          if (!list) {
            list = [];
            grouped.set(fkVal, list);
          }
          list.push(child);
        }

        for (const row of rows) {
          row[relName] = grouped.get(row[localKey]) ?? [];
        }
      } else if (rel.type === 'belongsTo') {
        const targetDef = this._db.getTable(rel.table);
        const ownerKey = rel.localKey ?? (targetDef ? targetDef.primaryKey : 'id');
        const fkVals = [
          ...new Set(rows.map((r) => r[rel.foreignKey]).filter((v) => v !== null && v !== undefined)),
        ];

        if (fkVals.length === 0) {
          for (const row of rows) {
            row[relName] = null;
          }
          continue;
        }

        const targets = this._db.from(rel.table).whereIn(ownerKey, fkVals).all();
        /** @type {Map<unknown, Record<string, unknown>>} */
        const byKey = new Map();
        for (const target of targets) {
          byKey.set(target[ownerKey], target);
        }

        for (const row of rows) {
          row[relName] = byKey.get(row[rel.foreignKey]) ?? null;
        }
      }
    }

    return rows;
  }

  /**
   * Executes the SELECT query and returns all matching decoded rows.
   *
   * @returns {Array<Record<string, unknown>>} Matching rows.
   */
  all() {
    const { sql, params } = this.toSql();
    const stmt = this._db._prepare(sql);
    const rawRows = stmt.all(...params);
    const decoded = rawRows.map((row) => /** @type {Record<string, unknown>} */ (this._decodeRow(row)));
    return this._loadRelations(decoded);
  }

  /**
   * Executes the SELECT query with `LIMIT 1` and returns the first matching row
   * or `null` if none matched.
   *
   * @returns {Record<string, unknown> | null} First matching row or `null`.
   */
  first() {
    const prevLimit = this._limitVal;
    this._limitVal = 1;
    try {
      const rows = this.all();
      return rows.length > 0 ? rows[0] : null;
    } finally {
      this._limitVal = prevLimit;
    }
  }

  /**
   * Counts the number of rows matching the current JOIN and WHERE clauses.
   *
   * @returns {number} Matching row count.
   */
  count() {
    const where = this._compileWhere();
    let sql = `SELECT COUNT(*) AS count FROM "${this._tableName}"`;
    sql += this._compileJoins();
    sql += where.sql;
    const stmt = this._db._prepare(sql);
    const row = stmt.get(...where.params);
    return row ? Number(row.count) : 0;
  }

  /**
   * Checks whether at least one row matches the current JOIN and WHERE clauses.
   *
   * @returns {boolean} `true` if a matching row exists, otherwise `false`.
   */
  exists() {
    const where = this._compileWhere();
    let sql = `SELECT 1 AS found FROM "${this._tableName}"`;
    sql += this._compileJoins();
    sql += where.sql;
    sql += ' LIMIT 1';
    const stmt = this._db._prepare(sql);
    return stmt.get(...where.params) !== undefined;
  }

  /**
   * Executes a paginated SELECT query and returns both rows and pagination metadata.
   *
   * @param {{ page?: number, perPage?: number }} [options={}] - Pagination parameters.
   * @returns {{
   *   data: Array<Record<string, unknown>>,
   *   meta: { page: number, perPage: number, total: number, totalPages: number, hasNext: boolean, hasPrev: boolean }
   * }} Paginated result set and metadata.
   */
  paginate({ page = 1, perPage = 20 } = {}) {
    if (!Number.isInteger(page) || page < 1) {
      throw new RangeError(`paginate() page must be an integer >= 1, received ${page}.`);
    }
    if (!Number.isInteger(perPage) || perPage < 1) {
      throw new RangeError(`paginate() perPage must be an integer >= 1, received ${perPage}.`);
    }

    const total = this.count();
    const totalPages = Math.ceil(total / perPage);

    const prevLimit = this._limitVal;
    const prevOffset = this._offsetVal;
    this._limitVal = perPage;
    this._offsetVal = (page - 1) * perPage;
    try {
      const data = this.all();
      return {
        data,
        meta: {
          page,
          perPage,
          total,
          totalPages,
          hasNext: page < totalPages,
          hasPrev: page > 1,
        },
      };
    } finally {
      this._limitVal = prevLimit;
      this._offsetVal = prevOffset;
    }
  }

  /**
   * Encodes a single row payload and inserts it with `RETURNING *`.
   *
   * @param {Record<string, unknown>} row - Single row to insert.
   * @returns {Record<string, unknown>} Inserted row decoded with generated ID and defaults.
   */
  _insertOne(row) {
    const encoded = this._tableDef ? this._tableDef.encodeRow(row) : sanitizePayload(row);
    const keys = Object.keys(encoded);

    if (keys.length === 0) {
      const sql = `INSERT INTO "${this._tableName}" DEFAULT VALUES RETURNING *`;
      const inserted = this._db._prepare(sql).get();
      return /** @type {Record<string, unknown>} */ (this._decodeRow(inserted));
    }

    const quotedCols = keys.map((k) => quoteIdent(k)).join(', ');
    const placeholders = keys.map(() => '?').join(', ');
    const params = keys.map((k) => encoded[k]);

    const sql = `INSERT INTO "${this._tableName}" (${quotedCols}) VALUES (${placeholders}) RETURNING *`;
    const inserted = this._db._prepare(sql).get(...params);
    return /** @type {Record<string, unknown>} */ (this._decodeRow(inserted));
  }

  /**
   * Inserts a single row or an array of rows. Batch inserts execute atomically
   * inside a transaction.
   *
   * @param {Record<string, unknown> | Array<Record<string, unknown>>} rowOrRows - Row or rows to insert.
   * @returns {Record<string, unknown> | Array<Record<string, unknown>>} Inserted row or array of inserted rows.
   */
  insert(rowOrRows) {
    if (Array.isArray(rowOrRows)) {
      if (rowOrRows.length === 0) {
        return [];
      }
      return this._db.transaction(() => rowOrRows.map((row) => this._insertOne(row)));
    }
    return this._insertOne(rowOrRows);
  }

  /**
   * Inserts a row or updates it on a unique/primary key conflict (`ON CONFLICT DO UPDATE`).
   *
   * @param {Record<string, unknown>} row - Row payload to insert or update.
   * @param {{ conflictTarget: string | string[], updateColumns?: string[] }} options - Conflict resolution options.
   * @returns {Record<string, unknown>} Resulting inserted or updated row.
   */
  upsert(row, { conflictTarget, updateColumns } = /** @type {any} */ ({})) {
    const encoded = this._tableDef ? this._tableDef.encodeRow(row) : sanitizePayload(row);
    const keys = Object.keys(encoded);
    if (keys.length === 0) {
      throw new Error('upsert() requires a non-empty row object.');
    }

    const targets = Array.isArray(conflictTarget)
      ? conflictTarget
      : typeof conflictTarget === 'string'
        ? [conflictTarget]
        : [];
    if (targets.length === 0) {
      throw new Error('upsert() requires a non-empty conflictTarget.');
    }

    const quotedTargets = targets.map((t) => quoteIdent(t));
    const targetSet = new Set(targets);
    const colsToUpdate = updateColumns
      ? updateColumns.map((c) => assertIdentifier(c))
      : keys.filter((k) => !targetSet.has(k));

    const quotedCols = keys.map((k) => quoteIdent(k)).join(', ');
    const placeholders = keys.map(() => '?').join(', ');
    const params = keys.map((k) => encoded[k]);

    let conflictClause;
    if (colsToUpdate.length === 0) {
      conflictClause = `ON CONFLICT (${quotedTargets.join(', ')}) DO NOTHING`;
    } else {
      const updates = colsToUpdate.map((c) => `"${c}" = excluded."${c}"`).join(', ');
      conflictClause = `ON CONFLICT (${quotedTargets.join(', ')}) DO UPDATE SET ${updates}`;
    }

    const sql = `INSERT INTO "${this._tableName}" (${quotedCols}) VALUES (${placeholders}) ${conflictClause} RETURNING *`;
    const result = this._db._prepare(sql).get(...params);
    return /** @type {Record<string, unknown>} */ (this._decodeRow(result));
  }

  /**
   * Updates matching rows with the provided partial payload.
   * Throws unless `.where(...)` was specified or `.allowFullTableWrite()` was called.
   *
   * @param {Record<string, unknown>} patch - Columns and values to update.
   * @returns {{ changes: number }} Number of modified rows.
   * @throws {Error} When attempting a full-table update without explicit opt-in.
   */
  update(patch) {
    if (this._wheres.length === 0 && !this._allowFullTableWrite) {
      throw new Error(
        `Refusing full-table UPDATE on "${this._tableName}" without a .where() clause. Call .allowFullTableWrite() to explicitly permit updating all rows.`
      );
    }

    const encoded = this._tableDef ? this._tableDef.encodeRow(patch) : sanitizePayload(patch);
    const keys = Object.keys(encoded);
    if (keys.length === 0) {
      throw new Error('update() requires at least one column in patch.');
    }

    const setClause = keys.map((k) => `${quoteIdent(k)} = ?`).join(', ');
    const setParams = keys.map((k) => encoded[k]);
    const where = this._compileWhere();

    const sql = `UPDATE "${this._tableName}" SET ${setClause}${where.sql}`;
    const result = this._db._prepare(sql).run(...setParams, ...where.params);
    return { changes: Number(result.changes) };
  }

  /**
   * Deletes matching rows from the table.
   * Throws unless `.where(...)` was specified or `.allowFullTableWrite()` was called.
   *
   * @returns {{ changes: number }} Number of deleted rows.
   * @throws {Error} When attempting a full-table delete without explicit opt-in.
   */
  delete() {
    if (this._wheres.length === 0 && !this._allowFullTableWrite) {
      throw new Error(
        `Refusing full-table DELETE on "${this._tableName}" without a .where() clause. Call .allowFullTableWrite() to explicitly permit deleting all rows.`
      );
    }

    const where = this._compileWhere();
    const sql = `DELETE FROM "${this._tableName}"${where.sql}`;
    const result = this._db._prepare(sql).run(...where.params);
    return { changes: Number(result.changes) };
  }
}
