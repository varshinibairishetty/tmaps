// backend/db/migrate.js
//
// Forward-only SQLite migrations (T2.2).
//
//   • Reads *.sql files from migrations/ (or migrationsDir), sorted by file name.
//   • The version is the numeric prefix of the file name, e.g. "001" from "001_init.sql".
//   • Each pending file runs in ONE transaction together with its schema_migrations row.
//     If anything in the file fails, the transaction rolls back and the error is rethrown
//     with the file name.
//   • Idempotent: versions already recorded in schema_migrations are skipped.
//
// Usage as a script (creates or upgrades the database at DB_PATH / the default path):
//   node db/migrate.js

const fs = require('fs');
const path = require('path');

const DEFAULT_MIGRATIONS_DIR = path.join(__dirname, 'migrations');

const CREATE_SCHEMA_MIGRATIONS = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
) STRICT
`;

/**
 * Lists migration files sorted by name.
 * @param {string} dir
 * @returns {{version: string, name: string, file: string}[]}
 */
function listMigrations(dir) {
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.sql'))
    .sort();

  const seen = new Set();
  return files.map((fileName) => {
    const match = /^(\d+)_(.+)\.sql$/i.exec(fileName);
    if (!match) {
      throw new Error(`Migration file "${fileName}" must be named NNN_name.sql`);
    }
    const version = match[1];
    if (seen.has(version)) {
      throw new Error(`Duplicate migration version "${version}" in ${dir}`);
    }
    seen.add(version);
    return {
      version,
      name: fileName.slice(0, -'.sql'.length),
      file: path.join(dir, fileName)
    };
  });
}

/**
 * Applies every pending migration.
 * @param {import('better-sqlite3').Database} db
 * @param {{migrationsDir?: string}} [options]
 * @returns {string[]} Versions applied by this call (empty when nothing was pending).
 * @throws {Error} When a migration fails. Its transaction is rolled back; the message names the file.
 */
function migrate(db, { migrationsDir = DEFAULT_MIGRATIONS_DIR } = {}) {
  db.exec(CREATE_SCHEMA_MIGRATIONS);

  const recorded = new Set(
    db.prepare('SELECT version FROM schema_migrations').all().map((row) => row.version)
  );
  const insertRecord = db.prepare(
    'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)'
  );

  const applied = [];
  for (const migration of listMigrations(migrationsDir)) {
    if (recorded.has(migration.version)) continue;

    const sql = fs.readFileSync(migration.file, 'utf8');
    const applyOne = db.transaction(() => {
      db.exec(sql);
      insertRecord.run(migration.version, migration.name, new Date().toISOString());
    });

    try {
      applyOne();
    } catch (err) {
      throw new Error(
        `Migration ${path.basename(migration.file)} failed and was rolled back: ${err.message}`,
        { cause: err }
      );
    }
    applied.push(migration.version);
  }
  return applied;
}

module.exports = { migrate, listMigrations, DEFAULT_MIGRATIONS_DIR };

if (require.main === module) {
  const { getDb, closeDb, resolveDbPath, getLastAppliedMigrations } = require('./index');
  try {
    getDb();
    const applied = getLastAppliedMigrations();
    console.log(
      applied.length > 0
        ? `Applied migrations: ${applied.join(', ')}`
        : 'Applied migrations: none (schema is up to date)'
    );
    console.log(`Database: ${resolveDbPath()}`);
  } catch (err) {
    console.error(`Migration failed: ${err.message}`);
    process.exitCode = 1;
  } finally {
    closeDb();
  }
}
