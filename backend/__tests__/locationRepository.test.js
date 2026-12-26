// backend/__tests__/locationRepository.test.js
//
// L1: location model, migration 002 and the SQLite location repository.
// Uses the per-file temp DATA_DIR from __tests__/setup/testEnv.js (the default DB path is inside it).
// Migration-safety cases use their own temp database files. No network: fetch is blocked by testEnv.js.

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const request = require('supertest');

const { app, server } = require('../server');
const repo = require('../repositories/locationRepository');
const userRepository = require('../repositories/userRepository');
const { generateToken } = require('../utils/auth');
const { HYDERABAD_LOCATIONS } = require('../config/locations');
const { closeDb } = require('../db');
const { migrate } = require('../db/migrate');

const MIGRATIONS_001 = path.resolve(__dirname, '..', 'db', 'migrations', '001_init.sql');
const SEED_IDS = ['gachibowli', 'hitec-city', 'kukatpally', 'madhapur', 'punjagutta', 'secunderabad'];
// Madhapur is retired by migration 006; Gachibowli, Kukatpally and Punjagutta by migration 010 (D98), which adds three rows.
const { ACTIVE_IDS, ACTIVE_LEGACY, RETIRED_IDS, NEW_IDS, withoutAssumedLimit, seedUpdatedAt } = require('./setup/activeLocations');
const ACTIVE_CONFIG = ACTIVE_LEGACY;
const SEED_SOURCE = 'legacy seed (backend/config/locations.js); no named source recorded';

// Valid mp4 bytes: 'ftyp' at offset 4 (same fixture style as analyses.test.js).
const VALID_MP4 = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(32)]);

const tempDirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function validJunction(overrides = {}) {
  return {
    id: 'test-junction-a',
    name: 'Test Junction A',
    short_name: 'Test Junction A',
    location_type: 'junction',
    latitude: 17.45,
    longitude: 78.38,
    coordinate_source: 'OSM node 123456, retrieved 2026-12-09',
    coordinate_precision: 'approximate',
    ...overrides
  };
}

function listTables(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => row.name);
}

// Close the cached handle after each test (as analyses.test.js does), so the temp DATA_DIR can be removed on Windows.
afterEach(() => {
  closeDb();
});

afterAll((done) => {
  closeDb();
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  if (server && server.listening) server.close(done);
  else done();
});

describe('seed rows (migration 002)', () => {
  test('after migration there are exactly the five active ids (two seeds and the three rows of migration 010)', () => {
    const active = repo.listLocations();
    expect(active.map((l) => l.id).sort()).toEqual(ACTIVE_IDS);
    expect(active.every((l) => l.status === 'active')).toBe(true);
  });

  test('each seed row maps back to the matching config/locations.js entry (same keys, same order, same values, no assumed speed limit)', () => {
    for (const configLoc of HYDERABAD_LOCATIONS) {
      const legacy = repo.toLegacyLocation(repo.getLocation(configLoc.id));
      expect(Object.keys(legacy)).toEqual(Object.keys(configLoc));
      expect(legacy).toEqual(withoutAssumedLimit(configLoc));
    }
  });

  test('seed provenance: area type, area_centroid precision, verified false, named legacy source, active', () => {
    for (const id of SEED_IDS) {
      const rec = repo.getLocation(id);
      expect(rec.location_type).toBe('area');
      expect(rec.coordinate_precision).toBe('area_centroid');
      expect(rec.verified).toBe(false);
      expect(rec.coordinate_source).toBe(SEED_SOURCE);
      expect(rec.status).toBe(RETIRED_IDS.includes(id) ? 'retired' : 'active');
      expect(rec.geometry_type).toBe('point');
      expect(rec.geometry).toBeNull();
      expect(rec.verified_by).toBeNull();
      expect(rec.verified_at).toBeNull();
      expect(rec.created_at).toBe('2026-12-09T00:00:00.000Z');
      expect(rec.updated_at).toBe(seedUpdatedAt(id));
    }
  });
});

describe('migration safety (002 on a database that already has data)', () => {
  // Columns of locations that exist in 001. Pre-existing rows must keep these values exactly.
  const COLUMNS_001 = 'id, name, short_name, corridor, category, latitude, longitude, speed_limit_kmh, description, coordinate_provenance, verified';

  test('002 keeps pre-existing rows, keeps a pre-inserted hitec-city, and re-running migrate is a no-op', () => {
    const dir001 = tempDir('roadsense-l1-001-');
    fs.copyFileSync(MIGRATIONS_001, path.join(dir001, '001_init.sql'));
    const file = path.join(tempDir('roadsense-l1-db-'), 'migration.db');
    const db = new Database(file);
    try {
      expect(migrate(db, { migrationsDir: dir001 })).toEqual(['001']);

      // Rows that reference location ids, plus a custom location and a pre-inserted hitec-city with another name.
      db.prepare(
        `INSERT INTO locations (id, name, short_name, corridor, category, latitude, longitude, speed_limit_kmh, description, coordinate_provenance, verified)
         VALUES ('custom-road', 'Custom Road', 'Custom', 'Test corridor', 'Test category', 17.4, 78.4, 45, 'Custom test row', 'test provenance', 1)`
      ).run();
      db.prepare(
        `INSERT INTO locations (id, name, latitude, longitude, verified)
         VALUES ('hitec-city', 'Pre-existing HITEC Row', 17.1, 78.1, 0)`
      ).run();
      db.prepare(
        `INSERT INTO video_assets (id, original_filename, stored_filename, storage_path, container_ext, size_bytes, location_id, uploaded_at)
         VALUES ('vid-1', 'clip.mp4', 'stored-1.mp4', 'uploads/stored-1.mp4', '.mp4', 1024, 'hitec-city', '2026-12-09T10:00:00.000Z')`
      ).run();
      db.prepare(
        `INSERT INTO accident_records (id, location_id, source_id, source_name, period, location_precision, verification_status)
         VALUES ('acc-1', 'hitec-city', 'src-1', 'Test source', '2026', 'area', 'unverified')`
      ).run();
      db.prepare(
        `INSERT INTO risk_assessments (id, location_id, score, category, label, completeness_pct, missing_inputs_json, method_version, created_at)
         VALUES ('asm-1', 'hitec-city', NULL, NULL, 'Insufficient data', 0, '["traffic"]', 'test-v0', '2026-12-09T10:00:00.000Z')`
      ).run();

      const before = {
        locations: db.prepare(`SELECT ${COLUMNS_001} FROM locations ORDER BY id`).all(),
        video_assets: db.prepare('SELECT * FROM video_assets ORDER BY id').all(),
        accident_records: db.prepare('SELECT * FROM accident_records ORDER BY id').all(),
        risk_assessments: db.prepare('SELECT * FROM risk_assessments ORDER BY id').all()
      };

      // L4: migration 003 (accident_location_links) is also pending here; it does not touch the rows checked below.
      expect(migrate(db)).toEqual(['002', '003', '004', '005', '006', '009', '010']);

      const after = {
        locations: db.prepare(`SELECT ${COLUMNS_001} FROM locations ORDER BY id`).all(),
        video_assets: db.prepare('SELECT * FROM video_assets ORDER BY id').all(),
        accident_records: db.prepare('SELECT * FROM accident_records ORDER BY id').all(),
        risk_assessments: db.prepare('SELECT * FROM risk_assessments ORDER BY id').all()
      };

      // Every pre-existing row is unchanged in the columns that existed before 002.
      // before was captured before 004 ran, so it has no approach key; 004 gives every pre-existing row approach = null.
      expect(after.video_assets).toEqual(before.video_assets.map((row) => ({ ...row, approach: null })));
      expect(after.accident_records).toEqual(before.accident_records);
      expect(after.risk_assessments).toEqual(before.risk_assessments);
      const preExistingIds = before.locations.map((r) => r.id);
      expect(after.locations.filter((r) => preExistingIds.includes(r.id))).toEqual(before.locations);

      // The pre-inserted hitec-city keeps its name (INSERT OR IGNORE never overwrites). The other five seeds are added.
      const hitec = db.prepare("SELECT name, status, location_type FROM locations WHERE id = 'hitec-city'").get();
      expect(hitec).toEqual({ name: 'Pre-existing HITEC Row', status: 'active', location_type: 'area' });
      expect(db.prepare('SELECT COUNT(*) AS n FROM locations').get().n).toBe(1 + 1 + 5 + 3); // + the three rows of 010 (D98)

      // The custom location keeps its values and gets the new defaults.
      const custom = db.prepare('SELECT * FROM locations WHERE id = ?').get('custom-road');
      expect(custom.name).toBe('Custom Road');
      expect(custom.verified).toBe(1);
      expect(custom.location_type).toBe('area');
      expect(custom.geometry_type).toBe('point');
      expect(custom.geometry_json).toBeNull();
      expect(custom.coordinate_precision).toBe('unknown');
      expect(custom.coordinate_source).toBeNull();
      expect(custom.status).toBe('active');
      expect(custom.created_at).toBeNull();

      // Re-running is a no-op: no new versions, unchanged row counts.
      const counts = () =>
        ['locations', 'video_assets', 'accident_records', 'risk_assessments', 'schema_migrations'].map(
          (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n
        );
      const countsBefore = counts();
      expect(migrate(db)).toEqual([]);
      expect(counts()).toEqual(countsBefore);
      expect(listTables(db)).toContain('locations');
    } finally {
      db.close();
    }
  });
});

describe('Madhapur retirement (migration 006, D76)', () => {
  test('only the Madhapur row changes, and records that point to it are kept', () => {
    const dir = tempDir('roadsense-006-');
    const source = path.resolve(__dirname, '..', 'db', 'migrations');
    for (const name of fs.readdirSync(source).filter((f) => f < '006')) fs.copyFileSync(path.join(source, name), path.join(dir, name));
    const db = new Database(path.join(tempDir('roadsense-006-db-'), 'retire.db'));
    db.pragma('foreign_keys = ON');
    try {
      migrate(db, { migrationsDir: dir });
      db.prepare(
        `INSERT INTO video_assets (id, original_filename, stored_filename, storage_path, container_ext, size_bytes, location_id, uploaded_at)
         VALUES ('vid-m', 'clip.mp4', 'stored-m.mp4', 'uploads/stored-m.mp4', '.mp4', 1024, 'madhapur', '2026-12-09T10:00:00.000Z')`
      ).run();
      db.prepare(
        `INSERT INTO risk_assessments (id, location_id, score, category, label, completeness_pct, missing_inputs_json, method_version, created_at)
         VALUES ('asm-m', 'madhapur', NULL, NULL, 'Insufficient data', 0, '["traffic"]', 'test-v0', '2026-12-09T10:00:00.000Z')`
      ).run();
      const read = () => ({
        locations: db.prepare('SELECT * FROM locations ORDER BY id').all(),
        videos: db.prepare('SELECT * FROM video_assets').all(),
        assessments: db.prepare('SELECT * FROM risk_assessments').all()
      });
      const before = read();
      expect(migrate(db)).toEqual(['006', '009', '010']);
      const after = read();
      expect(after.videos).toEqual(before.videos);
      expect(after.assessments).toEqual(before.assessments);
      // 010 (D98) also retires three seeds and adds three rows; every other row is unchanged.
      const changedBy010 = ['gachibowli', 'kukatpally', 'punjagutta', ...NEW_IDS];
      const others = (rows) => rows.filter((l) => l.id !== 'madhapur' && !changedBy010.includes(l.id));
      expect(others(after.locations)).toEqual(others(before.locations));
      expect(after.locations.find((l) => l.id === 'madhapur').status).toBe('retired');
    } finally {
      db.close();
    }
  });

  test('Madhapur cannot be selected any more, but its record is still readable', () => {
    expect(repo.findActiveLocation('Madhapur')).toBeNull();
    expect(repo.isActiveLocationId('madhapur')).toBe(false);
    expect(repo.getLocation('madhapur').name).toBe('Madhapur (Mindspace / Durgam Cheruvu)');
  });

  test('the location-risk route no longer offers Madhapur', async () => {
    const risk = await request(app).get('/api/risk/location/madhapur');
    expect(risk.status).toBe(404);
  });
});

describe('createLocation', () => {
  test('a valid junction with a named source is inserted as proposed, not verified, point geometry', () => {
    const created = repo.createLocation(validJunction());
    expect(created.id).toBe('test-junction-a');
    expect(created.location_type).toBe('junction');
    expect(created.geometry_type).toBe('point');
    expect(created.geometry).toBeNull();
    expect(created.status).toBe('proposed');
    expect(created.verified).toBe(false);
    expect(created.coordinate_source).toBe('OSM node 123456, retrieved 2026-12-09');
    expect(created.coordinate_precision).toBe('approximate');
    expect(created.created_at).toEqual(created.updated_at);
    expect(repo.getLocation('test-junction-a')).toEqual(created);
  });

  test.each([
    ['a bad id format (upper case)', { id: 'Bad-Id' }],
    ['a bad id format (space)', { id: 'has space' }],
    ['a bad id format (leading hyphen)', { id: '-leading' }],
    ['a bad id format (trailing hyphen)', { id: 'trailing-' }],
    ['a bad id format (underscore)', { id: 'under_score' }],
    ['an id longer than 64 characters', { id: 'a'.repeat(65) }],
    ['a non-string id', { id: 42 }],
    ['a duplicate seed id', { id: 'hitec-city' }],
    ['a duplicate created id', { id: 'test-junction-a' }],
    ['a missing coordinate_source', { coordinate_source: undefined }],
    ['a blank coordinate_source', { coordinate_source: '   ' }],
    ['latitude out of range', { latitude: 91 }],
    ['longitude out of range', { longitude: -181 }],
    ['a non-finite latitude', { latitude: NaN }],
    ['a bad location_type', { location_type: 'village' }],
    ['a bad coordinate_precision', { coordinate_precision: 'guess' }],
    ['a missing coordinate_precision', { coordinate_precision: undefined }],
    ['a bad geometry_type', { geometry_type: 'circle' }],
    ['a bad status', { status: 'live' }],
    ['an empty name', { name: '' }],
    ['geometry on a point', { geometry: { type: 'LineString', coordinates: [[78.1, 17.1], [78.2, 17.2]] } }],
    ['verified true without verified_by/verified_at', { verified: true }],
    ['verified true with verified_by but no verified_at', { verified: true, verified_by: 'reviewer' }],
    ['verified true without a verification_note', { verified: true, verified_by: 'reviewer', verified_at: '2026-12-01T10:00:00.000Z' }],
    ['verified true with a blank verification_note', { verified: true, verified_by: 'reviewer', verified_at: '2026-12-01T10:00:00.000Z', verification_note: '  ' }],
    ['verified true with an unparseable verified_at', { verified: true, verified_by: 'reviewer', verified_at: 'yesterday', verification_note: 'survey' }],
    ['verified true with a future verified_at', { verified: true, verified_by: 'reviewer', verified_at: '2999-01-01T00:00:00.000Z', verification_note: 'survey' }],
    ['verified true with coordinate_precision unknown', { verified: true, verified_by: 'reviewer', verified_at: '2026-12-01T10:00:00.000Z', verification_note: 'survey', coordinate_precision: 'unknown' }],
    ['verified true with a legacy-seed coordinate_source', { verified: true, verified_by: 'reviewer', verified_at: '2026-12-01T10:00:00.000Z', verification_note: 'survey', coordinate_source: 'legacy seed (backend/config/locations.js); no named source recorded' }],
    ['verified_by given while verified is false', { verified_by: 'reviewer' }],
    ['verified_at given while verified is false', { verified_at: '2026-12-01T10:00:00.000Z' }]
  ])('rejects %s', (_label, overrides) => {
    // A fresh id that is never inserted, so each case fails only for its own reason.
    expect(() => repo.createLocation(validJunction({ id: 'test-reject-case', ...overrides }))).toThrow(Error);
    expect(repo.getLocation('test-reject-case')).toBeNull();
  });

  test('rejects an invalid LineString (one position)', () => {
    expect(() =>
      repo.createLocation(
        validJunction({
          id: 'test-bad-line',
          location_type: 'road_segment',
          geometry_type: 'line',
          geometry: { type: 'LineString', coordinates: [[78.1, 17.1]] }
        })
      )
    ).toThrow(/at least 2 positions/);
  });

  test('rejects an unclosed polygon ring', () => {
    expect(() =>
      repo.createLocation(
        validJunction({
          id: 'test-bad-poly',
          location_type: 'neighbourhood',
          geometry_type: 'polygon',
          geometry: {
            type: 'Polygon',
            coordinates: [[[78.1, 17.1], [78.2, 17.1], [78.2, 17.2], [78.15, 17.25]]]
          }
        })
      )
    ).toThrow(/closed/);
  });

  test('verified true with verified_by, a past verified_at and an evidence note is accepted', () => {
    const created = repo.createLocation(
      validJunction({ id: 'test-verified-at-create', verified: true, verified_by: 'reviewer-a', verified_at: '2026-12-01T10:00:00.000Z', verification_note: 'site survey photo set S-12' })
    );
    expect(created.verified).toBe(true);
    expect(created.verified_by).toBe('reviewer-a');
    expect(created.verified_at).toBe('2026-12-01T10:00:00.000Z');
    expect(created.verification_note).toBe('site survey photo set S-12');
  });

  test('a valid LineString round-trips its geometry object', () => {
    const geometry = { type: 'LineString', coordinates: [[78.35, 17.44], [78.36, 17.45], [78.37, 17.46]] };
    const created = repo.createLocation(
      validJunction({ id: 'test-line-a', location_type: 'road_segment', geometry_type: 'line', geometry })
    );
    expect(created.geometry).toEqual(geometry);
    expect(repo.getLocation('test-line-a').geometry).toEqual(geometry);
    expect(repo.getLocation('test-line-a').geometry_type).toBe('line');
  });

  test('a valid closed Polygon round-trips its geometry object', () => {
    const geometry = {
      type: 'Polygon',
      coordinates: [[[78.35, 17.44], [78.36, 17.44], [78.36, 17.45], [78.35, 17.45], [78.35, 17.44]]]
    };
    const created = repo.createLocation(
      validJunction({ id: 'test-poly-a', location_type: 'area', geometry_type: 'polygon', geometry })
    );
    expect(created.geometry).toEqual(geometry);
    expect(repo.getLocation('test-poly-a').geometry).toEqual(geometry);
  });
});

describe('stable ids and retirement', () => {
  test('retiring keeps the row, getLocation still resolves it, and it leaves the active lists', () => {
    repo.createLocation(validJunction({ id: 'test-stable-road', status: 'active', location_type: 'road_segment' }));
    expect(repo.listLocations().map((l) => l.id)).toContain('test-stable-road');

    const retired = repo.setLocationStatus('test-stable-road', 'retired');
    expect(retired.status).toBe('retired');

    expect(repo.getLocation('test-stable-road')).not.toBeNull();
    expect(repo.getLocation('test-stable-road').status).toBe('retired');
    expect(repo.listLocations().map((l) => l.id)).not.toContain('test-stable-road');
    expect(repo.listLocations({ status: 'all' }).map((l) => l.id)).toContain('test-stable-road');
    expect(repo.findActiveLocation('test-stable-road')).toBeNull();
    expect(repo.isActiveLocationId('test-stable-road')).toBe(false);
  });

  test('setLocationStatus rejects an invalid status and an unknown id', () => {
    expect(() => repo.setLocationStatus('test-stable-road', 'deleted')).toThrow(/status must be one of/);
    expect(() => repo.setLocationStatus('no-such-location', 'active')).toThrow(/Unknown location id/);
  });

  test('the module exports no delete function', () => {
    const names = Object.keys(repo);
    expect(names.filter((n) => /delete|remove|drop/i.test(n))).toEqual([]);
    expect(repo.deleteLocation).toBeUndefined();
  });

  test('getLocation is exact and case-sensitive and returns null for non-strings', () => {
    expect(repo.getLocation('HITEC City')).toBeNull();
    expect(repo.getLocation(null)).toBeNull();
    expect(repo.getLocation(undefined)).toBeNull();
    expect(repo.getLocation(42)).toBeNull();
  });
});

describe('markLocationVerified', () => {
  test('sets verified, verified_by and verified_at', () => {
    const updated = repo.markLocationVerified('test-junction-a', { verified_by: 'reviewer-b', verification_note: 'checked on map' });
    expect(updated.verified).toBe(true);
    expect(updated.verified_by).toBe('reviewer-b');
    expect(typeof updated.verified_at).toBe('string');
    expect(Number.isNaN(Date.parse(updated.verified_at))).toBe(false);
    expect(updated.verification_note).toBe('checked on map');
  });

  test('an empty verified_by throws', () => {
    expect(() => repo.markLocationVerified('test-junction-a', { verified_by: '' })).toThrow(/verified_by/);
    expect(() => repo.markLocationVerified('test-junction-a', { verified_by: '   ' })).toThrow(/verified_by/);
    expect(() => repo.markLocationVerified('test-junction-a', {})).toThrow(/verified_by/);
  });

  test('a missing or blank verification_note (evidence) throws and leaves the record unchanged', () => {
    const before = repo.getLocation('test-junction-a');
    expect(() => repo.markLocationVerified('test-junction-a', { verified_by: 'reviewer-c' })).toThrow(/verification_note/);
    expect(() => repo.markLocationVerified('test-junction-a', { verified_by: 'reviewer-c', verification_note: '  ' })).toThrow(/verification_note/);
    expect(repo.getLocation('test-junction-a')).toEqual(before);
  });

  test('re-verification replaces the note, verifier and time (no stale evidence is kept)', () => {
    const updated = repo.markLocationVerified('test-junction-a', { verified_by: 'reviewer-d', verification_note: 'second survey' });
    expect(updated.verified_by).toBe('reviewer-d');
    expect(updated.verification_note).toBe('second survey');
  });

  test('a legacy seed (no named coordinate source) cannot be verified', () => {
    const before = repo.getLocation('hitec-city');
    expect(() => repo.markLocationVerified('hitec-city', { verified_by: 'reviewer-e', verification_note: 'looked on a map' })).toThrow(/coordinate_source/);
    expect(repo.getLocation('hitec-city')).toEqual(before);
    expect(repo.getLocation('hitec-city').verified).toBe(false);
  });

  test('a retired location cannot be verified, and an unknown id throws', () => {
    repo.createLocation(validJunction({ id: 'test-retired-verify', name: 'Retired Verify' }));
    repo.setLocationStatus('test-retired-verify', 'retired');
    expect(() => repo.markLocationVerified('test-retired-verify', { verified_by: 'reviewer-f', verification_note: 'survey' })).toThrow(/retired/);
    expect(repo.getLocation('test-retired-verify').verified).toBe(false);
    expect(() => repo.markLocationVerified('no-such-location', { verified_by: 'reviewer-f', verification_note: 'survey' })).toThrow(/Unknown/);
  });
});

describe('compatibility lookups', () => {
  test('findActiveLocation matches id or short_name, case-insensitive and trimmed', () => {
    expect(repo.findActiveLocation('HITEC City').id).toBe('hitec-city');
    expect(repo.findActiveLocation('Hitec-City ').id).toBe('hitec-city');
    expect(repo.findActiveLocation('  MIYAPUR ').id).toBe('miyapur');
    expect(repo.findActiveLocation('Gachibowli')).toBeNull(); // retired by 010 (D98)
    expect(repo.findActiveLocation('kondapur')).toBeNull();
    expect(repo.findActiveLocation('')).toBeNull();
    expect(repo.findActiveLocation(null)).toBeNull();
  });

  test('findActiveLocation returns a full record (with boolean verified and geometry null)', () => {
    const rec = repo.findActiveLocation('hitec-city');
    expect(rec.verified).toBe(false);
    expect(rec.geometry).toBeNull();
    expect(rec.location_type).toBe('area');
  });

  test('isActiveLocationId keeps the registry false cases and is true for an active id', () => {
    expect(repo.isActiveLocationId('hitec-city')).toBe(true);
    for (const value of ['HITEC City', 'Hitec-City', '', null, undefined, 42, 'kondapur']) {
      expect(repo.isActiveLocationId(value)).toBe(false);
    }
  });
});

describe('routes backed by SQLite', () => {
  test('GET /api/locations returns total 5 and the active config entries in the same shape and order', async () => {
    const res = await request(app).get('/api/locations');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.total).toBe(5);
    expect(res.body.locations).toEqual(ACTIVE_CONFIG);
    res.body.locations.forEach((loc, i) => {
      expect(Object.keys(loc)).toEqual(Object.keys(ACTIVE_CONFIG[i]));
    });
  });

  test('POST /api/analyses with an unknown location_id still returns 400 Unknown location_id', async () => {
    const operator = userRepository.findByEmail(process.env.SEED_OPERATOR_EMAIL);
    const token = generateToken(operator);
    const res = await request(app)
      .post('/api/analyses')
      .set({ Authorization: `Bearer ${token}` })
      .field('location_id', 'nowhere-road')
      .attach('video', VALID_MP4, 'clip.mp4');
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Unknown location_id');
  });
});
