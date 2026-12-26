// backend/__tests__/assessmentSummary.test.js
//
// T5.7 (D59): assessment category summary and the optional demo filter on GET /api/assessments.
// Rows are inserted directly into the isolated temp SQLite database (testEnv.js). No network, no AI service,
// no real Hyderabad data. Every value below is a test fixture, not a measurement.
//
// Counting rules under test (D59):
//   demo = sources_json.$.demo is JSON true; observed = exactly JSON false; anything else = provenance_unknown.
//   latest_per_location uses only the latest OBSERVED assessment per active registry location.

const crypto = require('crypto');
const request = require('supertest');

const { app } = require('../server');
const analysisRepository = require('../repositories/analysisRepository');
const assessmentRepository = require('../repositories/assessmentRepository');
const locationRepository = require('../repositories/locationRepository');
const userRepository = require('../repositories/userRepository');
const logger = require('../utils/logger');
const { generateToken } = require('../utils/auth');
const { getDb, closeDb } = require('../db');

const SEED_ACTIVE_IDS = ['hitec-city', 'miyapur', 'kphb-colony', 'khairatabad', 'secunderabad'];
const CATEGORY_SCORE = { Low: 10, Medium: 50, High: 70, Critical: 90 };
const METHOD = 'provisional-risk-index-test';
const DB_ERROR = 'SQLITE_CANTOPEN /secret/path';

let token;
let jobId;

function authHeader() {
  return { Authorization: `Bearer ${token}` };
}

// Timestamps: second n of one fixed test day. Larger n is newer.
function at(n) {
  return new Date(Date.UTC(2026, 11, 10, 0, 0, n)).toISOString();
}

// One real analysis job, reused by every fixture row (risk_assessments has no UNIQUE index on analysis_job_id).
function ensureJob() {
  const { job } = analysisRepository.createVideoAndJob({
    video: {
      original_filename: 'clip.mp4',
      stored_filename: `${crypto.randomUUID()}.mp4`,
      storage_path: `summary-test-not-read-${crypto.randomUUID()}.mp4`,
      container_ext: '.mp4',
      size_bytes: 1024,
      location_id: null,
      recorded_at: null,
      uploaded_by: null
    },
    job: { config_json: { frame_interval: 5, max_frames: 200 }, created_by: null }
  });
  return job.id;
}

// Provenance kinds: 'observed' (flag false), 'demo' (flag true), 'missing' (no flag), 'string' (flag "true"),
// 'null' (sources_json NULL).
function sourcesText(kind) {
  if (kind === 'observed') return JSON.stringify({ demo: false, source: 'observed_or_derived' });
  if (kind === 'demo') return JSON.stringify({ demo: true, source: 'demo' });
  if (kind === 'missing') return JSON.stringify({ source: 'observed_or_derived' });
  if (kind === 'string') return JSON.stringify({ demo: 'true' });
  if (kind === 'null') return null;
  throw new Error(`unknown provenance kind ${kind}`);
}

const INSERT_SQL = `
  INSERT INTO risk_assessments (id, analysis_job_id, location_id, score, category, label, inputs_json, factors_json,
    completeness_pct, missing_inputs_json, method_version, sources_json, location_provenance, created_at)
  VALUES (?, ?, ?, ?, ?, 'Provisional Risk Index test row', NULL, '[]', 50, '[]', ?, ?, NULL, ?)
`;

// score: a category name ('Low'...'Critical') or null for a null score (insufficient data).
function insertRow({ locationId, category = null, provenance = 'observed', n }) {
  const score = category === null ? null : CATEGORY_SCORE[category];
  getDb().prepare(INSERT_SQL).run(
    crypto.randomUUID(),
    jobId,
    locationId,
    score,
    category,
    METHOD,
    sourcesText(provenance),
    at(n)
  );
}

function clearAssessments() {
  getDb().prepare('DELETE FROM risk_assessments').run();
}

function countRows() {
  return getDb().prepare('SELECT COUNT(*) AS n FROM risk_assessments').get().n;
}

async function getSummary(query = '') {
  return request(app).get(`/api/assessments/summary${query}`).set(authHeader());
}

// The identities of D59, checked on any summary body.
function expectReconciled(body, totalRows) {
  const { all_saved: all, latest_per_location: latest } = body;
  expect(all.grand_total).toBe(totalRows);
  expect(all.observed.total).toBe(
    Object.values(all.observed.by_category).reduce((a, b) => a + b, 0) + all.observed.insufficient_data
  );
  expect(all.demo.total).toBe(
    Object.values(all.demo.by_category).reduce((a, b) => a + b, 0) + all.demo.insufficient_data
  );
  expect(all.grand_total).toBe(all.observed.total + all.demo.total + all.provenance_unknown);
  expect(latest.locations_total).toBe(
    Object.values(latest.by_category).reduce((a, b) => a + b, 0) + latest.insufficient_data + latest.not_assessed
  );
}

beforeAll(() => {
  const operator = userRepository.findByEmail(process.env.SEED_OPERATOR_EMAIL);
  expect(operator).toBeTruthy();
  token = generateToken(operator);
  jobId = ensureJob();
});

beforeEach(() => {
  clearAssessments();
});

afterEach(() => {
  jest.restoreAllMocks();
  // Close the SQLite handle; the next test reopens it lazily through getDb().
  closeDb();
});

describe('registry sanity', () => {
  test('the active registry is the five active seeded locations', () => {
    const ids = locationRepository.listLocations({ status: 'active' }).map((l) => l.id).sort();
    expect(ids).toEqual([...SEED_ACTIVE_IDS].sort());
  });
});

describe('GET /api/assessments/summary: fixture with every counting case', () => {
  // hitec-city:   observed Critical (old) then observed High (newest)  -> latest observed = High
  // miyapur:   observed Critical (old) then DEMO Low (newest)       -> latest observed = Critical; with demo
  // secunderabad: DEMO Medium only                                     -> not_assessed; demo-only
  // kphb-colony:   observed with a NULL score                           -> insufficient_data (never Low)
  // khairatabad:   score Low with NO demo flag                          -> provenance_unknown; not_assessed
  beforeEach(() => {
    insertRow({ locationId: 'hitec-city', category: 'Critical', provenance: 'observed', n: 1 });
    insertRow({ locationId: 'hitec-city', category: 'High', provenance: 'observed', n: 5 });
    insertRow({ locationId: 'miyapur', category: 'Critical', provenance: 'observed', n: 2 });
    insertRow({ locationId: 'miyapur', category: 'Low', provenance: 'demo', n: 9 });
    insertRow({ locationId: 'secunderabad', category: 'Medium', provenance: 'demo', n: 3 });
    insertRow({ locationId: 'kphb-colony', category: null, provenance: 'observed', n: 4 });
    insertRow({ locationId: 'khairatabad', category: 'Low', provenance: 'missing', n: 6 });
  });

  test('all_saved counts every row by provenance and reconciles to COUNT(*)', async () => {
    const res = await getSummary();
    expect(res.status).toBe(200);
    const all = res.body.all_saved;
    expect(all.grand_total).toBe(7);
    expect(countRows()).toBe(7);
    expect(all.observed.total).toBe(4);
    expect(all.observed.by_category).toEqual({ Low: 0, Medium: 0, High: 1, Critical: 2 });
    expect(all.observed.insufficient_data).toBe(1);
    expect(all.demo.total).toBe(2);
    expect(all.demo.by_category).toEqual({ Low: 1, Medium: 1, High: 0, Critical: 0 });
    expect(all.demo.insufficient_data).toBe(0);
    expect(all.provenance_unknown).toBe(1);
    expect(all.without_registry_location).toBe(0);
    expectReconciled(res.body, 7);
  });

  test('latest_per_location uses the latest OBSERVED assessment; a newer demo row does not count', async () => {
    const res = await getSummary();
    const latest = res.body.latest_per_location;
    // hitec-city -> High (newest observed); miyapur -> Critical (its demo Low is newer but ignored).
    expect(latest.locations_total).toBe(5);
    expect(latest.by_category).toEqual({ Low: 0, Medium: 0, High: 1, Critical: 1 });
    expect(latest.insufficient_data).toBe(1);
    expect(latest.not_assessed).toBe(2);
    expectReconciled(res.body, 7);
  });

  test('a demo-only location is not_assessed and listed in demo_only_locations', async () => {
    const latest = (await getSummary()).body.latest_per_location;
    expect(latest.demo_only_locations).toEqual(['secunderabad']);
    expect(latest.not_assessed).toBe(2); // khairatabad, secunderabad
  });

  test('a location with demo AND observed rows is in locations_with_demo and uses the observed one', async () => {
    const latest = (await getSummary()).body.latest_per_location;
    expect([...latest.locations_with_demo].sort()).toEqual(['miyapur', 'secunderabad']);
    expect(latest.demo_only_locations).not.toContain('miyapur');
  });

  test('a NULL score is insufficient_data and never counted as Low', async () => {
    const res = await getSummary();
    expect(res.body.latest_per_location.insufficient_data).toBe(1);
    expect(res.body.latest_per_location.by_category.Low).toBe(0);
    expect(res.body.all_saved.observed.by_category.Low).toBe(0);
  });

  test('a missing demo flag is provenance_unknown, not observed', async () => {
    const res = await getSummary();
    expect(res.body.all_saved.provenance_unknown).toBe(1);
    expect(res.body.all_saved.observed.by_category.Low).toBe(0);
  });

  test('a demo flag written as the string "true" is provenance_unknown, not demo', async () => {
    insertRow({ locationId: 'secunderabad', category: 'High', provenance: 'string', n: 20 });
    const res = await getSummary();
    expect(res.body.all_saved.provenance_unknown).toBe(2);
    expect(res.body.all_saved.demo.total).toBe(2);
    expect(res.body.latest_per_location.not_assessed).toBe(2);
    expectReconciled(res.body, 8);
  });

  test('a NULL sources_json is provenance_unknown', async () => {
    insertRow({ locationId: 'secunderabad', category: 'Medium', provenance: 'null', n: 21 });
    const res = await getSummary();
    expect(res.body.all_saved.provenance_unknown).toBe(2);
    expectReconciled(res.body, 8);
  });

  test('rows with no registry location count in all_saved and without_registry_location only', async () => {
    insertRow({ locationId: null, category: 'Critical', provenance: 'observed', n: 30 });
    insertRow({ locationId: 'not-a-registry-id', category: 'High', provenance: 'observed', n: 31 });
    const res = await getSummary();
    expect(res.body.all_saved.grand_total).toBe(9);
    expect(res.body.all_saved.without_registry_location).toBe(2);
    expect(res.body.all_saved.observed.by_category.Critical).toBe(3);
    expect(res.body.latest_per_location.locations_total).toBe(5);
    expect(res.body.latest_per_location.by_category.Critical).toBe(1);
    expectReconciled(res.body, 9);
  });

  test('method_versions lists the distinct versions in scope and the shape is complete', async () => {
    const body = (await getSummary()).body;
    expect(body.method_versions).toEqual([METHOD]);
    expect(typeof body.generated_at).toBe('string');
    expect(Date.parse(body.generated_at)).not.toBeNaN();
    expect(body.location_id).toBeNull();
    expect(Object.keys(body.all_saved).sort()).toEqual(
      ['demo', 'grand_total', 'observed', 'provenance_unknown', 'without_registry_location']
    );
    expect(Object.keys(body.latest_per_location).sort()).toEqual(
      ['by_category', 'demo_only_locations', 'insufficient_data', 'locations_total', 'locations_with_demo', 'not_assessed']
    );
  });
});

describe('GET /api/assessments/summary?location_id', () => {
  beforeEach(() => {
    insertRow({ locationId: 'miyapur', category: 'Critical', provenance: 'observed', n: 2 });
    insertRow({ locationId: 'miyapur', category: 'Low', provenance: 'demo', n: 9 });
    insertRow({ locationId: 'khairatabad', category: 'Medium', provenance: 'demo', n: 3 });
  });

  test('covers only that location: locations_total 1, and all_saved is scoped to it too', async () => {
    const res = await getSummary('?location_id=miyapur');
    expect(res.status).toBe(200);
    expect(res.body.location_id).toBe('miyapur');
    expect(res.body.latest_per_location.locations_total).toBe(1);
    expect(res.body.latest_per_location.by_category.Critical).toBe(1);
    expect(res.body.all_saved.grand_total).toBe(2);
    expect(res.body.all_saved.demo.total).toBe(1);
    expectReconciled(res.body, 2);
  });

  test('a demo-only location is not_assessed for that scope', async () => {
    const res = await getSummary('?location_id=khairatabad');
    expect(res.body.latest_per_location).toMatchObject({
      locations_total: 1,
      not_assessed: 1,
      demo_only_locations: ['khairatabad']
    });
    expectReconciled(res.body, 1);
  });

  test('an unassessed registry location gives an empty scope, not an error', async () => {
    const res = await getSummary('?location_id=secunderabad');
    expect(res.status).toBe(200);
    expect(res.body.all_saved.grand_total).toBe(0);
    expect(res.body.latest_per_location.not_assessed).toBe(1);
    expectReconciled(res.body, 0);
  });

  test('an unknown location_id is 400', async () => {
    const res = await getSummary('?location_id=no-such-place');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Bad Request', message: 'location_id must be an active registry location id' });
  });

  test('an empty location_id is 400', async () => {
    const res = await getSummary('?location_id=');
    expect(res.status).toBe(400);
  });

  test('a retired location is 400 (only active registry ids are accepted)', async () => {
    locationRepository.setLocationStatus('secunderabad', 'retired');
    try {
      const res = await getSummary('?location_id=secunderabad');
      expect(res.status).toBe(400);
    } finally {
      locationRepository.setLocationStatus('secunderabad', 'active');
    }
  });
});

describe('GET /api/assessments/summary: large data and routing', () => {
  test('more than 100 rows reconcile exactly with the rules', async () => {
    const expected = { observed: 0, demo: 0, unknown: 0 };
    const categories = ['Low', 'Medium', 'High', 'Critical'];
    let n = 100;
    getDb().transaction(() => {
      // 130 observed rows at hitec-city, categories cycling; the last one is the newest.
      for (let i = 0; i < 130; i += 1) {
        n += 1;
        insertRow({ locationId: 'hitec-city', category: categories[i % 4], provenance: 'observed', n });
        expected.observed += 1;
      }
      // 25 demo rows at secunderabad, newer than everything, one with a NULL score.
      for (let i = 0; i < 25; i += 1) {
        n += 1;
        insertRow({ locationId: 'secunderabad', category: i === 0 ? null : 'High', provenance: 'demo', n });
        expected.demo += 1;
      }
      // 12 rows with an unknown flag at kphb-colony.
      for (let i = 0; i < 12; i += 1) {
        n += 1;
        insertRow({ locationId: 'kphb-colony', category: 'Medium', provenance: 'missing', n });
        expected.unknown += 1;
      }
    })();

    const res = await getSummary();
    expect(countRows()).toBe(167);
    expect(res.body.all_saved.grand_total).toBe(167);
    expect(res.body.all_saved.observed.total).toBe(130);
    expect(res.body.all_saved.observed.by_category).toEqual({ Low: 33, Medium: 33, High: 32, Critical: 32 });
    expect(res.body.all_saved.demo.total).toBe(25);
    expect(res.body.all_saved.demo.insufficient_data).toBe(1);
    expect(res.body.all_saved.demo.by_category.High).toBe(24);
    expect(res.body.all_saved.provenance_unknown).toBe(12);
    expectReconciled(res.body, 167);

    // hitec-city: the newest observed row is index 129 -> 129 % 4 = 1 -> Medium.
    expect(res.body.latest_per_location.by_category.Medium).toBe(1);
    // secunderabad: only demo rows -> not_assessed and demo-only.
    expect(res.body.latest_per_location.demo_only_locations).toEqual(['secunderabad']);
    // miyapur, khairatabad, secunderabad (demo only) and kphb-colony (unknown flag only).
    expect(res.body.latest_per_location.not_assessed).toBe(4);
  });

  test('a database failure gives 500 with no counts and no internal detail', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => {});
    jest.spyOn(assessmentRepository, 'summarizeAssessments').mockImplementation(() => { throw new Error(DB_ERROR); });

    const res = await getSummary();
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Internal Server Error', message: 'Assessment summary unavailable.' });
    expect(res.text).not.toContain('secret');
    expect(res.text).not.toContain('all_saved');
  });

  test('a registry lookup failure gives 500 as well', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => {});
    jest.spyOn(locationRepository, 'isActiveLocationId').mockImplementation(() => { throw new Error(DB_ERROR); });

    const res = await getSummary('?location_id=hitec-city');
    expect(res.status).toBe(500);
    expect(res.text).not.toContain('secret');
  });

  test('/api/assessments/summary is never read as an assessment id', async () => {
    const res = await getSummary();
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('all_saved');
    expect(res.body).not.toEqual({ error: 'Not Found' });
  });

  test('no token gives 401', async () => {
    const res = await request(app).get('/api/assessments/summary');
    expect(res.status).toBe(401);
  });
});

describe('GET /api/assessments?demo= filter', () => {
  beforeEach(() => {
    insertRow({ locationId: 'hitec-city', category: 'High', provenance: 'observed', n: 1 });
    insertRow({ locationId: 'hitec-city', category: 'Low', provenance: 'observed', n: 2 });
    insertRow({ locationId: 'khairatabad', category: 'Medium', provenance: 'demo', n: 3 });
    insertRow({ locationId: 'kphb-colony', category: 'Critical', provenance: 'missing', n: 4 });
  });

  async function list(query = '') {
    return request(app).get(`/api/assessments${query}`).set(authHeader());
  }

  test('demo=false returns observed rows only (flag exactly false)', async () => {
    const res = await list('?demo=false');
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.items.every((i) => i.sources.demo === false)).toBe(true);
  });

  test('demo=true returns demo rows only', async () => {
    const res = await list('?demo=true');
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.items[0].sources.demo).toBe(true);
  });

  test('absent demo is unchanged: every row, including provenance_unknown', async () => {
    const res = await list();
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(4);
  });

  test('demo values other than true or false are 400', async () => {
    for (const bad of ['yes', '1', 'TRUE', '']) {
      const res = await list(`?demo=${bad}`);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'Bad Request', message: 'demo must be true or false when given' });
    }
  });

  test('the repository filter agrees with the route', () => {
    expect(assessmentRepository.listAssessments({ limit: 100, offset: 0, demo: false }).total).toBe(2);
    expect(assessmentRepository.listAssessments({ limit: 100, offset: 0, demo: true }).total).toBe(1);
    expect(assessmentRepository.listAssessments({ limit: 100, offset: 0 }).total).toBe(4);
  });
});
