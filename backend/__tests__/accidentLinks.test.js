// backend/__tests__/accidentLinks.test.js
//
// Accident-record to location links (L4, D29, D66): the 500 m rule, confidence, migration 003, the linker
// (commit and relink), the real-mode lookup (period, pending, no score) and the HTTP route validation.
//
// ALL DATA IN THIS FILE IS SYNTHETIC: source "Synthetic Test Source", source_id "test-synthetic", reference
// "TEST-REF-0001", locations "Synthetic Test ...". Every point is placed far from the six seed locations
// (around 17.44-17.49 N, 78.35-78.50 E), so the seeds never link to these records. Every database lives in a
// fresh temp directory under os.tmpdir(); nothing is written under backend/data.

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const dbm = require('../db');
const mig = require('../db/migrate');
const accidentRecordRepository = require('../repositories/accidentRecordRepository');
const locationRepository = require('../repositories/locationRepository');
const accidentLinker = require('../services/accidentLinker');
const accidentHistory = require('../services/accidentHistoryService');
const importer = require('../scripts/importAccidents');

const MIGRATIONS_DIR = path.resolve(__dirname, '..', 'db', 'migrations');
const EARTH_R = 6371000;
const BASE_LAT = 17.0;
const BASE_LON = 78.0;
const WIDE_PERIOD = { from: '2023-01-01', to: '2024-12-31' };
const LIMITATION_PHRASE = 'not evidence that traffic in any video caused it';

/** A point this many metres due north of (lat, lon); haversine distance to the original point is `metres`. */
function offsetNorth(lat, metres) {
  return lat + (metres / EARTH_R) * (180 / Math.PI);
}

let tmpRoot;
let savedDbPath;
let savedDemoMode;
let dbCounter = 0;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roadsense-links-'));
  savedDbPath = process.env.DB_PATH;
  savedDemoMode = process.env.DEMO_MODE;
});

beforeEach(() => {
  dbm.closeDb();
  dbCounter += 1;
  process.env.DB_PATH = path.join(tmpRoot, `links-${dbCounter}.db`);
  delete process.env.DEMO_MODE;
});

afterEach(() => {
  dbm.closeDb();
});

afterAll(() => {
  dbm.closeDb();
  if (savedDbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = savedDbPath;
  if (savedDemoMode === undefined) delete process.env.DEMO_MODE;
  else process.env.DEMO_MODE = savedDemoMode;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---- helpers ------------------------------------------------------------------------------------------

/** A synthetic, normalised accident record (the shape the repository stores). */
function recordOf(key, overrides = {}) {
  const datePrecision = overrides.date_precision ?? 'date';
  return {
    id: `test-synthetic:${key}`,
    occurred_at: overrides.occurred_at ?? '2024-01-10',
    severity: overrides.severity ?? 'Slight',
    latitude: overrides.latitude === undefined ? BASE_LAT : overrides.latitude,
    longitude: overrides.longitude === undefined ? BASE_LON : overrides.longitude,
    attributes: {
      date_precision: datePrecision,
      named_location: null,
      notes: null,
      imported_at: '2026-12-17T00:00:00.000Z',
      import_file_sha256: 'test-sha256-placeholder',
      manifest: { source_id: 'test-synthetic' }
    },
    source_id: 'test-synthetic',
    source_name: 'Synthetic Test Source',
    source_url: 'TEST-REF-0001',
    licence: 'Synthetic test data (no licence)',
    period: JSON.stringify(WIDE_PERIOD),
    location_precision: overrides.location_precision ?? 'exact',
    verification_status: overrides.verification_status ?? 'verified_official'
  };
}

function insertOne(key, overrides) {
  return accidentRecordRepository.insertRecords([recordOf(key, overrides)]);
}

/** Creates a synthetic active location. Verified locations get the evidence fields that createLocation needs. */
function makeLocation(id, { lat = BASE_LAT, lon = BASE_LON, verified = false, precision = 'approximate' } = {}) {
  const input = {
    id,
    name: `Synthetic Test ${id}`,
    location_type: 'junction',
    latitude: lat,
    longitude: lon,
    coordinate_source: 'Synthetic Test Source',
    coordinate_precision: precision,
    status: 'active'
  };
  if (verified) {
    Object.assign(input, {
      verified: true,
      verified_by: 'synthetic-test-verifier',
      verified_at: '2026-12-01T00:00:00.000Z',
      verification_note: 'Synthetic test evidence'
    });
  }
  return locationRepository.createLocation(input);
}

function db() {
  return dbm.getDb();
}

function allLinks() {
  return db()
    .prepare('SELECT * FROM accident_location_links ORDER BY accident_record_id, location_id')
    .all();
}

function linkedIdsFor(locationId) {
  return allLinks()
    .filter((row) => row.location_id === locationId)
    .map((row) => row.accident_record_id)
    .sort();
}

function snapshotRows(table) {
  return db().prepare(`SELECT * FROM ${table} ORDER BY id`).all();
}

// ---- pure rule (no database) ---------------------------------------------------------------------------

describe('pure linking rule (services/accidentLinker.js)', () => {
  const location = (overrides = {}) => ({
    id: 'test-loc-pure',
    latitude: BASE_LAT,
    longitude: BASE_LON,
    verified: false,
    coordinate_precision: 'area_centroid',
    ...overrides
  });
  const record = { id: 'test-synthetic:PURE', latitude: BASE_LAT, longitude: BASE_LON };

  test('499 m from the registry point links; 501 m does not', () => {
    const near = { ...record, latitude: offsetNorth(BASE_LAT, 499) };
    const far = { ...record, latitude: offsetNorth(BASE_LAT, 501) };
    const linkedNear = accidentLinker.planLinksForRecord(near, [location()]);
    const linkedFar = accidentLinker.planLinksForRecord(far, [location()]);
    expect(linkedNear).toHaveLength(1);
    expect(linkedNear[0].distance_m).toBeCloseTo(499, 1);
    expect(linkedNear[0].method).toBe('distance_to_registry_point');
    expect(linkedFar).toEqual([]);
    expect(accidentLinker.LINK_RADIUS_M).toBe(500);
  });

  test('confidence is low while unverified or an area centroid; medium only when verified with a point precision', () => {
    expect(accidentLinker.linkConfidence(location({ verified: false, coordinate_precision: 'exact' }))).toBe('low');
    expect(accidentLinker.linkConfidence(location({ verified: true, coordinate_precision: 'area_centroid' }))).toBe('low');
    expect(accidentLinker.linkConfidence(location({ verified: true, coordinate_precision: 'exact' }))).toBe('medium');
    expect(accidentLinker.linkConfidence(location({ verified: true, coordinate_precision: 'approximate' }))).toBe('medium');
  });
});

// ---- migration 003 ------------------------------------------------------------------------------------

describe('migration 003 (accident_location_links)', () => {
  test('adds the STRICT table only, leaves existing rows unchanged, and enforces the foreign keys', () => {
    const migrationsDir = fs.mkdtempSync(path.join(tmpRoot, 'mig-'));
    fs.copyFileSync(path.join(MIGRATIONS_DIR, '001_init.sql'), path.join(migrationsDir, '001_init.sql'));
    fs.copyFileSync(path.join(MIGRATIONS_DIR, '002_location_model.sql'), path.join(migrationsDir, '002_location_model.sql'));

    const file = path.join(tmpRoot, 'migration-003.db');
    const raw = new Database(file);
    raw.pragma('foreign_keys = ON');
    try {
      mig.migrate(raw, { migrationsDir });
      raw.prepare(`
        INSERT INTO accident_records (id, location_id, occurred_at, severity, latitude, longitude, attributes_json,
          source_id, source_name, source_url, licence, period, location_precision, verification_status)
        VALUES ('test-synthetic:OLD-1', NULL, '2024-01-10', 'Slight', ?, ?, '{"date_precision":"date"}',
          'test-synthetic', 'Synthetic Test Source', 'TEST-REF-0001', 'Synthetic test data (no licence)',
          '{"from":"2023-01-01","to":"2024-12-31"}', 'exact', 'verified_official')
      `).run(BASE_LAT, BASE_LON);
      const before = {
        accidents: raw.prepare('SELECT * FROM accident_records ORDER BY id').all(),
        locations: raw.prepare('SELECT * FROM locations ORDER BY id').all()
      };

      expect(mig.migrate(raw)).toEqual(['003', '004', '005', '006', '009', '010']);

      const after = {
        accidents: raw.prepare('SELECT * FROM accident_records ORDER BY id').all(),
        locations: raw.prepare('SELECT * FROM locations ORDER BY id').all()
      };
      // 006 retires Madhapur and 010 retires Gachibowli, Kukatpally and Punjagutta (status and updated_at only)
      // and adds three new rows (D98); nothing else in the existing rows changes.
      const RETIRED_AT = { madhapur: '2026-12-18T00:00:00.000Z', gachibowli: '2026-12-21T00:00:00.000Z', kukatpally: '2026-12-21T00:00:00.000Z', punjagutta: '2026-12-21T00:00:00.000Z' };
      expect(after.accidents).toEqual(before.accidents);
      const NEW_IDS = ['khairatabad', 'kphb-colony', 'miyapur'];
      expect(after.locations.filter((l) => NEW_IDS.includes(l.id)).map((l) => l.id)).toEqual(NEW_IDS);
      expect(after.locations.filter((l) => !NEW_IDS.includes(l.id))).toEqual(before.locations.map((l) => (RETIRED_AT[l.id]
        ? { ...l, status: 'retired', updated_at: RETIRED_AT[l.id] }
        : l)));

      const tableSql = raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'accident_location_links'").get();
      expect(tableSql.sql).toMatch(/STRICT\s*;?\s*$/);
      expect(raw.prepare('SELECT COUNT(*) AS n FROM accident_location_links').get().n).toBe(0);

      // A link needs an existing record and an existing location.
      expect(() =>
        raw.prepare(`INSERT INTO accident_location_links (accident_record_id, location_id, method, distance_m, confidence, created_at)
          VALUES ('test-synthetic:NO-SUCH', 'hitec-city', 'distance_to_registry_point', 1, 'low', ?)`).run('2026-12-17T00:00:00.000Z')
      ).toThrow(/FOREIGN KEY/);
      expect(() =>
        raw.prepare(`INSERT INTO accident_location_links (accident_record_id, location_id, method, distance_m, confidence, created_at)
          VALUES ('test-synthetic:OLD-1', 'no-such-location', 'distance_to_registry_point', 1, 'low', ?)`).run('2026-12-17T00:00:00.000Z')
      ).toThrow(/FOREIGN KEY/);
    } finally {
      raw.close();
    }
  });
});

// ---- linking (the 500 m rule, end to end through the database) ---------------------------------------

describe('linkRecords: the 500 m rule and what is linked', () => {
  test('a record 499 m from a location is linked; a record 501 m away is not', () => {
    makeLocation('test-loc-a');
    insertOne('SYN-499', { latitude: offsetNorth(BASE_LAT, 499) });
    insertOne('SYN-501', { latitude: offsetNorth(BASE_LAT, 501) });

    const report = accidentLinker.linkRecords();

    expect(linkedIdsFor('test-loc-a')).toEqual(['test-synthetic:SYN-499']);
    expect(allLinks()[0].distance_m).toBeCloseTo(499, 1);
    expect(report.links_created).toBe(1);
  });

  test('named_place_only, area and coordinate-less records are never auto-linked', () => {
    makeLocation('test-loc-a');
    insertOne('SYN-NAMED', { location_precision: 'named_place_only' });
    insertOne('SYN-AREA', { location_precision: 'area' });
    insertOne('SYN-NOCOORD', { location_precision: 'exact', latitude: null, longitude: null });

    const report = accidentLinker.linkRecords();

    expect(allLinks()).toEqual([]);
    expect(report.links_created).toBe(0);
    expect(report.records_linkable).toBe(0);
  });

  test('confidence: unverified and area-centroid locations give low; a verified point location gives medium', () => {
    makeLocation('test-loc-unverified', { lat: BASE_LAT, precision: 'approximate' });
    makeLocation('test-loc-centroid', { lat: offsetNorth(BASE_LAT, 100), verified: true, precision: 'area_centroid' });
    makeLocation('test-loc-verified', { lat: offsetNorth(BASE_LAT, -200), verified: true, precision: 'exact' });
    insertOne('SYN-CONF');

    accidentLinker.linkRecords();

    const byLocation = Object.fromEntries(allLinks().map((row) => [row.location_id, row.confidence]));
    expect(byLocation).toEqual({
      'test-loc-unverified': 'low',
      'test-loc-centroid': 'low',
      'test-loc-verified': 'medium'
    });
  });

  test('a record about 300 m from two locations gets two links; the distinct record total stays 1', () => {
    makeLocation('test-loc-north', { lat: offsetNorth(BASE_LAT, 300) });
    makeLocation('test-loc-south', { lat: offsetNorth(BASE_LAT, -300) });
    insertOne('SYN-TWO', { verification_status: 'verified_official' });

    accidentLinker.linkRecords();

    expect(allLinks().map((row) => row.location_id)).toEqual(['test-loc-north', 'test-loc-south']);
    const distinct = accidentRecordRepository.listVerifiedRecordsDistinct({ statuses: ['verified_official'] });
    expect(distinct).toHaveLength(1);
    expect(distinct[0].linked_locations.map((l) => l.location_id).sort()).toEqual(['test-loc-north', 'test-loc-south']);
  });

  test('the source accident rows are unchanged by linking (location_id stays NULL)', () => {
    makeLocation('test-loc-a');
    insertOne('SYN-KEEP');
    const before = snapshotRows('accident_records');

    accidentLinker.linkRecords();

    expect(snapshotRows('accident_records')).toEqual(before);
    expect(snapshotRows('accident_records').every((row) => row.location_id === null)).toBe(true);
  });
});

// ---- relink -------------------------------------------------------------------------------------------

describe('relink adds missing links and deletes nothing', () => {
  test('missing links are added, existing and manual links are kept, a second run adds nothing', () => {
    makeLocation('test-loc-a');
    makeLocation('test-loc-b', { lat: offsetNorth(BASE_LAT, 300) });
    makeLocation('test-loc-c', { lat: 17.5 }); // about 55 km away: the linker never links R1 here
    insertOne('SYN-R1');
    accidentLinker.linkRecords();
    const firstLinks = allLinks();
    expect(firstLinks).toHaveLength(2); // R1 -> a and R1 -> b (300 m)

    // A manual admin link is never touched by the linker.
    accidentRecordRepository.insertLinks([
      {
        accident_record_id: 'test-synthetic:SYN-R1',
        location_id: 'test-loc-c',
        method: 'manual_admin',
        distance_m: null,
        confidence: 'low',
        created_by: 'synthetic-test-admin'
      }
    ]);
    expect(allLinks()).toHaveLength(3);

    insertOne('SYN-R2', { latitude: offsetNorth(BASE_LAT, 50) });
    const relink = accidentLinker.linkRecords();
    expect(relink.links_created).toBe(2); // R2 -> a and R2 -> b, both new
    expect(allLinks().length).toBe(5);

    // Simulate a missing link (a row removed outside the app), then relink restores exactly that link.
    db().prepare("DELETE FROM accident_location_links WHERE accident_record_id = ? AND location_id = ?")
      .run('test-synthetic:SYN-R2', 'test-loc-b');
    expect(allLinks().length).toBe(4);
    const restored = accidentLinker.linkRecords();
    expect(restored.links_created).toBe(1);
    expect(allLinks().length).toBe(5);

    const again = accidentLinker.linkRecords();
    expect(again.links_created).toBe(0);
    expect(again.links_already_present).toBe(again.links_planned);

    // The manual link survives, and every link from the first run is still there.
    const manual = allLinks().find((row) => row.method === 'manual_admin');
    expect(manual).toMatchObject({ accident_record_id: 'test-synthetic:SYN-R1', location_id: 'test-loc-c', created_by: 'synthetic-test-admin' });
    for (const row of firstLinks) {
      expect(allLinks()).toContainEqual(row);
    }
  });

  test('linkRecords with explicit ids links only those records and reports unknown ids', () => {
    makeLocation('test-loc-a');
    insertOne('SYN-X1');
    insertOne('SYN-X2');

    const report = accidentLinker.linkRecords(['test-synthetic:SYN-X1', 'test-synthetic:NOT-THERE']);

    expect(linkedIdsFor('test-loc-a')).toEqual(['test-synthetic:SYN-X1']);
    expect(report.missing_record_ids).toEqual(['test-synthetic:NOT-THERE']);
  });
});

// ---- importer: commit links, dry run does not --------------------------------------------------------

describe('importAccidents: links after --commit, none after a dry run', () => {
  const HEADER = 'source_record_id,occurred_at,date_precision,severity,location_precision,latitude,longitude,named_location,notes';
  const MANIFEST = {
    source_id: 'test-synthetic',
    source_name: 'Synthetic Test Source',
    source_reference: 'TEST-REF-0001',
    licence_or_permission: 'Synthetic test data (no licence)',
    period: WIDE_PERIOD,
    verification_status: 'verified_official'
  };

  function inputFiles(csvBody) {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'in-'));
    const csvPath = path.join(dir, 'records.csv');
    const manifestPath = path.join(dir, 'source.json');
    fs.writeFileSync(csvPath, csvBody, 'utf8');
    fs.writeFileSync(manifestPath, JSON.stringify(MANIFEST), 'utf8');
    return { csvPath, manifestPath };
  }

  test('a dry run writes no links; --commit creates the link for the point record and none for area', () => {
    makeLocation('test-loc-a');
    const csv = [
      HEADER,
      `SYN-IMP-1,2024-03-01,date,Serious,exact,${BASE_LAT.toFixed(6)},${BASE_LON.toFixed(6)},Synthetic Test Junction,`,
      'SYN-IMP-2,2024-04-01,date,Fatal,area,,,Synthetic Test Area,'
    ].join('\n') + '\n';

    const dry = importer.runImport({ ...inputFiles(csv), commit: false });
    expect(dry.links_created).toBeNull();
    expect(allLinks()).toEqual([]);

    const committed = importer.runImport({ ...inputFiles(csv), commit: true });
    expect(committed.inserted).toEqual(['test-synthetic:SYN-IMP-1', 'test-synthetic:SYN-IMP-2']);
    expect(committed.links_created).toBe(1);
    expect(committed.linking.records_linkable).toBe(1);
    expect(linkedIdsFor('test-loc-a')).toEqual(['test-synthetic:SYN-IMP-1']);
  });

  test('--relink (runRelink) links all linkable records and reports the count', () => {
    makeLocation('test-loc-a');
    insertOne('SYN-RL');

    const report = importer.runRelink();

    expect(report.mode).toBe('relink');
    expect(report.written).toBe(true);
    expect(report.links_created).toBe(1);
    expect(linkedIdsFor('test-loc-a')).toEqual(['test-synthetic:SYN-RL']);
  });
});

const CSV_HEADER = 'source_record_id,occurred_at,date_precision,severity,location_precision,latitude,longitude,named_location,notes';
const SYN_MANIFEST = {
  source_id: 'test-synthetic',
  source_name: 'Synthetic Test Source',
  source_reference: 'TEST-REF-0001',
  licence_or_permission: 'Synthetic test data (no licence)',
  period: WIDE_PERIOD,
  verification_status: 'verified_official'
};

/** Commits synthetic CSV rows through the real importer (so attributes are written as the importer writes them). */
function commitSynthetic(rows) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'commit-'));
  const csvPath = path.join(dir, 'records.csv');
  const manifestPath = path.join(dir, 'source.json');
  fs.writeFileSync(csvPath, [CSV_HEADER, ...rows].join('\n') + '\n', 'utf8');
  fs.writeFileSync(manifestPath, JSON.stringify(SYN_MANIFEST), 'utf8');
  return importer.runImport({ csvPath, manifestPath, commit: true });
}

// ---- real-mode lookup ---------------------------------------------------------------------------------

describe('getLocationAccidentHistory (real mode)', () => {
  beforeEach(() => {
    makeLocation('test-loc-a');
  });

  test('returns linked verified records within 500 m, with the link, the source labels and no score', () => {
    insertOne('SYN-H1', { severity: 'Serious', latitude: offsetNorth(BASE_LAT, 120) });
    accidentLinker.linkRecords();

    const result = accidentHistory.getLocationAccidentHistory('test-loc-a');

    expect(result.verification_status).toBe('verified_official');
    expect(result.is_official_verified).toBe(true);
    expect(result.scope).toBe('within_500_m');
    expect(result.source).toBe('Synthetic Test Source');
    expect(result.total_recorded_accidents).toBe(1);
    expect(result.counts_by_severity).toEqual({ Serious: 1 });
    expect(result.accidents).toHaveLength(1);
    expect(result.accidents[0].severity).toBe('Serious');
    expect(result.accidents[0].link).toEqual({
      method: 'distance_to_registry_point',
      distance_m: expect.any(Number),
      confidence: 'low'
    });
    expect(result.accidents[0].link.distance_m).toBeCloseTo(120, 1);
    expect(result).not.toHaveProperty('hotspot_metrics');
    expect(result).not.toHaveProperty('hotspot_score');
    expect(result.limitation).toContain(LIMITATION_PHRASE);
  });

  test('period filter is inclusive on both ends and counts a month record across its whole month', () => {
    insertOne('P-A', { occurred_at: '2023-12-31' });
    insertOne('P-B', { occurred_at: '2024-01-01' });
    insertOne('P-C', { occurred_at: '2024-02', date_precision: 'month' });
    insertOne('P-D', { occurred_at: '2024-03-01' });
    insertOne('P-E', { occurred_at: '2024-02-29' });
    accidentLinker.linkRecords();

    const inPeriod = accidentHistory.getLocationAccidentHistory('test-loc-a', {
      from: '2024-01-01',
      to: '2024-02-29'
    });
    expect(inPeriod.accidents.map((r) => r.id).sort()).toEqual([
      'test-synthetic:P-B',
      'test-synthetic:P-C',
      'test-synthetic:P-E'
    ]);
    expect(inPeriod.period).toEqual({ from: '2024-01-01', to: '2024-02-29' });

    const fromOnly = accidentHistory.getLocationAccidentHistory('test-loc-a', { from: '2024-03-01' });
    expect(fromOnly.accidents.map((r) => r.id)).toEqual(['test-synthetic:P-D']);

    const toOnly = accidentHistory.getLocationAccidentHistory('test-loc-a', { to: '2023-12-31' });
    expect(toOnly.accidents.map((r) => r.id)).toEqual(['test-synthetic:P-A']);

    const emptyPeriod = accidentHistory.getLocationAccidentHistory('test-loc-a', { from: '2030-01-01', to: '2030-12-31' });
    expect(emptyPeriod.total_recorded_accidents).toBe(0);
    expect(emptyPeriod.verification_status).toBe('no_verified_data');
    expect(emptyPeriod.note).toMatch(/requested period/);
  });

  test('pending records are excluded unless includePending is set', () => {
    insertOne('P-PENDING', { verification_status: 'pending_verification' });
    insertOne('P-OFFICIAL');
    accidentLinker.linkRecords();

    const defaultView = accidentHistory.getLocationAccidentHistory('test-loc-a');
    expect(defaultView.accidents.map((r) => r.id)).toEqual(['test-synthetic:P-OFFICIAL']);
    expect(defaultView.is_official_verified).toBe(true);

    const withPending = accidentHistory.getLocationAccidentHistory('test-loc-a', { includePending: true });
    expect(withPending.accidents.map((r) => r.id).sort()).toEqual(['test-synthetic:P-OFFICIAL', 'test-synthetic:P-PENDING']);
    expect(withPending.verification_status).toBe('includes_pending_verification');
    expect(withPending.is_official_verified).toBe(false);
  });

  test('a datetime record is judged on the day as written in the source, not its UTC day', () => {
    // 2024-03-01T00:30+05:30 is stored as 2024-02-29T19:00Z; 2024-04-01T01:00+05:30 is stored as 2024-03-31T19:30Z.
    commitSynthetic([
      `DT-IN,2024-03-01T00:30:00+05:30,datetime,Serious,exact,${BASE_LAT.toFixed(6)},${BASE_LON.toFixed(6)},Synthetic Test,`,
      `DT-OUT,2024-04-01T01:00:00+05:30,datetime,Slight,exact,${BASE_LAT.toFixed(6)},${BASE_LON.toFixed(6)},Synthetic Test,`
    ]);
    const ids = (query) => accidentHistory.getLocationAccidentHistory('test-loc-a', query).accidents.map((r) => r.id);

    expect(db().prepare("SELECT occurred_at FROM accident_records WHERE id = 'test-synthetic:DT-IN'").get().occurred_at)
      .toBe('2024-02-29T19:00:00.000Z');
    expect(ids({ from: '2024-03-01', to: '2024-03-31' })).toEqual(['test-synthetic:DT-IN']);
    expect(ids({ from: '2024-03-01' }).sort()).toEqual(['test-synthetic:DT-IN', 'test-synthetic:DT-OUT']);
    expect(ids({ to: '2024-02-29' })).toEqual([]); // the UTC day would have matched; the written day does not
    expect(ids({ to: '2024-03-31' })).toEqual(['test-synthetic:DT-IN']); // DT-OUT's UTC day is 2024-03-31 but written 2024-04-01
  });

  test('the listing includes unlinked verified records; the total is the distinct count (2)', () => {
    makeLocation('test-loc-north', { lat: offsetNorth(BASE_LAT, 300) });
    insertOne('LIST-TWO'); // at test-loc-a (0 m) and test-loc-north (300 m): two links, one record
    insertOne('LIST-NP', { location_precision: 'named_place_only' }); // never linked
    accidentLinker.linkRecords();

    const listing = accidentHistory.getAccidentListing();
    expect(listing.total_accidents).toBe(2);
    expect(listing.accidents).toHaveLength(2);
    const np = listing.accidents.find((r) => r.id === 'test-synthetic:LIST-NP');
    expect(np.linked_locations).toEqual([]);
    const two = listing.accidents.find((r) => r.id === 'test-synthetic:LIST-TWO');
    expect(two.linked_locations.map((l) => l.location_id).sort()).toEqual(['test-loc-a', 'test-loc-north']);
  });

  test('a link to a location retired later is kept and listed with status retired', () => {
    makeLocation('test-loc-old', { lat: offsetNorth(BASE_LAT, 200) });
    insertOne('RET-1');
    accidentLinker.linkRecords();
    locationRepository.setLocationStatus('test-loc-old', 'retired');

    expect(allLinks().some((row) => row.location_id === 'test-loc-old')).toBe(true);
    const rec = accidentHistory.getAccidentListing().accidents.find((r) => r.id === 'test-synthetic:RET-1');
    expect(rec.linked_locations.find((l) => l.location_id === 'test-loc-old').status).toBe('retired');
  });

  test('an invalid period (from after to) is rejected with a HistoryQueryError', () => {
    expect(() =>
      accidentHistory.getLocationAccidentHistory('test-loc-a', { from: '2024-03-01', to: '2024-01-01' })
    ).toThrow(accidentHistory.HistoryQueryError);
  });

  test('no linked records gives the honest empty result (no score)', () => {
    const result = accidentHistory.getLocationAccidentHistory('test-loc-a');
    expect(result).toMatchObject({
      verification_status: 'no_verified_data',
      is_official_verified: false,
      total_recorded_accidents: 0,
      accidents: [],
      note: 'no records in local store — not evidence of low risk'
    });
    expect(result).not.toHaveProperty('hotspot_metrics');
  });

  test('listing counts DISTINCT records: several link rows per record still give one count per record', () => {
    makeLocation('test-loc-north', { lat: offsetNorth(BASE_LAT, 300) });
    makeLocation('test-loc-south', { lat: offsetNorth(BASE_LAT, -300) });
    insertOne('L-TWO'); // on the test-loc-a point, and 300 m from north and from south: three links
    insertOne('L-ONE', { latitude: offsetNorth(BASE_LAT, -10) });
    accidentLinker.linkRecords();

    const linkRows = allLinks().length;
    expect(linkRows).toBeGreaterThan(2);

    const listing = accidentHistory.getAccidentListing();
    expect(listing.total_accidents).toBe(2);
    expect(listing.accidents).toHaveLength(2);
    const two = listing.accidents.find((r) => r.id === 'test-synthetic:L-TWO');
    expect(two.linked_locations.map((l) => l.location_id)).toEqual(
      expect.arrayContaining(['test-loc-a', 'test-loc-north', 'test-loc-south'])
    );
    // Link rows across the listing equal the link rows in the table: nothing is lost or invented.
    expect(listing.accidents.reduce((n, r) => n + r.linked_locations.length, 0)).toBe(linkRows);
    expect(listing.is_official_verified).toBe(true);
  });
});

// ---- HTTP route: query validation and real-mode results -------------------------------------------------

describe('GET /api/accidents/historical/:locationId (route)', () => {
  const request = require('supertest');
  const { app, server } = require('../server');

  afterAll((done) => {
    if (server && server.listening) server.close(done);
    else done();
  });

  beforeEach(() => {
    makeLocation('test-loc-a');
    insertOne('ROUTE-1', { occurred_at: '2024-01-15' });
    insertOne('ROUTE-2', { occurred_at: '2024-05-15', latitude: offsetNorth(BASE_LAT, 80) });
    accidentLinker.linkRecords();
  });

  test('a valid period returns only the records inside it', async () => {
    const res = await request(app).get('/api/accidents/historical/test-loc-a?from=2024-01-01&to=2024-01-31');
    expect(res.status).toBe(200);
    expect(res.body.accidents.map((r) => r.id)).toEqual(['test-synthetic:ROUTE-1']);
    expect(res.body.period).toEqual({ from: '2024-01-01', to: '2024-01-31' });
    expect(res.body.is_official_verified).toBe(true);
  });

  test('no period returns every linked verified record for the location', async () => {
    const res = await request(app).get('/api/accidents/historical/test-loc-a');
    expect(res.status).toBe(200);
    expect(res.body.total_recorded_accidents).toBe(2);
    expect(res.body.period).toBeNull();
  });

  test('a malformed or impossible date gives 400 with a clear message', async () => {
    const badInputs = [
      '?from=2024-13-01',
      '?from=2024-02-30',
      '?from=abc',
      '?to=01-01-2024',
      '?from=',
      '?from=2024-01-01&from=2024-01-02'
    ];
    for (const query of badInputs) {
      const res = await request(app).get(`/api/accidents/historical/test-loc-a${query}`);
      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(res.body.message).toMatch(/YYYY-MM-DD|must not be after/);
    }
  });

  test('from after to gives 400', async () => {
    const res = await request(app).get('/api/accidents/historical/test-loc-a?from=2024-06-01&to=2024-01-01');
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('from must not be after to');
  });

  test('the listing counts distinct linked records', async () => {
    const res = await request(app).get('/api/accidents/historical');
    expect(res.status).toBe(200);
    expect(res.body.verification_status).toBe('verified_official');
    expect(res.body.total_accidents).toBe(2);
  });

  test('listing store error gives 503 with no internal detail', async () => {
    const spy = jest.spyOn(accidentRecordRepository, 'listVerifiedRecordsDistinct').mockImplementation(() => {
      throw new Error('unable to open database file');
    });
    try {
      const res = await request(app).get('/api/accidents/historical');
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ success: false, error: 'Service Unavailable', message: 'Accident record store unavailable.' });
      expect(JSON.stringify(res.body)).not.toContain('unable to open');
    } finally {
      spy.mockRestore();
    }
  });

  test('risk route Corridor Historical Context row: linked records are context only; none keeps the old text', async () => {
    const providers = jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('api.open-meteo.com')) {
        return new Response(JSON.stringify({
          current: { temperature_2m: 28.5, relative_humidity_2m: 60, precipitation: 0, weather_code: 3, wind_speed_10m: 10, visibility: 10000 }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new TypeError('fetch failed');
    });
    try {
      makeLocation('test-loc-empty', { lat: 17.2 });

      const linkedRes = await request(app).get('/api/risk/location/test-loc-a?refresh=true');
      expect(linkedRes.status).toBe(200);
      const linkedRow = linkedRes.body.data_provenance_audit.find((r) => r.feature === 'Corridor Historical Context');
      expect(linkedRow.value).toBe('2 reported accidents within 500 m (nearby matches, low confidence; context only — not used in any risk score)');
      expect(linkedRow.provenance).toBe('RETRIEVED_REFERENCE_RECORDS');
      expect(linkedRow.status).toBe('CONTEXT_ONLY');
      expect(linkedRes.body.risk_assessment).toBeNull();

      const emptyRes = await request(app).get('/api/risk/location/test-loc-empty?refresh=true');
      const emptyRow = emptyRes.body.data_provenance_audit.find((r) => r.feature === 'Corridor Historical Context');
      expect(emptyRow.value).toBe('No individual accident records for this location');
      expect(emptyRow.provenance).toBe('NO_VERIFIED_DATA');
      expect(emptyRow.status).toBe('MISSING_NOT_FABRICATED');
    } finally {
      providers.mockRestore();
    }
  });

  test('DEMO_MODE has no effect (D87): no fixture is served and a malformed period still gives 400', async () => {
    process.env.DEMO_MODE = 'true';
    const ok = await request(app).get('/api/accidents/historical/hitec-city');
    expect(ok.status).toBe(200);
    expect(ok.body.verification_status).not.toBe('demo_fixture');
    expect(ok.body).not.toHaveProperty('hotspot_metrics');

    const bad = await request(app).get('/api/accidents/historical/hitec-city?from=2024-99-99');
    expect(bad.status).toBe(400);
  });
});
