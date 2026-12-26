// backend/__tests__/alertActions.test.js
//
// T5.4 (F8): alert status changes (PATCH /api/alerts/:id/status), operator notes (POST /api/alerts/:id/actions) and the
// repository functions behind them. Covers all 25 status pairs (9 allowed, 16 forbidden), request validation, auth,
// the actor taken from the JWT, rollback when the UPDATE or the action INSERT fails, a repeated change, a worker_threads
// race, and the GET regression.
//
// Temp SQLite database and temp DATA_DIR from testEnv.js. No network. Failure triggers are created only inside this
// file's temp database and dropped after each test. Fixture values are test inputs, not measurements.

// Set before the services are required: dotenv never overrides an existing variable, so no real key is loaded.
process.env.OPENWEATHER_API_KEY = '';

const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const request = require('supertest');

const { app } = require('../server');
const analysisRepository = require('../repositories/analysisRepository');
const assessmentRepository = require('../repositories/assessmentRepository');
const alertRepository = require('../repositories/alertRepository');
const userRepository = require('../repositories/userRepository');
const logger = require('../utils/logger');
const { generateToken } = require('../utils/auth');
const { getDb, closeDb, resolveDbPath } = require('../db');
const { computeRiskIndex } = require('../utils/riskIndex');
const { LABEL } = require('../config/riskConfig');

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const STATUSES = ['New', 'Under Review', 'Escalated', 'Resolved', 'Dismissed'];

// FEATS F8, written out here independently of alertRepository.ALLOWED_TRANSITIONS.
const EXPECTED_ALLOWED = {
  'New': ['Under Review', 'Dismissed'],
  'Under Review': ['Escalated', 'Resolved', 'Dismissed'],
  'Escalated': ['Resolved', 'Dismissed'],
  'Resolved': ['Under Review'],
  'Dismissed': ['Under Review']
};

// All 25 (from, to, allowed) triples.
const ALL_PAIRS = [];
for (const from of STATUSES) {
  for (const to of STATUSES) ALL_PAIRS.push([from, to, EXPECTED_ALLOWED[from].includes(to)]);
}

let operatorId;
let operatorToken;
let adminId;
let adminToken;

function authFor(token) {
  return { Authorization: `Bearer ${token}` };
}

// A succeeded job with a result (no queue, no fetch). Same shape as alerts.test.js.
function makeSucceededJob() {
  const { job } = analysisRepository.createVideoAndJob({
    video: {
      original_filename: 'clip.mp4',
      stored_filename: `${crypto.randomUUID()}.mp4`,
      storage_path: path.join(os.tmpdir(), 'roadsense-alert-actions-test-not-read.mp4'),
      container_ext: '.mp4',
      size_bytes: 1024,
      location_id: null,
      recorded_at: null,
      uploaded_by: null
    },
    job: { config_json: { frame_interval: 5, max_frames: 200 }, created_by: null }
  });
  const now = new Date().toISOString();
  analysisRepository.markRunning(job.id, now);
  analysisRepository.markSucceeded(job.id, { frames: [] }, now);
  return job.id;
}

// Stores an assessment with T = 70 (category High, D3). W and H are missing. Test fixture values.
function storeAssessment(jobId) {
  const idx = computeRiskIndex({ T: { value: 70, source: 'observed' }, W: null, H: null });
  const stored = assessmentRepository.insertAssessmentForJob({
    analysis_job_id: jobId,
    location_id: null,
    score: idx.score,
    category: idx.category,
    label: idx.label,
    inputs: idx.inputs,
    factors: idx.factors,
    completeness_pct: idx.completeness_pct,
    missing_inputs: [
      { input: 'W', reasons: ['no_location'] },
      { input: 'H', reasons: ['historical_context_not_available'] }
    ],
    method_version: idx.method_version,
    sources: { T: { kind: 'observed', analysis_job_id: jobId }, H: { kind: 'missing' }, demo: idx.demo, source: idx.source },
    location_provenance: null,
    created_at: '2026-12-09T10:00:00.000Z'
  });
  return stored.id;
}

// Creates an alert through the real repository (status New). For any other start status the status is then set with
// a direct UPDATE in the temp database, so no operator_actions row is written by the seeding.
function seedAlert(status = 'New') {
  const assessmentId = storeAssessment(makeSucceededJob());
  const { id } = alertRepository.createAlertForAssessment({
    assessment_id: assessmentId,
    location_id: null,
    category: 'High',
    reasons: [{ type: 'label', text: LABEL }],
    created_at: '2026-12-09T10:00:00.000Z'
  });
  if (status !== 'New') getDb().prepare('UPDATE alerts SET status = ? WHERE id = ?').run(status, id);
  return id;
}

function statusOf(alertId) {
  return getDb().prepare('SELECT status FROM alerts WHERE id = ?').get(alertId).status;
}

function actionRowsFor(alertId) {
  return getDb().prepare('SELECT * FROM operator_actions WHERE alert_id = ? ORDER BY rowid').all(alertId);
}

function allActionRows() {
  return getDb().prepare('SELECT * FROM operator_actions').all();
}

// Runs fn with a trigger that makes every matching write fail (RAISE(ABORT)). The trigger exists only in this temp
// database and is dropped afterwards, even when fn throws.
async function withFailingTrigger(triggerName, ddl, fn) {
  getDb().exec(ddl);
  try {
    return await fn();
  } finally {
    getDb().exec(`DROP TRIGGER IF EXISTS ${triggerName}`);
  }
}

const FAIL_UPDATE_DDL = `
  CREATE TRIGGER fail_alert_update BEFORE UPDATE OF status ON alerts
  BEGIN SELECT RAISE(ABORT, 'forced failure for the T5.4 rollback test'); END;
`;
const FAIL_ACTION_INSERT_DDL = `
  CREATE TRIGGER fail_action_insert BEFORE INSERT ON operator_actions
  BEGIN SELECT RAISE(ABORT, 'forced failure for the T5.4 rollback test'); END;
`;

beforeAll(() => {
  const operator = userRepository.findByEmail(process.env.SEED_OPERATOR_EMAIL);
  expect(operator).toBeTruthy();
  operatorId = operator.id;
  operatorToken = generateToken(operator);
  const admin = userRepository.findByEmail(process.env.SEED_ADMIN_EMAIL);
  expect(admin).toBeTruthy();
  adminId = admin.id;
  adminToken = generateToken(admin);
});

beforeEach(() => {
  // The temp database is shared within this file. Each test starts with no alerts, actions or assessments.
  getDb().exec('DROP TRIGGER IF EXISTS fail_alert_update');
  getDb().exec('DROP TRIGGER IF EXISTS fail_action_insert');
  getDb().prepare('DELETE FROM operator_actions').run();
  getDb().prepare('DELETE FROM alerts').run();
  getDb().prepare('DELETE FROM risk_assessments').run();
  getDb().prepare('DELETE FROM weather_records').run();
});

afterEach(() => {
  // Close the SQLite handle; the next test reopens it lazily through getDb().
  closeDb();
  jest.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------------------------------

describe('transition table (FEATS F8)', () => {
  test('ALLOWED_TRANSITIONS has the 9 approved transitions and isAllowedTransition agrees with them for all 25 pairs', () => {
    const count = Object.values(alertRepository.ALLOWED_TRANSITIONS).reduce((sum, list) => sum + list.length, 0);
    expect(count).toBe(9);
    expect(ALL_PAIRS).toHaveLength(25);
    for (const [from, to, allowed] of ALL_PAIRS) {
      expect(alertRepository.isAllowedTransition(from, to)).toBe(allowed);
    }
    for (const from of STATUSES) {
      expect(alertRepository.ALLOWED_TRANSITIONS[from]).toEqual(EXPECTED_ALLOWED[from]);
    }
  });

  test('an unknown or prototype-like status is never allowed', () => {
    expect(alertRepository.isAllowedTransition('constructor', 'New')).toBe(false);
    expect(alertRepository.isAllowedTransition('Active', 'Resolved')).toBe(false);
    expect(alertRepository.isAllowedTransition('New', 'Active')).toBe(false);
  });
});

describe('PATCH /api/alerts/:id/status: all 25 status pairs', () => {
  test.each(ALL_PAIRS)('%s -> %s (allowed: %s)', async (from, to, allowed) => {
    const alertId = seedAlert(from);
    expect(statusOf(alertId)).toBe(from);
    const note = `pair ${from} to ${to}`;

    const res = await request(app)
      .patch(`/api/alerts/${alertId}/status`)
      .set(authFor(operatorToken))
      .send({ status: to, note });

    if (allowed) {
      expect(res.status).toBe(200);
      expect(res.body.alert.id).toBe(alertId);
      expect(res.body.alert.status).toBe(to);
      expect(res.body.action).toMatchObject({
        alert_id: alertId,
        actor: operatorId,
        action: 'status_change',
        note,
        from_status: from,
        to_status: to
      });
      expect(statusOf(alertId)).toBe(to);
      const rows = actionRowsFor(alertId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actor: operatorId, action: 'status_change', note, from_status: from, to_status: to });
      expect(typeof rows[0].timestamp).toBe('string');
    } else {
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        error: 'Conflict',
        message: `Transition from ${from} to ${to} is not allowed.`,
        from_status: from,
        allowed: EXPECTED_ALLOWED[from]
      });
      expect(statusOf(alertId)).toBe(from);
      expect(actionRowsFor(alertId)).toHaveLength(0);
    }
    expect(allActionRows().length).toBe(allowed ? 1 : 0);
  });
});

describe('PATCH /api/alerts/:id/status: lookup and validation', () => {
  test('an unknown id gives 404 and writes nothing', async () => {
    const alertId = seedAlert('New');
    const res = await request(app)
      .patch('/api/alerts/00000000-0000-4000-8000-000000000000/status')
      .set(authFor(operatorToken))
      .send({ status: 'Under Review' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Not Found' });
    expect(statusOf(alertId)).toBe('New');
    expect(allActionRows()).toHaveLength(0);
  });

  test.each([
    ['very long id', 'x'.repeat(5000)],
    ['SQL-looking id', '%27%20OR%201%3D1--'],
    ['path-like id', '..%2F..%2Fetc'],
    ['markup id', '%3Cscript%3Ealert(1)%3C%2Fscript%3E']
  ])('a malformed id (%s) gives 404, not 500', async (_label, rawId) => {
    const alertId = seedAlert('New');
    const res = await request(app)
      .patch(`/api/alerts/${rawId}/status`)
      .set(authFor(operatorToken))
      .send({ status: 'Under Review' });
    expect(res.status).toBe(404);
    expect(statusOf(alertId)).toBe('New');
    expect(allActionRows()).toHaveLength(0);
  });

  test('a missing body gives 400 and writes nothing', async () => {
    const alertId = seedAlert('New');
    const res = await request(app).patch(`/api/alerts/${alertId}/status`).set(authFor(operatorToken));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Bad Request');
    expect(statusOf(alertId)).toBe('New');
    expect(allActionRows()).toHaveLength(0);
  });

  test.each([
    ['a JSON array body', '["Under Review"]'],
    ['a missing status', JSON.stringify({ note: 'no status here' })],
    ['an unknown status', JSON.stringify({ status: 'Closed' })],
    ['a lowercase status', JSON.stringify({ status: 'resolved' })],
    ['the legacy Active status', JSON.stringify({ status: 'Active' })],
    ['the legacy Dispatched status', JSON.stringify({ status: 'Dispatched' })],
    ['a non-string status', JSON.stringify({ status: ['Under Review'] })],
    ['a non-string note', JSON.stringify({ status: 'Under Review', note: 42 })],
    ['a null note', JSON.stringify({ status: 'Under Review', note: null })],
    ['an empty note', JSON.stringify({ status: 'Under Review', note: '   ' })],
    ['a 2001-character note', JSON.stringify({ status: 'Under Review', note: 'a'.repeat(2001) })]
  ])('%s gives 400 and changes nothing', async (_label, rawBody) => {
    const alertId = seedAlert('New');
    const res = await request(app)
      .patch(`/api/alerts/${alertId}/status`)
      .set(authFor(operatorToken))
      .set(JSON_HEADERS)
      .send(rawBody);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Bad Request');
    expect(typeof res.body.message).toBe('string');
    expect(statusOf(alertId)).toBe('New');
    expect(allActionRows()).toHaveLength(0);
  });

  test('a 2000-character note is accepted and stored trimmed', async () => {
    const alertId = seedAlert('New');
    const note = `  ${'a'.repeat(2000)}  `;
    const res = await request(app)
      .patch(`/api/alerts/${alertId}/status`)
      .set(authFor(operatorToken))
      .send({ status: 'Under Review', note });
    expect(res.status).toBe(200);
    expect(res.body.action.note).toBe('a'.repeat(2000));
    expect(actionRowsFor(alertId)[0].note).toBe('a'.repeat(2000));
  });

  test('the note is optional: a status change without one stores a null note', async () => {
    const alertId = seedAlert('New');
    const res = await request(app).patch(`/api/alerts/${alertId}/status`).set(authFor(operatorToken)).send({ status: 'Under Review' });
    expect(res.status).toBe(200);
    expect(actionRowsFor(alertId)[0].note).toBeNull();
  });

  test('a repeated identical change: the first is 200, the second is 409, and there is one action row', async () => {
    const alertId = seedAlert('New');
    const body = { status: 'Under Review', note: 'first' };
    const first = await request(app).patch(`/api/alerts/${alertId}/status`).set(authFor(operatorToken)).send(body);
    const second = await request(app).patch(`/api/alerts/${alertId}/status`).set(authFor(operatorToken)).send(body);
    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    expect(second.body.from_status).toBe('Under Review');
    expect(statusOf(alertId)).toBe('Under Review');
    expect(actionRowsFor(alertId)).toHaveLength(1);
  });
});

describe('authentication and actor', () => {
  test('no token gives 401 on both routes, and nothing changes', async () => {
    const alertId = seedAlert('New');
    const patch = await request(app).patch(`/api/alerts/${alertId}/status`).send({ status: 'Under Review' });
    const post = await request(app).post(`/api/alerts/${alertId}/actions`).send({ note: 'no token' });
    expect(patch.status).toBe(401);
    expect(post.status).toBe(401);
    expect(statusOf(alertId)).toBe('New');
    expect(allActionRows()).toHaveLength(0);
  });

  test('a token without a user id gives 401 with a clear message, on both routes', async () => {
    const alertId = seedAlert('New');
    const noIdToken = generateToken({ email: 'no-id@roadsense.test', name: 'No Id', role: 'operator' });
    const patch = await request(app).patch(`/api/alerts/${alertId}/status`).set(authFor(noIdToken)).send({ status: 'Under Review' });
    const post = await request(app).post(`/api/alerts/${alertId}/actions`).set(authFor(noIdToken)).send({ note: 'no id' });
    expect(patch.status).toBe(401);
    expect(patch.body).toEqual({ error: 'Unauthorized', message: 'Token has no user id.' });
    expect(post.status).toBe(401);
    expect(post.body).toEqual({ error: 'Unauthorized', message: 'Token has no user id.' });
    expect(statusOf(alertId)).toBe('New');
    expect(allActionRows()).toHaveLength(0);
  });

  test('the actor is the JWT user id; a body actor and from_status are ignored', async () => {
    const alertId = seedAlert('New');
    const res = await request(app)
      .patch(`/api/alerts/${alertId}/status`)
      .set(authFor(operatorToken))
      .send({ status: 'Under Review', actor: 'intruder@example.test', from_status: 'Dismissed' });
    expect(res.status).toBe(200);
    expect(res.body.action.actor).toBe(operatorId);
    expect(res.body.action.from_status).toBe('New');
    expect(actionRowsFor(alertId)[0].actor).toBe(operatorId);
    expect(actionRowsFor(alertId)[0].from_status).toBe('New');
  });

  test('an admin token records the admin id as the actor', async () => {
    const alertId = seedAlert('New');
    const res = await request(app).patch(`/api/alerts/${alertId}/status`).set(authFor(adminToken)).send({ status: 'Dismissed', note: 'duplicate' });
    expect(res.status).toBe(200);
    expect(actionRowsFor(alertId)[0].actor).toBe(adminId);
  });
});

describe('POST /api/alerts/:id/actions (note only)', () => {
  test('a note returns 201, writes one note row with null from/to, and leaves the status unchanged', async () => {
    const alertId = seedAlert('Escalated');
    const res = await request(app)
      .post(`/api/alerts/${alertId}/actions`)
      .set(authFor(operatorToken))
      .send({ note: '  Called the duty inspector.  ' });
    expect(res.status).toBe(201);
    expect(res.body.action).toMatchObject({
      alert_id: alertId,
      actor: operatorId,
      action: 'note',
      note: 'Called the duty inspector.',
      from_status: null,
      to_status: null
    });
    expect(statusOf(alertId)).toBe('Escalated');
    const rows = actionRowsFor(alertId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'note', from_status: null, to_status: null, actor: operatorId });
  });

  test('an unknown or malformed id gives 404', async () => {
    const unknown = await request(app)
      .post('/api/alerts/00000000-0000-4000-8000-000000000000/actions')
      .set(authFor(operatorToken))
      .send({ note: 'nobody' });
    const malformed = await request(app)
      .post(`/api/alerts/${'y'.repeat(5000)}/actions`)
      .set(authFor(operatorToken))
      .send({ note: 'nobody' });
    expect(unknown.status).toBe(404);
    expect(malformed.status).toBe(404);
    expect(allActionRows()).toHaveLength(0);
  });

  test('a body actor is ignored', async () => {
    const alertId = seedAlert('New');
    const res = await request(app)
      .post(`/api/alerts/${alertId}/actions`)
      .set(authFor(operatorToken))
      .send({ note: 'with actor', actor: 'intruder@example.test' });
    expect(res.status).toBe(201);
    expect(res.body.action.actor).toBe(operatorId);
  });

  test.each([
    ['a missing note', {}],
    ['a non-string note', { note: 7 }],
    ['an empty note', { note: '' }],
    ['a whitespace note', { note: '\t  ' }],
    ['a 2001-character note', { note: 'b'.repeat(2001) }]
  ])('%s gives 400 and writes nothing', async (_label, body) => {
    const alertId = seedAlert('New');
    const res = await request(app).post(`/api/alerts/${alertId}/actions`).set(authFor(operatorToken)).send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Bad Request');
    expect(allActionRows()).toHaveLength(0);
    expect(statusOf(alertId)).toBe('New');
  });
});

describe('rollback: a failing write changes nothing and returns 503', () => {
  test('A: the alert UPDATE fails, so the status is unchanged and no action row is written', async () => {
    const alertId = seedAlert('New');
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const res = await withFailingTrigger('fail_alert_update', FAIL_UPDATE_DDL, () =>
      request(app).patch(`/api/alerts/${alertId}/status`).set(authFor(operatorToken)).send({ status: 'Under Review', note: 'will fail' })
    );
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'Service Unavailable', message: 'Alert store unavailable.' });
    expect(statusOf(alertId)).toBe('New');
    expect(actionRowsFor(alertId)).toHaveLength(0);
    expect(errorSpy).toHaveBeenCalledWith('ALERT', expect.any(String));
  });

  test('B: the operator_actions INSERT fails, so the alert status is rolled back to its previous value', async () => {
    const alertId = seedAlert('New');
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const res = await withFailingTrigger('fail_action_insert', FAIL_ACTION_INSERT_DDL, () =>
      request(app).patch(`/api/alerts/${alertId}/status`).set(authFor(operatorToken)).send({ status: 'Under Review', note: 'will fail' })
    );
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'Service Unavailable', message: 'Alert store unavailable.' });
    expect(statusOf(alertId)).toBe('New');
    expect(allActionRows()).toHaveLength(0);
    expect(errorSpy).toHaveBeenCalledWith('ALERT', expect.any(String));

    // With the trigger gone, the same change succeeds: the failure above came from the trigger alone.
    const retry = await request(app).patch(`/api/alerts/${alertId}/status`).set(authFor(operatorToken)).send({ status: 'Under Review', note: 'retry' });
    expect(retry.status).toBe(200);
    expect(statusOf(alertId)).toBe('Under Review');
    expect(actionRowsFor(alertId)).toHaveLength(1);
  });

  test('C: a failing note INSERT on POST gives 503 and writes no row', async () => {
    const alertId = seedAlert('New');
    jest.spyOn(logger, 'error').mockImplementation(() => {});
    const res = await withFailingTrigger('fail_action_insert', FAIL_ACTION_INSERT_DDL, () =>
      request(app).post(`/api/alerts/${alertId}/actions`).set(authFor(operatorToken)).send({ note: 'will fail' })
    );
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'Service Unavailable', message: 'Alert store unavailable.' });
    expect(allActionRows()).toHaveLength(0);
    expect(statusOf(alertId)).toBe('New');
  });
});

describe('repository functions', () => {
  test('changeAlertStatus returns not_found for an unknown id and writes nothing', () => {
    const result = alertRepository.changeAlertStatus({ alertId: 'no-such-alert', toStatus: 'Under Review', actor: operatorId });
    expect(result).toEqual({ ok: false, reason: 'not_found' });
    expect(allActionRows()).toHaveLength(0);
  });

  test('changeAlertStatus returns forbidden_transition with the allowed list, and writes nothing', () => {
    const alertId = seedAlert('Resolved');
    const result = alertRepository.changeAlertStatus({ alertId, toStatus: 'Escalated', actor: operatorId });
    expect(result).toEqual({ ok: false, reason: 'forbidden_transition', from_status: 'Resolved', allowed: ['Under Review'] });
    expect(statusOf(alertId)).toBe('Resolved');
    expect(allActionRows()).toHaveLength(0);
  });

  test('changeAlertStatus and addAlertNote reject invalid input before touching the database', () => {
    const alertId = seedAlert('New');
    expect(() => alertRepository.changeAlertStatus({ alertId, toStatus: 'Active', actor: operatorId })).toThrow(/toStatus/);
    expect(() => alertRepository.changeAlertStatus({ alertId, toStatus: 'Under Review', actor: '  ' })).toThrow(/actor/);
    expect(() => alertRepository.changeAlertStatus({ alertId, toStatus: 'Under Review', actor: operatorId, note: 5 })).toThrow(/note/);
    expect(() => alertRepository.addAlertNote({ alertId, actor: operatorId, note: '' })).toThrow(/note/);
    expect(() => alertRepository.addAlertNote({ alertId, actor: '', note: 'x' })).toThrow(/actor/);
    expect(statusOf(alertId)).toBe('New');
    expect(allActionRows()).toHaveLength(0);
  });

  test('addAlertNote returns not_found for an unknown id', () => {
    expect(alertRepository.addAlertNote({ alertId: 'no-such-alert', actor: operatorId, note: 'x' })).toEqual({
      ok: false,
      reason: 'not_found'
    });
    expect(allActionRows()).toHaveLength(0);
  });

  test('listAlertActions returns the actions oldest first, with status changes and notes in order', () => {
    const alertId = seedAlert('New');
    expect(alertRepository.changeAlertStatus({ alertId, toStatus: 'Under Review', actor: operatorId, note: 'opened', now: '2026-12-16T09:00:00.000Z' }).ok).toBe(true);
    expect(alertRepository.addAlertNote({ alertId, actor: operatorId, note: 'phoned the site', now: '2026-12-16T09:05:00.000Z' }).ok).toBe(true);
    expect(alertRepository.changeAlertStatus({ alertId, toStatus: 'Escalated', actor: operatorId, note: 'to duty officer', now: '2026-12-16T09:10:00.000Z' }).ok).toBe(true);

    const actions = alertRepository.listAlertActions(alertId);
    expect(actions.map((a) => a.action)).toEqual(['status_change', 'note', 'status_change']);
    expect(actions.map((a) => [a.from_status, a.to_status])).toEqual([
      ['New', 'Under Review'],
      [null, null],
      ['Under Review', 'Escalated']
    ]);
    expect(actions[1].note).toBe('phoned the site');
    expect(actions.every((a) => a.alert_id === alertId && a.actor === operatorId)).toBe(true);
    expect(alertRepository.listAlertActions('no-such-alert')).toEqual([]);
  });
});

describe('GET regression: the new status is visible to the read routes', () => {
  test('GET /api/alerts/:id and the status filter show the changed status, with the same shape', async () => {
    const alertId = seedAlert('New');
    const change = await request(app).patch(`/api/alerts/${alertId}/status`).set(authFor(operatorToken)).send({ status: 'Under Review' });
    expect(change.status).toBe(200);

    const one = await request(app).get(`/api/alerts/${alertId}`).set(authFor(operatorToken));
    expect(one.status).toBe(200);
    expect(one.body.status).toBe('Under Review');
    expect(Object.keys(one.body).sort()).toEqual(['assessment_id', 'category', 'created_at', 'id', 'location_id', 'reasons', 'status']);

    const filtered = await request(app).get('/api/alerts?status=Under%20Review').set(authFor(operatorToken));
    expect(filtered.status).toBe(200);
    expect(filtered.body.items.map((a) => a.id)).toEqual([alertId]);
  });
});

describe('two writers racing on the same alerts (worker_threads, separate connections)', () => {
  // Each worker opens its own connection to the same temp database file and tries New -> Under Review on every alert,
  // in a different order. The change runs in an immediate transaction, so exactly one writer wins each alert; the
  // others see Under Review and get forbidden_transition. DATA_DIR is passed explicitly to the worker.
  function raceChanges(alertIds, workerCount) {
    const repoPath = path.resolve(__dirname, '../repositories/alertRepository.js');
    const dbPath = resolveDbPath();
    const code = `
      const { workerData, parentPort } = require('node:worker_threads');
      process.env.DATA_DIR = workerData.dataDir;
      const alertRepository = require(workerData.repoPath);
      const { resolveDbPath } = require(workerData.dbModulePath);
      try {
        const results = [];
        for (const alertId of workerData.ids) {
          const r = alertRepository.changeAlertStatus({ alertId, toStatus: 'Under Review', actor: workerData.actor, note: null });
          results.push({ alertId, ok: r.ok, reason: r.ok ? null : r.reason });
        }
        parentPort.postMessage({ ok: true, results, dbPath: resolveDbPath() });
      } catch (err) {
        parentPort.postMessage({ ok: false, error: String(err && err.message) });
      }
    `;
    const runs = [];
    for (let w = 0; w < workerCount; w += 1) {
      const ids = [...alertIds].sort(() => Math.random() - 0.5);
      const worker = new Worker(code, {
        eval: true,
        workerData: {
          ids,
          actor: `race-worker-${w}`,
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

  test('four writers over 12 alerts: exactly one success and one action row per alert', async () => {
    const alertIds = [];
    for (let i = 0; i < 12; i += 1) alertIds.push(seedAlert('New'));

    const { messages, dbPath } = await raceChanges(alertIds, 4);

    // The workers must have used the temp database, never backend/data.
    expect(path.resolve(dbPath).startsWith(path.resolve(os.tmpdir()))).toBe(true);
    for (const message of messages) expect(message.ok).toBe(true);

    const successes = new Map(alertIds.map((id) => [id, 0]));
    for (const message of messages) {
      for (const result of message.results) {
        if (result.ok) successes.set(result.alertId, successes.get(result.alertId) + 1);
        else expect(result.reason).toBe('forbidden_transition');
      }
    }
    for (const id of alertIds) {
      expect(successes.get(id)).toBe(1);
      expect(statusOf(id)).toBe('Under Review');
      const rows = actionRowsFor(id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ action: 'status_change', from_status: 'New', to_status: 'Under Review' });
      expect(rows[0].actor).toMatch(/^race-worker-\d$/);
    }
    expect(allActionRows()).toHaveLength(alertIds.length);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// T6.5b (F8 criterion 5): GET /api/alerts/:id/actions, the read-only action history.

describe('GET /api/alerts/:id/actions (T6.5b)', () => {
  const ACTION_KEYS = ['action', 'actor', 'alert_id', 'from_status', 'id', 'note', 'timestamp', 'to_status'];

  test('no token gives 401 and the route returns no data', async () => {
    const alertId = seedAlert('New');
    const res = await request(app).get(`/api/alerts/${alertId}/actions`);
    expect(res.status).toBe(401);
    expect(res.body.items).toBeUndefined();
  });

  test('an unknown id gives 404 { error: "Not Found" }, not an empty list', async () => {
    const res = await request(app)
      .get('/api/alerts/00000000-0000-4000-8000-000000000000/actions')
      .set(authFor(operatorToken));
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Not Found' });
  });

  test('a fresh alert with no actions gives 200 with an empty items list and total 0', async () => {
    const alertId = seedAlert('New');
    const res = await request(app).get(`/api/alerts/${alertId}/actions`).set(authFor(operatorToken));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ alert_id: alertId, items: [], total: 0 });
  });

  test('after a status change with a note and a note, the route returns both in order with the JWT actor', async () => {
    const alertId = seedAlert('New');
    const change = await request(app)
      .patch(`/api/alerts/${alertId}/status`)
      .set(authFor(operatorToken))
      .send({ status: 'Under Review', note: 'Opened for checking' });
    expect(change.status).toBe(200);
    const note = await request(app)
      .post(`/api/alerts/${alertId}/actions`)
      .set(authFor(adminToken))
      .send({ note: 'Called the duty inspector' });
    expect(note.status).toBe(201);

    const res = await request(app).get(`/api/alerts/${alertId}/actions`).set(authFor(operatorToken));
    expect(res.status).toBe(200);
    expect(res.body.alert_id).toBe(alertId);
    expect(res.body.total).toBe(2);
    expect(res.body.items).toHaveLength(2);
    for (const item of res.body.items) {
      expect(Object.keys(item).sort()).toEqual(ACTION_KEYS);
      expect(item.alert_id).toBe(alertId);
    }

    const [first, second] = res.body.items;
    expect(first).toMatchObject({
      id: change.body.action.id,
      actor: operatorId,
      action: 'status_change',
      from_status: 'New',
      to_status: 'Under Review',
      note: 'Opened for checking'
    });
    expect(typeof first.timestamp).toBe('string');
    expect(second).toMatchObject({
      id: note.body.action.id,
      actor: adminId,
      action: 'note',
      from_status: null,
      to_status: null,
      note: 'Called the duty inspector'
    });
    expect(Date.parse(first.timestamp)).toBeLessThanOrEqual(Date.parse(second.timestamp));
  });

  test('a status change without a note gives note null in the history', async () => {
    const alertId = seedAlert('New');
    expect((await request(app).patch(`/api/alerts/${alertId}/status`).set(authFor(operatorToken)).send({ status: 'Under Review' })).status).toBe(200);
    const res = await request(app).get(`/api/alerts/${alertId}/actions`).set(authFor(operatorToken));
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ action: 'status_change', from_status: 'New', to_status: 'Under Review', note: null });
  });

  test('a query string or body cannot change the result, and other alerts are not included', async () => {
    const alertId = seedAlert('New');
    const otherId = seedAlert('New');
    expect((await request(app).patch(`/api/alerts/${alertId}/status`).set(authFor(operatorToken)).send({ status: 'Under Review', note: 'mine' })).status).toBe(200);
    expect((await request(app).patch(`/api/alerts/${otherId}/status`).set(authFor(operatorToken)).send({ status: 'Under Review', note: 'other' })).status).toBe(200);

    const plain = await request(app).get(`/api/alerts/${alertId}/actions`).set(authFor(operatorToken));
    const tricked = await request(app)
      .get(`/api/alerts/${alertId}/actions`)
      .query({ alert_id: otherId, actor: 'intruder@example.test', limit: 1, offset: 5, status: 'Dismissed' })
      .set(authFor(operatorToken))
      .send({ alert_id: otherId, actor: 'intruder@example.test', items: [] });
    expect(tricked.status).toBe(200);
    expect(tricked.body).toEqual(plain.body);
    expect(tricked.body.total).toBe(1);
    expect(tricked.body.items.every((item) => item.alert_id === alertId)).toBe(true);
    expect(tricked.body.items[0].actor).toBe(operatorId);
  });

  test('a read writes nothing: the action rows are unchanged', async () => {
    const alertId = seedAlert('New');
    expect((await request(app).patch(`/api/alerts/${alertId}/status`).set(authFor(operatorToken)).send({ status: 'Under Review' })).status).toBe(200);
    const before = allActionRows();
    const res = await request(app).get(`/api/alerts/${alertId}/actions`).set(authFor(operatorToken));
    expect(res.status).toBe(200);
    expect(allActionRows()).toEqual(before);
    expect(statusOf(alertId)).toBe('Under Review');
  });

  test('a failing alert lookup gives 503 JSON and logs server-side', async () => {
    const alertId = seedAlert('New');
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    jest.spyOn(alertRepository, 'getAlert').mockImplementation(() => { throw new Error('forced store failure'); });
    const res = await request(app).get(`/api/alerts/${alertId}/actions`).set(authFor(operatorToken));
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'Service Unavailable', message: 'Alert store unavailable.' });
    expect(errorSpy).toHaveBeenCalled();
  });

  test('a failing history read gives 503 JSON and no partial list', async () => {
    const alertId = seedAlert('New');
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    jest.spyOn(alertRepository, 'listAlertActions').mockImplementation(() => { throw new Error('forced store failure'); });
    const res = await request(app).get(`/api/alerts/${alertId}/actions`).set(authFor(operatorToken));
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'Service Unavailable', message: 'Alert store unavailable.' });
    expect(res.body.items).toBeUndefined();
    expect(errorSpy).toHaveBeenCalled();
  });
});
