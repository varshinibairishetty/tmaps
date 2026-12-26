// backend/__tests__/analyses.test.js
//
// T3.4: analysis jobs (ADR-3). POST/GET /api/analyses and the worker, with fetch stubbed.
// No test reaches the AI service. Temp DATA_DIR / UPLOAD_DIR / DETECTION_OUTPUT_PATH come from testEnv.js.

// The parser reads MAX_UPLOAD_MB once, when it is first required. Setting 1 MB here lets the route test exceed the cap cheaply.
process.env.MAX_UPLOAD_MB = '1';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const request = require('supertest');

const { app } = require('../server');
const analysisJobService = require('../services/analysisJobService');
const analysisRepository = require('../repositories/analysisRepository');
const logger = require('../utils/logger');
const userRepository = require('../repositories/userRepository');
const { generateToken } = require('../utils/auth');
const { resolveDbPath, closeDb } = require('../db');
const { isInsideDir, DEFAULT_DATA_DIR, BACKEND_DIR } = require('../config/paths');
const { snapshotRepoDb, currentRepoDbState } = require('./setup/repoDbGuard');
// Taken before any test in this file runs: the real backend/data/roadsense.db (if any) must end unchanged.
const REPO_DB_BEFORE = snapshotRepoDb();

const { PUBLIC_ERROR_MESSAGES } = analysisJobService;

// Valid mp4 bytes: 'ftyp' at offset 4.
const VALID_MP4 = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(32)]);

// A realistic /detect response (shape from ai-service/schemas.py). Values are fixtures, not measurements.
const DETECT_BODY = {
  source: 'clip.mp4',
  total_frames_in_video: 900,
  frames_processed: 2,
  frame_interval: 5,
  processing_time_sec: 0.84,
  summary: {
    total_frames_sampled: 2,
    peak_vehicles_in_frame: 4,
    avg_vehicles_per_frame: 3.5
  },
  indicators: {
    mean_vehicles_per_sampled_frame: { value: 3.5, unit: 'vehicles', method_version: 'test-v1', description: 'fixture' },
    density_pct: {
      value: 14.0,
      unit: 'percent',
      method_version: 'test-v1',
      description: 'fixture',
      basis: 'peak_frame',
      saturation_capacity_k_sat: 25
    },
    tracked_vehicle_estimate: {
      value: 5,
      unit: 'vehicles',
      method_version: 'test-v1',
      description: 'fixture',
      label: 'IoU tracker estimate — not validated',
      validated: false,
      method: 'iou_tracker'
    },
    method: {
      method_version: 'test-v1',
      frame_interval: 5,
      frames_processed: 2,
      vehicle_classes_coco: { 2: 'car', 3: 'motorcycle', 5: 'bus', 7: 'truck' },
      saturation_capacity_k_sat: 25
    }
  },
  frames: [
    { frame_index: 0, timestamp_sec: 0.0, vehicle_count: 4, vehicles: [], density_pct: 16.0 },
    { frame_index: 5, timestamp_sec: 0.2, vehicle_count: 3, vehicles: [], density_pct: 12.0 }
  ]
};

const SAVED_ENV_AI_TIMEOUT = process.env.AI_TIMEOUT_MS;
let token;

function authHeader() {
  return { Authorization: `Bearer ${token}` };
}

function listUploads() {
  const dir = process.env.UPLOAD_DIR;
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

function uploadsCount() {
  return listUploads().length;
}

function jobsTotal() {
  return analysisRepository.listJobs({ limit: 1, offset: 0 }).total;
}

function postAnalysis({ filename = 'clip.mp4', content = VALID_MP4, fields = {}, auth = true } = {}) {
  let req = request(app).post('/api/analyses');
  if (auth) req = req.set(authHeader());
  for (const [name, value] of Object.entries(fields)) {
    req = req.field(name, value);
  }
  return req.attach('video', content, filename);
}

async function getJob(id) {
  return request(app).get(`/api/analyses/${id}`).set(authHeader());
}

// Stubs the AI service: fetch resolves with the given JSON body and status.
function aiReturns(body, status = 200) {
  return jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(
    typeof body === 'string' ? body : JSON.stringify(body),
    { status, headers: { 'Content-Type': 'application/json' } }
  ));
}

// Runs one job to a terminal state and returns the GET body.
async function runAndFetch(fields = {}) {
  const posted = await postAnalysis({ fields });
  expect(posted.status).toBe(202);
  await analysisJobService.waitForIdle();
  const res = await getJob(posted.body.job_id);
  expect(res.status).toBe(200);
  return res.body;
}

beforeAll(() => {
  const operator = userRepository.findByEmail(process.env.SEED_OPERATOR_EMAIL);
  expect(operator).toBeTruthy();
  token = generateToken(operator);
});

beforeEach(() => {
  aiReturns(DETECT_BODY);
});

afterEach(async () => {
  await analysisJobService.waitForIdle();
  // Close the SQLite handle before the setup file removes the temp dir (Windows keeps open files locked).
  // The next test reopens it lazily through getDb().
  closeDb();
  jest.restoreAllMocks();
  if (SAVED_ENV_AI_TIMEOUT === undefined) {
    delete process.env.AI_TIMEOUT_MS;
  } else {
    process.env.AI_TIMEOUT_MS = SAVED_ENV_AI_TIMEOUT;
  }
});

describe('POST /api/analyses: success path', () => {
  test('1. returns 202 with job_id within 1000 ms, then the job succeeds with the stored indicators', async () => {
    const before = listUploads();

    const started = Date.now();
    const posted = await postAnalysis();
    const elapsedMs = Date.now() - started;

    expect(posted.status).toBe(202);
    expect(posted.body).toEqual({ job_id: expect.any(String), status: 'queued' });
    expect(elapsedMs).toBeLessThan(1000);

    await analysisJobService.waitForIdle();
    const res = await getJob(posted.body.job_id);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('succeeded');
    expect(res.body.started_at).toEqual(expect.any(String));
    expect(res.body.finished_at).toEqual(expect.any(String));
    expect(res.body.error_summary).toBeNull();
    expect(res.body.video.original_filename).toBe('clip.mp4');
    expect(res.body.result.indicators).toEqual(DETECT_BODY.indicators);
    expect(res.body.result.indicators.tracked_vehicle_estimate.validated).toBe(false);

    // One call to /detect with the saved path, the fixed sampling values and a timeout signal.
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toMatch(/\/detect$/);
    const sent = JSON.parse(init.body);
    expect(sent.frame_interval).toBe(5);
    expect(sent.max_frames).toBe(200);
    expect(init.signal).toBeDefined();

    const created = listUploads().filter((f) => !before.includes(f));
    expect(created).toHaveLength(1);
    const savedPath = path.resolve(process.env.UPLOAD_DIR, created[0]);
    expect(path.resolve(sent.video_path)).toBe(savedPath);
    expect(isInsideDir(sent.video_path, process.env.UPLOAD_DIR)).toBe(true);
  });
});

describe('worker outcomes (fetch stubbed)', () => {
  test('2. AI service down (fetch rejects) -> failed with the public "could not be reached" message', async () => {
    global.fetch.mockRejectedValueOnce(new TypeError('fetch failed'));
    const body = await runAndFetch();
    expect(body.status).toBe('failed');
    expect(body.error_summary).toBe(PUBLIC_ERROR_MESSAGES.AI_UNREACHABLE);
    expect(body.error_summary).toBe('The AI service could not be reached.');
    expect(body.finished_at).toEqual(expect.any(String));
  });

  test('3. timeout (AI_TIMEOUT_MS=50, fetch aborts on signal) -> failed with "did not respond within 50 ms."', async () => {
    process.env.AI_TIMEOUT_MS = '50';
    global.fetch.mockImplementation((url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    }));
    const body = await runAndFetch();
    expect(body.status).toBe('failed');
    expect(body.error_summary).toBe('The AI service did not respond within 50 ms.');
    expect(body.error_summary).toBe(PUBLIC_ERROR_MESSAGES.AI_TIMEOUT(50));
  });

  test('4. AI 422 with detail -> failed with the public 422 message (detail not stored)', async () => {
    aiReturns({ detail: 'Video could not be decoded' }, 422);
    const body = await runAndFetch();
    expect(body.status).toBe('failed');
    expect(body.error_summary).toBe(PUBLIC_ERROR_MESSAGES.AI_DECODE_422);
    expect(body.error_summary).not.toContain('Video could not be decoded');
  });

  test('5. invalid AI response (200 with {}) -> failed with the public "invalid response" message', async () => {
    aiReturns({});
    const body = await runAndFetch();
    expect(body.status).toBe('failed');
    expect(body.error_summary).toBe(PUBLIC_ERROR_MESSAGES.AI_INVALID_RESPONSE);
    expect(body.error_summary).toBe('The AI service returned an invalid response.');
  });

  test('8. a failed job has no MEASURED label and no risk or score field', async () => {
    global.fetch.mockRejectedValueOnce(new TypeError('fetch failed'));
    const body = await runAndFetch();
    const text = JSON.stringify(body);
    expect(body.status).toBe('failed');
    expect(text).not.toContain('MEASURED');
    expect(text).not.toMatch(/risk|score/i);
  });
});

describe('safe failure messages (T3.7)', () => {
  // An AI detail that carries a server path. It must reach the log only, never the API.
  const PATHY_DETAIL = 'OpenCV could not open the video: C:\\Users\\someone\\repo\\ai-service\\uploads\\abc.mp4';

  test('a. AI 422 with a path in detail -> public 422 message; the whole GET response has no path or AI text', async () => {
    aiReturns({ detail: PATHY_DETAIL }, 422);
    const posted = await postAnalysis();
    expect(posted.status).toBe(202);
    await analysisJobService.waitForIdle();
    const res = await getJob(posted.body.job_id);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('failed');
    expect(res.body.error_summary).toBe(PUBLIC_ERROR_MESSAGES.AI_DECODE_422);

    const text = JSON.stringify(res.body);
    for (const forbidden of ['C:\\', 'Users', 'uploads', 'abc.mp4', 'OpenCV']) {
      expect(text).not.toContain(forbidden);
    }
  });

  test('b. the server log has the job ID and the original detail, and never the Authorization token', async () => {
    const errorSpy = jest.spyOn(logger, 'error');
    aiReturns({ detail: PATHY_DETAIL }, 422);
    const posted = await postAnalysis();
    await analysisJobService.waitForIdle();
    const jobId = posted.body.job_id;

    const lines = errorSpy.mock.calls
      .filter((call) => call[0] === 'ANALYSIS' && String(call[1]).includes(jobId))
      .map((call) => String(call[1]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`Job ${jobId} failed:`);
    expect(lines[0]).toContain(PATHY_DETAIL);
    expect(lines[0]).not.toContain(token);
    expect(lines[0]).not.toContain('Bearer');
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(token);
  });

  test('c. AI 503 -> its public message; AI 500 with a path -> generic message with no path or detail', async () => {
    aiReturns({ detail: 'model not loaded' }, 503);
    let body = await runAndFetch();
    expect(body.error_summary).toBe(PUBLIC_ERROR_MESSAGES.AI_UNAVAILABLE_503);
    expect(body.error_summary).toBe('The AI service is unavailable: the detection model is not loaded (HTTP 503).');

    aiReturns({ detail: 'crashed while reading C:\\Users\\someone\\repo\\abc.mp4' }, 500);
    body = await runAndFetch();
    expect(body.status).toBe('failed');
    expect(body.error_summary).toBe('The AI service returned an error (HTTP 500).');
    const text = JSON.stringify(body);
    expect(text).not.toContain('Users');
    expect(text).not.toContain('abc.mp4');

    aiReturns({ detail: 'no such stored video' }, 404);
    body = await runAndFetch();
    expect(body.error_summary).toBe(PUBLIC_ERROR_MESSAGES.AI_NOT_FOUND_404);
  });

  test('d. unreachable AI -> the message names no host, port or fetch error', async () => {
    global.fetch.mockRejectedValueOnce(new TypeError('fetch failed'));
    const body = await runAndFetch();
    expect(body.status).toBe('failed');
    expect(body.error_summary).not.toMatch(/localhost|127\.0\.0\.1|:8000|fetch failed/);
  });

  test('e. regression: a successful job keeps the result shape, indicators unchanged, error_summary null', async () => {
    const body = await runAndFetch();
    expect(body.status).toBe('succeeded');
    expect(body.error_summary).toBeNull();
    expect(Object.keys(body.result).sort()).toEqual([
      'frame_interval', 'frames', 'frames_processed', 'indicators',
      'processing_time_sec', 'source', 'summary', 'total_frames_in_video', 'traffic_counting'
    ]);
    expect(body.result.indicators).toEqual(DETECT_BODY.indicators);
    expect(body.result.summary).toEqual(DETECT_BODY.summary);
    expect(body.result.frames).toEqual(DETECT_BODY.frames);
  });

  test('f. PUBLIC_ERROR_MESSAGES is frozen and the parameterised texts interpolate only numbers', () => {
    expect(Object.isFrozen(PUBLIC_ERROR_MESSAGES)).toBe(true);
    expect(PUBLIC_ERROR_MESSAGES.AI_HTTP_ERROR(418)).toBe('The AI service returned an error (HTTP 418).');
    expect(PUBLIC_ERROR_MESSAGES.AI_TIMEOUT(300000)).toBe('The AI service did not respond within 300000 ms.');
    expect(PUBLIC_ERROR_MESSAGES.INTERNAL).toBe('Internal error while processing the analysis job.');
  });
});

describe('authentication', () => {
  test('6. 401 without a token for POST /api/analyses, GET /api/analyses and GET /api/analyses/:id', async () => {
    const posted = await postAnalysis({ auth: false });
    expect(posted.status).toBe(401);

    const list = await request(app).get('/api/analyses');
    expect(list.status).toBe(401);

    const one = await request(app).get(`/api/analyses/${crypto.randomUUID()}`);
    expect(one.status).toBe(401);
  });
});

describe('validation (rejections create no records and leave no file)', () => {
  // Checks that a rejected request changed neither the job count nor the upload folder.
  async function expectNoRecords(run) {
    const jobsBefore = jobsTotal();
    const uploadsBefore = uploadsCount();
    const res = await run();
    expect(jobsTotal()).toBe(jobsBefore);
    expect(uploadsCount()).toBe(uploadsBefore);
    return res;
  }

  test('7a. .mkv -> 415', async () => {
    const res = await expectNoRecords(() => postAnalysis({ filename: 'clip.mkv' }));
    expect(res.status).toBe(415);
    expect(res.body.message).toContain("Unsupported video format '.mkv'");
  });

  test('7b. .mp4 name with bad bytes -> 415', async () => {
    const res = await expectNoRecords(() => postAnalysis({ filename: 'fake.mp4', content: Buffer.from('NOT_A_VIDEO_AT_ALL_12345') }));
    expect(res.status).toBe(415);
  });

  test('7c. empty file -> 400', async () => {
    const res = await expectNoRecords(() => postAnalysis({ content: Buffer.alloc(0) }));
    expect(res.status).toBe(400);
  });

  test('7d. unknown location_id -> 400', async () => {
    const res = await expectNoRecords(() => postAnalysis({ fields: { location_id: 'nowhere-road' } }));
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Unknown location_id');
  });

  test('7e. recorded_at without a timezone or not parseable -> 400', async () => {
    const noZone = await expectNoRecords(() => postAnalysis({ fields: { recorded_at: '2026-12-01T08:30:00' } }));
    expect(noZone.status).toBe(400);
    const notDate = await expectNoRecords(() => postAnalysis({ fields: { recorded_at: 'yesterday' } }));
    expect(notDate.status).toBe(400);
  });

  test('7e2. a future recorded_at -> 400 with a clear message, no file and no job (D93)', async () => {
    const at = (ms) => new Date(Date.now() + ms).toISOString();
    for (const future of [at(10 * 60 * 1000), at(20 * 24 * 60 * 60 * 1000)]) {
      const res = await expectNoRecords(() => postAnalysis({ fields: { location_id: 'kphb-colony', recorded_at: future } }));
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('The recording date and time cannot be in the future.');
    }
    // The same instant written with another timezone offset is still compared as an instant.
    const offset = `${new Date(Date.now() + 60 * 60 * 1000 + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 19)}+05:30`;
    expect((await expectNoRecords(() => postAnalysis({ fields: { recorded_at: offset } }))).status).toBe(400);
  });

  test('7e3. a recorded_at of just now is accepted', async () => {
    const posted = await postAnalysis({ fields: { location_id: 'kphb-colony', recorded_at: new Date().toISOString() } });
    expect(posted.status).toBe(202);
    await analysisJobService.waitForIdle();
  });

  test('7f. a valid location_id and recorded_at are stored on the video', async () => {
    const posted = await postAnalysis({ fields: { location_id: 'kphb-colony', recorded_at: '2026-12-01T08:30:00Z' } });
    expect(posted.status).toBe(202);
    await analysisJobService.waitForIdle();
    const res = await getJob(posted.body.job_id);
    expect(res.body.video.location_id).toBe('kphb-colony');
    expect(res.body.video.recorded_at).toBe('2026-12-01T08:30:00Z');
  });

  test('7g. oversize upload (1.5 MB body, MAX_UPLOAD_MB=1) -> strict 413 JSON, no file, no job row', async () => {
    const big = Buffer.concat([VALID_MP4, Buffer.alloc(1.5 * 1024 * 1024, 0x41)]);
    const res = await expectNoRecords(() => postAnalysis({ content: big }));
    expect(res.status).toBe(413);
    expect(res.body.error).toBe('Payload Too Large');
    expect(res.body.message).toContain('maximum allowed size of 1 MB');
  });
});

describe('GET /api/analyses (pagination and list shape)', () => {
  test('9. limit/offset return one item and the correct total; bad values -> 400', async () => {
    await runAndFetch();
    await runAndFetch();

    const all = await request(app).get('/api/analyses?limit=100').set(authHeader());
    expect(all.status).toBe(200);
    expect(all.body.total).toBeGreaterThanOrEqual(2);
    expect(all.body.items.length).toBe(Math.min(100, all.body.total));

    const page = await request(app).get('/api/analyses?limit=1&offset=0').set(authHeader());
    expect(page.status).toBe(200);
    expect(page.body.items).toHaveLength(1);
    expect(page.body.total).toBe(all.body.total);
    expect(page.body.limit).toBe(1);
    expect(page.body.offset).toBe(0);
    expect(page.body.items[0].id).toBe(all.body.items[0].id);
    expect(page.body.items[0]).not.toHaveProperty('result');
    expect(page.body.items[0]).not.toHaveProperty('video.storage_path');

    for (const query of ['limit=0', 'limit=101', 'limit=abc', 'offset=-1', 'offset=1.5']) {
      const bad = await request(app).get(`/api/analyses?${query}`).set(authHeader());
      expect(bad.status).toBe(400);
    }
  });
});

describe('GET /api/analyses/:id', () => {
  test('10. unknown id -> 404 { error: "Not Found" }', async () => {
    const res = await getJob(crypto.randomUUID());
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Not Found' });
  });
});

describe('socket payload', () => {
  test('11. every analysis_job_updated payload has exactly job_id, status and updated_at; success run statuses are queued, running, succeeded', async () => {
    const previous = analysisJobService.getEmitter();
    const emitter = jest.fn();
    analysisJobService.setEmitter(emitter);
    try {
      const posted = await postAnalysis();
      await analysisJobService.waitForIdle();

      const payloads = emitter.mock.calls.map((call) => call[0]);
      expect(payloads.length).toBeGreaterThan(0);
      for (const payload of payloads) {
        expect(Object.keys(payload).sort()).toEqual(['job_id', 'status', 'updated_at']);
        expect(payload.updated_at).toEqual(expect.any(String));
      }
      const forThisJob = payloads.filter((p) => p.job_id === posted.body.job_id);
      expect(forThisJob.map((p) => p.status)).toEqual(['queued', 'running', 'succeeded']);
    } finally {
      analysisJobService.setEmitter(previous);
    }
  });
});

describe('restart recovery', () => {
  test('12. queued and running jobs are marked failed with "Interrupted by backend restart"', async () => {
    const makeVideo = (name) => ({
      original_filename: name,
      stored_filename: `${crypto.randomUUID()}.mp4`,
      storage_path: path.join(process.env.UPLOAD_DIR, name),
      container_ext: '.mp4',
      size_bytes: 10,
      location_id: null,
      recorded_at: null,
      uploaded_by: null
    });

    const queued = analysisRepository.createVideoAndJob({
      video: makeVideo('queued.mp4'),
      job: { config_json: { frame_interval: 5, max_frames: 200 }, created_by: null }
    }).job;

    const runningInserted = analysisRepository.createVideoAndJob({
      video: makeVideo('running.mp4'),
      job: { config_json: { frame_interval: 5, max_frames: 200 }, created_by: null }
    }).job;
    analysisRepository.markRunning(runningInserted.id, new Date().toISOString());

    const count = analysisJobService.recoverInterruptedJobs();
    expect(count).toBeGreaterThanOrEqual(2);

    for (const id of [queued.id, runningInserted.id]) {
      const res = await getJob(id);
      expect(res.body.status).toBe('failed');
      expect(res.body.error_summary).toBe('Interrupted by backend restart');
      expect(res.body.finished_at).toEqual(expect.any(String));
    }
  });
});

describe('isolation and static checks', () => {
  test('13. job runs leave DETECTION_OUTPUT_PATH unchanged, use the temp DB and never create or modify backend/data/roadsense.db', async () => {
    const detectionPath = process.env.DETECTION_OUTPUT_PATH;
    const detectionBefore = fs.existsSync(detectionPath) ? fs.readFileSync(detectionPath) : null;

    await runAndFetch();

    const detectionAfter = fs.existsSync(detectionPath) ? fs.readFileSync(detectionPath) : null;
    expect(detectionAfter).toEqual(detectionBefore);

    expect(path.resolve(resolveDbPath()).startsWith(path.resolve(process.env.DATA_DIR) + path.sep)).toBe(true);
    // The repository database is neither created nor modified by this run (it may already exist
    // because the application created it; that is not a test failure).
    expect(REPO_DB_BEFORE.file).toBe(path.join(DEFAULT_DATA_DIR, 'roadsense.db'));
    expect(currentRepoDbState(REPO_DB_BEFORE)).toEqual(REPO_DB_BEFORE);
  });

  test('13b. analysisJobService.js and analysisRepository.js contain no ' + 'spawn' + 'Sync, ' + 'child_' + 'process, MEASURED or live_traffic_update', () => {
    const files = ['../services/analysisJobService.js', '../repositories/analysisRepository.js'];
    for (const file of files) {
      const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
      for (const forbidden of ['spawn' + 'Sync', 'child_' + 'process', 'MEASURED', 'live_traffic_update']) {
        expect(source).not.toContain(forbidden);
      }
    }
  });

  // Static check of server.js: socket.io-client is not a dependency, so the room rule is checked in source.
  test('14. server.js joins the analysis_jobs room only for non-guest sockets and emits only via io.to(room)', () => {
    const source = fs.readFileSync(path.join(BACKEND_DIR, 'server.js'), 'utf8');
    const joinLines = source.split('\n').filter((line) => line.includes("join('analysis_jobs')"));
    expect(joinLines).toHaveLength(1);
    expect(joinLines[0]).toMatch(/socket\.user\.role\s*!==\s*'guest'/);
    expect(source).toContain("io.to('analysis_jobs').emit('analysis_job_updated'");
    expect(source).not.toMatch(/io\.emit\(\s*'analysis_job_updated'/);
  });
});
