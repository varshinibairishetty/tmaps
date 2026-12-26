// backend/__tests__/assessments.test.js
//
// T5.2 (F7, decisions D40–D44): one RiskAssessment per successful analysis job.
// Covers: the pure buildAssessment, assessmentRepository on a temp database, the job worker through the real
// queue (waitForIdle), the GET /api/assessments routes, and the context-only GET /api/risk/location.
//
// No network: every fetch is stubbed per test (AI service and Open-Meteo). Temp SQLite database from testEnv.js.
// Fixture values below are test inputs, not measurements.

// Set before the services are required: dotenv never overrides an existing variable, so no real key is loaded.
process.env.OPENWEATHER_API_KEY = '';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

const { app } = require('../server');
const analysisJobService = require('../services/analysisJobService');
const assessmentService = require('../services/assessmentService');
const analysisRepository = require('../repositories/analysisRepository');
const assessmentRepository = require('../repositories/assessmentRepository');
const weatherRepository = require('../repositories/weatherRepository');
const locationRepository = require('../repositories/locationRepository');
const userRepository = require('../repositories/userRepository');
const logger = require('../utils/logger');
const { generateToken } = require('../utils/auth');
const { getDb, closeDb, resolveDbPath } = require('../db');
const { trafficSubindexT, computeRiskIndex } = require('../utils/riskIndex');
const { LABEL, WEIGHTS } = require('../config/riskConfig');

const TIERS = ['Low', 'Medium', 'High', 'Critical'];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MADHAPUR_ID = 'madhapur'; // registry seed (migration 002), retired by 006: old records must keep working
const ACTIVE_ID = 'kphb-colony'; // an active registry location

// A realistic /detect response (shape from ai-service/schemas.py). Values are fixtures, not measurements.
const DETECT_BODY = {
  source: 'clip.mp4',
  total_frames_in_video: 900,
  frames_processed: 2,
  frame_interval: 5,
  processing_time_sec: 0.84,
  summary: { total_frames_sampled: 2, peak_vehicles_in_frame: 4, avg_vehicles_per_frame: 3.5 },
  indicators: null,
  frames: [
    { frame_index: 0, timestamp_sec: 0.0, vehicle_count: 4, vehicles: [], density_pct: 16.0 },
    { frame_index: 5, timestamp_sec: 0.2, vehicle_count: 3, vehicles: [], density_pct: 12.0 }
  ]
};
const T_EXPECTED = trafficSubindexT(DETECT_BODY).value;

// Weather fixture for the Open-Meteo stub: precipitation 2 mm -> 27; visibility 2000 m (2 km < 3) -> 35; wind 10 km/h -> 0.
// W = 62 (methodology §3.1). Visibility is requested only from the forecast API (D38).
const WEATHER_FIXTURE = { precipitation: 2, visibility: 2000, wind_speed_10m: 10 };
const W_EXPECTED = 62;

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const SAVED_ENV_AI_TIMEOUT = process.env.AI_TIMEOUT_MS;
let token;

function authHeader() {
  return { Authorization: `Bearer ${token}` };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

// ---- Open-Meteo stub (hourly values for every stamp in the requested range) --------------------------------

function utcDayOf(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function addUtcDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function stampsForDays(startDay, endDay) {
  const stamps = [];
  for (let day = startDay; day <= endDay; day = addUtcDays(day, 1)) {
    for (let h = 0; h < 24; h += 1) stamps.push(`${day}T${String(h).padStart(2, '0')}:00`);
  }
  return stamps;
}

function openMeteoBodyFor(url) {
  const params = new URL(url).searchParams;
  let startDay;
  let endDay;
  if (params.has('start_date')) {
    startDay = params.get('start_date');
    endDay = params.get('end_date');
  } else {
    const today = utcDayOf(Date.now());
    startDay = addUtcDays(today, -Number(params.get('past_days')));
    endDay = addUtcDays(today, Number(params.get('forecast_days')) - 1);
  }
  const time = stampsForDays(startDay, endDay);
  const hourly = { time };
  for (const name of params.get('hourly').split(',')) {
    hourly[name] = time.map(() => WEATHER_FIXTURE[name]);
  }
  return { latitude: Number(params.get('latitude')), longitude: Number(params.get('longitude')), hourly };
}

// Stubs the AI service (/detect) and Open-Meteo. weather === false: Open-Meteo fails (network error).
function routeFetch({ ai = DETECT_BODY, aiStatus = 200, weather = true } = {}) {
  return jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith('/detect')) {
      if (aiStatus !== 200) return jsonResponse({ detail: 'stubbed AI failure' }, aiStatus);
      return jsonResponse(ai);
    }
    if (url.includes('open-meteo.com') && weather) return jsonResponse(openMeteoBodyFor(url));
    throw new TypeError('fetch failed');
  });
}

function requestedUrls() {
  return global.fetch.mock.calls.map(([url]) => String(url));
}

// ---- Job helpers ----------------------------------------------------------------------------------------------

// A job row created the way the upload route creates it (status queued).
function createJobRow({ locationId = null, recordedAt = null } = {}) {
  const { job } = analysisRepository.createVideoAndJob({
    video: {
      original_filename: 'clip.mp4',
      stored_filename: `${crypto.randomUUID()}.mp4`,
      storage_path: path.join(os.tmpdir(), 'roadsense-assessment-test-not-read.mp4'),
      container_ext: '.mp4',
      size_bytes: 1024,
      location_id: locationId,
      recorded_at: recordedAt,
      uploaded_by: null
    },
    job: { config_json: { frame_interval: 5, max_frames: 200 }, created_by: null }
  });
  return job.id;
}

// A succeeded job with a result (no queue, no fetch): used by the repository and route tests.
function makeSucceededJob({ locationId = null, result = DETECT_BODY } = {}) {
  const jobId = createJobRow({ locationId });
  const now = new Date().toISOString();
  analysisRepository.markRunning(jobId, now);
  analysisRepository.markSucceeded(jobId, result, now);
  return jobId;
}

// Builds and stores an assessment for a succeeded job at a fixed clock time (no weather record).
function storeAssessment(jobId, { at, locationId = null } = {}) {
  const job = analysisRepository.getJob(jobId);
  const location = locationId ? locationRepository.getLocation(locationId) : null;
  const record = assessmentService.buildAssessment({ job, weatherRecord: null, location, now: new Date(at) });
  return assessmentRepository.insertAssessmentForJob(record);
}

// Enqueues an analysis through the real queue and waits for the worker to finish.
async function runQueued({ locationId = null, recordedAt = null } = {}) {
  const job = analysisJobService.createAnalysis({
    fileInfo: {
      filename: 'clip.mp4',
      savedAs: `${crypto.randomUUID()}.mp4`,
      filepath: path.join(os.tmpdir(), `roadsense-assessment-${crypto.randomUUID()}.mp4`),
      size: 1024
    },
    locationId,
    recordedAt,
    userId: null
  });
  await analysisJobService.waitForIdle();
  return job.id;
}

function assessmentRowsFor(jobId) {
  return getDb().prepare('SELECT * FROM risk_assessments WHERE analysis_job_id = ?').all(jobId);
}

function allAssessmentRows() {
  return getDb().prepare('SELECT * FROM risk_assessments').all();
}

function weatherRows() {
  return getDb().prepare('SELECT id FROM weather_records').all();
}

async function getAssessmentRoute(id) {
  return request(app).get(`/api/assessments/${id}`).set(authHeader());
}

beforeAll(() => {
  const operator = userRepository.findByEmail(process.env.SEED_OPERATOR_EMAIL);
  expect(operator).toBeTruthy();
  token = generateToken(operator);
});

beforeEach(() => {
  // Each test starts with no assessments and no weather records (the temp DB is shared within this file).
  getDb().prepare('DELETE FROM risk_assessments').run();
  getDb().prepare('DELETE FROM weather_records').run();
});

afterEach(async () => {
  await analysisJobService.waitForIdle();
  // Close the SQLite handle; the next test reopens it lazily through getDb().
  closeDb();
  jest.restoreAllMocks();
  if (SAVED_ENV_AI_TIMEOUT === undefined) {
    delete process.env.AI_TIMEOUT_MS;
  } else {
    process.env.AI_TIMEOUT_MS = SAVED_ENV_AI_TIMEOUT;
  }
});

// ---------------------------------------------------------------------------------------------------------------

describe('buildAssessment (pure, methodology §3.1 and §4, D40–D44)', () => {
  const NOW = new Date('2026-12-09T12:00:00.000Z');
  const location = {
    id: MADHAPUR_ID,
    coordinate_source: 'fixture source',
    coordinate_precision: 'exact',
    verified: false
  };
  const weatherRecord = {
    id: 'weather-1',
    provider: 'open-meteo-forecast',
    observed_time: '2026-12-09T10:00:00.000Z',
    freshness: 'live',
    variables: {
      precipitation_mm: 2,
      visibility_km: 2,
      wind_speed_10m_kmh: 10,
      time_basis: 'completed_hour',
      missing_inputs: []
    }
  };
  const job = { id: 'job-1', status: 'succeeded', result: DETECT_BODY, video: { location_id: MADHAPUR_ID } };

  test('T and W present: score, inputs, completeness, label, method and sources (H missing with its reason)', () => {
    const record = assessmentService.buildAssessment({ job, weatherRecord, location, now: NOW });

    expect(record.analysis_job_id).toBe('job-1');
    expect(record.location_id).toBe(MADHAPUR_ID);
    expect(record.inputs).toEqual({ T: T_EXPECTED, W: W_EXPECTED, H: null });
    const expected = computeRiskIndex({
      T: { value: T_EXPECTED, source: 'observed' },
      W: { value: W_EXPECTED, source: 'retrieved_context' },
      H: null
    });
    expect(record.score).toBe(expected.score);
    expect(record.category).toBe(expected.category);
    expect(TIERS).toContain(record.category);
    expect(record.label).toBe(LABEL);
    expect(record.completeness_pct).toBe(68); // pri-2: (T 60 + W 25) of 125 maximum points
    expect(record.method_version).toBe('pri-2');
    expect(record.missing_inputs).toEqual([{ input: 'H', reasons: ['historical_context_not_available'] }]);
    expect(record.factors.map((f) => f.input)).toEqual(['T', 'W']);
    expect(record.sources.T).toEqual({
      kind: 'observed',
      analysis_job_id: 'job-1',
      frames_processed: 2,
      missing_reason: null
    });
    expect(record.sources.W).toEqual({
      kind: 'retrieved_context',
      weather_record_id: 'weather-1',
      provider: 'open-meteo-forecast',
      observed_time: '2026-12-09T10:00:00.000Z',
      freshness: 'live',
      time_basis: 'completed_hour'
    });
    expect(record.sources.H).toEqual({ kind: 'missing', reason: 'historical_context_not_available' });
    expect(record.sources.demo).toBe(false);
    expect(record.sources.source).toBe('observed_or_derived');
    expect(JSON.parse(record.location_provenance)).toEqual({
      location_id: MADHAPUR_ID,
      coordinate_source: 'fixture source',
      coordinate_precision: 'exact',
      verified: false
    });
    expect(record.created_at).toBe('2026-12-09T12:00:00.000Z');
  });

  test('H present (D91): it joins the score with the documented weight and its source is stored', () => {
    const history = { value: 24.2, method: 'test-method', source_id: 'test-source' };
    const record = assessmentService.buildAssessment({ job, weatherRecord, location, history, now: NOW });
    expect(record.inputs).toEqual({ T: T_EXPECTED, W: W_EXPECTED, H: 24.2 });
    expect(record.completeness_pct).toBe(100);
    expect(record.missing_inputs).toEqual([]);
    expect(record.score).toBe(Math.round(Math.min(100, 0.6 * T_EXPECTED + 0.4 * 24.2 + 0.25 * W_EXPECTED))); // pri-2 (D99)
    expect(record.sources.H).toEqual({ kind: 'reference_statistics', ...history });
    expect(record.sources.demo).toBe(false);
  });

  test('H without a usable value stays missing with the given reason, never 0', () => {
    const history = { value: null, reason: 'test_missing_reason' };
    const record = assessmentService.buildAssessment({ job, weatherRecord, location, history, now: NOW });
    expect(record.inputs.H).toBeNull();
    expect(record.missing_inputs).toEqual([{ input: 'H', reasons: ['test_missing_reason'] }]);
    expect(record.sources.H).toEqual({ kind: 'missing', reason: 'test_missing_reason' });
  });

  test('H is missing with the D40 reason when no history is given', () => {
    const record = assessmentService.buildAssessment({ job, weatherRecord, location, now: NOW });
    expect(record.inputs.H).toBeNull();
    expect(record.missing_inputs).toContainEqual({ input: 'H', reasons: ['historical_context_not_available'] });
  });

  test('T missing (no frames): score and category null, T reason recorded, label still present', () => {
    const noFrames = { ...job, result: { ...DETECT_BODY, frames: [] } };
    const record = assessmentService.buildAssessment({ job: noFrames, weatherRecord, location, now: NOW });
    expect(record.score).toBeNull();
    expect(record.category).toBeNull();
    expect(record.inputs.T).toBeNull();
    expect(record.missing_inputs).toContainEqual({ input: 'T', reasons: ['no_frames'] });
    expect(record.sources.T.missing_reason).toBe('no_frames');
    expect(record.label).toBe(LABEL);
  });

  test('T missing (no detection result at all): reason no_detection_result', () => {
    const noResult = { ...job, result: null };
    const record = assessmentService.buildAssessment({ job: noResult, weatherRecord, location, now: NOW });
    expect(record.score).toBeNull();
    expect(record.missing_inputs).toContainEqual({ input: 'T', reasons: ['no_detection_result'] });
  });

  test('no location (D42): location_id and location_provenance null; W missing with no_location; still a record', () => {
    const record = assessmentService.buildAssessment({ job, weatherRecord, location: null, now: NOW });
    expect(record.location_id).toBeNull();
    expect(record.location_provenance).toBeNull();
    expect(record.inputs.W).toBeNull();
    expect(record.missing_inputs).toContainEqual({ input: 'W', reasons: ['no_location'] });
    expect(record.score).toBe(computeRiskIndex({ T: { value: T_EXPECTED, source: 'observed' } }).score);
    expect(record.completeness_pct).toBe(48); // pri-2: T 60 of 125 maximum points
  });

  test('location but no weather record: W missing with weather_record_unavailable and no weather id', () => {
    const record = assessmentService.buildAssessment({ job, weatherRecord: null, location, now: NOW });
    expect(record.missing_inputs).toContainEqual({ input: 'W', reasons: ['weather_record_unavailable'] });
    expect(record.sources.W.weather_record_id).toBeNull();
    expect(record.sources.W.provider).toBeNull();
  });

  test('archive record without visibility: W null with the record reason (not a substituted value)', () => {
    const archive = {
      ...weatherRecord,
      id: 'weather-archive',
      provider: 'open-meteo-archive',
      variables: {
        precipitation_mm: 2,
        visibility_km: null,
        wind_speed_10m_kmh: 10,
        time_basis: 'completed_hour',
        missing_inputs: ['visibility: not_provided_by_source']
      }
    };
    const record = assessmentService.buildAssessment({ job, weatherRecord: archive, location, now: NOW });
    expect(record.inputs.W).toBeNull();
    const wEntry = record.missing_inputs.find((entry) => entry.input === 'W');
    expect(wEntry.reasons).toContain('visibility: not_provided_by_source');
    expect(record.sources.W.weather_record_id).toBe('weather-archive');
  });

  test('unavailable weather record: W missing with record_unavailable for each variable', () => {
    const unavailable = {
      id: 'weather-x',
      provider: 'open-meteo-forecast',
      observed_time: null,
      freshness: 'unavailable',
      variables: { precipitation_mm: null, visibility_km: null, wind_speed_10m_kmh: null, missing_inputs: [] }
    };
    const record = assessmentService.buildAssessment({ job, weatherRecord: unavailable, location, now: NOW });
    const wEntry = record.missing_inputs.find((entry) => entry.input === 'W');
    expect(wEntry.reasons).toHaveLength(3);
    for (const reason of wEntry.reasons) expect(reason).toMatch(/: record_unavailable$/);
  });

  test('pure: the job object is not changed and the database is not used', () => {
    const insertSpy = jest.spyOn(assessmentRepository, 'insertAssessmentForJob');
    const before = JSON.stringify(job);
    assessmentService.buildAssessment({ job, weatherRecord, location, now: NOW });
    expect(JSON.stringify(job)).toBe(before);
    expect(insertSpy).not.toHaveBeenCalled();
  });

  test('the weights and tiers are the configured ones (pri-2, D99)', () => {
    expect(WEIGHTS).toEqual({ T: 0.60, H: 0.40 });
  });
});

describe('assessmentRepository (temp database)', () => {
  test('the database used by these tests is a temp file, not under backend/data', () => {
    expect(path.resolve(resolveDbPath()).toLowerCase().startsWith(path.resolve(os.tmpdir()).toLowerCase())).toBe(true);
  });

  test('insertAssessmentForJob: the first call creates, a repeated call returns the same id and inserts nothing (D43)', () => {
    const jobId = makeSucceededJob({ locationId: MADHAPUR_ID });
    const job = analysisRepository.getJob(jobId);
    const record = assessmentService.buildAssessment({ job, weatherRecord: null, location: locationRepository.getLocation(MADHAPUR_ID), now: new Date() });

    const first = assessmentRepository.insertAssessmentForJob(record);
    const second = assessmentRepository.insertAssessmentForJob(record);

    expect(first).toEqual({ id: expect.stringMatching(UUID_PATTERN), created: true });
    expect(second).toEqual({ id: first.id, created: false });
    expect(assessmentRowsFor(jobId)).toHaveLength(1);
  });

  test('insufficient data: score NULL and category NULL in the table; the API returns "Insufficient data"', () => {
    const jobId = makeSucceededJob({ result: { ...DETECT_BODY, frames: [] } });
    const { id } = storeAssessment(jobId, { at: '2026-12-09T12:00:00.000Z' });

    const row = getDb().prepare('SELECT score, category, label FROM risk_assessments WHERE id = ?').get(id);
    expect(row.score).toBeNull();
    expect(row.category).toBeNull();
    expect(row.label).toBe(LABEL);

    const api = assessmentRepository.getAssessment(id);
    expect(api.score).toBeNull();
    expect(api.category).toBe('Insufficient data');
    expect(api.label).toBe(LABEL);
  });

  test('getAssessment returns parsed JSON columns and the location provenance object', () => {
    const jobId = makeSucceededJob({ locationId: MADHAPUR_ID });
    const { id } = storeAssessment(jobId, { at: '2026-12-09T12:00:00.000Z', locationId: MADHAPUR_ID });
    const api = assessmentRepository.getAssessment(id);

    expect(api.analysis_job_id).toBe(jobId);
    expect(api.location_id).toBe(MADHAPUR_ID);
    expect(api.inputs).toEqual({ T: T_EXPECTED, W: null, H: null });
    expect(Array.isArray(api.factors)).toBe(true);
    expect(api.missing_inputs).toEqual(expect.arrayContaining([{ input: 'H', reasons: ['historical_context_not_available'] }]));
    expect(api.sources.H).toEqual({ kind: 'missing', reason: 'historical_context_not_available' });
    expect(api.location_provenance).toEqual(expect.objectContaining({ location_id: MADHAPUR_ID, verified: false }));
    expect(api.method_version).toBe('pri-2');
    expect(assessmentRepository.getAssessment(crypto.randomUUID())).toBeNull();
  });

  test('listAssessments: newest first, with analysis_job_id and location_id filters', () => {
    const jobA = makeSucceededJob({ locationId: MADHAPUR_ID });
    const jobB = makeSucceededJob({ locationId: null });
    const jobC = makeSucceededJob({ locationId: MADHAPUR_ID });
    const a = storeAssessment(jobA, { at: '2026-12-09T10:00:00.000Z', locationId: MADHAPUR_ID });
    const b = storeAssessment(jobB, { at: '2026-12-09T11:00:00.000Z' });
    const c = storeAssessment(jobC, { at: '2026-12-09T12:00:00.000Z', locationId: MADHAPUR_ID });

    const all = assessmentRepository.listAssessments({ limit: 10, offset: 0 });
    expect(all.total).toBe(3);
    expect(all.items.map((i) => i.id)).toEqual([c.id, b.id, a.id]);

    const byJob = assessmentRepository.listAssessments({ limit: 10, offset: 0, analysis_job_id: jobB });
    expect(byJob.total).toBe(1);
    expect(byJob.items[0].id).toBe(b.id);

    const byLocation = assessmentRepository.listAssessments({ limit: 10, offset: 0, location_id: MADHAPUR_ID });
    expect(byLocation.total).toBe(2);
    expect(byLocation.items.map((i) => i.id)).toEqual([c.id, a.id]);
  });
});

describe('job worker: one assessment per successful job (through the real queue)', () => {
  test('a successful job with a location and a forecast weather record creates exactly one complete assessment', async () => {
    routeFetch();
    const recordedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const jobId = await runQueued({ locationId: MADHAPUR_ID, recordedAt });

    expect(analysisRepository.getJob(jobId).status).toBe('succeeded');
    const rows = assessmentRowsFor(jobId);
    expect(rows).toHaveLength(1);
    expect(rows[0].label).toBe(LABEL);
    expect(rows[0].method_version).toBe('pri-2');
    expect(typeof rows[0].category).toBe('string');

    const api = assessmentRepository.getAssessment(rows[0].id);
    expect(api.analysis_job_id).toBe(jobId);
    expect(api.location_id).toBe(MADHAPUR_ID);
    expect(api.score).toBe(computeRiskIndex({
      T: { value: T_EXPECTED, source: 'observed' },
      W: { value: W_EXPECTED, source: 'retrieved_context' },
      H: null
    }).score);
    expect(TIERS).toContain(api.category);
    expect(api.inputs).toEqual({ T: T_EXPECTED, W: W_EXPECTED, H: null });
    expect(api.factors.map((f) => f.input)).toEqual(['T', 'W']);
    expect(api.completeness_pct).toBe(68);
    expect(api.missing_inputs).toEqual([{ input: 'H', reasons: ['historical_context_not_available'] }]);
    expect(api.sources.T).toEqual(expect.objectContaining({ kind: 'observed', analysis_job_id: jobId, missing_reason: null }));
    expect(api.sources.W.kind).toBe('retrieved_context');
    expect(api.sources.W.weather_record_id).toBe(weatherRows()[0].id);
    expect(api.sources.W.provider).toBe('open-meteo-forecast');
    expect(api.sources.W.freshness).toBe('live');
    expect(api.sources.H).toEqual({ kind: 'missing', reason: 'historical_context_not_available' });
    expect(api.sources.demo).toBe(false);
    expect(api.sources.source).toBe('observed_or_derived');
    expect(api.location_provenance).toEqual(expect.objectContaining({ location_id: MADHAPUR_ID }));
    expect(api.created_at).toMatch(ISO_PATTERN);
    expect(api.label).toBe(LABEL);

    // One AI call and one weather call; the assessment step made no extra fetch.
    const detectCalls = requestedUrls().filter((u) => u.endsWith('/detect'));
    expect(detectCalls).toHaveLength(1);
    expect(weatherRows()).toHaveLength(1);
  });

  test('a repeated call for the same job returns the existing id and inserts nothing', async () => {
    routeFetch();
    const recordedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const jobId = await runQueued({ locationId: MADHAPUR_ID, recordedAt });
    const [existing] = assessmentRowsFor(jobId);

    const weatherRecordId = weatherRows()[0].id;
    expect(analysisJobService.recordAssessmentForJob(jobId, weatherRecordId)).toEqual({
      assessment_id: existing.id,
      created: false
    });
    expect(assessmentRowsFor(jobId)).toHaveLength(1);
    expect(allAssessmentRows()).toHaveLength(1);
  });

  test('a failed job (AI service unreachable) creates no assessment and stays failed', async () => {
    routeFetch();
    global.fetch.mockImplementation(async () => { throw new TypeError('fetch failed'); });
    const jobId = await runQueued({ locationId: MADHAPUR_ID, recordedAt: '2024-03-10T10:20:00.000Z' });
    expect(analysisRepository.getJob(jobId).status).toBe('failed');
    expect(assessmentRowsFor(jobId)).toHaveLength(0);
    expect(allAssessmentRows()).toHaveLength(0);
  });

  test('a failed job (AI service returns HTTP 422) creates no assessment', async () => {
    routeFetch({ aiStatus: 422 });
    const jobId = await runQueued({ locationId: MADHAPUR_ID });
    expect(analysisRepository.getJob(jobId).status).toBe('failed');
    expect(assessmentRowsFor(jobId)).toHaveLength(0);
  });

  test('insufficient data through the worker: no frames gives score NULL, category NULL, and "Insufficient data" in the API', async () => {
    routeFetch({ ai: { ...DETECT_BODY, frames: [] } });
    const jobId = await runQueued({ locationId: MADHAPUR_ID, recordedAt: '2024-03-10T10:20:00.000Z' });
    expect(analysisRepository.getJob(jobId).status).toBe('succeeded');

    const [row] = assessmentRowsFor(jobId);
    expect(row.score).toBeNull();
    expect(row.category).toBeNull();
    expect(row.label).toBe(LABEL);

    const res = await getAssessmentRoute(row.id);
    expect(res.status).toBe(200);
    expect(res.body.score).toBeNull();
    expect(res.body.category).toBe('Insufficient data');
    expect(res.body.label).toBe(LABEL);
    expect(res.body.missing_inputs).toContainEqual({ input: 'T', reasons: ['no_frames'] });
  });

  test('a job with no location still gets an assessment: location null, W missing with no_location, no weather fetch', async () => {
    routeFetch();
    const jobId = await runQueued({ locationId: null, recordedAt: '2024-03-10T10:20:00.000Z' });

    expect(analysisRepository.getJob(jobId).status).toBe('succeeded');
    const [row] = assessmentRowsFor(jobId);
    expect(row).toBeDefined();
    expect(row.location_id).toBeNull();
    expect(row.location_provenance).toBeNull();
    expect(weatherRows()).toHaveLength(0);
    expect(requestedUrls().filter((u) => u.includes('open-meteo'))).toHaveLength(0);

    const api = assessmentRepository.getAssessment(row.id);
    expect(api.inputs.W).toBeNull();
    expect(api.missing_inputs).toContainEqual({ input: 'W', reasons: ['no_location'] });
    expect(api.label).toBe(LABEL);
  });

  test('an old recording is scored with the current weather of its location (D94)', async () => {
    routeFetch();
    const jobId = await runQueued({ locationId: MADHAPUR_ID, recordedAt: '2024-03-10T10:20:00.000Z' });

    const [row] = assessmentRowsFor(jobId);
    const api = assessmentRepository.getAssessment(row.id);
    expect(api.inputs.W).toBe(W_EXPECTED);
    expect(api.sources.W.provider).toBe('open-meteo-forecast');
    expect(Math.abs(Date.parse(api.sources.W.observed_time) - Date.now())).toBeLessThanOrEqual(3600000 + 60000);
    expect(requestedUrls().some((u) => u.includes('archive'))).toBe(false);
  });

  test('weather provider fails: an unavailable record is stored and W is missing with its reasons (no fallback value)', async () => {
    routeFetch({ weather: false });
    const jobId = await runQueued({ locationId: MADHAPUR_ID, recordedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() });

    expect(analysisRepository.getJob(jobId).status).toBe('succeeded');
    const [row] = assessmentRowsFor(jobId);
    const api = assessmentRepository.getAssessment(row.id);
    expect(api.inputs.W).toBeNull();
    expect(api.sources.W.freshness).toBe('unavailable');
    const wEntry = api.missing_inputs.find((entry) => entry.input === 'W');
    expect(wEntry.reasons.length).toBeGreaterThan(0);
    for (const reason of wEntry.reasons) expect(reason).toMatch(/: /);
  });

  test('the weather record cannot be stored: the job stays succeeded and W is missing with weather_record_unavailable', async () => {
    routeFetch();
    jest.spyOn(weatherRepository, 'insertWeatherRecord').mockImplementation(() => { throw new Error('disk full'); });
    jest.spyOn(logger, 'error').mockImplementation(() => {});
    const jobId = await runQueued({ locationId: MADHAPUR_ID, recordedAt: '2024-03-10T10:20:00.000Z' });

    expect(analysisRepository.getJob(jobId).status).toBe('succeeded');
    const [row] = assessmentRowsFor(jobId);
    const api = assessmentRepository.getAssessment(row.id);
    expect(api.sources.W.weather_record_id).toBeNull();
    expect(api.missing_inputs).toContainEqual({ input: 'W', reasons: ['weather_record_unavailable'] });
  });

  test('building the assessment throws: the job stays succeeded, nothing is stored, the error is logged under ASSESSMENT', async () => {
    routeFetch();
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    jest.spyOn(assessmentService, 'buildAssessment').mockImplementation(() => { throw new Error('build exploded'); });
    const jobId = await runQueued({ locationId: MADHAPUR_ID, recordedAt: '2024-03-10T10:20:00.000Z' });

    expect(analysisRepository.getJob(jobId).status).toBe('succeeded');
    expect(allAssessmentRows()).toHaveLength(0);
    expect(errorSpy).toHaveBeenCalledWith('ASSESSMENT', expect.stringContaining('build exploded'));
  });

  test('persisting the assessment throws: the job stays succeeded and the error is logged under ASSESSMENT', async () => {
    routeFetch();
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    jest.spyOn(assessmentRepository, 'insertAssessmentForJob').mockImplementation(() => { throw new Error('insert exploded'); });
    const jobId = await runQueued({ locationId: MADHAPUR_ID, recordedAt: '2024-03-10T10:20:00.000Z' });

    expect(analysisRepository.getJob(jobId).status).toBe('succeeded');
    expect(allAssessmentRows()).toHaveLength(0);
    expect(errorSpy).toHaveBeenCalledWith('ASSESSMENT', expect.stringContaining('insert exploded'));
  });

  test('recordAssessmentForJob never throws: an unknown job gives job_not_found; a queued job gives job_not_succeeded', () => {
    expect(analysisJobService.recordAssessmentForJob(crypto.randomUUID(), null)).toEqual({
      assessment_id: null,
      created: false,
      reason: 'job_not_found'
    });
    const queuedId = createJobRow({ locationId: MADHAPUR_ID });
    expect(analysisJobService.recordAssessmentForJob(queuedId, null)).toEqual({
      assessment_id: null,
      created: false,
      reason: 'job_not_succeeded'
    });
    expect(assessmentRowsFor(queuedId)).toHaveLength(0);
  });
});

describe('GET /api/assessments and GET /api/assessments/:id', () => {
  let jobA;
  let jobB;
  let jobC;
  let idA;
  let idB;
  let idC;

  beforeEach(() => {
    jobA = makeSucceededJob({ locationId: MADHAPUR_ID });
    jobB = makeSucceededJob({ locationId: null });
    jobC = makeSucceededJob({ locationId: MADHAPUR_ID });
    idA = storeAssessment(jobA, { at: '2026-12-09T10:00:00.000Z', locationId: MADHAPUR_ID }).id;
    idB = storeAssessment(jobB, { at: '2026-12-09T11:00:00.000Z' }).id;
    idC = storeAssessment(jobC, { at: '2026-12-09T12:00:00.000Z', locationId: MADHAPUR_ID }).id;
  });

  test('both routes require a bearer token (401 without one)', async () => {
    expect((await request(app).get('/api/assessments')).status).toBe(401);
    expect((await request(app).get(`/api/assessments/${idA}`)).status).toBe(401);
  });

  test('the list returns { items, total, limit, offset }, newest first, with the defaults 20 and 0', async () => {
    const res = await request(app).get('/api/assessments').set(authHeader());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: expect.any(Array), total: 3, limit: 20, offset: 0 });
    expect(res.body.items.map((i) => i.id)).toEqual([idC, idB, idA]);
    expect(res.body.items.every((i) => i.label === LABEL)).toBe(true);
  });

  test('pagination: limit and offset select the expected slice', async () => {
    const res = await request(app).get('/api/assessments?limit=1&offset=1').set(authHeader());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [expect.objectContaining({ id: idB })], total: 3, limit: 1, offset: 1 });
  });

  test.each([
    ['limit=0', 'limit'],
    ['limit=101', 'limit'],
    ['limit=abc', 'limit'],
    ['offset=-1', 'offset'],
    ['offset=1.5', 'offset']
  ])('invalid paging %s gives 400 naming %s', async (query, name) => {
    const res = await request(app).get(`/api/assessments?${query}`).set(authHeader());
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Bad Request');
    expect(res.body.message).toContain(name);
  });

  test('analysis_job_id and location_id filters; an empty filter gives 400', async () => {
    const byJob = await request(app).get(`/api/assessments?analysis_job_id=${jobB}`).set(authHeader());
    expect(byJob.status).toBe(200);
    expect(byJob.body.total).toBe(1);
    expect(byJob.body.items[0].id).toBe(idB);

    const byLocation = await request(app).get(`/api/assessments?location_id=${MADHAPUR_ID}`).set(authHeader());
    expect(byLocation.body.total).toBe(2);
    expect(byLocation.body.items.map((i) => i.id)).toEqual([idC, idA]);

    const empty = await request(app).get('/api/assessments?location_id=').set(authHeader());
    expect(empty.status).toBe(400);
  });

  test('GET /api/assessments/:id returns the assessment in API shape; an unknown id gives 404', async () => {
    const res = await getAssessmentRoute(idA);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(expect.objectContaining({
      id: idA,
      analysis_job_id: jobA,
      location_id: MADHAPUR_ID,
      label: LABEL,
      method_version: 'pri-2'
    }));
    expect(JSON.stringify(res.body).toLowerCase()).not.toContain('xgboost');

    const missing = await getAssessmentRoute(crypto.randomUUID());
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: 'Not Found' });
  });

  test('a database failure gives 503 JSON with the public message and no stack', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => {});
    jest.spyOn(assessmentRepository, 'listAssessments').mockImplementation(() => { throw new Error('SQLITE_CANTOPEN /secret/path'); });
    jest.spyOn(assessmentRepository, 'getAssessment').mockImplementation(() => { throw new Error('SQLITE_CANTOPEN /secret/path'); });

    const list = await request(app).get('/api/assessments').set(authHeader());
    expect(list.status).toBe(503);
    expect(list.body).toEqual({ error: 'Service Unavailable', message: 'Assessment store unavailable.' });
    expect(list.text).not.toContain('/secret/path');

    const one = await getAssessmentRoute(idA);
    expect(one.status).toBe(503);
    expect(one.body).toEqual({ error: 'Service Unavailable', message: 'Assessment store unavailable.' });
  });
});

// UI simplification (2026-12-16): both assessment routes attach the weather readings saved for the run.
describe('assessment routes attach the saved weather readings (display only)', () => {
  function storeWithWeather(variables) {
    const jobId = makeSucceededJob({ locationId: MADHAPUR_ID });
    const weatherId = weatherRepository.insertWeatherRecord({
      provider: 'open-meteo-forecast',
      requested_lat: 17.44,
      requested_lon: 78.38,
      requested_time: '2026-12-03T14:57:00.000Z',
      observed_time: '2026-12-03T15:00:00.000Z',
      retrieved_at: '2026-12-16T15:00:00.000Z',
      variables,
      freshness: 'live',
      kind: 'job_weather'
    });
    const job = analysisRepository.getJob(jobId);
    const location = locationRepository.getLocation(MADHAPUR_ID);
    const weatherRecord = weatherRepository.getWeatherRecord(weatherId);
    const record = assessmentService.buildAssessment({ job, weatherRecord, location, now: new Date('2026-12-16T15:00:05.000Z') });
    return { jobId, assessment: assessmentRepository.insertAssessmentForJob(record) };
  }

  test('GET /api/assessments/:id and the list by job both return the stored rain, visibility and wind', async () => {
    const { jobId, assessment } = storeWithWeather({
      precipitation_mm: 0, visibility_m: 9300, visibility_km: 9.3, wind_speed_10m_kmh: 7.1, missing_inputs: [], time_basis: 'completed_hour'
    });
    const expected = {
      provider: 'open-meteo-forecast',
      observed_time: '2026-12-03T15:00:00.000Z',
      requested_time: '2026-12-03T14:57:00.000Z',
      freshness: 'live',
      precipitation_mm: 0,
      visibility_km: 9.3,
      wind_speed_10m_kmh: 7.1,
      missing_inputs: []
    };
    const one = await getAssessmentRoute(assessment.id);
    expect(one.status).toBe(200);
    expect(one.body.weather).toEqual(expected);

    const list = await request(app).get(`/api/assessments?analysis_job_id=${jobId}`).set(authHeader());
    expect(list.status).toBe(200);
    expect(list.body.items[0].weather).toEqual(expected);
    // The score inputs are unchanged by the display field.
    const stored = assessmentRepository.getAssessment(assessment.id);
    expect(one.body.inputs).toEqual(stored.inputs);
    expect(one.body.score).toBe(stored.score);
  });

  test('missing readings stay null (never a default); no weather record gives weather: null', async () => {
    const { assessment } = storeWithWeather({
      precipitation_mm: 0, visibility_m: null, visibility_km: null, wind_speed_10m_kmh: null,
      missing_inputs: ['visibility: missing_from_response', 'wind_speed_10m: missing_from_response']
    });
    const one = await getAssessmentRoute(assessment.id);
    expect(one.body.weather.visibility_km).toBeNull();
    expect(one.body.weather.wind_speed_10m_kmh).toBeNull();
    expect(one.body.weather.missing_inputs).toHaveLength(2);

    const jobId = makeSucceededJob({ locationId: MADHAPUR_ID });
    const bare = storeAssessment(jobId, { at: '2026-12-16T15:00:00.000Z', locationId: MADHAPUR_ID });
    const none = await getAssessmentRoute(bare.id);
    expect(none.status).toBe(200);
    expect(none.body.weather).toBeNull();
  });

  test('a weather lookup failure keeps the assessment and gives weather: null', async () => {
    const { assessment } = storeWithWeather({ precipitation_mm: 1.2, visibility_km: 4, wind_speed_10m_kmh: 10 });
    jest.spyOn(logger, 'warn').mockImplementation(() => {});
    jest.spyOn(weatherRepository, 'getWeatherRecord').mockImplementation(() => { throw new Error('SQLITE_BUSY /secret/path'); });
    const one = await getAssessmentRoute(assessment.id);
    expect(one.status).toBe(200);
    expect(one.body.id).toBe(assessment.id);
    expect(one.body.weather).toBeNull();
    expect(one.text).not.toContain('/secret/path');
  });
});

describe('GET /api/risk/location/:locationId is context-only (D41)', () => {
  beforeEach(() => {
    jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('api.open-meteo.com')) {
        // Precipitation and visibility are absent from the provider response.
        return jsonResponse({
          current: {
            temperature_2m: 28.5,
            relative_humidity_2m: 60,
            precipitation: null,
            weather_code: 3,
            wind_speed_10m: 10,
            visibility: null
          }
        });
      }
      throw new TypeError('fetch failed');
    });
  });

  test('no score, tier, colour, composite or weights; risk_assessment is null and the note points to /api/assessments', async () => {
    const res = await request(app).get(`/api/risk/location/${ACTIVE_ID}?refresh=true`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.risk_assessment).toBeNull();
    expect(res.body.assessment_note).toBe('Risk is assessed per analysed video. See /api/assessments.');
    expect(Object.keys(res.body)).not.toEqual(expect.arrayContaining(['score', 'category', 'color']));

    const text = JSON.stringify(res.body);
    expect(text).not.toContain('Provisional Risk Index (R)');
    expect(text).not.toContain('Low Risk');
    expect(text).not.toContain('weights_configured');
    expect(text).not.toContain('composite');
    expect(text).not.toContain('baseline-heuristic-v1.1');
    expect(res.body.data_provenance_audit.map((row) => row.feature)).not.toContain('Provisional Risk Index (R)');
  });

  test('T5.2 contract check: no prediction_status, no heuristic_model_type, and no provenance row naming a score or index', async () => {
    const res = await request(app).get(`/api/risk/location/${ACTIVE_ID}?refresh=true`);
    expect(res.status).toBe(200);

    const text = JSON.stringify(res.body);
    expect(text).not.toContain('prediction_status');
    expect(text).not.toContain('heuristic_model_type');
    expect(Array.isArray(res.body.data_provenance_audit)).toBe(true);
    for (const row of res.body.data_provenance_audit) {
      expect(row.feature).not.toMatch(/score|index/i);
    }
  });

  test('context is kept: location, weather, traffic and accident context are still returned', async () => {
    const res = await request(app).get(`/api/risk/location/${ACTIVE_ID}?refresh=true`);
    expect(res.body.location.id).toBe(ACTIVE_ID);
    expect(res.body.weather).toBeDefined();
    expect(res.body.traffic_flow).toBeDefined();
    expect(res.body.accident_history).toBeDefined();
    expect(Array.isArray(res.body.data_provenance_audit)).toBe(true);
  });

  test('no defaulted weather values: absent provider values stay null (not 10000 m visibility, not 0 mm rain)', async () => {
    const res = await request(app).get(`/api/risk/location/${ACTIVE_ID}?refresh=true`);
    expect(res.body.weather.conditions.precipitation_mm).toBeNull();
    expect(res.body.weather.conditions.visibility_meters).toBeNull();
    expect(res.body.weather.conditions.visibility_meters).not.toBe(10000);
  });

  test('grep-style: server.js has no "?? 10000" default and no tier or composite code left on this route', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '..', 'server.js'), 'utf8');
    expect(source).not.toContain('?? 10000');
    expect(source).not.toContain('compositeRiskScore');
    expect(source).not.toContain('riskTier');
    expect(source).not.toContain('Provisional Multi-Factor');
  });
});

