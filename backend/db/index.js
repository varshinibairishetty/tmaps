// backend/db/index.js
//
// SQLite connection for RoadSense AI (T2.2). Not yet used by the running app (first use: T3.4).
//
//   DB_PATH   Optional. Unset or blank -> <DATA_DIR>/roadsense.db (default backend/data/roadsense.db).
//             Absolute paths are used as-is; relative paths resolve from backend/ (same rule as config/paths.js).
//
// Requiring this module has no side effects: no file is created until getDb() is called.

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { resolveDataDir, resolveFromBackend } = require('../config/paths');
const { migrate } = require('./migrate');

let cachedDb = null;
let lastApplied = [];

/**
 * @returns {string} Absolute path of the SQLite database file.
 */
function resolveDbPath() {
  const raw = process.env.DB_PATH;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (trimmed !== '') return resolveFromBackend(trimmed);
  return path.join(resolveDataDir(), 'roadsense.db');
}

/**
 * Opens the database once (cached), enforces foreign keys and runs pending migrations.
 * The journal mode is the SQLite default (WAL is deliberately not enabled).
 * @returns {import('better-sqlite3').Database}
 */
function getDb() {
  if (cachedDb) return cachedDb;

  const file = resolveDbPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });

  const db = new Database(file);
  try {
    db.pragma('foreign_keys = ON');
    const fkEnabled = db.pragma('foreign_keys', { simple: true });
    if (fkEnabled !== 1) {
      throw new Error(`SQLite foreign key enforcement could not be enabled for ${file}`);
    }
    lastApplied = migrate(db);
  } catch (err) {
    db.close();
    throw err;
  }

  cachedDb = db;
  return db;
}

/**
 * @returns {string[]} Migration versions applied by the most recent getDb() call (empty if none were pending).
 */
function getLastAppliedMigrations() {
  return lastApplied.slice();
}

/**
 * Closes the cached connection, if any. Intended for tests and for the migrate script.
 */
function closeDb() {
  if (cachedDb) {
    cachedDb.close();
  }
  cachedDb = null;
  lastApplied = [];
}

module.exports = { resolveDbPath, getDb, closeDb, getLastAppliedMigrations };
