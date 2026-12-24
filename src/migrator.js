/**
 * @module migrator
 * Transactional SQLite migration engine with SHA-256 checksum tamper detection.
 */

import { createHash } from 'node:crypto';

const MIGRATIONS_TABLE = '_djong_migrations';

/**
 * Computes a deterministic SHA-256 hex digest for a migration definition.
 *
 * @param {{ name: string, up: string | ((db: import('./database.js').Database) => void), down?: string | ((db: import('./database.js').Database) => void) }} migration - Migration object.
 * @returns {string} SHA-256 hex checksum.
 */
export function computeMigrationChecksum(migration) {
  const upSource = typeof migration.up === 'function' ? migration.up.toString() : String(migration.up);
  const downSource =
    typeof migration.down === 'function'
      ? migration.down.toString()
      : migration.down !== undefined
        ? String(migration.down)
        : '';

  return createHash('sha256')
    .update(`${migration.name}\0${upSource}\0${downSource}`)
    .digest('hex');
}

/**
 * Manages forward (`up`), rollback (`down`), and status inspection for schema
 * migrations tracked in `_djong_migrations`.
 */
export class Migrator {
  /**
   * Creates a new Migrator instance.
   *
   * @param {import('./database.js').Database} db - Parent Database instance.
   * @param {Array<{
   *   name: string,
   *   up: string | ((db: import('./database.js').Database) => void),
   *   down?: string | ((db: import('./database.js').Database) => void)
   * }>} migrations - Ordered list of migration definitions.
   */
  constructor(db, migrations = []) {
    if (!Array.isArray(migrations)) {
      throw new TypeError('Migrator expects an array of migration definitions.');
    }

    const seen = new Set();
    for (const m of migrations) {
      if (!m || typeof m.name !== 'string' || m.name.trim().length === 0) {
        throw new Error('Each migration must have a non-empty string "name".');
      }
      if (typeof m.up !== 'string' && typeof m.up !== 'function') {
        throw new Error(`Migration "${m.name}" must define an "up" SQL string or function.`);
      }
      if (seen.has(m.name)) {
        throw new Error(`Duplicate migration name: "${m.name}".`);
      }
      seen.add(m.name);
    }

    /** @type {import('./database.js').Database} */
    this._db = db;
    /** @type {typeof migrations} */
    this._migrations = [...migrations];
  }

  /**
   * Ensures the `_djong_migrations` tracking table exists.
   *
   * @returns {void}
   */
  _ensureTable() {
    this._db.exec(`
      CREATE TABLE IF NOT EXISTS "${MIGRATIONS_TABLE}" (
        "name" TEXT PRIMARY KEY NOT NULL,
        "checksum" TEXT NOT NULL,
        "applied_at" TEXT NOT NULL
      );
    `);
  }

  /**
   * Loads all applied migration records in application order.
   *
   * @returns {Array<{ name: string, checksum: string, applied_at: string }>} Applied migration rows.
   */
  _getAppliedRows() {
    this._ensureTable();
    return /** @type {Array<{ name: string, checksum: string, applied_at: string }>} */ (
      this._db
        ._prepare(`SELECT "name", "checksum", "applied_at" FROM "${MIGRATIONS_TABLE}" ORDER BY rowid ASC`)
        .all()
    );
  }

  /**
   * Verifies that no previously applied migration has been modified since
   * execution by comparing stored SHA-256 checksums.
   *
   * @param {Array<{ name: string, checksum: string, applied_at: string }>} appliedRows - Rows from `_djong_migrations`.
   * @returns {void}
   * @throws {Error} When a checksum mismatch is detected.
   */
  _verifyChecksums(appliedRows) {
    const byName = new Map(this._migrations.map((m) => [m.name, m]));
    for (const row of appliedRows) {
      const def = byName.get(row.name);
      if (!def) {
        continue;
      }
      const expected = computeMigrationChecksum(def);
      if (row.checksum !== expected) {
        throw new Error(
          `Migration checksum mismatch for "${row.name}": applied migration has been modified (expected ${row.checksum}, got ${expected}).`
        );
      }
    }
  }

  /**
   * Executes a single migration step (either SQL string or callback function).
   *
   * @param {string | ((db: import('./database.js').Database) => void)} handler - Migration SQL or callback.
   * @returns {void}
   */
  _runStep(handler) {
    if (typeof handler === 'string') {
      this._db.exec(handler);
    } else {
      handler(this._db);
    }
  }

  /**
   * Returns the current migration status separating applied and pending migrations.
   *
   * @returns {{ applied: Array<{ name: string, checksum: string, applied_at: string }>, pending: string[] }} Migration status summary.
   */
  status() {
    const applied = this._getAppliedRows();
    const appliedSet = new Set(applied.map((r) => r.name));
    const pending = this._migrations
      .filter((m) => !appliedSet.has(m.name))
      .map((m) => m.name);
    return { applied, pending };
  }

  /**
   * Runs all pending migrations inside transactions and records their SHA-256
   * checksums. Verifies checksums of previously applied migrations first.
   *
   * @returns {string[]} Names of newly applied migrations.
   * @throws {Error} When an already-applied migration fails checksum verification or a migration fails.
   */
  up() {
    const appliedRows = this._getAppliedRows();
    this._verifyChecksums(appliedRows);

    const appliedSet = new Set(appliedRows.map((r) => r.name));
    const newlyApplied = [];

    for (const migration of this._migrations) {
      if (appliedSet.has(migration.name)) {
        continue;
      }
      const checksum = computeMigrationChecksum(migration);
      this._db.transaction(() => {
        this._runStep(migration.up);
        this._db
          ._prepare(
            `INSERT INTO "${MIGRATIONS_TABLE}" ("name", "checksum", "applied_at") VALUES (?, ?, ?)`
          )
          .run(migration.name, checksum, new Date().toISOString());
      });
      newlyApplied.push(migration.name);
    }

    return newlyApplied;
  }

  /**
   * Rolls back the last `steps` applied migrations in reverse order inside transactions.
   *
   * @param {number} [steps=1] - Number of migrations to roll back.
   * @returns {string[]} Names of rolled-back migrations.
   * @throws {RangeError|Error} When `steps` is invalid or a migration lacks a `down` handler.
   */
  down(steps = 1) {
    if (!Number.isInteger(steps) || steps < 1) {
      throw new RangeError(`down() steps must be an integer >= 1, received ${steps}.`);
    }

    this._ensureTable();
    const toRollback = /** @type {Array<{ name: string }>} */ (
      this._db
        ._prepare(`SELECT "name" FROM "${MIGRATIONS_TABLE}" ORDER BY rowid DESC LIMIT ?`)
        .all(steps)
    );

    const byName = new Map(this._migrations.map((m) => [m.name, m]));
    const rolledBack = [];

    for (const row of toRollback) {
      const migration = byName.get(row.name);
      if (!migration) {
        throw new Error(`Cannot roll back unknown migration "${row.name}": definition not found.`);
      }
      if (typeof migration.down !== 'string' && typeof migration.down !== 'function') {
        throw new Error(`Migration "${row.name}" does not define a "down" rollback handler.`);
      }

      this._db.transaction(() => {
        this._runStep(/** @type {string | ((db: import('./database.js').Database) => void)} */ (migration.down));
        this._db
          ._prepare(`DELETE FROM "${MIGRATIONS_TABLE}" WHERE "name" = ?`)
          .run(migration.name);
      });
      rolledBack.push(migration.name);
    }

    return rolledBack;
  }
}
