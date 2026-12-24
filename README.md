# @djong/orm

Zero-dependency ORM, fluent query builder, and transactional migration engine for Node.js 22+ (`node:sqlite`).

[![CI](https://github.com/sahabatservice/djong-orm/actions/workflows/ci.yml/badge.svg)](https://github.com/sahabatservice/djong-orm/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40djong%2Form?style=flat-square&color=CB3837)](https://www.npmjs.com/package/@djong/orm)
[![Dependencies](https://img.shields.io/badge/Dependencies-0-16a34a?style=flat-square)](./package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-334155?style=flat-square)](./LICENSE)

[English](./README.md) &middot; [Bahasa Indonesia](./README.id.md)

---

## Highlights

- **Zero External Dependencies:** Built strictly on Node.js 22+ standard library (`node:sqlite`, `node:crypto`).
- **Declarative Schema & Automatic Codecs:** Define tables with `col.id()`, `col.text()`, `col.integer()`, `col.real()`, `col.boolean()`, `col.json()`, and `col.timestamp()`. Automatic `0/1 <-> boolean` and `TEXT <-> JSON` encoding/decoding.
- **Fluent Parameterized Query Builder:** `.select()`, `.where()`, `.orWhere()`, `.whereIn()`, `.whereNull()`, `.whereNotNull()`, `.whereLike()`, `.join()`, `.leftJoin()`, `.orderBy()`, `.groupBy()`, `.limit()`, `.offset()`, `.count()`, `.exists()`, `.paginate()`, `.insert()`, `.upsert()`, `.update()`, `.delete()`, and `.toSql()`.
- **N+1-Free Eager Loading:** `.with('posts', 'author')` executes a single batched `WHERE IN` query per relation (`hasMany` and `belongsTo`).
- **Nested Savepoint Transactions:** `db.transaction(fn)` automatically uses `SAVEPOINT` / `RELEASE SAVEPOINT` / `ROLLBACK TO SAVEPOINT` for nested blocks.
- **Transactional Migrations with Tamper Detection:** `Migrator` tracks applied migrations in `_djong_migrations` with SHA-256 checksums, supporting `up()`, `down(steps)`, and `status()`.
- **Security by Default:** Strict identifier validation (`/^[a-zA-Z_][a-zA-Z0-9_]*$/`), operator allowlisting, prototype pollution rejection (`__proto__`, `constructor`, `prototype`), and full-table `UPDATE`/`DELETE` guards.

---

## Installation

```bash
npm install @djong/orm
```

Requires **Node.js >= 22.0.0**.

---

## Quick Start

```js
import { col, defineTable, createDatabase } from '@djong/orm';

const users = defineTable(
  'users',
  {
    id: col.id(),
    email: col.text().notNull().unique(),
    name: col.text().notNull(),
    active: col.boolean().notNull().default(true),
    profile: col.json(),
    created_at: col.timestamp().default('CURRENT_TIMESTAMP'),
  },
  {
    indexes: ['name'],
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
  },
  {
    relations: {
      author: { type: 'belongsTo', table: 'users', foreignKey: 'user_id', localKey: 'id' },
    },
  }
);

const db = createDatabase({ filename: './app.sqlite', wal: true, tables: [users, posts] });
db.sync();

const alice = db.table('users').insert({
  email: 'alice@example.com',
  name: 'Alice',
  profile: { role: 'admin' },
});

db.table('posts').insert([
  { user_id: alice.id, title: 'Zero-Dependency SQLite in Node 22', published: true },
  { user_id: alice.id, title: 'Batched Eager Loading', published: false },
]);

// N+1-free eager loading (2 queries total)
const authors = db.table('users').with('posts').orderBy('id', 'ASC').all();
console.log(authors[0].posts);

// Pagination
const page = db.table('posts').where('published', true).paginate({ page: 1, perPage: 10 });
console.log(page.data, page.meta);

db.close();
```

---

## Transactions & Nested Savepoints

```js
db.transaction(() => {
  db.table('users').insert({ email: 'outer@example.com', name: 'Outer' });

  try {
    db.transaction(() => {
      db.table('users').insert({ email: 'inner@example.com', name: 'Inner' });
      throw new Error('Rollback inner savepoint only');
    });
  } catch {
    // Inner savepoint rolled back; outer transaction remains active
  }
});
```

---

## Migrations

```js
const migrator = db.migrator([
  {
    name: '001_create_sessions',
    up: 'CREATE TABLE "sessions" ("id" TEXT PRIMARY KEY, "user_id" INTEGER NOT NULL);',
    down: 'DROP TABLE IF EXISTS "sessions";',
  },
]);

migrator.up();       // Runs pending migrations inside transactions
migrator.status();   // { applied: [...], pending: [] }
migrator.down(1);    // Rolls back the last applied migration
```

If an already-applied migration is altered after execution, `migrator.up()` throws a SHA-256 checksum mismatch error.

---

## Security Controls

- **Parameterized Values:** All filter and write values are bound via SQLite `?` placeholders.
- **Identifier & Operator Validation:** Table names, column names, and operators are validated via `assertIdentifier()`, `quoteIdent()`, and `assertOperator()`.
- **Prototype Pollution Defense:** `sanitizePayload()` rejects `__proto__`, `constructor`, and `prototype` keys.
- **Full-Table Write Guard:** `.update()` and `.delete()` throw unless `.where(...)` is applied or `.allowFullTableWrite()` is explicitly invoked.

---

## Testing

```bash
npm test
```

---

## License

MIT License — Copyright (c) 2026 [sahabatservice](https://github.com/sahabatservice).
