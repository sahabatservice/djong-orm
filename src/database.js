/**
 * @module database
 * Core SQLite database wrapper built directly on Node.js 22+ `node:sqlite`
 * with nested savepoint transactions, schema syncing, and query building.
 */

import { DatabaseSync } from 'node:sqlite';
import { QueryBuilder } from './query-builder.js';
import { Migrator } from './migrator.js';
import { TableDefinition } from './schema.js';
import { assertIdentifier } from './security.js';

const READ_SQL_PATTERN = /^\s*(SELECT|PRAGMA|WITH|EXPLAIN)\b/i;

/**
 * Synchronous SQLite database connection manager for @djong/orm.
 */
export class Database {
  /**
   * Opens a SQLite database connection via `node:sqlite`.
   *
   * @param {{
   *   filename?: string,
   *   wal?: boolean,
   *   foreignKeys?: boolean,
   *   tables?: TableDefinition[]
   * }} [options={}] - Database connection and schema options.
   */
  constructor(options = {}) {
    const {
      filename = ':memory:',
      wal = true,
      foreignKeys = true,
      tables = [],
    } = options;

    /** @type {string} */
    this.filename = filename;
    /** @type {DatabaseSync} */
    this._sqlite = new DatabaseSync(filename);
    /** @type {Map<string, TableDefinition>} */
    this._tables = new Map();
    /** @type {number} */
    this._txDepth = 0;

    if (foreignKeys) {
      this._sqlite.exec('PRAGMA foreign_keys = ON;');
    }
    if (wal && filename !== ':memory:') {
      this._sqlite.exec('PRAGMA journal_mode = WAL;');
    }

    for (const tableDef of tables) {
      this.registerTable(tableDef);
    }
  }

  /**
   * Prepares a SQL statement on the underlying `DatabaseSync` instance.
   *
   * @param {string} sql - Parameterized SQL string.
   * @returns {import('node:sqlite').StatementSync} Prepared SQLite statement.
   */
  _prepare(sql) {
    return this._sqlite.prepare(sql);
  }

  /**
   * Registers a TableDefinition with this database instance.
   *
   * @param {TableDefinition} tableDef - Table schema definition.
   * @returns {this} Current Database instance.
   */
  registerTable(tableDef) {
    if (!(tableDef instanceof TableDefinition)) {
      throw new TypeError('registerTable() expects a TableDefinition created via defineTable().');
    }
    this._tables.set(tableDef.name, tableDef);
    return this;
  }

  /**
   * Retrieves a registered TableDefinition by name.
   *
   * @param {string} name - Table name.
   * @returns {TableDefinition | undefined} Registered TableDefinition or `undefined`.
   */
  getTable(name) {
    return this._tables.get(name);
  }

  /**
   * Creates all registered tables and their indexes idempotently inside a transaction.
   *
   * @returns {void}
   */
  sync() {
    this.transaction(() => {
      for (const tableDef of this._tables.values()) {
        this._sqlite.exec(tableDef.toCreateSql());
      }
    });
  }

  /**
   * Creates a fluent QueryBuilder targeting the given table definition or table name.
   *
   * @param {string | TableDefinition} tableOrName - Target table definition or name.
   * @returns {QueryBuilder} New QueryBuilder instance.
   */
  from(tableOrName) {
    return new QueryBuilder(this, tableOrName);
  }

  /**
   * Creates a fluent QueryBuilder for a registered TableDefinition by name.
   *
   * @param {string} name - Registered table name.
   * @returns {QueryBuilder} New QueryBuilder instance.
   * @throws {Error} When the table is not registered.
   */
  table(name) {
    const safeName = assertIdentifier(name);
    const tableDef = this._tables.get(safeName);
    if (!tableDef) {
      throw new Error(`Table "${safeName}" is not registered on this database.`);
    }
    return new QueryBuilder(this, tableDef);
  }

  /**
   * Executes a synchronous callback inside a database transaction.
   * Nested calls automatically use SQLite `SAVEPOINT` / `RELEASE SAVEPOINT` /
   * `ROLLBACK TO SAVEPOINT` so inner rollbacks preserve outer transactions.
   *
   * @template T
   * @param {(db: Database) => T} fn - Synchronous work to execute atomically.
   * @returns {T} Return value of `fn`.
   */
  transaction(fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('transaction() expects a callback function.');
    }

    if (this._txDepth === 0) {
      this._sqlite.exec('BEGIN');
      this._txDepth += 1;
      try {
        const result = fn(this);
        this._sqlite.exec('COMMIT');
        return result;
      } catch (err) {
        this._sqlite.exec('ROLLBACK');
        throw err;
      } finally {
        this._txDepth -= 1;
      }
    }

    const spName = `djong_sp_${this._txDepth}`;
    this._sqlite.exec(`SAVEPOINT "${spName}"`);
    this._txDepth += 1;
    try {
      const result = fn(this);
      this._sqlite.exec(`RELEASE SAVEPOINT "${spName}"`);
      return result;
    } catch (err) {
      this._sqlite.exec(`ROLLBACK TO SAVEPOINT "${spName}"`);
      this._sqlite.exec(`RELEASE SAVEPOINT "${spName}"`);
      throw err;
    } finally {
      this._txDepth -= 1;
    }
  }

  /**
   * Explicit parameterized SQL escape hatch.
   * Returns an array of rows for read statements (`SELECT`, `PRAGMA`, `WITH`,
   * `EXPLAIN`, or `RETURNING`), and `{ changes, lastInsertRowid }` for write
   * statements.
   *
   * @param {string} sql - Parameterized SQL statement.
   * @param {unknown[]} [params=[]] - Positional bind parameters.
   * @returns {Array<Record<string, unknown>> | { changes: number, lastInsertRowid: number }} Query result.
   */
  raw(sql, params = []) {
    if (typeof sql !== 'string') {
      throw new TypeError('raw() SQL must be a string.');
    }
    if (!Array.isArray(params)) {
      throw new TypeError('raw() params must be an array.');
    }
    const stmt = this._sqlite.prepare(sql);
    if (READ_SQL_PATTERN.test(sql) || /\bRETURNING\b/i.test(sql)) {
      return /** @type {Array<Record<string, unknown>>} */ (stmt.all(...params));
    }
    const res = stmt.run(...params);
    return {
      changes: Number(res.changes),
      lastInsertRowid: Number(res.lastInsertRowid),
    };
  }

  /**
   * Executes one or more raw SQL statements directly (primarily for DDL scripts).
   *
   * @param {string} sql - SQL script to execute.
   * @returns {void}
   */
  exec(sql) {
    if (typeof sql !== 'string') {
      throw new TypeError('exec() SQL must be a string.');
    }
    this._sqlite.exec(sql);
  }

  /**
   * Creates a Migrator bound to this database for the given migration list.
   *
   * @param {Array<{
   *   name: string,
   *   up: string | ((db: Database) => void),
   *   down?: string | ((db: Database) => void)
   * }>} migrations - Ordered migration definitions.
   * @returns {Migrator} Configured Migrator instance.
   */
  migrator(migrations) {
    return new Migrator(this, migrations);
  }

  /**
   * Closes the underlying SQLite database connection.
   *
   * @returns {void}
   */
  close() {
    this._sqlite.close();
  }
}

/**
 * Opens and configures a SQLite Database instance using Node.js 22+ `node:sqlite`.
 *
 * @param {{
 *   filename?: string,
 *   wal?: boolean,
 *   foreignKeys?: boolean,
 *   tables?: TableDefinition[]
 * }} [options={}] - Database connection options.
 * @returns {Database} Connected Database instance.
 */
export function createDatabase(options = {}) {
  return new Database(options);
}
