// backend/__tests__/accidentStatistics.test.js
//
// S1: official aggregate Telangana state yearly road-accident totals (services/accidentStatisticsService.js,
// GET /api/accidents/statistics). The expected figures below are typed from the verified official table
// (Transport Department, DETAILS OF ROAD ACCIDENTS IN TELANGANA, retrieved 2026-12-17), not read from the
// reference file, so the test checks the file against the published values.
//
// Read-only: the default file is only read. Broken copies are written to a fresh temp directory under
// os.tmpdir(). The repository database guard (repoDbGuard.js) checks that nothing wrote to
// backend/data/roadsense.db. No database is opened by these tests.

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

const { app } = require('../server');
const service = require('../services/accidentStatisticsService');
const { snapshotRepoDb, currentRepoDbState } = require('./setup/repoDbGuard');

// Taken before any test in this file runs.
const REPO_DB_BEFORE = snapshotRepoDb();

// Verified published values: [year, accidents, fatalities, injuries] with the page's cell text.
const PUBLISHED = [
  [2014, 20078, 6906, 21636],
  [2015, 21252, 7110, 22948],
  [2016, 22811, 7219, 24217],
  [2017, 22475, 6595, 24017],
  [2018, 22230, 6603, 23613],
  [2019, 21588, 6800, 22265],
  [2020, 19164, 6668, 18745],
  [2021, 21315, 7557, 20107],
  [2022, 21619, 7559, 20209],
  [2023, 22903, 7660, 21022],
  [2024, 25934, 7281, 15401]
];

const DISCLAIMER = 'Official state-level aggregate totals for Telangana. Background context only: not used in the Provisional Risk Index or any risk score, not Hyderabad- or junction-specific, and not a prediction of future accidents.';

let tmpRoot;
let caseCounter = 0;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roadsense-stats-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

afterEach(() => {
  jest.restoreAllMocks();
  service._resetCacheForTests();
});

function readDefaultJson() {
  return JSON.parse(fs.readFileSync(service.DEFAULT_FILE, 'utf8'));
}

// Writes a copy of the reference file, changed by `mutate`, into a fresh temp file and returns its path.
function brokenCopy(mutate) {
  caseCounter += 1;
  const data = readDefaultJson();
  mutate(data);
  const file = path.join(tmpRoot, `broken-${caseCounter}.json`);
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  return file;
}

describe('GET /api/accidents/statistics', () => {
  it('returns exactly the 11 published rows with the published values', async () => {
    const res = await request(app).get('/api/accidents/statistics');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.rows).toHaveLength(11);
    const got = res.body.rows.map((r) => [r.year, r.accidents, r.fatalities, r.injuries]);
    expect(got).toEqual(PUBLISHED);
  });

  it('keeps the published text of every cell (commas as published)', async () => {
    const res = await request(app).get('/api/accidents/statistics');
    const byYear = Object.fromEntries(res.body.rows.map((r) => [r.year, r.published_text]));
    expect(byYear[2016]).toEqual({ accidents: '22,811', fatalities: '7,219', injuries: '24,217' });
    expect(byYear[2022]).toEqual({ accidents: '21619', fatalities: '7559', injuries: '20209' });
    expect(byYear[2024]).toEqual({ accidents: '25934', fatalities: '7281', injuries: '15401' });
  });

  it('returns the provenance, period, coverage, fields and the fixed disclaimer', async () => {
    const res = await request(app).get('/api/accidents/statistics');
    const b = res.body;
    expect(b.source_url).toBe('https://www.transport.telangana.gov.in/html/statistics_accident.html');
    expect(b.publisher).toBe('Transport Department, Government of Telangana');
    expect(b.table_title).toBe('DETAILS OF ROAD ACCIDENTS IN TELANGANA');
    expect(b.retrieved_on).toBe('2026-12-17');
    expect(b.source_last_modified).toBe('2026-12-11');
    expect(b.geographic_coverage).toBe('Telangana state (all districts); not Hyderabad-specific');
    expect(b.reporting_period).toEqual(expect.objectContaining({ from_year: 2014, to_year: 2024 }));
    expect(b.reuse_terms_url).toBe('https://www.transport.telangana.gov.in/html/copyright-policy.html');
    expect(b.data_category).toBe('official_published_aggregate');
    expect(b.fields.map((f) => f.key)).toEqual(['accidents', 'fatalities', 'injuries']);
    expect(b.disclaimer).toBe(DISCLAIMER);
  });

  it('shows the 2024 injury change as a source observation, not corrected', async () => {
    const res = await request(app).get('/api/accidents/statistics');
    const text = res.body.source_observations.join(' ');
    expect(text).toContain('15,401');
    expect(text).toContain('21,022');
    expect(text).toContain('25,934');
    expect(text).toContain('has not been corrected');
  });

  it('answers 503 (no stack, no file path) when the statistics cannot be loaded', async () => {
    jest.spyOn(service, 'getStatistics').mockImplementation(() => {
      throw new Error('Official accident statistics file is invalid: test');
    });
    const res = await request(app).get('/api/accidents/statistics');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      success: false,
      error: 'Service Unavailable',
      message: 'Official accident statistics unavailable.'
    });
    expect(JSON.stringify(res.body)).not.toMatch(/telangana_transport_accident_totals|\.json|at /);
  });
});

describe('service: the default file', () => {
  it('loads the same validated content as the route', () => {
    const loaded = service.loadStatistics();
    expect(loaded.rows.map((r) => [r.year, r.accidents, r.fatalities, r.injuries])).toEqual(PUBLISHED);
    expect(loaded.disclaimer).toBe(DISCLAIMER);
  });

  it('caches the default load (one read) and reloads after a reset', () => {
    const first = service.getStatistics();
    expect(service.getStatistics()).toBe(first);
    service._resetCacheForTests();
    expect(service.getStatistics()).not.toBe(first);
  });

  it('does not modify the reference file it reads', () => {
    const before = fs.readFileSync(service.DEFAULT_FILE);
    service.loadStatistics();
    expect(fs.readFileSync(service.DEFAULT_FILE).equals(before)).toBe(true);
  });
});

describe('service: broken copies are rejected, never patched', () => {
  const cases = [
    ['a gap year (2019 removed)', (d) => d.rows.splice(5, 1), /expected 11 yearly rows/],
    ['a duplicate year (2015 repeated in 2016 place)', (d) => { d.rows[2] = { ...d.rows[1] }; }, /expected year 2016/],
    ['a negative value', (d) => { d.rows[3].fatalities = -6595; d.rows[3].published_text.fatalities = '-6,595'; }, /not a non-negative integer/],
    ['a fractional value', (d) => { d.rows[2].accidents = 22811.5; }, /not a non-negative integer/],
    ['a text mismatch (published 22,812, value 22811)', (d) => { d.rows[2].published_text.accidents = '22,812'; }, /does not match its value/],
    ['a value that is text', (d) => { d.rows[0].injuries = '21636'; }, /not a non-negative integer/],
    ['missing provenance (source_url)', (d) => { delete d.source_url; }, /missing provenance field source_url/],
    ['empty provenance (publisher)', (d) => { d.publisher = '  '; }, /missing provenance field publisher/],
    ['a reporting period that is not 2014-2024', (d) => { d.reporting_period.to_year = 2023; }, /reporting_period/],
    ['fields that do not match the three measures', (d) => { d.fields = d.fields.slice(0, 2); }, /fields do not match/],
    ['an empty source observation', (d) => { d.source_observations = ['']; }, /source_observations/]
  ];

  it.each(cases)('rejects %s', (_label, mutate, pattern) => {
    const file = brokenCopy(mutate);
    expect(() => service.loadStatistics(file)).toThrow(pattern);
  });

  it('rejects a file that is not JSON', () => {
    caseCounter += 1;
    const file = path.join(tmpRoot, `not-json-${caseCounter}.json`);
    fs.writeFileSync(file, '{ "rows": [');
    expect(() => service.loadStatistics(file)).toThrow('file is not valid JSON');
  });

  it('rejects a missing file without leaking the path', () => {
    const file = path.join(tmpRoot, 'does-not-exist.json');
    let message = '';
    try { service.loadStatistics(file); } catch (err) { message = err.message; }
    expect(message).toBe('Official accident statistics file is invalid: file could not be read');
    expect(message).not.toContain(tmpRoot);
  });

  it('leaves the broken copy exactly as it was (no repair written)', () => {
    const file = brokenCopy((d) => { d.rows[2].published_text.accidents = '22,812'; });
    const before = fs.readFileSync(file);
    expect(() => service.loadStatistics(file)).toThrow();
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it('a valid copy loads and returns its own rows (no defaults filled in)', () => {
    const file = brokenCopy((d) => { d.rows[0].accidents = 20079; d.rows[0].published_text.accidents = '20079'; });
    const loaded = service.loadStatistics(file);
    expect(loaded.rows[0].accidents).toBe(20079);
    expect(loaded.rows[1].accidents).toBe(21252);
  });
});

describe('risk code does not reference the statistics', () => {
  const RISK_FILES = [
    path.resolve(__dirname, '..', 'utils', 'riskCalculator.js'),
    path.resolve(__dirname, '..', 'utils', 'riskIndex.js')
  ];

  it.each(RISK_FILES)('%s mentions neither accidentStatistics nor the JSON file', (file) => {
    const text = fs.readFileSync(file, 'utf8');
    expect(text).not.toContain('accidentStatistics');
    expect(text).not.toContain('telangana_transport_accident_totals');
  });
});

describe('repository database guard', () => {
  it('this file did not write to backend/data/roadsense.db', () => {
    expect(currentRepoDbState(REPO_DB_BEFORE)).toEqual(REPO_DB_BEFORE);
  });
});
