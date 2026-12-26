// backend/__tests__/alerts.test.js
//
// T5.3 (F8, decisions D3, D45–D50): alerts are created only from saved assessments with category High or Critical.
// Covers: alertRepository on a temp database, recordAlertForAssessment (boundaries 66/67 and 84/85), the job worker
// through the real queue (including a failing alert save), the GET /api/alerts routes, and the socket connection
// handler (no detection-frame handler, no live_traffic_update broadcast).
//
// No network: every fetch is stubbed per test (AI service). Temp SQLite database and temp DATA_DIR from testEnv.js.
// Fixture values below are test inputs, not measurements.

// Set before the services are required: dotenv never overrides an existing variable, so no real key is loaded.
process.env.OPENWEATHER_API_KEY = '';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const request = require('supertest');

const { app, io } = require('../server');
const analysisJobService = require('../services/analysisJobService');
const analysisRepository = require('../repositories/analysisRepository');
const assessmentRepository = require('../repositories/assessmentRepository');
const alertRepository = require('../repositories/alertRepository');
const userRepository = require('../repositories/userRepository');
const logger = require('../utils/logger');
const { generateToken } = require('../utils/auth');
const { getDb, closeDb, resolveDbPath } = require('../db');
const { computeRiskIndex } = require('../utils/riskIndex');
const { LABEL } = require('../config/riskConfig');

const MADHAPUR_ID = 'madhapur'; // registry seed (migration 002)
const JSON_HEADERS = { 'Content-Type': 'application/json' };
const ALERT_TAG = 'ALERT';

let token;
let adminToken;

function authHeader() {
  return { Authorization: `Bearer ${token}` };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

// A /detect response with one frame whose vehicle_count sets the latest-frame Rt (T). Fixture values, not measurements.
function detectBodyWithCount(vehicleCount) {
  return {
    source: 'clip.mp4',
    total_frames_in_video: 900,
    frames_processed: 1,
    frame_interval: 5,
    processing_time_sec: 0.5,
    summary: { total_frames_sampled: 1, peak_vehicles_in_frame: vehicleCount, avg_vehicles_per_frame: vehicleCount },
    indicators: null,
    frames: [{ frame_index: 0, timestamp_sec: 0.0, vehicle_count: vehicleCount, vehicles: [], density_pct: 10 }]
  };
}

// Stubs the AI service only. Any other host is refused (the test env guard would refuse it anyway).
function routeFetch({ ai, aiStatus = 200 } = {}) {
  return jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith('/detect')) {
      if (aiStatus !== 200) return jsonResponse({ detail: 'stubbed AI failure' }, aiStatus);
      return jsonResponse(ai);
    }
    throw new TypeError('fetch failed');
  });
}

// ---- Helpers ------------------------------------------------------------------------------------------------------

// A succeeded job with a result (no queue, no fetch).
function makeSucceededJob({ locationId = null, result = detectBodyWithCount(3) } = {}) {
  const { job } = analysisRepository.createVideoAndJob({
    video: {
      original_filename: 'clip.mp4',
      stored_filename: `${crypto.randomUUID()}.mp4`,
      storage_path: path.join(os.tmpdir(), 'roadsense-alert-test-not-read.mp4'),
      container_ext: '.mp4',
      size_bytes: 1024,
      location_id: locationId,
      recorded_at: null,
      uploaded_by: null
    },
    job: { config_json: { frame_interval: 5, max_frames: 200 }, created_by: null }
  });
  const now = new Date().toISOString();
  analysisRepository.markRunning(job.id, now);
  analysisRepository.markSucceeded(job.id, result, now);
  return job.id;
}

// Stores an assessment with a chosen T (the observed traffic sub-index), W and H missing. The score comes from the
// real computeRiskIndex, so a T of 67 gives score 67 and category High (D3). A null T stores 'Insufficient data'.
function storeWithT(jobId, value, { locationId = null, at = '2026-12-09T10:00:00.000Z' } = {}) {
  const idx = computeRiskIndex({
    T: value === null ? null : { value, source: 'observed' },
    W: null,
    H: null
  });
  const missingInputs = [];
  if (value === null) missingInputs.push({ input: 'T', reasons: ['latest_frame_vehicle_count_not_numeric'] });
  missingInputs.push({ input: 'W', reasons: [locationId ? 'weather_record_unavailable' : 'no_location'] });
  missingInputs.push({ input: 'H', reasons: ['historical_context_not_available'] });
  const stored = assessmentRepository.insertAssessmentForJob({
    analysis_job_id: jobId,
    location_id: locationId,
    score: idx.score,
    category: idx.score === null ? null : idx.category,
    label: idx.label,
    inputs: idx.inputs,
    factors: idx.factors,
    completeness_pct: idx.completeness_pct,
    missing_inputs: missingInputs,
    method_version: idx.method_version,
    sources: { T: { kind: 'observed', analysis_job_id: jobId }, H: { kind: 'missing' }, demo: idx.demo, source: idx.source },
    location_provenance: null,
    created_at: at
  });
  // Returns the stored assessment in API shape (score, category, factors, label, method_version, ...).
  return assessmentRepository.getAssessment(stored.id);
}

function alertRowsFor(assessmentId) {
  return getDb().prepare('SELECT * FROM alerts WHERE assessment_id = ?').all(assessmentId);
}

function allAlertRows() {
  return getDb().prepare('SELECT * FROM alerts').all();
}

function assessmentRowsFor(jobId) {
  return getDb().prepare('SELECT * FROM risk_assessments WHERE analysis_job_id = ?').all(jobId);
}

// Enqueues an analysis through the real queue and waits for the worker to finish.
async function runQueued({ locationId = null } = {}) {
  const job = analysisJobService.createAnalysis({
    fileInfo: {
      filename: 'clip.mp4',
      savedAs: `${crypto.randomUUID()}.mp4`,
      filepath: path.join(os.tmpdir(), `roadsense-alert-${crypto.randomUUID()}.mp4`),
      size: 1024
    },
    locationId,
    recordedAt: null,
    userId: null
  });
  await analysisJobService.waitForIdle();
  return job.id;
}

beforeAll(() => {
  const operator = userRepository.findByEmail(process.env.SEED_OPERATOR_EMAIL);
  expect(operator).toBeTruthy();
  token = generateToken(operator);
  const admin = userRepository.findByEmail(process.env.SEED_ADMIN_EMAIL);
  expect(admin).toBeTruthy();
  adminToken = generateToken(admin);
});

beforeEach(() => {
  // The temp database is shared within this file; each test starts with no alerts and no assessments.
  getDb().prepare('DELETE FROM alerts').run();
  getDb().prepare('DELETE FROM risk_assessments').run();
  getDb().prepare('DELETE FROM weather_records').run();
});

afterEach(async () => {
  await analysisJobService.waitForIdle();
  // Close the SQLite handle; the next test reopens it lazily through getDb().
  closeDb();
  jest.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------------------------------

describe('alertRepository.createAlertForAssessment (D45)', () => {
  const REASONS = [{ type: 'label', text: LABEL }];

  test('creates one alert with status New and the given category, location and reasons', () => {
    const jobId = makeSucceededJob();
    const assessment = storeWithT(jobId, 70, { locationId: MADHAPUR_ID });
    const created = alertRepository.createAlertForAssessment({
      assessment_id: assessment.id,
      location_id: MADHAPUR_ID,
      category: 'High',
      reasons: REASONS,
      created_at: '2026-12-09T10:00:00.000Z'
    });
    expect(created.created).toBe(true);
    const alert = alertRepository.getAlert(created.id);
    expect(alert).toEqual({
      id: created.id,
      assessment_id: assessment.id,
      location_id: MADHAPUR_ID,
      category: 'High',
      reasons: REASONS,
      status: 'New',
      created_at: '2026-12-09T10:00:00.000Z'
    });
  });

  test('a repeat call for the same assessment returns the existing id and inserts nothing', () => {
    const jobId = makeSucceededJob();
    const assessment = storeWithT(jobId, 90);
    const input = { assessment_id: assessment.id, location_id: null, category: 'Critical', reasons: REASONS, created_at: '2026-12-09T10:00:00.000Z' };
    const first = alertRepository.createAlertForAssessment(input);
    const second = alertRepository.createAlertForAssessment({ ...input, created_at: '2026-12-09T10:05:00.000Z' });
    expect(first.created).toBe(true);
    expect(second).toEqual({ id: first.id, created: false });
    expect(alertRowsFor(assessment.id)).toHaveLength(1);
  });

  test.each([
    ['Low', 'Low'],
    ['Medium', 'Medium'],
    ['Insufficient data', 'Insufficient data'],
    ['null', null]
  ])('refuses category %s (only High and Critical alert, D3)', (_label, category) => {
    const jobId = makeSucceededJob();
    const assessment = storeWithT(jobId, 40);
    expect(() => alertRepository.createAlertForAssessment({
      assessment_id: assessment.id, location_id: null, category, reasons: REASONS, created_at: '2026-12-09T10:00:00.000Z'
    })).toThrow(/High or Critical/);
    expect(allAlertRows()).toHaveLength(0);
  });

  test('refuses invalid input: missing assessment_id, non-array reasons, missing created_at, bad location_id', () => {
    const jobId = makeSucceededJob();
    const assessment = storeWithT(jobId, 70);
    const base = { assessment_id: assessment.id, category: 'High', reasons: REASONS, created_at: '2026-12-09T10:00:00.000Z' };
    expect(() => alertRepository.createAlertForAssessment({ ...base, assessment_id: '  ' })).toThrow(/assessment_id/);
    expect(() => alertRepository.createAlertForAssessment({ ...base, reasons: 'text' })).toThrow(/reasons/);
    expect(() => alertRepository.createAlertForAssessment({ ...base, created_at: '' })).toThrow(/created_at/);
    expect(() => alertRepository.createAlertForAssessment({ ...base, location_id: '' })).toThrow(/location_id/);
    expect(() => alertRepository.createAlertForAssessment(null)).toThrow(/object/);
    expect(allAlertRows()).toHaveLength(0);
  });

  test('refuses an assessment id that does not exist (foreign key)', () => {
    expect(() => alertRepository.createAlertForAssessment({
      assessment_id: 'no-such-assessment', location_id: null, category: 'High', reasons: REASONS, created_at: '2026-12-09T10:00:00.000Z'
    })).toThrow();
    expect(allAlertRows()).toHaveLength(0);
  });

  test('getAlert returns null for an unknown id', () => {
    expect(alertRepository.getAlert('no-such-alert')).toBeNull();
  });
});

describe('recordAlertForAssessment: category boundaries (D3, acceptance)', () => {
  // D3 tier edges (Low 0–34, Medium 35–66, High 67–84, Critical 85–100). High and Critical alert; the rest do not.
  test.each([
    [34, 'Low', false],
    [35, 'Medium', false],
    [66, 'Medium', false],
    [67, 'High', true],
    [84, 'High', true],
    [85, 'Critical', true],
    [100, 'Critical', true]
  ])('T %i gives category %s: alert created %s', (t, category, alertExpected) => {
    const jobId = makeSucceededJob();
    const assessment = storeWithT(jobId, t);
    expect(assessment.score).toBe(t);
    expect(assessment.category).toBe(category);

    const result = analysisJobService.recordAlertForAssessment(assessment.id);
    expect(alertRowsFor(assessment.id)).toHaveLength(alertExpected ? 1 : 0);
    if (alertExpected) {
      expect(result.created).toBe(true);
      expect(result.alert_id).toEqual(expect.any(String));
    } else {
      expect(result.created).toBe(false);
      expect(result.alert_id).toBeNull();
    }
  });

  test('a null score ("Insufficient data") creates no alert', () => {
    const jobId = makeSucceededJob();
    const assessment = storeWithT(jobId, null);
    expect(assessment.category).toBe('Insufficient data');
    const result = analysisJobService.recordAlertForAssessment(assessment.id);
    expect(result).toEqual({ alert_id: null, created: false, reason: 'no_score' });
    expect(allAlertRows()).toHaveLength(0);
  });

  test('an unknown assessment id creates no alert and does not throw', () => {
    const result = analysisJobService.recordAlertForAssessment('no-such-assessment');
    expect(result).toEqual({ alert_id: null, created: false, reason: 'assessment_not_found' });
    expect(allAlertRows()).toHaveLength(0);
  });

  test('a repeat call creates no second alert', () => {
    const jobId = makeSucceededJob();
    const assessment = storeWithT(jobId, 75);
    const first = analysisJobService.recordAlertForAssessment(assessment.id);
    const second = analysisJobService.recordAlertForAssessment(assessment.id);
    expect(first.created).toBe(true);
    expect(second).toEqual({ alert_id: first.alert_id, created: false, reason: 'already_exists' });
    expect(alertRowsFor(assessment.id)).toHaveLength(1);
  });

  test('the alert copies the assessment location and category, and starts as New', () => {
    const jobId = makeSucceededJob({ locationId: MADHAPUR_ID });
    const assessment = storeWithT(jobId, 88, { locationId: MADHAPUR_ID });
    const { alert_id: alertId } = analysisJobService.recordAlertForAssessment(assessment.id);
    const alert = alertRepository.getAlert(alertId);
    expect(alert.assessment_id).toBe(assessment.id);
    expect(alert.location_id).toBe(MADHAPUR_ID);
    expect(alert.category).toBe('Critical');
    expect(alert.status).toBe('New');
    expect(alert.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

describe('alert reasons (D45, no invented values)', () => {
  test('reasons carry the factors, the missing H input with its reason, the label and the score entry', () => {
    const jobId = makeSucceededJob({ locationId: MADHAPUR_ID });
    const assessment = storeWithT(jobId, 72, { locationId: MADHAPUR_ID });
    const { alert_id: alertId } = analysisJobService.recordAlertForAssessment(assessment.id);
    const { reasons } = alertRepository.getAlert(alertId);

    const factor = reasons.find((r) => r.type === 'factor' && r.input === 'T');
    expect(factor).toEqual({ type: 'factor', input: 'T', value: 72, weight: 1, contribution: 72 });

    const missingH = reasons.find((r) => r.type === 'missing_input' && r.input === 'H');
    expect(missingH.reasons).toContain('historical_context_not_available');

    expect(reasons).toContainEqual({ type: 'label', text: 'Provisional Risk Index — not a validated accident probability' });
    expect(reasons).toContainEqual({
      type: 'score',
      score: 72,
      category: 'High',
      method_version: assessment.method_version,
      completeness_pct: assessment.completeness_pct
    });
  });

  test('reasons are JSON-serialisable with no undefined or NaN values', () => {
    const jobId = makeSucceededJob();
    const assessment = storeWithT(jobId, 80);
    const { alert_id: alertId } = analysisJobService.recordAlertForAssessment(assessment.id);
    const raw = getDb().prepare('SELECT reasons_json FROM alerts WHERE id = ?').get(alertId).reasons_json;
    expect(raw).not.toMatch(/NaN|undefined/);
    expect(JSON.parse(raw)).toEqual(alertRepository.getAlert(alertId).reasons);
  });

  test('buildAlertReasons copies missing values as null and never fills a default', () => {
    const reasons = analysisJobService.buildAlertReasons({
      factors: [{ input: 'T', value: 90 }],
      missing_inputs: [{ input: 'W' }],
      label: LABEL,
      score: 90,
      category: 'Critical',
      method_version: 'pri-1',
      completeness_pct: null
    });
    expect(reasons[0]).toEqual({ type: 'factor', input: 'T', value: 90, weight: null, contribution: null });
    expect(reasons[1]).toEqual({ type: 'missing_input', input: 'W', reasons: [] });
    expect(reasons[3]).toEqual({ type: 'score', score: 90, category: 'Critical', method_version: 'pri-1', completeness_pct: null });
  });
});

describe('job worker creates alerts (end-to-end through the queue, D3, D45)', () => {
  test('a High result (latest vehicle_count 21, T 68) gives one New alert for the saved assessment', async () => {
    routeFetch({ ai: detectBodyWithCount(21) });
    const jobId = await runQueued();
    expect(analysisRepository.getJob(jobId).status).toBe('succeeded');

    const [assessment] = assessmentRowsFor(jobId);
    expect(assessment.score).toBe(68);
    expect(assessment.category).toBe('High');
    const [alert] = alertRowsFor(assessment.id);
    expect(alert).toBeTruthy();
    expect(alert.status).toBe('New');
    expect(alert.category).toBe('High');
    expect(allAlertRows()).toHaveLength(1);
  });

  test('a Critical result (latest vehicle_count 25, T 85) gives one alert', async () => {
    routeFetch({ ai: detectBodyWithCount(25) });
    const jobId = await runQueued();
    const [assessment] = assessmentRowsFor(jobId);
    expect(assessment.category).toBe('Critical');
    expect(alertRowsFor(assessment.id)).toHaveLength(1);
  });

  test('a Medium result (vehicle_count 20, T 63) creates an assessment and no alert', async () => {
    routeFetch({ ai: detectBodyWithCount(20) });
    const jobId = await runQueued();
    const [assessment] = assessmentRowsFor(jobId);
    expect(assessment.category).toBe('Medium');
    expect(allAlertRows()).toHaveLength(0);
  });

  test('a Low result (vehicle_count 1, T 3) creates no alert', async () => {
    routeFetch({ ai: detectBodyWithCount(1) });
    const jobId = await runQueued();
    const [assessment] = assessmentRowsFor(jobId);
    expect(assessment.category).toBe('Low');
    expect(allAlertRows()).toHaveLength(0);
  });

  test('an AI result with no frames ("Insufficient data") creates no alert', async () => {
    routeFetch({ ai: { ...detectBodyWithCount(30), frames: [], frames_processed: 0 } });
    const jobId = await runQueued();
    expect(analysisRepository.getJob(jobId).status).toBe('succeeded');
    const [assessment] = assessmentRowsFor(jobId);
    expect(assessment.score).toBeNull();
    expect(allAlertRows()).toHaveLength(0);
  });

  test('a failed job creates no assessment and no alert', async () => {
    routeFetch({ aiStatus: 500 });
    const jobId = await runQueued();
    expect(analysisRepository.getJob(jobId).status).toBe('failed');
    expect(assessmentRowsFor(jobId)).toHaveLength(0);
    expect(allAlertRows()).toHaveLength(0);
  });

  test('a failing alert save leaves the job succeeded, keeps the assessment, and logs under ALERT', async () => {
    routeFetch({ ai: detectBodyWithCount(21) });
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const createSpy = jest.spyOn(alertRepository, 'createAlertForAssessment').mockImplementation(() => {
      throw new Error('simulated alert write failure');
    });

    const jobId = await runQueued();

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(analysisRepository.getJob(jobId).status).toBe('succeeded');
    const [assessment] = assessmentRowsFor(jobId);
    expect(assessment.category).toBe('High');
    expect(allAlertRows()).toHaveLength(0);
    const alertLogs = errorSpy.mock.calls.filter((call) => call[0] === ALERT_TAG);
    expect(alertLogs.length).toBeGreaterThanOrEqual(1);
    expect(alertLogs[0][1]).toContain('simulated alert write failure');
  });

  test('a repeated assessment call for the same job creates no second alert', () => {
    const jobId = makeSucceededJob({ result: detectBodyWithCount(21) });
    const first = analysisJobService.recordAssessmentForJob(jobId, null);
    expect(first.created).toBe(true);
    expect(analysisJobService.recordAlertForAssessment(first.assessment_id).created).toBe(true);

    const second = analysisJobService.recordAssessmentForJob(jobId, null);
    expect(second.created).toBe(false);
    expect(allAlertRows()).toHaveLength(1);
  });

  test('recordAssessmentForJob on a failed job creates no assessment, so no alert can follow', () => {
    const { job } = analysisRepository.createVideoAndJob({
      video: {
        original_filename: 'clip.mp4', stored_filename: `${crypto.randomUUID()}.mp4`,
        storage_path: path.join(os.tmpdir(), 'roadsense-alert-failed.mp4'), container_ext: '.mp4', size_bytes: 1,
        location_id: null, recorded_at: null, uploaded_by: null
      },
      job: { config_json: {}, created_by: null }
    });
    analysisRepository.markRunning(job.id, new Date().toISOString());
    analysisRepository.markFailed(job.id, 'failed for the test', new Date().toISOString());
    const result = analysisJobService.recordAssessmentForJob(job.id, null);
    expect(result.created).toBe(false);
    expect(assessmentRowsFor(job.id)).toHaveLength(0);
    expect(allAlertRows()).toHaveLength(0);
  });
});

describe('two writers racing for the same assessments (worker_threads, separate connections)', () => {
  // Each worker thread opens its own connection to the same temp database file and calls createAlertForAssessment
  // for every assessment, in a different order. The check-then-insert runs in an immediate transaction, so exactly one
  // writer wins each assessment. Temp database only; DATA_DIR is passed explicitly to the worker.
  function raceWriters(assessmentIds, workerCount) {
    const repoPath = path.resolve(__dirname, '../repositories/alertRepository.js');
    const dbPath = resolveDbPath();
    const code = `
      const { workerData, parentPort } = require('node:worker_threads');
      process.env.DATA_DIR = workerData.dataDir;
      const alertRepository = require(workerData.repoPath);
      const { resolveDbPath } = require(workerData.dbModulePath);
      try {
        let created = 0;
        for (const assessmentId of workerData.ids) {
          const result = alertRepository.createAlertForAssessment({
            assessment_id: assessmentId,
            location_id: null,
            category: 'High',
            reasons: [{ type: 'label', text: workerData.label }],
            created_at: new Date().toISOString()
          });
          if (result.created) created += 1;
        }
        parentPort.postMessage({ ok: true, created, dbPath: resolveDbPath() });
      } catch (err) {
        parentPort.postMessage({ ok: false, error: String(err && err.message) });
      }
    `;
    const runs = [];
    for (let w = 0; w < workerCount; w += 1) {
      const ids = [...assessmentIds].sort(() => Math.random() - 0.5);
      const worker = new Worker(code, {
        eval: true,
        workerData: {
          ids,
          label: LABEL,
          dataDir: process.env.DATA_DIR,
          repoPath,
          dbModulePath: path.resolve(__dirname, '../db/index.js')
        },
        env: { ...process.env }
      });
      runs.push(new Promise((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
      }));
    }
    return Promise.all(runs).then((messages) => ({ messages, dbPath }));
  }

  test('four writers over 30 assessments create exactly one alert per assessment', async () => {
    const assessmentIds = [];
    for (let i = 0; i < 30; i += 1) {
      const jobId = makeSucceededJob();
      assessmentIds.push(storeWithT(jobId, 70 + (i % 10)).id);
    }
    const { messages, dbPath } = await raceWriters(assessmentIds, 4);

    // The workers must have used the temp database, never backend/data.
    expect(path.resolve(dbPath).startsWith(path.resolve(os.tmpdir()))).toBe(true);
    for (const message of messages) expect(message.ok).toBe(true);
    expect(messages.reduce((sum, m) => sum + m.created, 0)).toBe(assessmentIds.length);

    const rows = getDb().prepare('SELECT assessment_id, COUNT(*) AS n FROM alerts GROUP BY assessment_id').all();
    expect(rows).toHaveLength(assessmentIds.length);
    for (const row of rows) expect(row.n).toBe(1);
  });
});

describe('GET /api/alerts and GET /api/alerts/:id', () => {
  let assessmentA;
  let assessmentB;
  let assessmentC;
  let alertA;
  let alertB;
  let alertC;

  beforeEach(() => {
    // Alerts are inserted directly with fixed created_at values so the newest-first order is deterministic.
    assessmentA = storeWithT(makeSucceededJob({ locationId: MADHAPUR_ID }), 70, { locationId: MADHAPUR_ID });
    assessmentB = storeWithT(makeSucceededJob(), 90);
    assessmentC = storeWithT(makeSucceededJob({ locationId: MADHAPUR_ID }), 68, { locationId: MADHAPUR_ID });
    const reasons = [{ type: 'label', text: LABEL }];
    alertA = alertRepository.createAlertForAssessment({ assessment_id: assessmentA.id, location_id: MADHAPUR_ID, category: 'High', reasons, created_at: '2026-12-09T10:00:00.000Z' }).id;
    alertB = alertRepository.createAlertForAssessment({ assessment_id: assessmentB.id, location_id: null, category: 'Critical', reasons, created_at: '2026-12-09T11:00:00.000Z' }).id;
    alertC = alertRepository.createAlertForAssessment({ assessment_id: assessmentC.id, location_id: MADHAPUR_ID, category: 'High', reasons, created_at: '2026-12-09T12:00:00.000Z' }).id;
  });

  test('both routes require a bearer token (401 without one)', async () => {
    expect((await request(app).get('/api/alerts')).status).toBe(401);
    expect((await request(app).get(`/api/alerts/${alertA}`)).status).toBe(401);
  });

  test('the list is newest first with limit and offset, and reports the total', async () => {
    const res = await request(app).get('/api/alerts').set(authHeader());
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(3);
    expect(res.body.limit).toBe(20);
    expect(res.body.offset).toBe(0);
    expect(res.body.items.map((a) => a.id)).toEqual([alertC, alertB, alertA]);

    const page = await request(app).get('/api/alerts?limit=2&offset=1').set(authHeader());
    expect(page.status).toBe(200);
    expect(page.body.items.map((a) => a.id)).toEqual([alertB, alertA]);
    expect(page.body.total).toBe(3);
  });

  test('paging rejects limit below 1 or above 100, and a negative offset (400)', async () => {
    expect((await request(app).get('/api/alerts?limit=0').set(authHeader())).status).toBe(400);
    expect((await request(app).get('/api/alerts?limit=101').set(authHeader())).status).toBe(400);
    expect((await request(app).get('/api/alerts?limit=abc').set(authHeader())).status).toBe(400);
    expect((await request(app).get('/api/alerts?offset=-1').set(authHeader())).status).toBe(400);
  });

  test('filters by assessment_id, location_id, status and category', async () => {
    const byAssessment = await request(app).get(`/api/alerts?assessment_id=${assessmentB.id}`).set(authHeader());
    expect(byAssessment.body.items.map((a) => a.id)).toEqual([alertB]);

    const byLocation = await request(app).get(`/api/alerts?location_id=${MADHAPUR_ID}`).set(authHeader());
    expect(byLocation.body.total).toBe(2);
    expect(byLocation.body.items.map((a) => a.id)).toEqual([alertC, alertA]);

    const byStatus = await request(app).get('/api/alerts?status=New').set(authHeader());
    expect(byStatus.body.total).toBe(3);
    const none = await request(app).get('/api/alerts?status=Resolved').set(authHeader());
    expect(none.body.total).toBe(0);

    const critical = await request(app).get('/api/alerts?category=Critical').set(authHeader());
    expect(critical.body.items.map((a) => a.id)).toEqual([alertB]);
  });

  test('bad filters return 400: unknown status, category other than High or Critical, empty location_id', async () => {
    expect((await request(app).get('/api/alerts?status=Bogus').set(authHeader())).status).toBe(400);
    expect((await request(app).get('/api/alerts?category=Low').set(authHeader())).status).toBe(400);
    expect((await request(app).get('/api/alerts?category=Medium').set(authHeader())).status).toBe(400);
    expect((await request(app).get('/api/alerts?location_id=').set(authHeader())).status).toBe(400);
    expect((await request(app).get('/api/alerts?assessment_id=%20').set(authHeader())).status).toBe(400);
  });

  test('GET /api/alerts/:id returns the alert; an unknown id gives 404', async () => {
    const res = await request(app).get(`/api/alerts/${alertA}`).set(authHeader());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: alertA, assessment_id: assessmentA.id, location_id: MADHAPUR_ID, category: 'High', status: 'New' });
    expect(Array.isArray(res.body.reasons)).toBe(true);

    const missing = await request(app).get('/api/alerts/no-such-alert').set(authHeader());
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: 'Not Found' });
  });

  test('a store failure returns 503 with the documented message (list and item)', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => {});
    jest.spyOn(alertRepository, 'listAlerts').mockImplementation(() => { throw new Error('unable to open database file'); });
    const list = await request(app).get('/api/alerts').set(authHeader());
    expect(list.status).toBe(503);
    expect(list.body).toEqual({ error: 'Service Unavailable', message: 'Alert store unavailable.' });

    jest.spyOn(alertRepository, 'getAlert').mockImplementation(() => { throw new Error('unable to open database file'); });
    const item = await request(app).get(`/api/alerts/${alertA}`).set(authHeader());
    expect(item.status).toBe(503);
    expect(item.body).toEqual({ error: 'Service Unavailable', message: 'Alert store unavailable.' });
  });

  test('there is no mutation route for alerts (POST is not served)', async () => {
    const res = await request(app).post(`/api/alerts/${alertA}`).set(authHeader()).send({ status: 'Resolved' });
    expect(res.status).toBe(404);
    expect(alertRepository.getAlert(alertA).status).toBe('New');
  });
});

describe('socket connection handler (D47): no detection-frame handler, no live broadcast', () => {
  function connectSocket(role) {
    const handlers = {};
    const socket = {
      id: `sock-alerts-${role}`,
      user: { role },
      handshake: { auth: { token: 'unused' } },
      join: jest.fn(),
      emit: jest.fn(),
      on: (evt, fn) => { handlers[evt] = fn; }
    };
    io.sockets.listeners('connection')[0](socket);
    return { socket, handlers };
  }

  test('a logged-in socket joins only the analysis_jobs room and gets no push_detection_frame handler', () => {
    const emitSpy = jest.spyOn(io, 'emit').mockImplementation(() => {});
    try {
      const { socket, handlers } = connectSocket('admin');
      expect(socket.join).toHaveBeenCalledTimes(1);
      expect(socket.join).toHaveBeenCalledWith('analysis_jobs');
      expect(handlers).not.toHaveProperty('push_detection_frame');
      expect(emitSpy).not.toHaveBeenCalledWith('live_traffic_update', expect.anything());
    } finally {
      emitSpy.mockRestore();
    }
  });

  test('a guest socket joins no room', () => {
    const { socket } = connectSocket('guest');
    expect(socket.join).not.toHaveBeenCalled();
  });
});
