# @djong/orm

ORM tanpa dependensi eksternal, fluent query builder, dan mesin migrasi transaksional untuk Node.js 22+ (`node:sqlite`).

[![CI](https://github.com/sahabatservice/djong-orm/actions/workflows/ci.yml/badge.svg)](https://github.com/sahabatservice/djong-orm/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40djong%2Form?style=flat-square&color=CB3837)](https://www.npmjs.com/package/@djong/orm)
[![Dependencies](https://img.shields.io/badge/Dependencies-0-16a34a?style=flat-square)](./package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-334155?style=flat-square)](./LICENSE)

[English](./README.md) &middot; [Bahasa Indonesia](./README.id.md)

---

## Fitur Utama

- **Nol Dependensi Eksternal:** Dibangun sepenuhnya menggunakan pustaka standar Node.js 22+ (`node:sqlite`, `node:crypto`).
- **Skema Deklaratif & Codec Otomatis:** Definisikan tabel dengan `col.id()`, `col.text()`, `col.integer()`, `col.real()`, `col.boolean()`, `col.json()`, dan `col.timestamp()`. Konversi otomatis antara `0/1 <-> boolean` dan `TEXT <-> JSON`.
- **Fluent Query Builder Terparameterisasi:** `.select()`, `.where()`, `.orWhere()`, `.whereIn()`, `.whereNull()`, `.whereNotNull()`, `.whereLike()`, `.join()`, `.leftJoin()`, `.orderBy()`, `.groupBy()`, `.limit()`, `.offset()`, `.count()`, `.exists()`, `.paginate()`, `.insert()`, `.upsert()`, `.update()`, `.delete()`, dan `.toSql()`.
- **Eager Loading Bebas N+1:** `.with('posts', 'author')` mengeksekusi satu kueri `WHERE IN` per relasi (`hasMany` dan `belongsTo`).
- **Transaksi Bersarang dengan Savepoint:** `db.transaction(fn)` secara otomatis menggunakan `SAVEPOINT` / `RELEASE SAVEPOINT` / `ROLLBACK TO SAVEPOINT` untuk blok transaksi bersarang.
- **Migrasi Transaksional dengan Deteksi Modifikasi:** `Migrator` mencatat migrasi di `_djong_migrations` lengkap dengan checksum SHA-256, mendukung `up()`, `down(steps)`, dan `status()`.
- **Keamanan Bawaan:** Validasi ketat identifier (`/^[a-zA-Z_][a-zA-Z0-9_]*$/`), allowlist operator, penolakan prototype pollution (`__proto__`, `constructor`, `prototype`), serta pelindung `UPDATE`/`DELETE` seluruh tabel.

---

## Instalasi

```bash
npm install @djong/orm
```

Membutuhkan **Node.js >= 22.0.0**.

---

## Mulai Cepat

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
  { user_id: alice.id, title: 'SQLite Tanpa Dependensi di Node 22', published: true },
  { user_id: alice.id, title: 'Eager Loading Terbatched', published: false },
]);

// Eager loading bebas N+1 (total 2 kueri)
const authors = db.table('users').with('posts').orderBy('id', 'ASC').all();
console.log(authors[0].posts);

// Paginasi
const page = db.table('posts').where('published', true).paginate({ page: 1, perPage: 10 });
console.log(page.data, page.meta);

db.close();
```

---

## Transaksi & Savepoint Bersarang

```js
db.transaction(() => {
  db.table('users').insert({ email: 'outer@example.com', name: 'Outer' });

  try {
    db.transaction(() => {
      db.table('users').insert({ email: 'inner@example.com', name: 'Inner' });
      throw new Error('Rollback savepoint dalam saja');
    });
  } catch {
    // Savepoint dalam di-rollback; transaksi luar tetap aktif
  }
});
```

---

## Migrasi

```js
const migrator = db.migrator([
  {
    name: '001_create_sessions',
    up: 'CREATE TABLE "sessions" ("id" TEXT PRIMARY KEY, "user_id" INTEGER NOT NULL);',
    down: 'DROP TABLE IF EXISTS "sessions";',
  },
]);

migrator.up();       // Menjalankan migrasi tertunda dalam transaksi
migrator.status();   // { applied: [...], pending: [] }
migrator.down(1);    // Membatalkan 1 migrasi terakhir
```

Jika definisi migrasi yang sudah diterapkan diubah, `migrator.up()` akan melempar galat ketidakcocokan checksum SHA-256.

---

## Pengujian

```bash
npm test
```

---

## Lisensi

Lisensi MIT — Hak Cipta (c) 2026 [sahabatservice](https://github.com/sahabatservice).
