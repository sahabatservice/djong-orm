/**
 * Comprehensive test suite for @djong/orm using Node.js built-in test runner.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  col,
  defineTable,
  createDatabase,
  assertIdentifier,
  quoteIdent,
  assertOperator,
  sanitizePayload,
} from '../src/index.js';

/**
 * Helper that builds a standard Users + Posts schema and synced in-memory database.
 *
 * @returns {{ db: import('../src/index.js').Database, users: import('../src/index.js').TableDefinition, posts: import('../src/index.js').TableDefinition }}
 */
function setupBlogDb() {
  const users = defineTable(
    'users',
    {
      id: col.id(),
      email: col.text().notNull().unique(),
      name: col.text().notNull(),
      age: col.integer().default(18),
      score: col.real().default(0),
      active: col.boolean().notNull().default(true),
      profile: col.json(),
      deleted_at: col.timestamp(),
      created_at: col.timestamp().default('CURRENT_TIMESTAMP'),
    },
    {
      indexes: ['name', { name: 'idx_users_active_age', columns: ['active', 'age'] }],
      relations: {
        posts: { type: 'hasMany', table: 'posts', foreignKey: 'user_id', localKey: 'id' },
      },
    }
  );

  const posts = defineTable(
    'posts',
    {
      id: col.id(),
      user_id: col.integer().notNull().references('users.id', { onDelete: 'CASCADE' }),
      title: col.text().notNull(),
      published: col.boolean().notNull().default(false),
      tags: col.json().default([]),
    },
    {
      indexes: [{ columns: ['user_id'] }],
      relations: {
        author: { type: 'belongsTo', table: 'users', foreignKey: 'user_id', localKey: 'id' },
      },
    }
  );

  const db = createDatabase({ tables: [users, posts] });
  db.sync();
  return { db, users, posts };
}

describe('@djong/orm Schema & Codecs', () => {
  it('generates valid DDL for tables, defaults, foreign keys, and indexes', () => {
    const { users, posts } = setupBlogDb();
    const usersSql = users.toCreateSql();
    assert.match(usersSql, /CREATE TABLE IF NOT EXISTS "users"/);
    assert.match(usersSql, /"id" INTEGER PRIMARY KEY AUTOINCREMENT/);
    assert.match(usersSql, /"email" TEXT NOT NULL UNIQUE/);
    assert.match(usersSql, /"active" INTEGER NOT NULL DEFAULT 1/);
    assert.match(usersSql, /"created_at" TEXT DEFAULT CURRENT_TIMESTAMP/);
    assert.match(usersSql, /CREATE INDEX IF NOT EXISTS "idx_users_name" ON "users" \("name"\)/);
    assert.match(usersSql, /CREATE INDEX IF NOT EXISTS "idx_users_active_age" ON "users" \("active", "age"\)/);

    const postsSql = posts.toCreateSql();
    assert.match(postsSql, /REFERENCES "users"\("id"\) ON DELETE CASCADE/);
  });

  it('automatically encodes and decodes boolean and json columns', () => {
    const { db } = setupBlogDb();
    try {
      const inserted = db.table('users').insert({
        email: 'alice@example.com',
        name: 'Alice',
        active: false,
        profile: { role: 'admin', flags: ['beta', 'v2'] },
      });

      assert.equal(inserted.id, 1);
      assert.strictEqual(inserted.active, false);
      assert.deepEqual(inserted.profile, { role: 'admin', flags: ['beta', 'v2'] });

      const rawRows = /** @type {Array<Record<string, unknown>>} */ (
        db.raw('SELECT active, profile FROM users WHERE id = ?', [1])
      );
      assert.strictEqual(rawRows[0].active, 0);
      assert.strictEqual(typeof rawRows[0].profile, 'string');

      const fetched = db.table('users').where('active', false).first();
      assert.ok(fetched);
      assert.strictEqual(fetched.active, false);
      assert.deepEqual(fetched.profile, { role: 'admin', flags: ['beta', 'v2'] });
    } finally {
      db.close();
    }
  });

  it('enforces foreign key constraints and ON DELETE CASCADE', () => {
    const { db } = setupBlogDb();
    try {
      assert.throws(() => {
        db.table('posts').insert({ user_id: 999, title: 'Orphan post' });
      }, /FOREIGN KEY constraint failed/);

      const user = db.table('users').insert({ email: 'fk@example.com', name: 'FK User' });
      db.table('posts').insert({ user_id: user.id, title: 'Child post' });
      assert.equal(db.table('posts').count(), 1);

      db.table('users').where('id', user.id).delete();
      assert.equal(db.table('posts').count(), 0);
    } finally {
      db.close();
    }
  });
});

describe('@djong/orm CRUD & QueryBuilder', () => {
  it('supports single insert, atomic batch insert, update, and delete', () => {
    const { db } = setupBlogDb();
    try {
      const single = db.table('users').insert({ email: 'a@test.com', name: 'A', age: 25 });
      assert.equal(single.id, 1);

      const batch = db.table('users').insert([
        { email: 'b@test.com', name: 'B', age: 30 },
        { email: 'c@test.com', name: 'C', age: 35 },
      ]);
      assert.equal(batch.length, 2);
      assert.equal(batch[0].id, 2);
      assert.equal(batch[1].id, 3);

      const upd = db.table('users').where('id', 2).update({ name: 'B Updated', active: false });
      assert.equal(upd.changes, 1);
      const updatedRow = db.table('users').where('id', 2).first();
      assert.equal(updatedRow?.name, 'B Updated');
      assert.strictEqual(updatedRow?.active, false);

      const del = db.table('users').where('id', 3).delete();
      assert.equal(del.changes, 1);
      assert.equal(db.table('users').count(), 2);
    } finally {
      db.close();
    }
  });

  it('supports upsert with conflictTarget and updateColumns', () => {
    const { db } = setupBlogDb();
    try {
      const first = db.table('users').upsert(
        { email: 'upsert@test.com', name: 'Original', age: 20 },
        { conflictTarget: 'email', updateColumns: ['name', 'age'] }
      );
      assert.equal(first.name, 'Original');
      assert.equal(first.age, 20);

      const second = db.table('users').upsert(
        { email: 'upsert@test.com', name: 'Updated', age: 29 },
        { conflictTarget: 'email', updateColumns: ['name', 'age'] }
      );
      assert.equal(second.id, first.id);
      assert.equal(second.name, 'Updated');
      assert.equal(second.age, 29);
      assert.equal(db.table('users').count(), 1);
    } finally {
      db.close();
    }
  });

  it('supports where, orWhere, whereIn, whereNull, whereNotNull, and whereLike', () => {
    const { db } = setupBlogDb();
    try {
      db.table('users').insert([
        { email: 'alice@corp.io', name: 'Alice', age: 22, deleted_at: null },
        { email: 'bob@corp.io', name: 'Bob', age: 34, deleted_at: '2026-01-01T00:00:00Z' },
        { email: 'charlie@corp.io', name: 'Charlie', age: 41, deleted_at: null },
        { email: 'diana@other.org', name: 'Diana', age: 28, deleted_at: null },
      ]);

      const orRes = db.table('users').where('name', 'Alice').orWhere('age', '>=', 40).orderBy('id', 'ASC').all();
      assert.deepEqual(orRes.map((r) => r.name), ['Alice', 'Charlie']);

      const objRes = db.table('users').where({ name: 'Diana', age: 28 }).all();
      assert.equal(objRes.length, 1);

      const inRes = db.table('users').whereIn('name', ['Alice', 'Diana']).orderBy('name', 'ASC').all();
      assert.deepEqual(inRes.map((r) => r.name), ['Alice', 'Diana']);

      const emptyIn = db.table('users').whereIn('name', []).all();
      assert.deepEqual(emptyIn, []);

      const notDeleted = db.table('users').whereNull('deleted_at').count();
      assert.equal(notDeleted, 3);

      const deleted = db.table('users').whereNotNull('deleted_at').all();
      assert.deepEqual(deleted.map((r) => r.name), ['Bob']);

      const corpUsers = db.table('users').whereLike('email', '%@corp.io').count();
      assert.equal(corpUsers, 3);
    } finally {
      db.close();
    }
  });

  it('supports join, leftJoin, select aliases, groupBy, orderBy, limit, offset, and toSql()', () => {
    const { db } = setupBlogDb();
    try {
      const u1 = db.table('users').insert({ email: 'u1@test.com', name: 'User One', age: 30 });
      const u2 = db.table('users').insert({ email: 'u2@test.com', name: 'User Two', age: 30 });
      db.table('posts').insert([
        { user_id: u1.id, title: 'First Post', published: true },
        { user_id: u1.id, title: 'Second Post', published: false },
      ]);

      const qb = db
        .from('users')
        .select('users.name AS author_name', 'posts.title AS post_title')
        .join('posts', 'users.id', '=', 'posts.user_id')
        .orderBy('posts.id', 'DESC')
        .limit(1)
        .offset(0);

      const compiled = qb.toSql();
      assert.match(compiled.sql, /INNER JOIN "posts" ON "users"\."id" = "posts"\."user_id"/);
      assert.deepEqual(compiled.params, [1, 0]);

      const joined = qb.all();
      assert.equal(joined.length, 1);
      assert.equal(joined[0].author_name, 'User One');
      assert.equal(joined[0].post_title, 'Second Post');

      const leftJoined = db
        .from('users')
        .select('users.name', 'posts.title')
        .leftJoin('posts', 'users.id', '=', 'posts.user_id')
        .where('users.id', u2.id)
        .all();
      assert.equal(leftJoined.length, 1);
      assert.equal(leftJoined[0].name, 'User Two');
      assert.strictEqual(leftJoined[0].title, null);

      const grouped = db.from('users').select('age').groupBy('age').all();
      assert.equal(grouped.length, 1);
      assert.equal(grouped[0].age, 30);
    } finally {
      db.close();
    }
  });

  it('supports count(), exists(), first(), and paginate()', () => {
    const { db } = setupBlogDb();
    try {
      for (let i = 1; i <= 7; i += 1) {
        db.table('users').insert({ email: `u${i}@test.com`, name: `User ${i}`, age: 20 + i });
      }

      assert.equal(db.table('users').where('age', '>', 23).count(), 4);
      assert.strictEqual(db.table('users').where('email', 'u5@test.com').exists(), true);
      assert.strictEqual(db.table('users').where('email', 'missing@test.com').exists(), false);
      assert.strictEqual(db.table('users').where('email', 'missing@test.com').first(), null);

      const page2 = db.table('users').orderBy('id', 'ASC').paginate({ page: 2, perPage: 3 });
      assert.equal(page2.data.length, 3);
      assert.deepEqual(page2.data.map((u) => u.name), ['User 4', 'User 5', 'User 6']);
      assert.deepEqual(page2.meta, {
        page: 2,
        perPage: 3,
        total: 7,
        totalPages: 3,
        hasNext: true,
        hasPrev: true,
      });

      const page3 = db.table('users').orderBy('id', 'ASC').paginate({ page: 3, perPage: 3 });
      assert.equal(page3.data.length, 1);
      assert.strictEqual(page3.meta.hasNext, false);
      assert.strictEqual(page3.meta.hasPrev, true);
    } finally {
      db.close();
    }
  });
});

describe('@djong/orm Eager Loading (N+1-Free)', () => {
  it('eager-loads hasMany and belongsTo relations using batched WHERE IN queries', () => {
    const { db } = setupBlogDb();
    try {
      const u1 = db.table('users').insert({ email: 'a@ex.com', name: 'Alice' });
      const u2 = db.table('users').insert({ email: 'b@ex.com', name: 'Bob' });
      const u3 = db.table('users').insert({ email: 'c@ex.com', name: 'Charlie' });

      db.table('posts').insert([
        { user_id: u1.id, title: 'A1', tags: ['js'] },
        { user_id: u1.id, title: 'A2', tags: ['sqlite'] },
        { user_id: u2.id, title: 'B1', tags: ['orm'] },
      ]);

      let prepareCount = 0;
      const origPrepare = db._prepare.bind(db);
      db._prepare = (sql) => {
        prepareCount += 1;
        return origPrepare(sql);
      };

      const usersWithPosts = db.table('users').orderBy('id', 'ASC').with('posts').all();
      // Exactly 2 queries: 1 for users + 1 batched WHERE IN for posts (no N+1)
      assert.equal(prepareCount, 2);
      assert.equal(usersWithPosts.length, 3);
      assert.equal(/** @type {unknown[]} */ (usersWithPosts[0].posts).length, 2);
      assert.equal(/** @type {unknown[]} */ (usersWithPosts[1].posts).length, 1);
      assert.deepEqual(usersWithPosts[2].posts, []);
      assert.deepEqual(/** @type {Array<Record<string, unknown>>} */ (usersWithPosts[0].posts)[0].tags, ['js']);

      prepareCount = 0;
      const postsWithAuthors = db.table('posts').orderBy('id', 'ASC').with('author').all();
      assert.equal(prepareCount, 2);
      assert.equal(/** @type {Record<string, unknown>} */ (postsWithAuthors[0].author).name, 'Alice');
      assert.equal(/** @type {Record<string, unknown>} */ (postsWithAuthors[2].author).name, 'Bob');

      // Verify u3 was created properly
      assert.equal(u3.name, 'Charlie');
    } finally {
      db.close();
    }
  });
});

describe('@djong/orm Transactions & Savepoints', () => {
  it('commits successful transactions and rolls back failed transactions', () => {
    const { db } = setupBlogDb();
    try {
      db.transaction(() => {
        db.table('users').insert({ email: 'tx1@test.com', name: 'TX1' });
      });
      assert.equal(db.table('users').count(), 1);

      assert.throws(() => {
        db.transaction(() => {
          db.table('users').insert({ email: 'tx2@test.com', name: 'TX2' });
          throw new Error('Simulated failure');
        });
      }, /Simulated failure/);

      assert.equal(db.table('users').count(), 1);
    } finally {
      db.close();
    }
  });

  it('supports nested savepoints where inner rollback preserves outer transaction', () => {
    const { db } = setupBlogDb();
    try {
      db.transaction(() => {
        db.table('users').insert({ email: 'outer@test.com', name: 'Outer' });

        assert.throws(() => {
          db.transaction(() => {
            db.table('users').insert({ email: 'inner@test.com', name: 'Inner' });
            throw new Error('Inner boom');
          });
        }, /Inner boom/);

        db.table('users').insert({ email: 'outer2@test.com', name: 'Outer 2' });
      });

      const names = db.table('users').orderBy('id', 'ASC').all().map((u) => u.name);
      assert.deepEqual(names, ['Outer', 'Outer 2']);
    } finally {
      db.close();
    }
  });
});

describe('@djong/orm Migrator', () => {
  it('runs up() idempotently, reports status(), and rolls back via down()', () => {
    const db = createDatabase();
    try {
      const migrations = [
        {
          name: '001_create_items',
          up: 'CREATE TABLE "items" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "title" TEXT NOT NULL);',
          down: 'DROP TABLE IF EXISTS "items";',
        },
        {
          name: '002_add_notes',
          up: (d) => d.exec('ALTER TABLE "items" ADD COLUMN "notes" TEXT;'),
          down: (d) => {
            d.exec('CREATE TABLE "items_tmp" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "title" TEXT NOT NULL);');
            d.exec('INSERT INTO "items_tmp" ("id", "title") SELECT "id", "title" FROM "items";');
            d.exec('DROP TABLE "items";');
            d.exec('ALTER TABLE "items_tmp" RENAME TO "items";');
          },
        },
      ];

      const migrator = db.migrator(migrations);
      assert.deepEqual(migrator.status().pending, ['001_create_items', '002_add_notes']);

      const applied1 = migrator.up();
      assert.deepEqual(applied1, ['001_create_items', '002_add_notes']);

      // Idempotent second run
      const applied2 = migrator.up();
      assert.deepEqual(applied2, []);
      assert.equal(migrator.status().applied.length, 2);
      assert.deepEqual(migrator.status().pending, []);

      // Verify schema works
      db.from('items').insert({ title: 'Book', notes: 'Hardcover' });
      assert.equal(db.from('items').count(), 1);

      // Roll back 1 migration
      const rolled = migrator.down(1);
      assert.deepEqual(rolled, ['002_add_notes']);
      assert.deepEqual(migrator.status().pending, ['002_add_notes']);

      // Roll back remaining migration
      const rolled2 = migrator.down(1);
      assert.deepEqual(rolled2, ['001_create_items']);
      assert.equal(migrator.status().applied.length, 0);
    } finally {
      db.close();
    }
  });

  it('detects tampered checksums on already-applied migrations', () => {
    const db = createDatabase();
    try {
      const v1 = [
        {
          name: '001_init',
          up: 'CREATE TABLE "audit" ("id" INTEGER PRIMARY KEY);',
          down: 'DROP TABLE "audit";',
        },
      ];
      db.migrator(v1).up();

      const tampered = [
        {
          name: '001_init',
          up: 'CREATE TABLE "audit" ("id" INTEGER PRIMARY KEY, "extra" TEXT);',
          down: 'DROP TABLE "audit";',
        },
      ];
      assert.throws(() => {
        db.migrator(tampered).up();
      }, /checksum mismatch/i);
    } finally {
      db.close();
    }
  });
});

describe('@djong/orm Security Regressions', () => {
  it('parameterizes SQL injection payloads safely in where() values', () => {
    const { db } = setupBlogDb();
    try {
      db.table('users').insert({ email: 'safe@test.com', name: 'Safe' });
      const sqli = "' OR 1=1 --";
      const rows = db.table('users').where('email', sqli).all();
      assert.equal(rows.length, 0);
      assert.equal(db.table('users').count(), 1);
    } finally {
      db.close();
    }
  });

  it('rejects SQL injection, quotes, semicolons, spaces, and trailing newlines in identifiers', () => {
    const malicious = [
      'users; DROP TABLE users;--',
      'users\n',
      'users\r\n',
      'user"name',
      'user name',
      '123invalid',
      '',
    ];
    for (const bad of malicious) {
      assert.throws(() => assertIdentifier(bad), /Invalid SQL identifier/);
      assert.throws(() => quoteIdent(bad), /Invalid SQL identifier/);
    }
    assert.throws(() => assertIdentifier(/** @type {any} */ (123)), TypeError);

    const { db } = setupBlogDb();
    try {
      assert.throws(() => db.from('users; DROP TABLE users'), /Invalid SQL identifier/);
      assert.throws(() => db.table('users').where('id\n', 1), /Invalid SQL identifier/);
      assert.throws(() => db.table('users').orderBy('id; --', 'ASC'), /Invalid SQL identifier/);
    } finally {
      db.close();
    }
  });

  it('rejects unsupported or injected SQL operators', () => {
    assert.throws(() => assertOperator('= 1 OR 1=1; --'), /Unsupported or unsafe SQL operator/);
    assert.throws(() => assertOperator('UNION'), /Unsupported or unsafe SQL operator/);
    assert.throws(() => assertOperator(/** @type {any} */ (null)), TypeError);

    const { db } = setupBlogDb();
    try {
      assert.throws(() => db.table('users').where('age', 'IS NOT', 1), /Unsupported or unsafe SQL operator/);
    } finally {
      db.close();
    }
  });

  it('blocks prototype pollution keys (__proto__, constructor, prototype)', () => {
    const protoPayload = JSON.parse('{"__proto__": {"isAdmin": true}, "name": "Mallory"}');
    assert.throws(() => sanitizePayload(protoPayload), /Forbidden key in payload/);
    assert.throws(() => sanitizePayload({ constructor: { prototype: {} } }), /Forbidden key in payload/);
    assert.throws(() => sanitizePayload({ prototype: {} }), /Forbidden key in payload/);

    const { db } = setupBlogDb();
    try {
      assert.throws(() => db.table('users').insert(protoPayload), /Forbidden key in payload/);
      assert.throws(() => db.table('users').where(protoPayload), /Forbidden key in payload/);
    } finally {
      db.close();
    }
  });

  it('blocks accidental full-table update() and delete() unless allowFullTableWrite() is called', () => {
    const { db } = setupBlogDb();
    try {
      db.table('users').insert([
        { email: 'x1@test.com', name: 'X1', age: 20 },
        { email: 'x2@test.com', name: 'X2', age: 25 },
      ]);

      assert.throws(() => db.table('users').update({ age: 99 }), /Refusing full-table UPDATE/);
      assert.throws(() => db.table('users').delete(), /Refusing full-table DELETE/);

      // Explicit opt-in succeeds
      const upd = db.table('users').allowFullTableWrite().update({ age: 99 });
      assert.equal(upd.changes, 2);

      const del = db.table('users').allowFullTableWrite().delete();
      assert.equal(del.changes, 2);
      assert.equal(db.table('users').count(), 0);
    } finally {
      db.close();
    }
  });
});

describe('@djong/orm File DB, WAL Mode & Raw Queries', () => {
  it('enables WAL mode for file-backed databases and supports raw() escape hatch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'djong-orm-'));
    const dbPath = join(dir, 'app.sqlite');
    const db = createDatabase({ filename: dbPath, wal: true });
    try {
      const modeRows = /** @type {Array<Record<string, unknown>>} */ (db.raw('PRAGMA journal_mode;'));
      assert.equal(String(modeRows[0].journal_mode).toLowerCase(), 'wal');

      db.exec('CREATE TABLE "kv" ("k" TEXT PRIMARY KEY, "v" TEXT NOT NULL);');
      const writeRes = /** @type {{ changes: number, lastInsertRowid: number }} */ (
        db.raw('INSERT INTO "kv" ("k", "v") VALUES (?, ?)', ['env', 'production'])
      );
      assert.equal(writeRes.changes, 1);

      const readRes = /** @type {Array<Record<string, unknown>>} */ (
        db.raw('SELECT "v" FROM "kv" WHERE "k" = ?', ['env'])
      );
      assert.equal(readRes[0].v, 'production');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws when calling table() on an unregistered table or with() on unknown relation', () => {
    const { db } = setupBlogDb();
    try {
      assert.throws(() => db.table('nonexistent'), /is not registered/);
      db.table('users').insert({ email: 'rel@test.com', name: 'Rel' });
      assert.throws(() => db.table('users').with('unknown_rel').all(), /Unknown relation/);
    } finally {
      db.close();
    }
  });

  it('encodes Date objects for timestamp columns and supports table.* selection', () => {
    const { db } = setupBlogDb();
    try {
      const now = new Date('2026-06-15T12:00:00.000Z');
      const user = db.table('users').insert({
        email: 'date@test.com',
        name: 'Date User',
        created_at: now,
      });
      assert.equal(user.created_at, '2026-06-15T12:00:00.000Z');

      const rows = db.table('users').select('users.*').where('id', user.id).all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].email, 'date@test.com');
    } finally {
      db.close();
    }
  });

  it('rejects rollback via down() when a migration has no down handler', () => {
    const db = createDatabase();
    try {
      const migrator = db.migrator([
        {
          name: '001_irreversible',
          up: 'CREATE TABLE "logs" ("id" INTEGER PRIMARY KEY);',
        },
      ]);
      migrator.up();
      assert.throws(() => migrator.down(1), /does not define a "down" rollback handler/);
    } finally {
      db.close();
    }
  });
});
