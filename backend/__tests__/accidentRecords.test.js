// backend/__tests__/accidentRecords.test.js
//
// Accident records with provenance (T4.2): the CSV reader, importer validation, dry run and commit,
// duplicates and conflicts, the proximity lookup, and the DEMO_MODE gate.
//
// ALL DATA IN THIS FILE IS SYNTHETIC: source_id "test-synthetic", names "Synthetic Test ...", reference
// "TEST-REF-0001". No row here describes a real accident. Every database and input file lives in a fresh
// temp directory under os.tmpdir(); nothing is written under backend/data.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseCsv } = require('../utils/csv');
const dbm = require('../db');
const repo = require('../repositories/accidentRecordRepository');
const importer = require('../scripts/importAccidents');
const accidentHistory = require('../services/accidentHistoryService');

const HEADER = 'source_record_id,occurred_at,date_precision,severity,location_precision,latitude,longitude,named_location,notes';

const SYNTHETIC_MANIFEST = {
  source_id: 'test-synthetic',
  source_name: 'Synthetic Test Source',
  source_reference: 'TEST-REF-0001',
  licence_or_permission: 'Synthetic test data (no licence)',
  period: { from: '2024-01-01', to: '2024-12-31' },
  verification_status: 'verified_official'
};

// Period wide enough for the date-filter fixtures below.
const WIDE_MANIFEST = { ...SYNTHETIC_MANIFEST, period: { from: '2023-01-01', to: '2024-12-31' } };

const VALID_ROWS = [
  // datetime with a time zone; the notes contain a comma and doubled quotes
  'SYN-001,2024-03-01T08:30:00+05:30,datetime,Serious,exact,17.4400,78.3800,Synthetic Test Junction,"Synthetic note, with a comma and ""quotes"""',
  // date; named location contains a comma and is quoted
  'SYN-002,2024-05-10,date,Slight,approximate,17.4450,78.3850,"Synthetic Test Junction, North Arm",',
  // month, area precision, no coordinates
  'SYN-003,2024-06,month,Fatal,area,,,Synthetic Test Area,',
  // named place only; the notes span two lines inside quotes
  'SYN-004,2024-07-01,date,Slight,named_place_only,,,Synthetic Test Lane,"Two lines\nof notes"'
];

let tmpRoot;
let savedDbPath;
let savedDemoMode;
let dbCounter = 0;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roadsense-accidents-'));
  savedDbPath = process.env.DB_PATH;
  savedDemoMode = process.env.DEMO_MODE;
});

beforeEach(() => {
  dbm.closeDb();
  dbCounter += 1;
  // A new database per test, so no test sees another test's rows. The file does not exist until a commit.
  process.env.DB_PATH = path.join(tmpRoot, `case-${dbCounter}.db`);
  delete process.env.DEMO_MODE;
});

afterAll(() => {
  dbm.closeDb();
  if (savedDbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = savedDbPath;
  if (savedDemoMode === undefined) delete process.env.DEMO_MODE;
  else process.env.DEMO_MODE = savedDemoMode;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---- helpers -------------------------------------------------------------------------------------

function csvOf(...lines) {
  return [HEADER, ...lines].join('\n') + '\n';
}

function inputFiles(csvBody, manifest = SYNTHETIC_MANIFEST, { manifestText } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'in-'));
  const csvPath = path.join(dir, 'records.csv');
  const manifestPath = path.join(dir, 'source.json');
  fs.writeFileSync(csvPath, csvBody, 'utf8');
  fs.writeFileSync(manifestPath, manifestText ?? JSON.stringify(manifest), 'utf8');
  return { csvPath, manifestPath };
}

function dryRun(csvBody, manifest = SYNTHETIC_MANIFEST) {
  return importer.runImport({ ...inputFiles(csvBody, manifest), commit: false });
}

function commit(csvBody, manifest = SYNTHETIC_MANIFEST) {
  return importer.runImport({ ...inputFiles(csvBody, manifest), commit: true });
}

function countRows() {
  return dbm.getDb().prepare('SELECT COUNT(*) AS n FROM accident_records').get().n;
}

function directRecord(id, latitude) {
  return {
    id,
    location_id: null,
    occurred_at: '2024-03-01',
    severity: 'Slight',
    latitude,
    longitude: 78.38,
    attributes: { date_precision: 'date', manifest: { source_id: 'test-synthetic' } },
    source_id: 'test-synthetic',
    source_name: 'Synthetic Test Source',
    source_url: 'TEST-REF-0001',
    licence: 'Synthetic test data (no licence)',
    period: '{"from":"2024-01-01","to":"2024-12-31"}',
    location_precision: 'exact',
    verification_status: 'verified_official'
  };
}

// ---- CSV reader (utils/csv.js) -------------------------------------------------------------------

describe('CSV reader (utils/csv.js)', () => {
  test('quoted fields keep commas, doubled quotes and line breaks as data', () => {
    const rows = parseCsv('a,"b, c","say ""hi""","line1\nline2",d\n');
    expect(rows).toEqual([{ line: 1, fields: ['a', 'b, c', 'say "hi"', 'line1\nline2', 'd'] }]);
  });

  test('an empty quoted field is kept as an empty string', () => {
    expect(parseCsv('a,"",c\n')).toEqual([{ line: 1, fields: ['a', '', 'c'] }]);
  });

  test('CRLF and LF both end records, a BOM is removed, blank lines are skipped, line numbers are physical', () => {
    const rows = parseCsv('﻿x,y\r\n\r\n1,2\n   \n3,"4"\r\n');
    expect(rows).toEqual([
      { line: 1, fields: ['x', 'y'] },
      { line: 3, fields: ['1', '2'] },
      { line: 5, fields: ['3', '4'] }
    ]);
  });

  test('malformed CSV throws with a clear reason', () => {
    expect(() => parseCsv('a,b\n"open,1\n')).toThrow('unterminated quoted field');
    expect(() => parseCsv('a,b\nx"y,1\n')).toThrow('line 2');
    expect(() => parseCsv('a,"b"c\n')).toThrow('after a closing quote');
  });
});

// ---- importer: accepted rows and provenance ------------------------------------------------------

describe('importer: valid rows and provenance', () => {
  test('dry run accepts the four synthetic rows, with their lines, and reports what would be inserted', () => {
    const report = dryRun(csvOf(...VALID_ROWS));
    expect(report.mode).toBe('dry_run');
    expect(report.written).toBe(false);
    expect(report.accepted).toBe(4);
    expect(report.rejected_count).toBe(0);
    expect(report.would_insert).toEqual([
      'test-synthetic:SYN-001',
      'test-synthetic:SYN-002',
      'test-synthetic:SYN-003',
      'test-synthetic:SYN-004'
    ]);
    expect(report.inserted).toEqual([]);
    expect(report.import_file_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test('commit stores provenance: location_id NULL, manifest mapping, normalised date, CSV quoting kept', () => {
    const report = commit(csvOf(...VALID_ROWS));
    expect(report.written).toBe(true);
    expect(report.inserted).toHaveLength(4);
    expect(countRows()).toBe(4);

    const r1 = repo.getRecord('test-synthetic:SYN-001');
    expect(r1.location_id).toBeNull();
    expect(r1.occurred_at).toBe('2024-03-01T03:00:00.000Z'); // 08:30 at +05:30, stored as UTC
    expect(r1.severity).toBe('Serious');
    expect(r1.latitude).toBe(17.44);
    expect(r1.longitude).toBe(78.38);
    expect(r1.source_id).toBe('test-synthetic');
    expect(r1.source_name).toBe('Synthetic Test Source');
    expect(r1.source_url).toBe('TEST-REF-0001'); // manifest source_reference
    expect(r1.licence).toBe('Synthetic test data (no licence)'); // manifest licence_or_permission
    expect(r1.period).toEqual({ from: '2024-01-01', to: '2024-12-31' }); // JSON text in the period column
    expect(r1.location_precision).toBe('exact');
    expect(r1.verification_status).toBe('verified_official');
    expect(r1.attributes.date_precision).toBe('datetime');
    expect(r1.attributes.named_location).toBe('Synthetic Test Junction');
    expect(r1.attributes.notes).toBe('Synthetic note, with a comma and "quotes"');
    expect(r1.attributes.manifest.source_reference).toBe('TEST-REF-0001');
    expect(r1.attributes.import_file_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof r1.attributes.imported_at).toBe('string');

    expect(repo.getRecord('test-synthetic:SYN-002').attributes.named_location).toBe('Synthetic Test Junction, North Arm');
    const r3 = repo.getRecord('test-synthetic:SYN-003');
    expect(r3.occurred_at).toBe('2024-06');
    expect(r3.attributes.date_precision).toBe('month');
    expect(r3.latitude).toBeNull();
    expect(r3.longitude).toBeNull();
    expect(repo.getRecord('test-synthetic:SYN-004').attributes.notes).toBe('Two lines\nof notes');
  });

  test('a record with no provenance manifest field is refused before any write (manifest is required)', () => {
    for (const field of ['source_reference', 'licence_or_permission', 'source_name', 'source_id', 'period', 'verification_status']) {
      const manifest = { ...SYNTHETIC_MANIFEST };
      delete manifest[field];
      expect(() => dryRun(csvOf(VALID_ROWS[0]), manifest)).toThrow(importer.ImportInputError);
    }
  });
});

// ---- importer: occurred_at must overlap the manifest period --------------------------------------

describe('importer: occurred_at must overlap the manifest period (outside_manifest_period)', () => {
  // SYNTHETIC_MANIFEST.period is 2024-01-01 to 2024-12-31 (inclusive).
  const periodRow = (id, occurred, precision) => `${id},${occurred},${precision},Slight,area,,,Synthetic Test Area,`;

  test.each([
    ['inside the period', '2024-06-15', 'date', true],
    ['on the first day (inclusive)', '2024-01-01', 'date', true],
    ['on the last day (inclusive)', '2024-12-31', 'date', true],
    ['one day before the first day', '2023-12-31', 'date', false],
    ['one day after the last day', '2025-01-01', 'date', false],
    ['datetime inside the period', '2024-06-15T10:00:00+05:30', 'datetime', true],
    ['month overlapping the period (last month)', '2024-12', 'month', true],
    ['month entirely after the period', '2025-01', 'month', false],
    ['month entirely before the period', '2023-12', 'month', false]
  ])('%s → accepted: %s', (_label, occurred, precision, accepted) => {
    const report = dryRun(csvOf(periodRow('SYN-PERIOD', occurred, precision)));
    if (accepted) {
      expect(report.accepted).toBe(1);
      expect(report.rejected_count).toBe(0);
    } else {
      expect(report.accepted).toBe(0);
      expect(report.rejected_rows[0]).toEqual(expect.objectContaining({ line: 2, reasons: ['outside_manifest_period'] }));
    }
  });

  test('datetime is judged on the date as written with its own offset, not on the UTC date', () => {
    const manifest = { ...SYNTHETIC_MANIFEST, period: { from: '2024-03-01', to: '2024-03-31' } };
    const report = dryRun(csvOf(
      // 02:00 on 1 March at +05:30 is 29 February in UTC; the written date 2024-03-01 is inside the period.
      periodRow('SYN-DT-START', '2024-03-01T02:00:00+05:30', 'datetime'),
      // 23:30 on 31 March at +05:30 is still 31 March in UTC; inside the period.
      periodRow('SYN-DT-END', '2024-03-31T23:30:00+05:30', 'datetime'),
      // 01:00 on 1 April at +05:30: the written date is 2024-04-01, outside the period.
      periodRow('SYN-DT-AFTER', '2024-04-01T01:00:00+05:30', 'datetime')
    ), manifest);
    expect(report.would_insert).toEqual(['test-synthetic:SYN-DT-START', 'test-synthetic:SYN-DT-END']);
    expect(report.rejected_rows).toEqual([
      { line: 4, source_record_id: 'SYN-DT-AFTER', reasons: ['outside_manifest_period'] }
    ]);
  });

  test('month precision is checked as the whole month: a partly overlapping month is accepted', () => {
    const manifest = { ...SYNTHETIC_MANIFEST, period: { from: '2024-03-15', to: '2024-06-10' } };
    const report = dryRun(csvOf(
      periodRow('SYN-M-MAR', '2024-03', 'month'),
      periodRow('SYN-M-JUN', '2024-06', 'month'),
      periodRow('SYN-M-FEB', '2024-02', 'month'),
      periodRow('SYN-M-JUL', '2024-07', 'month')
    ), manifest);
    expect(report.rejected_rows.map((r) => [r.source_record_id, r.reasons])).toEqual([
      ['SYN-M-FEB', ['outside_manifest_period']],
      ['SYN-M-JUL', ['outside_manifest_period']]
    ]);
    expect(report.would_insert).toEqual(['test-synthetic:SYN-M-MAR', 'test-synthetic:SYN-M-JUN']);
  });
});

// ---- importer: every rejection reason ------------------------------------------------------------

describe('importer: rejected rows are listed with a line and a reason, never filled in', () => {
  const REJECTION_CASES = [
    ['missing source_record_id', ',2024-03-01,date,Slight,exact,17.44,78.38,,', 'missing_source_record_id'],
    ['missing severity', 'SYN-R2,2024-03-01,date,,exact,17.44,78.38,,', 'missing_severity'],
    ['invalid date_precision', 'SYN-R3,2024-03-01,weekly,Slight,exact,17.44,78.38,,', 'invalid_date_precision'],
    ['missing date_precision', 'SYN-R4,2024-03-01,,Slight,exact,17.44,78.38,,', 'missing_date_precision'],
    ['missing occurred_at', 'SYN-R5,,date,Slight,exact,17.44,78.38,,', 'missing_occurred_at'],
    ['impossible calendar date', 'SYN-R6,2024-02-30,date,Slight,exact,17.44,78.38,,', 'invalid_occurred_at'],
    ['datetime without a time zone', 'SYN-R7,2024-03-01T08:30:00,datetime,Slight,exact,17.44,78.38,,', 'invalid_occurred_at'],
    ['date precision conflicts with a date-only value', 'SYN-R8,2024-03-01,datetime,Slight,exact,17.44,78.38,,', 'date_precision_mismatch'],
    ['invalid location_precision', 'SYN-R9,2024-03-01,date,Slight,rough,17.44,78.38,,', 'invalid_location_precision'],
    ['missing location_precision', 'SYN-R10,2024-03-01,date,Slight,,17.44,78.38,,', 'missing_location_precision'],
    ['latitude out of range', 'SYN-R11,2024-03-01,date,Slight,exact,91.0,78.38,,', 'invalid_latitude'],
    ['longitude not a number', 'SYN-R12,2024-03-01,date,Slight,exact,17.44,seventy,,', 'invalid_longitude'],
    ['only one coordinate given', 'SYN-R13,2024-03-01,date,Slight,approximate,17.44,,Synthetic Test Junction,', 'incomplete_coordinates'],
    ['no coordinates and no named location', 'SYN-R14,2024-03-01,date,Slight,area,,,,', 'missing_location'],
    ['exact precision without coordinates', 'SYN-R15,2024-03-01,date,Slight,exact,,,Synthetic Test Junction,', 'coordinates_required_for_precision'],
    ['too few columns', 'SYN-R16,2024-03-01,date,Slight,exact,17.44,78.38,Synthetic Test Junction', 'wrong_column_count'],
    ['too many columns', 'SYN-R17,2024-03-01,date,Slight,exact,17.44,78.38,Synthetic Test Junction,,extra', 'wrong_column_count']
  ];

  test.each(REJECTION_CASES)('%s → %s', (_label, row, reason) => {
    const report = dryRun(csvOf(row));
    expect(report.accepted).toBe(0);
    expect(report.rejected_count).toBe(1);
    expect(report.rejected_rows[0]).toEqual(expect.objectContaining({ line: 2, reasons: [reason] }));
  });

  test('a rejected row does not stop the valid rows: report lists the line and the rows are kept', () => {
    const report = dryRun(csvOf(VALID_ROWS[0], 'SYN-BAD,2024-03-01,date,,exact,17.44,78.38,,', VALID_ROWS[2]));
    expect(report.accepted).toBe(2);
    expect(report.rejected_rows).toEqual([
      { line: 3, source_record_id: 'SYN-BAD', reasons: ['missing_severity'] }
    ]);
  });

  test('duplicate ids inside one file: every copy is rejected with duplicate_id_in_file, and nothing is written', () => {
    const report = commit(csvOf(
      'SYN-DUP,2024-03-01,date,Slight,area,,,Synthetic Test Area,',
      'SYN-DUP,2024-03-02,date,Slight,area,,,Synthetic Test Area,'
    ));
    expect(report.accepted).toBe(0);
    expect(report.rejected_rows.map((r) => [r.line, r.reasons])).toEqual([
      [2, ['duplicate_id_in_file']],
      [3, ['duplicate_id_in_file']]
    ]);
    expect(countRows()).toBe(0);
  });

  test('a manifest with verification_status demo_fixture is rejected; so is any other status', () => {
    expect(() => dryRun(csvOf(VALID_ROWS[0]), { ...SYNTHETIC_MANIFEST, verification_status: 'demo_fixture' }))
      .toThrow('demo_fixture');
    expect(() => dryRun(csvOf(VALID_ROWS[0]), { ...SYNTHETIC_MANIFEST, verification_status: 'probably_fine' }))
      .toThrow('verification_status must be one of verified_official, pending_verification');
  });

  test('a manifest with a bad period or a source_id containing ":" is rejected', () => {
    expect(() => dryRun(csvOf(VALID_ROWS[0]), { ...SYNTHETIC_MANIFEST, period: { from: '2024-12-31', to: '2024-01-01' } }))
      .toThrow('period.from is after period.to');
    expect(() => dryRun(csvOf(VALID_ROWS[0]), { ...SYNTHETIC_MANIFEST, source_id: 'test:synthetic' }))
      .toThrow('source_id must not contain ":"');
  });

  test('a manifest that is not JSON, a CSV with no header, a missing required column, and an unterminated quote all stop the run', () => {
    const files = inputFiles(csvOf(VALID_ROWS[0]), SYNTHETIC_MANIFEST, { manifestText: '{not json' });
    expect(() => importer.runImport(files)).toThrow('manifest is not valid JSON');
    expect(() => dryRun('')).toThrow('CSV has no header row');
    expect(() => dryRun('source_record_id,occurred_at,date_precision,location_precision\nSYN-1,2024-03-01,date,exact\n'))
      .toThrow('missing required column(s): severity');
    expect(() => dryRun(csvOf('SYN-Q1,2024-03-01,date,"Slight,exact,17.44,78.38,,')))
      .toThrow(importer.ImportInputError);
  });
});

// ---- duplicates, conflicts and dry run against an existing store ---------------------------------

describe('re-import, conflicts and dry run', () => {
  test('re-importing identical rows is skipped, even from a different file (other bytes, later import time)', () => {
    const first = commit(csvOf(...VALID_ROWS));
    const second = commit(csvOf(...VALID_ROWS) + '\n');
    expect(second.import_file_sha256).not.toBe(first.import_file_sha256);
    expect(second.identical_skipped).toHaveLength(4);
    expect(second.inserted).toEqual([]);
    expect(second.conflicts).toEqual([]);
    expect(countRows()).toBe(4);
  });

  test('same id with different content is a conflict: reported with its line, not overwritten; new rows still written', () => {
    commit(csvOf(...VALID_ROWS));
    const changed = csvOf(
      VALID_ROWS[0].replace('Serious', 'Fatal'),
      'SYN-005,2024-08-01,date,Slight,area,,,Synthetic Test Area,'
    );
    const report = commit(changed);
    expect(report.conflicts).toEqual([
      expect.objectContaining({ id: 'test-synthetic:SYN-001', line: 2 })
    ]);
    expect(report.inserted).toEqual(['test-synthetic:SYN-005']);
    expect(repo.getRecord('test-synthetic:SYN-001').severity).toBe('Serious');
    expect(countRows()).toBe(5);
  });

  test('a changed manifest (for example the licence) makes existing ids conflict, not overwrite', () => {
    commit(csvOf(...VALID_ROWS));
    const report = commit(csvOf(...VALID_ROWS), { ...SYNTHETIC_MANIFEST, licence_or_permission: 'Different synthetic licence' });
    expect(report.conflicts).toHaveLength(4);
    expect(repo.getRecord('test-synthetic:SYN-001').licence).toBe('Synthetic test data (no licence)');
  });

  test('dry run writes nothing: no database file is created', () => {
    const dbFile = process.env.DB_PATH;
    const report = dryRun(csvOf(...VALID_ROWS));
    expect(report.would_insert).toHaveLength(4);
    expect(fs.existsSync(dbFile)).toBe(false);
  });

  test('dry run against an existing store reports conflicts and new rows but leaves the store unchanged', () => {
    commit(csvOf(...VALID_ROWS));
    const report = dryRun(csvOf(
      VALID_ROWS[0].replace('Serious', 'Fatal'),
      'SYN-005,2024-08-01,date,Slight,area,,,Synthetic Test Area,'
    ));
    expect(report.written).toBe(false);
    expect(report.conflicts).toEqual([expect.objectContaining({ id: 'test-synthetic:SYN-001', line: 2 })]);
    expect(report.would_insert).toEqual(['test-synthetic:SYN-005']);
    expect(report.inserted).toEqual([]);
    expect(countRows()).toBe(4);
    expect(repo.getRecord('test-synthetic:SYN-001').severity).toBe('Serious');
  });

  test('a failing write rolls back the whole batch (one transaction)', () => {
    expect(() => repo.insertRecords([directRecord('test-synthetic:OK-1', 17.44), directRecord('test-synthetic:BAD-1', 200)]))
      .toThrow();
    expect(countRows()).toBe(0);
  });

  test('insertRecords refuses a batch with a duplicate id and a record that sets location_id', () => {
    const record = directRecord('test-synthetic:DUP-1', 17.44);
    expect(() => repo.insertRecords([record, record])).toThrow('Duplicate id in one batch');
    expect(() => repo.insertRecords([{ ...directRecord('test-synthetic:LOC-1', 17.44), location_id: 'loc-1' }]))
      .toThrow('location_id NULL');
  });
});

// ---- command line ---------------------------------------------------------------------------------

describe('command line', () => {
  test('dry run is the default (exit 0, JSON report); --commit with --dry-run is refused (exit 2)', () => {
    const files = inputFiles(csvOf(...VALID_ROWS));
    const out = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(importer.main(['--csv', files.csvPath, '--manifest', files.manifestPath])).toBe(0);
      const printed = JSON.parse(out.mock.calls.map((call) => String(call[0])).join(''));
      expect(printed.mode).toBe('dry_run');
      expect(printed.accepted).toBe(4);
      expect(importer.main(['--csv', files.csvPath, '--manifest', files.manifestPath, '--commit', '--dry-run'])).toBe(2);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });
});

// ---- proximity and period lookup (repository findNear) -------------------------------------------

describe('findNear: radius, period and status', () => {
  const BASE_LAT = 17.44;
  const BASE_LON = 78.38;
  // Metres due north on the sphere (R = 6371000 m, the same radius as the lookup): exact distance.
  const northOf = (metres) => (BASE_LAT + (metres / 6371000) * (180 / Math.PI)).toFixed(8);
  const LON = BASE_LON.toFixed(8);

  function seedNearby() {
    commit(csvOf(
      `SYN-N0,2024-03-01,date,Slight,exact,${BASE_LAT.toFixed(8)},${LON},Synthetic Test Junction,`,
      `SYN-N499,2024-03-01,date,Slight,exact,${northOf(499)},${LON},Synthetic Test Junction,`,
      `SYN-N501,2024-03-01,date,Slight,exact,${northOf(501)},${LON},Synthetic Test Junction,`,
      'SYN-AREA,2024-03-01,date,Slight,area,,,Synthetic Test Area,'
    ), WIDE_MANIFEST);
  }

  test('499 m is inside a 500 m radius, 501 m is outside, and results are nearest first', () => {
    seedNearby();
    const near = repo.findNear({ latitude: BASE_LAT, longitude: BASE_LON, radiusM: 500 });
    expect(near.map((r) => r.id)).toEqual(['test-synthetic:SYN-N0', 'test-synthetic:SYN-N499']);
    expect(near[1].distance_m).toBeCloseTo(499, 0);
    expect(near[0].distance_m).toBeCloseTo(0, 0);
  });

  test('records without coordinates are never returned by a distance query', () => {
    seedNearby();
    const ids = repo.findNear({ latitude: BASE_LAT, longitude: BASE_LON, radiusM: 5000 }).map((r) => r.id);
    expect(ids).not.toContain('test-synthetic:SYN-AREA');
  });

  test('pending records are excluded by default and included only when asked for', () => {
    seedNearby();
    commit(csvOf(`SYN-PEND,2024-03-01,date,Slight,exact,${BASE_LAT.toFixed(8)},${LON},Synthetic Test Junction,`),
      { ...WIDE_MANIFEST, verification_status: 'pending_verification' });
    const byDefault = repo.findNear({ latitude: BASE_LAT, longitude: BASE_LON, radiusM: 100 }).map((r) => r.id);
    expect(byDefault).not.toContain('test-synthetic:SYN-PEND');
    const withPending = repo.findNear({
      latitude: BASE_LAT, longitude: BASE_LON, radiusM: 100, statuses: ['verified_official', 'pending_verification']
    }).map((r) => r.id);
    expect(withPending).toContain('test-synthetic:SYN-PEND');
  });

  test('period filter is inclusive at both ends; a month record counts as its whole month', () => {
    commit(csvOf(
      `SYN-P-DEC31,2023-12-31,date,Slight,exact,${BASE_LAT.toFixed(8)},${LON},Synthetic Test Junction,`,
      `SYN-P-JAN1,2024-01-01,date,Slight,exact,${BASE_LAT.toFixed(8)},${LON},Synthetic Test Junction,`,
      `SYN-P-FEB,2024-02,month,Slight,exact,${BASE_LAT.toFixed(8)},${LON},Synthetic Test Junction,`,
      `SYN-P-MAR1,2024-03-01,date,Slight,exact,${BASE_LAT.toFixed(8)},${LON},Synthetic Test Junction,`,
      `SYN-P-MAR2,2024-03-02,date,Slight,exact,${BASE_LAT.toFixed(8)},${LON},Synthetic Test Junction,`
    ), WIDE_MANIFEST);
    const ids = (from, to) => repo.findNear({
      latitude: BASE_LAT, longitude: BASE_LON, radiusM: 100, from, to
    }).map((r) => r.id.replace('test-synthetic:', ''));

    expect(ids('2024-01-01', '2024-03-01').sort()).toEqual(['SYN-P-FEB', 'SYN-P-JAN1', 'SYN-P-MAR1']);
    expect(ids('2024-02-15', '2024-02-15')).toEqual(['SYN-P-FEB']);
  });

  test('invalid queries are refused: radius outside 1–5000, missing point, bad dates, unknown status', () => {
    expect(() => repo.findNear({ latitude: BASE_LAT, longitude: BASE_LON })).toThrow('radiusM');
    expect(() => repo.findNear({ latitude: BASE_LAT, longitude: BASE_LON, radiusM: 0 })).toThrow('radiusM');
    expect(() => repo.findNear({ latitude: BASE_LAT, longitude: BASE_LON, radiusM: 5001 })).toThrow('radiusM');
    expect(() => repo.findNear({ latitude: 95, longitude: BASE_LON, radiusM: 100 })).toThrow('latitude');
    expect(() => repo.findNear({ latitude: BASE_LAT, longitude: BASE_LON, radiusM: 100, from: '2024/01/01' }))
      .toThrow('from must be YYYY-MM-DD');
    expect(() => repo.findNear({ latitude: BASE_LAT, longitude: BASE_LON, radiusM: 100, from: '2024-03-02', to: '2024-03-01' }))
      .toThrow('from must not be after to');
    expect(() => repo.findNear({ latitude: BASE_LAT, longitude: BASE_LON, radiusM: 100, statuses: ['demo_fixture'] }))
      .toThrow('statuses');
  });

  test('getRecord returns null for an unknown id', () => {
    expect(repo.getRecord('test-synthetic:DOES-NOT-EXIST')).toBeNull();
  });
});

// ---- no demo mode (D87) -------------------------------------------------------------------------------

describe('no demo records (service, D87)', () => {
  test.each(['false', 'true'])('DEMO_MODE=%s: no fixture is served, the listing is an honest empty result, and there is no score', (value) => {
    process.env.DEMO_MODE = value;
    const listing = accidentHistory.getAccidentListing();
    expect(listing.verification_status).toBe('no_verified_data');
    expect(listing.is_official_verified).toBe(false);
    expect(listing.total_accidents).toBe(0);
    expect(listing.accidents).toEqual([]);
    expect(listing.note).toBe('no records in local store — not evidence of low risk');

    const history = accidentHistory.getLocationAccidentHistory('hitec-city');
    expect(history.verification_status).toBe('no_verified_data');
    expect(history.total_recorded_accidents).toBe(0);
    expect(history).not.toHaveProperty('hotspot_metrics');
  });

  test('fixtures never enter accident_records: a demo_fixture manifest is refused by the importer', () => {
    expect(() => dryRun(csvOf(VALID_ROWS[0]), { ...SYNTHETIC_MANIFEST, verification_status: 'demo_fixture' }))
      .toThrow(importer.ImportInputError);
  });
});

// ---- HTTP listing (server routes) ----------------------------------------------------------------

describe('GET /api/accidents/historical (routes)', () => {
  const request = require('supertest');
  const { app, server } = require('../server');

  afterAll((done) => {
    if (server && server.listening) server.close(done);
    else done();
  });

  test('DEMO_MODE unset: honest empty listing, no fixtures in the body', async () => {
    const res = await request(app).get('/api/accidents/historical');
    expect(res.status).toBe(200);
    expect(res.body.verification_status).toBe('no_verified_data');
    expect(res.body.is_official_verified).toBe(false);
    expect(res.body.total_accidents).toBe(0);
    expect(res.body.accidents).toEqual([]);
  });

  test('GET /api/accidents/historical/:locationId in real mode carries no hotspot score', async () => {
    const res = await request(app).get('/api/accidents/historical/hitec-city');
    expect(res.status).toBe(200);
    expect(res.body.verification_status).toBe('no_verified_data');
    expect(res.body).not.toHaveProperty('hotspot_metrics');
  });
});

// ---- the repository writes only what the importer hands it ----------------------------------------

describe('no fixtures or location links are written', () => {
  test('a committed import leaves location_id NULL for every row and contains no demo_fixture rows', () => {
    commit(csvOf(...VALID_ROWS));
    const rows = dbm.getDb().prepare('SELECT location_id, verification_status FROM accident_records').all();
    expect(rows.every((r) => r.location_id === null)).toBe(true);
    expect(rows.some((r) => r.verification_status === 'demo_fixture')).toBe(false);
  });
});
