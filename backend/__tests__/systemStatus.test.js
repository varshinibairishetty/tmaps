// backend/__tests__/systemStatus.test.js
//
// T3.8 (D60): GET /api/system/status and services/aiStatusService.js.
// fetch is always stubbed (no real network). The clock is injected through `now`, and fake timers are used
// only for the 3 s timeout. Temp DATA_DIR comes from testEnv.js.

const request = require('supertest');

const { app } = require('../server');
const aiStatusService = require('../services/aiStatusService');
const userRepository = require('../repositories/userRepository');
const logger = require('../utils/logger');
const { generateToken } = require('../utils/auth');

const { getSystemStatus, _resetCacheForTests, CACHE_TTL_MS, CHECK_TIMEOUT_MS } = aiStatusService;

const AI_URL_ENV = process.env.AI_SERVICE_URL;
const HEALTH_OK = {
  status: 'ok',
  model_loaded: true,
  model_name: 'yolov8n.pt',
  service: 'RoadSense AI — Vision Service v1.1.0',
  note: 'fixture',
  timestamp: '2026-12-16T10:00:00.000000Z',
  checks: {}
};
const HEALTH_DEGRADED = { ...HEALTH_OK, status: 'degraded', model_loaded: false };

let clock;
const now = () => clock;
let token;

function jsonResponse(body, status = 200) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, { status, headers: { 'Content-Type': 'application/json' } });
}

// Stubs the AI service: every fetch call resolves with this response.
function aiResponds(body, status = 200) {
  return jest.spyOn(global, 'fetch').mockImplementation(async () => jsonResponse(body, status));
}

// Stubs the AI service: every fetch call rejects with this error.
function aiRejects(err) {
  return jest.spyOn(global, 'fetch').mockImplementation(async () => {
    throw err;
  });
}

function authHeader() {
  return { Authorization: `Bearer ${token}` };
}

beforeAll(() => {
  const operator = userRepository.findByEmail(process.env.SEED_OPERATOR_EMAIL);
  expect(operator).toBeTruthy();
  token = generateToken(operator);
});

beforeEach(() => {
  clock = 1_800_000_000_000;
  _resetCacheForTests();
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  if (AI_URL_ENV === undefined) delete process.env.AI_SERVICE_URL;
  else process.env.AI_SERVICE_URL = AI_URL_ENV;
});

describe('readiness rule (ready true / false / null)', () => {
  test('HTTP 200, status ok and model_loaded true → ready true', async () => {
    aiResponds(HEALTH_OK);
    const out = await getSystemStatus({ now });
    expect(out.ai_service).toEqual({
      status: 'ok',
      http_status: 200,
      latency_ms: expect.any(Number),
      reported_at: '2026-12-16T10:00:00.000000Z'
    });
    expect(out.model).toEqual({ ready: true, name: 'yolov8n.pt' });
    expect(out.backend).toEqual({ status: 'ok' });
    expect(out.cached).toBe(false);
    expect(out.age_ms).toBe(0);
    expect(out.checked_at).toBe(new Date(clock).toISOString());
  });

  test('HTTP 200, status degraded and model_loaded false → ready false', async () => {
    aiResponds(HEALTH_DEGRADED);
    const out = await getSystemStatus({ now });
    expect(out.ai_service.status).toBe('degraded');
    expect(out.ai_service.http_status).toBe(200);
    expect(out.model).toEqual({ ready: false, name: 'yolov8n.pt' });
  });

  test('ECONNREFUSED-style rejection → unreachable, http_status null, ready null', async () => {
    aiRejects(new TypeError('fetch failed'));
    const out = await getSystemStatus({ now });
    expect(out.ai_service).toMatchObject({ status: 'unreachable', http_status: null, reported_at: null });
    expect(out.model).toEqual({ ready: null, name: null });
  });

  test('abort after 3 s → timeout, ready null (fake timers)', async () => {
    jest.useFakeTimers();
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(
      (input, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const e = new Error('The operation was aborted');
          e.name = 'AbortError';
          reject(e);
        });
      })
    );
    expect(CHECK_TIMEOUT_MS).toBe(3000);
    const pending = getSystemStatus({ now });
    await jest.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS);
    const out = await pending;
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(out.ai_service).toMatchObject({ status: 'timeout', http_status: null });
    expect(out.model).toEqual({ ready: null, name: null });
  });

  test('HTTP 500 → http_error with http_status 500, ready null', async () => {
    aiResponds({ detail: 'boom' }, 500);
    const out = await getSystemStatus({ now });
    expect(out.ai_service).toMatchObject({ status: 'http_error', http_status: 500, reported_at: null });
    expect(out.model).toEqual({ ready: null, name: null });
  });

  test.each([
    ['non-JSON body', 'not json <html>'],
    ['JSON array', '[]'],
    ['JSON null', 'null'],
    ['model_loaded is a string', { ...HEALTH_OK, model_loaded: 'yes' }],
    ['unknown status value', { ...HEALTH_OK, status: 'weird' }],
    ['status ok but model_loaded false', { ...HEALTH_OK, model_loaded: false }],
    ['status degraded but model_loaded true', { ...HEALTH_DEGRADED, model_loaded: true }]
  ])('bad response (%s) → bad_response, ready null', async (_label, body) => {
    aiResponds(body, 200);
    const out = await getSystemStatus({ now });
    expect(out.ai_service).toMatchObject({ status: 'bad_response', http_status: 200 });
    expect(out.model).toEqual({ ready: null, name: null });
  });

  test('a non-200 2xx status is treated as bad_response, not ready', async () => {
    aiResponds(HEALTH_OK, 201);
    const out = await getSystemStatus({ now });
    expect(out.ai_service).toMatchObject({ status: 'bad_response', http_status: 201 });
    expect(out.model.ready).toBeNull();
  });

  test('reported_at is the AI timestamp only when it is a string', async () => {
    aiResponds({ ...HEALTH_OK, timestamp: 12345 });
    const out = await getSystemStatus({ now });
    expect(out.ai_service.status).toBe('ok');
    expect(out.ai_service.reported_at).toBeNull();
  });

  test('model.name is the file name only, for either separator', async () => {
    aiResponds({ ...HEALTH_OK, model_name: 'C:\\Users\\secret\\models\\yolov8n.pt' });
    expect((await getSystemStatus({ now })).model.name).toBe('yolov8n.pt');
    _resetCacheForTests();
    aiResponds({ ...HEALTH_OK, model_name: '/srv/private/yolo/best.pt' });
    expect((await getSystemStatus({ now })).model.name).toBe('best.pt');
  });

  test('model.name is null when the AI does not send a usable name', async () => {
    aiResponds({ ...HEALTH_OK, model_name: 42 });
    expect((await getSystemStatus({ now })).model.name).toBeNull();
  });

  test('the AI URL comes from AI_SERVICE_URL with trailing slashes stripped and /health appended', async () => {
    process.env.AI_SERVICE_URL = 'http://localhost:8123///';
    const fetchSpy = aiResponds(HEALTH_OK);
    await getSystemStatus({ now });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][0]).toBe('http://localhost:8123/health');
  });

  test('the AI URL defaults to http://localhost:8000 when AI_SERVICE_URL is unset', async () => {
    delete process.env.AI_SERVICE_URL;
    const fetchSpy = aiResponds(HEALTH_OK);
    await getSystemStatus({ now });
    expect(fetchSpy.mock.calls[0][0]).toBe('http://localhost:8000/health');
  });
});

describe('cache (15 s, last real check kept, no stale success)', () => {
  test('cache hit before 15 s does not call AI again; refresh after 15 s does', async () => {
    const fetchSpy = aiResponds(HEALTH_OK);
    const first = await getSystemStatus({ now });
    expect(first.cached).toBe(false);

    clock += CACHE_TTL_MS - 1;
    const second = await getSystemStatus({ now });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(second.cached).toBe(true);
    expect(second.age_ms).toBe(CACHE_TTL_MS - 1);
    expect(second.checked_at).toBe(first.checked_at);
    expect(second.model.ready).toBe(true);

    clock += 1; // exactly 15 000 ms after the real check
    const third = await getSystemStatus({ now });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(third.cached).toBe(false);
    expect(third.age_ms).toBe(0);
    expect(third.checked_at).toBe(new Date(clock).toISOString());
  });

  test('a failure is cached too (cache hit returns the failure without a new call)', async () => {
    const fetchSpy = aiRejects(new TypeError('fetch failed'));
    await getSystemStatus({ now });
    clock += 1000;
    const second = await getSystemStatus({ now });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(second.cached).toBe(true);
    expect(second.ai_service.status).toBe('unreachable');
  });

  test('stale success then failure returns the failure, never the old ready true', async () => {
    const fetchSpy = aiResponds(HEALTH_OK);
    const first = await getSystemStatus({ now });
    expect(first.model.ready).toBe(true);

    clock += CACHE_TTL_MS;
    fetchSpy.mockImplementation(async () => {
      throw new TypeError('fetch failed');
    });
    const second = await getSystemStatus({ now });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(second.cached).toBe(false);
    expect(second.ai_service.status).toBe('unreachable');
    expect(second.model.ready).toBeNull();
  });

  test('parallel requests share one in-flight AI call', async () => {
    const fetchSpy = aiResponds(HEALTH_OK);
    const [a, b] = await Promise.all([getSystemStatus({ now }), getSystemStatus({ now })]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(a.model.ready).toBe(true);
    expect(b.model.ready).toBe(true);
    expect(a.checked_at).toBe(b.checked_at);
  });
});

describe('GET /api/system/status (route)', () => {
  beforeEach(() => {
    _resetCacheForTests();
  });

  test('401 without a token', async () => {
    const fetchSpy = aiResponds(HEALTH_OK);
    const res = await request(app).get('/api/system/status');
    expect(res.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('200 with the documented body shape for an authenticated operator', async () => {
    aiResponds(HEALTH_OK);
    const res = await request(app).get('/api/system/status').set(authHeader());
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['age_ms', 'ai_service', 'backend', 'cached', 'checked_at', 'model']);
    expect(Object.keys(res.body.ai_service).sort()).toEqual(['http_status', 'latency_ms', 'reported_at', 'status']);
    expect(Object.keys(res.body.model).sort()).toEqual(['name', 'ready']);
    expect(res.body.model).toEqual({ ready: true, name: 'yolov8n.pt' });
  });

  test('the response contains no URL, host, port, path or AI error text', async () => {
    const leakyError = new Error(
      'connect ECONNREFUSED 127.0.0.1:8000 while reading C:\\Users\\secret\\ai-service\\main.py and /srv/private/app.py at http://localhost:8000/health'
    );
    aiRejects(leakyError);
    const res = await request(app).get('/api/system/status').set(authHeader());
    expect(res.status).toBe(200);
    expect(res.body.ai_service.status).toBe('unreachable');

    const text = JSON.stringify(res.body);
    for (const forbidden of [
      'http://', 'localhost', '127.0.0.1', '8000', '[::1]', 'ECONNREFUSED', 'secret', 'private',
      'main.py', 'app.py', 'C:', '\\', '/', 'connect', 'fetch failed'
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });

  test('the response does not expose the AI model path even when the AI sends one', async () => {
    aiResponds({ ...HEALTH_OK, model_name: 'C:\\Users\\secret\\models\\yolov8n.pt' });
    const res = await request(app).get('/api/system/status').set(authHeader());
    expect(res.body.model.name).toBe('yolov8n.pt');
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });

  test('details go to the server log, not the response', async () => {
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    aiRejects(new Error('connect ECONNREFUSED at /srv/private/app.py'));
    await request(app).get('/api/system/status').set(authHeader());
    const logged = warnSpy.mock.calls.filter((c) => c[0] === 'AI_STATUS');
    expect(logged.length).toBeGreaterThan(0);
    expect(JSON.stringify(logged)).toContain('/srv/private/app.py');
  });

  test('an unexpected internal error returns the fixed 500 body', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => {});
    jest.spyOn(aiStatusService, 'getSystemStatus').mockRejectedValueOnce(new Error('internal /secret/path failure'));
    const res = await request(app).get('/api/system/status').set(authHeader());
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Internal Server Error', message: 'System status unavailable.' });
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });

  test('a second request inside 15 s is served from cache (cached true)', async () => {
    const fetchSpy = aiResponds(HEALTH_OK);
    await request(app).get('/api/system/status').set(authHeader());
    const res = await request(app).get('/api/system/status').set(authHeader());
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(res.body.cached).toBe(true);
  });
});
