// backend/__tests__/db.test.js
//
// SQLite schema and migrations (T2.2). Every database lives in a fresh temp directory under os.tmpdir().
// Nothing is written to backend/data or to the repository.

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const { isInsideDir } = require('../config/paths');

// L4 (migration 003) adds accident_location_links. TABLES_BEFORE_003 is the list after 001 and 002 only.
const EXPECTED_TABLES = [
  'accident_location_links',
  'accident_records',
  'alerts',
  'analysis_jobs',
  'locations',
  'operator_actions',
  'risk_assessments',
  'schema_migrations',
  'signal_lane_videos',
  'users',
  'video_assets',
  'weather_records'
];
const TABLES_BEFORE_003 = EXPECTED_TABLES.filter((name) => !['accident_location_links', 'signal_lane_videos'].includes(name));

const REPO_DB_FILE = path.resolve(__dirname, '..', 'data', 'roadsense.db');
const { snapshotRepoDb, currentRepoDbState } = require('./setup/repoDbGuard');
// Taken before any test in this file runs: the real backend/data/roadsense.db (if any) must end unchanged.
const REPO_DB_BEFORE = snapshotRepoDb();
const MIGRATIONS_001 = path.resolve(__dirname, '..', 'db', 'migrations', '001_init.sql');
const MIGRATIONS_002 = path.resolve(__dirname, '..', 'db', 'migrations', '002_location_model.sql');

let tmpRoot;
let savedDbPath;
let openHandles;
let dbm; // db/index.js, reloaded per test
let mig; // db/migrate.js, reloaded per test

function tempFile(name) {
  return path.join(tmpRoot, name);
}

function openDirect(file) {
  const handle = new Database(file);
  openHandles.push(handle);
  return handle;
}

function listTables(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => row.name);
}

const NOW = '2026-12-09T10:00:00.000Z';

function insertVideo(db, id = 'vid-1', stored = 'stored-1.mp4') {
  db.prepare(
    `INSERT INTO video_assets (id, original_filename, stored_filename, storage_path, container_ext, size_bytes, uploaded_at)
     VALUES (?, 'clip.mp4', ?, 'uploads/stored-1.mp4', '.mp4', 1024, ?)`
  ).run(id, stored, NOW);
}

function insertJob(db, id = 'job-1', videoId = 'vid-1', overrides = {}) {
  const row = {
    status: 'queued',
    config_json: null,
    result_json: null,
    error_summary: null,
    ...overrides
  };
  db.prepare(
    `INSERT INTO analysis_jobs (id, video_id, status, created_at, config_json, result_json, error_summary)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(id, videoId, row.status, NOW, row.config_json, row.result_json, row.error_summary);
}

function insertAssessment(db, id = 'asm-1', jobId = 'job-1') {
  db.prepare(
    `INSERT INTO risk_assessments (id, analysis_job_id, score, category, label, completeness_pct, missing_inputs_json, method_version, created_at)
     VALUES (?, ?, NULL, NULL, 'Insufficient data', 0, '["traffic"]', 'test-v0', ?)`
  ).run(id, jobId, NOW);
}

function insertAlert(db, id = 'alert-1', assessmentId = 'asm-1') {
  db.prepare(
    `INSERT INTO alerts (id, assessment_id, category, reasons_json, status, created_at)
     VALUES (?, ?, 'High', '["test"]', 'New', ?)`
  ).run(id, assessmentId, NOW);
}

function insertAction(db, id = 'act-1', alertId = 'alert-1') {
  db.prepare(
    `INSERT INTO operator_actions (id, alert_id, actor, timestamp, action, note, from_status, to_status)
     VALUES (?, ?, 'test-operator-id', ?, 'status_change', NULL, 'New', 'Under Review')`
  ).run(id, alertId, NOW);
}

/** Inserts a valid video -> job -> assessment -> alert -> action chain. */
function insertFullChain(db) {
  insertVideo(db);
  insertJob(db);
  insertAssessment(db);
  insertAlert(db);
  insertAction(db);
}

function loadModules() {
  jest.resetModules();
  dbm = require('../db/index');
  mig = require('../db/migrate');
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roadsense-db-'));
  savedDbPath = process.env.DB_PATH;
  openHandles = [];
  loadModules();
});

afterEach(() => {
  dbm.closeDb();
  for (const handle of openHandles) {
    if (handle.open) handle.close();
  }
  if (savedDbPath === undefined) {
    delete process.env.DB_PATH;
  } else {
    process.env.DB_PATH = savedDbPath;
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

afterAll(() => {
  expect(REPO_DB_BEFORE.file).toBe(REPO_DB_FILE);
  expect(currentRepoDbState(REPO_DB_BEFORE)).toEqual(REPO_DB_BEFORE);
});

describe('fresh migration', () => {
  test('creates exactly the 12 schema tables and records versions 001 to 006, 009 and 010', () => {
    const db = openDirect(tempFile('fresh.db'));
    const applied = mig.migrate(db);

    expect(applied).toEqual(['001', '002', '003', '004', '005', '006', '009', '010']);
    expect(listTables(db)).toEqual(EXPECTED_TABLES);

    const rows = db.prepare('SELECT version, name FROM schema_migrations ORDER BY version').all();
    expect(rows).toEqual([
      { version: '001', name: '001_init' },
      { version: '002', name: '002_location_model' },
      { version: '003', name: '003_accident_location_links' },
      { version: '004', name: '004_video_approach' },
      { version: '005', name: '005_signal_lane_videos' },
      { version: '006', name: '006_retire_madhapur' },
      { version: '009', name: '009_remove_area_history' },
      { version: '010', name: '010_replace_three_locations' }
    ]);
  });

  test('009 removes the ward history tables from a database that has them, and keeps saved assessments (D96)', () => {
    const db = openDirect(tempFile('ward-removal.db'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadsense-mig-'));
    const real = path.resolve(__dirname, '..', 'db', 'migrations');
    for (const f of fs.readdirSync(real).filter((n) => n < '007')) fs.copyFileSync(path.join(real, f), path.join(dir, f));
    mig.migrate(db, { migrationsDir: dir });
    // The tables as an older database has them (shape of the removed migration 007, with data).
    db.exec(`CREATE TABLE ward_crash_statistics (source_id TEXT NOT NULL, ward_no INTEGER NOT NULL, PRIMARY KEY (source_id, ward_no)) STRICT;
      CREATE TABLE location_ward_shares (location_id TEXT NOT NULL REFERENCES locations(id), source_id TEXT NOT NULL, ward_no INTEGER NOT NULL,
        FOREIGN KEY (source_id, ward_no) REFERENCES ward_crash_statistics(source_id, ward_no)) STRICT;
      INSERT INTO ward_crash_statistics VALUES ('s', 1);
      INSERT INTO location_ward_shares VALUES ('hitec-city', 's', 1);`);
    insertVideo(db);
    fs.copyFileSync(path.join(real, '009_remove_area_history.sql'), path.join(dir, '009_remove_area_history.sql'));
    expect(mig.migrate(db, { migrationsDir: dir })).toEqual(['009']);
    expect(listTables(db)).not.toContain('ward_crash_statistics');
    expect(listTables(db)).not.toContain('location_ward_shares');
    expect(db.prepare('SELECT COUNT(*) AS n FROM video_assets').get().n).toBe(1);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('004 adds video_assets.approach, and the CHECK rejects a value outside the four lanes', () => {
    const db = openDirect(tempFile('approach.db'));
    mig.migrate(db);

    const columns = db.prepare('PRAGMA table_info(video_assets)').all().map((c) => c.name);
    expect(columns).toContain('approach');

    const insert = db.prepare(`
      INSERT INTO video_assets (id, original_filename, stored_filename, storage_path, container_ext,
        size_bytes, approach, uploaded_at)
      VALUES (@id, 'clip.mp4', @stored, '/x/clip.mp4', '.mp4', 10, @approach, '2026-12-18T00:00:00.000Z')
    `);
    expect(() => insert.run({ id: 'a1', stored: 's1', approach: 'Diagonal' })).toThrow(/CHECK/);
    expect(() => insert.run({ id: 'a2', stored: 's2', approach: 'East' })).not.toThrow();
    expect(() => insert.run({ id: 'a3', stored: 's3', approach: null })).not.toThrow();
  });
});

describe('re-running migrations', () => {
  test('is a no-op: returns [], keeps tables and rows, and reopening via getDb() keeps data', () => {
    const file = tempFile('rerun.db');
    const db = openDirect(file);
    mig.migrate(db);
    insertVideo(db);

    expect(mig.migrate(db)).toEqual([]);
    expect(listTables(db)).toEqual(EXPECTED_TABLES);
    expect(db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n).toBe(8);
    expect(db.prepare('SELECT COUNT(*) AS n FROM video_assets').get().n).toBe(1);
    db.close();

    process.env.DB_PATH = file;
    const reopened = dbm.getDb();
    expect(dbm.getLastAppliedMigrations()).toEqual([]);
    expect(listTables(reopened)).toEqual(EXPECTED_TABLES);
    expect(reopened.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n).toBe(8);
    expect(reopened.prepare('SELECT id FROM video_assets').all()).toEqual([{ id: 'vid-1' }]);
  });
});

describe('getDb() and foreign keys', () => {
  test('enables foreign_keys and rejects dangling references and deletes of referenced rows', () => {
    process.env.DB_PATH = tempFile('fk.db');
    const db = dbm.getDb();
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);

    expect(() => insertJob(db, 'job-x', 'no-such-video')).toThrow(/FOREIGN KEY/);

    insertVideo(db);
    insertJob(db);
    expect(() => db.prepare('DELETE FROM video_assets WHERE id = ?').run('vid-1')).toThrow(/FOREIGN KEY/);

    expect(() => insertAssessment(db, 'asm-x', 'no-such-job')).toThrow(/FOREIGN KEY/);

    insertAssessment(db);
    expect(() => insertAlert(db, 'alert-x', 'no-such-assessment')).toThrow(/FOREIGN KEY/);

    insertAlert(db);
    expect(() => insertAction(db, 'act-x', 'no-such-alert')).toThrow(/FOREIGN KEY/);
  });

  test('a valid video -> job -> assessment -> alert -> action chain inserts', () => {
    process.env.DB_PATH = tempFile('chain.db');
    const db = dbm.getDb();
    expect(() => insertFullChain(db)).not.toThrow();
    expect(db.prepare('SELECT COUNT(*) AS n FROM operator_actions').get().n).toBe(1);
  });
});

describe('constraints', () => {
  let db;

  beforeEach(() => {
    db = openDirect(tempFile('constraints.db'));
    mig.migrate(db);
    db.pragma('foreign_keys = ON');
    insertVideo(db);
  });

  test('rejects a bad analysis job status', () => {
    expect(() => insertJob(db, 'job-bad-status', 'vid-1', { status: 'paused' })).toThrow(/CHECK|NOT NULL|UNIQUE/);
  });

  test('rejects a failed job without error_summary', () => {
    expect(() => insertJob(db, 'job-failed', 'vid-1', { status: 'failed' })).toThrow(/CHECK|NOT NULL|UNIQUE/);
  });

  test('rejects a succeeded job without result_json', () => {
    expect(() => insertJob(db, 'job-ok', 'vid-1', { status: 'succeeded' })).toThrow(/CHECK|NOT NULL|UNIQUE/);
  });

  test("rejects container_ext '.mkv'", () => {
    expect(() =>
      db
        .prepare(
          `INSERT INTO video_assets (id, original_filename, stored_filename, storage_path, container_ext, size_bytes, uploaded_at)
           VALUES ('vid-mkv', 'x.mkv', 'stored-mkv.mkv', 'uploads/stored-mkv.mkv', '.mkv', 10, ?)`
        )
        .run(NOW)
    ).toThrow(/CHECK|NOT NULL|UNIQUE/);
  });

  test('rejects size_bytes 0', () => {
    expect(() =>
      db
        .prepare(
          `INSERT INTO video_assets (id, original_filename, stored_filename, storage_path, container_ext, size_bytes, uploaded_at)
           VALUES ('vid-zero', 'x.mp4', 'stored-zero.mp4', 'uploads/stored-zero.mp4', '.mp4', 0, ?)`
        )
        .run(NOW)
    ).toThrow(/CHECK|NOT NULL|UNIQUE/);
  });

  test('rejects invalid JSON in config_json', () => {
    expect(() => insertJob(db, 'job-json', 'vid-1', { config_json: '{not json' })).toThrow(/CHECK|NOT NULL|UNIQUE/);
  });

  test('rejects a score above 100', () => {
    insertJob(db);
    expect(() =>
      db
        .prepare(
          `INSERT INTO risk_assessments (id, analysis_job_id, score, category, label, completeness_pct, missing_inputs_json, method_version, created_at)
           VALUES ('asm-101', 'job-1', 101, 'Critical', 'Provisional Risk Index', 100, '[]', 'test-v0', ?)`
        )
        .run(NOW)
    ).toThrow(/CHECK|NOT NULL|UNIQUE/);
  });

  test('rejects a score set while category is NULL', () => {
    insertJob(db);
    expect(() =>
      db
        .prepare(
          `INSERT INTO risk_assessments (id, analysis_job_id, score, category, label, completeness_pct, missing_inputs_json, method_version, created_at)
           VALUES ('asm-nocat', 'job-1', 50, NULL, 'Provisional Risk Index', 100, '[]', 'test-v0', ?)`
        )
        .run(NOW)
    ).toThrow(/CHECK|NOT NULL|UNIQUE/);
  });

  test('rejects a bad alert status', () => {
    insertJob(db);
    insertAssessment(db);
    expect(() =>
      db
        .prepare(
          `INSERT INTO alerts (id, assessment_id, category, reasons_json, status, created_at)
           VALUES ('alert-bad', 'asm-1', 'High', '[]', 'Closed', ?)`
        )
        .run(NOW)
    ).toThrow(/CHECK|NOT NULL|UNIQUE/);
  });

  test('rejects a duplicate stored_filename', () => {
    expect(() => insertVideo(db, 'vid-2', 'stored-1.mp4')).toThrow(/CHECK|NOT NULL|UNIQUE/);
  });

  test('rejects a duplicate user email that differs only in case', () => {
    const insertUser = (id, email) =>
      db
        .prepare(
          `INSERT INTO users (id, email, name, role, password_hash, created_at)
           VALUES (?, ?, 'Test User', 'operator', 'hash-placeholder', ?)`
        )
        .run(id, email, NOW);
    insertUser('user-1', 'operator@example.test');
    expect(() => insertUser('user-2', 'OPERATOR@Example.Test')).toThrow(/CHECK|NOT NULL|UNIQUE/);
  });

  test("rejects a bad user role", () => {
    expect(() =>
      db
        .prepare(
          `INSERT INTO users (id, email, name, role, password_hash, created_at)
           VALUES ('user-role', 'role@example.test', 'Test User', 'viewer', 'hash-placeholder', ?)`
        )
        .run(NOW)
    ).toThrow(/CHECK|NOT NULL|UNIQUE/);
  });
});

describe('migration rollback', () => {
  test('a failing file is rolled back in full, later files can be applied once fixed', () => {
    const migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadsense-db-migrations-'));
    try {
      fs.copyFileSync(MIGRATIONS_001, path.join(migrationsDir, '001_init.sql'));
      fs.copyFileSync(MIGRATIONS_002, path.join(migrationsDir, '002_location_model.sql'));
      const brokenPath = path.join(migrationsDir, '003_broken.sql');
      fs.writeFileSync(
        brokenPath,
        'CREATE TABLE t_partial (id TEXT PRIMARY KEY);\nTHIS IS NOT VALID SQL;\n'
      );

      const db = openDirect(tempFile('rollback.db'));
      expect(() => mig.migrate(db, { migrationsDir })).toThrow(/003/);

      expect(listTables(db)).not.toContain('t_partial');
      expect(db.prepare('SELECT version FROM schema_migrations ORDER BY version').all()).toEqual([
        { version: '001' },
        { version: '002' }
      ]);
      expect(listTables(db)).toEqual(TABLES_BEFORE_003);

      fs.writeFileSync(brokenPath, 'CREATE TABLE t_partial (id TEXT PRIMARY KEY) STRICT;\n');
      expect(mig.migrate(db, { migrationsDir })).toEqual(['003']);
      expect(listTables(db)).toContain('t_partial');
      expect(db.prepare('SELECT version FROM schema_migrations ORDER BY version').all()).toEqual([
        { version: '001' },
        { version: '002' },
        { version: '003' }
      ]);
    } finally {
      fs.rmSync(migrationsDir, { recursive: true, force: true });
    }
  });
});

describe('isolation', () => {
  test('with DB_PATH unset, the default path is inside DATA_DIR and inside os.tmpdir()', () => {
    delete process.env.DB_PATH;
    const resolved = dbm.resolveDbPath();

    expect(path.basename(resolved)).toBe('roadsense.db');
    expect(isInsideDir(resolved, process.env.DATA_DIR)).toBe(true);
    expect(isInsideDir(resolved, os.tmpdir())).toBe(true);
  });

  test('requiring db/index.js alone creates no file', () => {
    const file = tempFile('not-created-by-require.db');
    process.env.DB_PATH = file;
    loadModules();
    expect(fs.existsSync(file)).toBe(false);
  });

  test('the repository runtime database is never created or modified by this file', () => {
    expect(REPO_DB_BEFORE.file).toBe(REPO_DB_FILE);
    expect(currentRepoDbState(REPO_DB_BEFORE)).toEqual(REPO_DB_BEFORE);
  });
});
