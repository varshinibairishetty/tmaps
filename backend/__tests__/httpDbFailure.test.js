// backend/__tests__/httpDbFailure.test.js
//
// L1 follow-up: HTTP routes must not crash the process, and must not leak stack traces or file paths,
// when the SQLite location registry fails. The failure is simulated by making the repository throw
// 'unable to open database file' (a real unopenable file is NOT tested here). Supertest calls the app
// in-process. No test reaches the AI service or the internet.

const fs = require('fs');
const path = require('path');
const request = require('supertest');

const { app, server } = require('../server');
const locationRepository = require('../repositories/locationRepository');
const analysisRepository = require('../repositories/analysisRepository');
const userRepository = require('../repositories/userRepository');
const logger = require('../utils/logger');
const { generateToken } = require('../utils/auth');
const { closeDb } = require('../db');

const DB_ERROR = 'unable to open database file';
const { ACTIVE_ORDER: REGISTRY_IDS } = require('./setup/activeLocations'); // D98: active set after migration 010

// Valid mp4 bytes: 'ftyp' at offset 4 (same fixture as analyses.test.js).
const VALID_MP4 = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(32)]);

// Substrings that must never appear in a client-facing error body.
const LEAK_MARKERS = ['SqliteError', ' at ', 'C:\\', 'node_modules', 'stack'];

let operatorToken;
let errorSpy;

function failDb() {
  jest.spyOn(locationRepository, 'listLocations').mockImplementation(() => { throw new Error(DB_ERROR); });
  jest.spyOn(locationRepository, 'findActiveLocation').mockImplementation(() => { throw new Error(DB_ERROR); });
}

function expectNoLeak(body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  for (const marker of LEAK_MARKERS) {
    expect(text).not.toContain(marker);
  }
}

function errorCalls(category) {
  return errorSpy.mock.calls.filter(c => c[0] === category);
}

function listUploads() {
  const dir = process.env.UPLOAD_DIR;
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

function jobsTotal() {
  return analysisRepository.listJobs({ limit: 1, offset: 0 }).total;
}

beforeAll(() => {
  const operator = userRepository.findByEmail(process.env.SEED_OPERATOR_EMAIL);
  expect(operator).toBeTruthy();
  operatorToken = generateToken(operator);
});

beforeEach(() => {
  errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  // Close the SQLite handle so the next test reopens it lazily and Windows can delete the temp dir.
  closeDb();
});

afterAll((done) => {
  if (server && server.listening) server.close(done);
  else done();
});

describe('GET /api/risk/location/:locationId with SQLite failing', () => {
  test('answers 503 JSON, logs server-side, and the process keeps serving requests', async () => {
    failDb();
    const res = await request(app).get('/api/risk/location/hitec-city');
    expect(res.status).toBe(503);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body).toEqual({ success: false, error: 'Service Unavailable', message: 'Location registry unavailable.' });
    expectNoLeak(res.text);
    expect(errorCalls('RISK_LOCATION').length).toBe(1);
    expect(errorCalls('RISK_LOCATION')[0][1]).toContain(DB_ERROR);

    // In-process proof that no crash happened: once the registry works again, a later request succeeds.
    jest.restoreAllMocks();
    const health = await request(app).get('/api/health');
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('healthy');
  });

  test('unknown location with DB working keeps the existing 404 shape', async () => {
    const res = await request(app).get('/api/risk/location/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      success: false,
      error: 'Not Found',
      message: "Location 'does-not-exist' is not configured in Hyderabad monitoring roster."
    });
  });
});

describe('POST /api/analyses with the location lookup failing', () => {
  test('answers 503 JSON, deletes the uploaded file, creates no job', async () => {
    jest.spyOn(locationRepository, 'findActiveLocation').mockImplementation(() => { throw new Error(DB_ERROR); });
    const filesBefore = listUploads();
    const jobsBefore = jobsTotal();

    const res = await request(app)
      .post('/api/analyses')
      .set('Authorization', `Bearer ${operatorToken}`)
      .field('location_id', 'hitec-city')
      .attach('video', VALID_MP4, 'clip.mp4');

    expect(res.status).toBe(503);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body).toEqual({ error: 'Service Unavailable', message: 'Location registry unavailable.' });
    expectNoLeak(res.text);
    expect(listUploads().length).toBe(filesBefore.length);
    expect(jobsTotal()).toBe(jobsBefore);
    expect(errorCalls('ANALYSIS').some(c => c[1].includes(DB_ERROR))).toBe(true);
  });
});

describe('central JSON error handler', () => {
  test('GET /api/locations with SQLite failing: 500 JSON with a generic message', async () => {
    failDb();
    const res = await request(app).get('/api/locations');
    expect(res.status).toBe(500);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body).toEqual({ error: 'Internal Server Error', message: 'An internal error occurred.' });
    expectNoLeak(res.text);
    expect(errorCalls('HTTP_ERROR').some(c => c[1].includes(DB_ERROR))).toBe(true);
  });

  test('malformed JSON body: 400 JSON with the JSON-specific message and no stack', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send('{bad');
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body).toEqual({ error: 'Bad Request', message: 'Request body is not valid JSON.' });
    expectNoLeak(res.text);
    expect(errorCalls('HTTP_ERROR').length).toBeGreaterThanOrEqual(1);
  });
});

describe('success-path regressions with SQLite working (no mocks on the registry)', () => {
  test('GET /api/locations → 200 success:true, the five registry locations', async () => {
    const res = await request(app).get('/api/locations');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.total).toBe(5);
    expect(res.body.locations.map(l => l.id).sort()).toEqual([...REGISTRY_IDS].sort());
  });
});

describe('GET /health and GET /api/health with SQLite failing', () => {
  test.each(['/health', '/api/health'])('%s answers 503 degraded JSON with the database check unavailable', async (route) => {
    failDb();
    const res = await request(app).get(route);
    expect(res.status).toBe(503);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body.status).toBe('degraded');
    expect(res.body.service).toBe('roadsense-backend');
    expect(res.body.checks.database).toEqual({ status: 'unavailable' });
    expectNoLeak(res.text);
    expect(res.text).not.toContain(DB_ERROR);
    expect(errorCalls('HEALTH').length).toBe(1);
    expect(errorCalls('HEALTH')[0][1]).toContain(DB_ERROR);
  });
});
