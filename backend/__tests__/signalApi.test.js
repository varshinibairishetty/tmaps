// backend/__tests__/signalApi.test.js
//
// SG1 (D71-D73): GET /api/signals/:locationId, POST /api/signals/:locationId/override, and the optional
// `approach` field on POST /api/analyses. No test reaches the AI service: fetch is stubbed.
// Every test gets its own SQLite file inside the temp DATA_DIR (set by __tests__/setup/testEnv.js), and
// the signal clock is fake, so timing is exact. backend/data/roadsense.db is never opened.

// The parser reads MAX_UPLOAD_MB once, when it is first required.
process.env.MAX_UPLOAD_MB = '1';

const fs = require('fs');
const path = require('path');
const request = require('supertest');

const { app } = require('../server');
const analysisJobService = require('../services/analysisJobService');
const analysisRepository = require('../repositories/analysisRepository');
const locationRepository = require('../repositories/locationRepository');
const signalService = require('../services/signalService');
const userRepository = require('../repositories/userRepository');
const { generateToken } = require('../utils/auth');
const { closeDb, getDb, resolveDbPath } = require('../db');
const { DEFAULT_DATA_DIR } = require('../config/paths');
const { snapshotRepoDb, currentRepoDbState } = require('./setup/repoDbGuard');
const REPO_DB_BEFORE = snapshotRepoDb();

// Valid mp4 bytes: 'ftyp' at offset 4.
const VALID_MP4 = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(32)]);

// A /detect response with a chosen mean vehicles per sampled frame. Values are fixtures, not measurements.
function detectBody(meanVehicles) {
  return {
    source: 'clip.mp4',
    total_frames_in_video: 900,
    frames_processed: 2,
    frame_interval: 5,
    processing_time_sec: 0.5,
    summary: { total_frames_sampled: 2, peak_vehicles_in_frame: 4, avg_vehicles_per_frame: meanVehicles },
    indicators: {
      mean_vehicles_per_sampled_frame: { value: meanVehicles, unit: 'vehicles', method_version: 'test-v1', description: 'fixture' }
    },
    frames: [{ frame_index: 0, timestamp_sec: 0.0, vehicle_count: 4, vehicles: [], density_pct: 16.0 }]
  };
}

let operatorToken;
let adminToken;
let guestToken;
let fakeNow;
let dbCounter = 0;
let savedDbPath;

function uploadsCount() {
  const dir = process.env.UPLOAD_DIR;
  return fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
}

function jobsTotal() {
  return analysisRepository.listJobs({ limit: 1, offset: 0 }).total;
}

function postAnalysis(fields = {}, { filename = 'clip.mp4' } = {}) {
  let req = request(app).post('/api/analyses').set('Authorization', `Bearer ${operatorToken}`);
  for (const [name, value] of Object.entries(fields)) req = req.field(name, value);
  return req.attach('video', VALID_MP4, filename);
}

// Stubs the AI service for /detect. Other URLs (weather provider) fail, which the app handles as "no weather".
function aiReturns(body, status = 200) {
  return jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
    if (String(url).includes('/detect')) {
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    throw new Error('network not available in this test');
  });
}

// Uploads one video and runs it to its final state. Returns the job id.
async function analyse({ location, approach, mean, aiStatus = 200 }) {
  aiReturns(aiStatus === 200 ? detectBody(mean) : { detail: 'fixture failure' }, aiStatus);
  const fields = {};
  if (location) fields.location_id = location;
  if (approach) fields.approach = approach;
  const posted = await postAnalysis(fields);
  expect(posted.status).toBe(202);
  await analysisJobService.waitForIdle();
  return posted.body.job_id;
}

function getSignal(locationId, token = operatorToken) {
  return request(app).get(`/api/signals/${locationId}`).set('Authorization', `Bearer ${token}`);
}

function overrideSignal(locationId, body, token = operatorToken) {
  return request(app)
    .post(`/api/signals/${locationId}/override`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

beforeAll(() => {
  savedDbPath = process.env.DB_PATH;
  const operator = userRepository.findByEmail(process.env.SEED_OPERATOR_EMAIL);
  const admin = userRepository.findByEmail(process.env.SEED_ADMIN_EMAIL);
  expect(operator).toBeTruthy();
  expect(admin).toBeTruthy();
  operatorToken = generateToken(operator);
  adminToken = generateToken(admin);
  // A token whose role is not allowed to override (requireRole refuses it with 403).
  guestToken = generateToken({ id: 'GUEST', email: 'guest@roadsense.local', name: 'Guest Viewer', role: 'guest' });
});

beforeEach(() => {
  // A fresh SQLite file for each test, inside the temp DATA_DIR. Migrations seed the registry locations.
  closeDb();
  process.env.DB_PATH = path.join(process.env.DATA_DIR, `signal-api-${++dbCounter}.db`);
  fakeNow = 0;
  signalService.resetControllersForTests();
  signalService.setClockForTests(() => fakeNow);
  // Default stub: no test reaches the real AI service (a test that needs a result stubs it again).
  aiReturns(detectBody(5));
});

afterEach(async () => {
  await analysisJobService.waitForIdle();
  closeDb();
  jest.restoreAllMocks();
  signalService.setClockForTests(null);
  signalService.resetControllersForTests();
});

afterAll(() => {
  if (savedDbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = savedDbPath;
});

describe('authentication and roles', () => {
  test('GET without a token -> 401', async () => {
    const res = await request(app).get('/api/signals/hitec-city');
    expect(res.status).toBe(401);
  });

  test('POST override without a token -> 401', async () => {
    const res = await request(app).post('/api/signals/hitec-city/override').send({ lane: 'East' });
    expect(res.status).toBe(401);
  });

  test('POST override with a role that is neither operator nor admin -> 403, and the signal does not change', async () => {
    const before = await getSignal('hitec-city');
    const res = await overrideSignal('hitec-city', { lane: 'East' }, guestToken);
    expect(res.status).toBe(403);
    const after = await getSignal('hitec-city');
    expect(after.body).toEqual(before.body);
  });

  test('an admin may override', async () => {
    await getSignal('hitec-city');
    fakeNow = 10;
    const res = await overrideSignal('hitec-city', { lane: 'East' }, adminToken);
    expect(res.status).toBe(200);
    expect(res.body.override_lane).toBe('East');
  });
});

describe('unknown locations and bad lanes', () => {
  test('GET an unknown location -> 404', async () => {
    const res = await getSignal('no-such-place');
    expect(res.status).toBe(404);
  });

  test('GET Madhapur -> 404 (retired by migration 006)', async () => {
    const res = await getSignal('madhapur');
    expect(res.status).toBe(404);
  });

  test('GET a retired location -> 404 (it is not active)', async () => {
    locationRepository.setLocationStatus('miyapur', 'retired');
    const res = await getSignal('miyapur');
    expect(res.status).toBe(404);
  });

  test('POST override for an unknown location -> 404', async () => {
    const res = await overrideSignal('no-such-place', { lane: 'East' });
    expect(res.status).toBe(404);
  });

  test.each([
    ['a lane not in the list', { lane: 'Centre' }],
    ['lowercase lane', { lane: 'east' }],
    ['no lane', {}],
    ['a non-string lane', { lane: 3 }]
  ])('POST override with %s -> 400', async (_label, body) => {
    const res = await overrideSignal('hitec-city', body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Bad Request');
  });
});

describe('state shape (GET /api/signals/:locationId)', () => {
  test('returns the approved shape with virtual: true and all four lanes', async () => {
    const res = await getSignal('hitec-city');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(
      ['current_lane', 'high_risk', 'lanes', 'location_id', 'override_lane', 'phase', 'seconds_left', 'timing', 'virtual'].sort()
    );
    expect(res.body.location_id).toBe('hitec-city');
    expect(res.body.virtual).toBe(true);
    expect(Object.keys(res.body.lanes)).toEqual(['North', 'East', 'South', 'West']);
    for (const lane of Object.values(res.body.lanes)) {
      expect(Object.keys(lane).sort()).toEqual(['count_source', 'green_seconds', 'light', 'pending_upload', 'typed_count', 'vehicles', 'video'].sort());
    }
  });
});

describe('lane counts (D72): the newest succeeded analysis per location and approach', () => {
  test('counts come from the newest succeeded job of each lane; failed, other-location and lane-less jobs are ignored', async () => {
    await analyse({ location: 'hitec-city', approach: 'North', mean: 3.2 }); // older, succeeded
    const newestNorth = await analyse({ location: 'hitec-city', approach: 'North', mean: 18 }); // newest succeeded
    await analyse({ location: 'hitec-city', approach: 'North', mean: 60, aiStatus: 500 }); // newest, but failed
    await analyse({ location: 'miyapur', approach: 'East', mean: 99 }); // another location
    await analyse({ location: 'hitec-city', mean: 77 }); // a location but no lane
    await analyse({ location: 'hitec-city', approach: 'East', mean: 25 });

    const first = await getSignal('hitec-city');
    expect(first.status).toBe(200);
    expect(first.body.current_lane).toBe('North');
    // Webster (D100): Σn = 43, C = 145 -> 120, C - L = 84; North 84*18/43 + 4 = 39, East 84*25/43 + 4 = 53.
    expect(first.body.seconds_left).toBe(39);
    expect(first.body.timing).toMatchObject({ cycle_s: 120, total_vehicles: 43, vehicles: { North: 18, East: 25, South: null, West: null } });
    expect(first.body.lanes.North).toMatchObject({
      light: 'green',
      green_seconds: 39,
      vehicles: 18,
      count_source: { type: 'video_average', job_id: newestNorth, original_filename: 'clip.mp4' }
    });
    // East has not had its turn yet: its count is read when its green starts.
    expect(first.body.lanes.East).toMatchObject({ light: 'red', green_seconds: null, vehicles: null, count_source: null });

    fakeNow = 46;
    const east = await getSignal('hitec-city');
    expect(east.body.current_lane).toBe('East');
    expect(east.body.lanes.East.vehicles).toBe(25);
    expect(east.body.lanes.East.green_seconds).toBe(53);
    expect(east.body.lanes.East.light).toBe('green');
  });

  test('a lane with no analysed video is "no data": vehicles and count_source null, minimum 16 s', async () => {
    fakeNow = 0;
    const res = await getSignal('kphb-colony');
    expect(res.body.lanes.North).toMatchObject({ light: 'green', green_seconds: 16, vehicles: null, count_source: null });
  });

  test('a fractional mean is rounded to a whole count (2.6 -> 3)', async () => {
    await analyse({ location: 'hitec-city', approach: 'North', mean: 2.6 });
    const res = await getSignal('hitec-city');
    expect(res.body.lanes.North.vehicles).toBe(3);
    expect(res.body.lanes.North.green_seconds).toBe(33); // only North counted: C = 54 + 5 + 6 = 65, 65 - 36 + 4 = 33
  });
});

describe('override (POST /api/signals/:locationId/override)', () => {
  test('override of another lane: current green goes yellow now, then all-red, then the chosen lane', async () => {
    await analyse({ location: 'hitec-city', approach: 'North', mean: 18 });
    await analyse({ location: 'hitec-city', approach: 'East', mean: 25 });
    await getSignal('hitec-city'); // North green 0-39
    fakeNow = 10;
    const res = await overrideSignal('hitec-city', { lane: 'East' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      virtual: true,
      phase: 'yellow',
      current_lane: 'North',
      seconds_left: 3,
      override_lane: 'East'
    });

    fakeNow = 15;
    const east = await getSignal('hitec-city');
    expect(east.body).toMatchObject({ phase: 'green', current_lane: 'East', seconds_left: 53, override_lane: null });
  });

  test('choosing the lane already green changes nothing', async () => {
    await getSignal('hitec-city'); // North green 0-16 (no data)
    fakeNow = 5;
    const before = await getSignal('hitec-city');
    const res = await overrideSignal('hitec-city', { lane: 'North' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(before.body);
  });
});

describe('approach on POST /api/analyses', () => {
  test('a valid approach with a location is stored and returned on the job', async () => {
    const posted = await postAnalysis({ location_id: 'hitec-city', approach: 'South' });
    expect(posted.status).toBe(202);
    await analysisJobService.waitForIdle();
    const job = await request(app).get(`/api/analyses/${posted.body.job_id}`).set('Authorization', `Bearer ${operatorToken}`);
    expect(job.body.video.location_id).toBe('hitec-city');
    expect(job.body.video.approach).toBe('South');
  });

  test('an approach that is not one of the four lanes -> 400, no job, and the file is removed', async () => {
    const jobsBefore = jobsTotal();
    const uploadsBefore = uploadsCount();
    const res = await postAnalysis({ location_id: 'hitec-city', approach: 'Centre' });
    expect(res.status).toBe(400);
    expect(jobsTotal()).toBe(jobsBefore);
    expect(uploadsCount()).toBe(uploadsBefore);
  });

  test('an approach without a location_id -> 400, no job, and the file is removed', async () => {
    const jobsBefore = jobsTotal();
    const uploadsBefore = uploadsCount();
    const res = await postAnalysis({ approach: 'North' });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('requires a location_id');
    expect(jobsTotal()).toBe(jobsBefore);
    expect(uploadsCount()).toBe(uploadsBefore);
  });

  test('an upload without approach still works and stores approach as null', async () => {
    const posted = await postAnalysis({ location_id: 'hitec-city' });
    expect(posted.status).toBe(202);
    await analysisJobService.waitForIdle();
    const job = await request(app).get(`/api/analyses/${posted.body.job_id}`).set('Authorization', `Bearer ${operatorToken}`);
    expect(job.body.video.approach).toBeNull();
  });
});

// Improved counting: 3 sampled frames with 18, 4 and 25 boxes over 30 seconds. Fixture values, not measurements.
function countingBody(uniqueEstimate = 40) {
  const frame = (t, n) => ({ t, boxes: Array.from({ length: n }, (_, i) => [i, 0, i + 10, 10, 2, 0.5, i + 1]) });
  return {
    ...detectBody(7),
    traffic_counting: {
      method_version: 'fixture', confidence: 0.25, analysed_seconds: 30, mean_vehicles_in_view: 15.67,
      unique_vehicles_estimate: uniqueEstimate, frames: [frame(0, 18), frame(10, 4), frame(20, 25)]
    }
  };
}

async function analyseBody(body, fields) {
  aiReturns(body);
  const posted = await postAnalysis(fields);
  expect(posted.status).toBe(202);
  await analysisJobService.waitForIdle();
  return posted.body.job_id;
}

const as = (req, token = operatorToken) => req.set('Authorization', `Bearer ${token}`);
const postLane = (lane, what, body, token) =>
  as(request(app).post(`/api/signals/hitec-city/lanes/${lane}/${what}`), token).send(body);

describe('lane video: count at the moment, position, boxes and playback', () => {
  test('the green time uses the vehicles around the video position when the turn starts', async () => {
    const jobId = await analyseBody(countingBody(), { location_id: 'hitec-city', approach: 'North' });
    const first = (await getSignal('hitec-city')).body.lanes.North;
    expect(first).toMatchObject({
      vehicles: 18, green_seconds: 63, // only North counted: C = 54 + 5 + 36 = 95, 95 - 36 + 4 = 63
      count_source: { type: 'video_window', job_id: jobId },
      video: { job_id: jobId, position_s: 0, duration_s: 30, vehicles_in_view: 18, unique_vehicles_estimate: 40, file_available: true }
    });
    fakeNow = 12;
    expect((await getSignal('hitec-city')).body.lanes.North.video).toMatchObject({ position_s: 12, vehicles_in_view: 4 });
    fakeNow = 80; // red since 66: 63 s green + 3 s yellow were played, 66 % 30 = 6
    expect((await getSignal('hitec-city')).body.lanes.North.video.position_s).toBe(6);
    // Next North turn: 68 + three 16 s lanes with 5 s between = 131. The count is read again at 6 s (frame at 0 s: 18).
    fakeNow = 131;
    const again = (await getSignal('hitec-city')).body;
    expect(again.current_lane).toBe('North');
    expect(again.lanes.North).toMatchObject({ vehicles: 18, green_seconds: 63, video: { position_s: 6 } });
  });

  test('demo footage chosen for a lane is marked demo and adds no assessment to the location (D77)', async () => {
    const repo = require('../repositories/analysisRepository');
    const normal = await analyseBody(countingBody(), { location_id: 'hitec-city', approach: 'East' });
    const { job } = repo.createVideoAndJob({
      video: { original_filename: 'demo.mp4', stored_filename: 'demo-x.mp4', storage_path: 'uploads/demo-x.mp4', container_ext: '.mp4', size_bytes: 1 },
      job: { config_json: { source: 'demo' } }
    });
    repo.markRunning(job.id, '2026-12-18T10:00:00.000Z');
    repo.markSucceeded(job.id, countingBody(), '2026-12-18T10:01:00.000Z');
    const count = () => getDb().prepare('SELECT COUNT(*) AS n FROM risk_assessments').get().n;
    const before = count();
    const res = await postLane('North', 'video', { job_id: job.id });
    expect(res.status).toBe(200);
    expect(res.body.lanes.North.video).toMatchObject({ job_id: job.id, demo: true });
    expect(res.body.lanes.East.video).toMatchObject({ job_id: normal, demo: false });
    expect(count()).toBe(before);
  });

  test('an unreliable unique estimate stays null and is never replaced by a detection count', async () => {
    await analyseBody(countingBody(null), { location_id: 'hitec-city', approach: 'North' });
    expect((await getSignal('hitec-city')).body.lanes.North.video.unique_vehicles_estimate).toBeNull();
  });

  test('boxes and the video file need a login; the file is the uploaded one', async () => {
    const id = await analyseBody(countingBody(), { location_id: 'hitec-city', approach: 'North' });
    for (const what of ['boxes', 'video']) {
      expect((await request(app).get(`/api/analyses/${id}/${what}`)).status).toBe(401);
      expect((await as(request(app).get(`/api/analyses/no-such-job/${what}`))).status).toBe(404);
    }
    const boxes = await as(request(app).get(`/api/analyses/${id}/boxes`));
    expect(boxes.body.frames.map((f) => f.boxes.length)).toEqual([18, 4, 25]);
    const video = await as(request(app).get(`/api/analyses/${id}/video`)).buffer(true).parse((r, done) => {
      const parts = []; r.on('data', (c) => parts.push(c)); r.on('end', () => done(null, Buffer.concat(parts)));
    });
    expect(video.status).toBe(200);
    expect(video.headers['content-type']).toContain('video/mp4');
    expect(video.body.equals(VALID_MP4)).toBe(true);
  });

  test('a deleted video file gives 404 and file_available false; the count still works', async () => {
    const id = await analyseBody(countingBody(), { location_id: 'hitec-city', approach: 'North' });
    expect((await as(request(app).delete(`/api/analyses/${id}/video`), adminToken)).status).toBe(200);
    expect((await as(request(app).get(`/api/analyses/${id}/video`))).status).toBe(404);
    const lane = (await getSignal('hitec-city')).body.lanes.North;
    expect(lane.video.file_available).toBe(false);
    expect(lane.vehicles).toBe(18);
  });

  test('a stored path from another folder is looked up by name in the upload folder only', () => {
    const { storedVideoPath } = require('../services/uploadRetentionService');
    const dir = path.resolve(process.env.UPLOAD_DIR);
    expect(storedVideoPath('C:\\old\\project\\uploads\\a.mp4')).toBe(path.join(dir, 'a.mp4'));
    expect(storedVideoPath('/old/../../a.mp4')).toBe(path.join(dir, 'a.mp4'));
    for (const bad of ['', null, '..', 'C:\\x\\..', '.']) expect(storedVideoPath(bad)).toBeNull();
  });

  test('a running or failed upload is reported, and the older video stays in use', async () => {
    const good = await analyseBody(countingBody(), { location_id: 'hitec-city', approach: 'North' });
    expect((await getSignal('hitec-city')).body.lanes.North.pending_upload).toBeNull();
    await new Promise((r) => setTimeout(r, 5));
    const bad = await analyse({ location: 'hitec-city', approach: 'North', mean: 1, aiStatus: 500 });
    const lane = (await getSignal('hitec-city')).body.lanes.North;
    expect(lane.pending_upload).toMatchObject({ job_id: bad, status: 'failed' });
    expect(lane.video.job_id).toBe(good);
  });
});

describe('choosing an analysed video for a lane', () => {
  test('uses it for that lane only; a later upload for the lane takes over', async () => {
    const id = await analyseBody(countingBody(), { location_id: 'miyapur' });
    const res = await postLane('East', 'video', { job_id: id });
    expect(res.status).toBe(200);
    expect(res.body.lanes.East.video.job_id).toBe(id);
    expect(res.body.lanes.North.video).toBeNull();
    expect(analysisRepository.getJob(id).video).toMatchObject({ location_id: 'miyapur', approach: null });
    await new Promise((r) => setTimeout(r, 5));
    const later = await analyseBody(countingBody(), { location_id: 'hitec-city', approach: 'East' });
    expect((await getSignal('hitec-city')).body.lanes.East.video.job_id).toBe(later);
  });

  test('401, 403, 404 and 400', async () => {
    expect((await request(app).post('/api/signals/hitec-city/lanes/East/video').send({})).status).toBe(401);
    expect((await postLane('East', 'video', { job_id: 'x' }, guestToken)).status).toBe(403);
    expect((await as(request(app).post('/api/signals/nowhere/lanes/East/video')).send({ job_id: 'x' })).status).toBe(404);
    expect((await postLane('Centre', 'video', { job_id: 'x' })).status).toBe(400);
    const failed = await analyse({ location: 'hitec-city', mean: 1, aiStatus: 500 });
    for (const jobId of [failed, 'x', undefined, 5]) expect((await postLane('East', 'video', { job_id: jobId })).status).toBe(400);
  });
});

describe('typed counts', () => {
  test('time a lane without a video, are labelled, and give way to a video', async () => {
    expect((await postLane('East', 'count', { vehicles: 25 })).body.lanes.East.typed_count).toBe(25);
    fakeNow = 21; // North (no count) 16 s + 3 + 2
    expect((await getSignal('hitec-city')).body.lanes.East).toMatchObject({
      vehicles: 25, green_seconds: 78, count_source: { type: 'typed_by_hand' } // C = 109 -> 110, 110 - 36 + 4
    });
    await postLane('North', 'count', { vehicles: 2 });
    await analyseBody(countingBody(), { location_id: 'hitec-city', approach: 'North' });
    await overrideSignal('hitec-city', { lane: 'North' });
    fakeNow = 26;
    expect((await getSignal('hitec-city')).body.lanes.North.count_source.type).toBe('video_window');
    expect((await postLane('East', 'count', { vehicles: null })).body.lanes.East.typed_count).toBeNull();
  });

  test('401, 403 and bad values', async () => {
    expect((await request(app).post('/api/signals/hitec-city/lanes/East/count').send({ vehicles: 1 })).status).toBe(401);
    expect((await postLane('East', 'count', { vehicles: 1 }, guestToken)).status).toBe(403);
    for (const vehicles of [-1, 201, 2.5, '7', true, undefined]) {
      expect((await postLane('East', 'count', { vehicles })).status).toBe(400);
    }
  });
});

describe('High risk gives a 4 s all-red', () => {
  const assess = (category, demo, createdAt) => getDb().prepare(`
    INSERT INTO risk_assessments (id, location_id, score, category, label, inputs_json, factors_json, completeness_pct,
      missing_inputs_json, method_version, sources_json, created_at)
    VALUES (?, 'hitec-city', 70, ?, 'fixture', '{}', '[]', 100, '[]', 'fixture', ?, ?)`)
    .run(`${category}-${createdAt}`, category, JSON.stringify({ demo }), createdAt);

  test.each([
    ['High', false, 4], ['Critical', false, 4], ['Medium', false, 2], ['High', true, 2]
  ])('newest assessment %s (demo %s) -> %i s', async (category, demo, seconds) => {
    assess('Low', false, '2026-12-01T00:00:00.000Z');
    assess(category, demo, '2026-12-02T00:00:00.000Z');
    expect((await getSignal('hitec-city')).body.high_risk).toBe(seconds === 4);
    fakeNow = 19; // North 16 s green + 3 s yellow
    expect((await getSignal('hitec-city')).body).toMatchObject({ phase: 'all_red', seconds_left: seconds });
  });
});

describe('isolation', () => {
  test('the database used is in the temp DATA_DIR and backend/data/roadsense.db is unchanged', async () => {
    await getSignal('hitec-city');
    expect(path.resolve(resolveDbPath()).startsWith(path.resolve(process.env.DATA_DIR) + path.sep)).toBe(true);
    expect(REPO_DB_BEFORE.file).toBe(path.join(DEFAULT_DATA_DIR, 'roadsense.db'));
    expect(currentRepoDbState(REPO_DB_BEFORE)).toEqual(REPO_DB_BEFORE);
  });
});

describe('the signal counts never reach the accident-risk calculation', () => {
  const { buildAssessment } = require('../services/assessmentService');
  const assess = (result) => buildAssessment({ job: { id: 'job-1', result }, now: 0 });

  test('the assessment is identical without signal counts, with them, and with extreme ones', () => {
    const without = assess(detectBody(7));
    expect(without.score).not.toBeNull();
    expect(assess(countingBody())).toEqual(without);

    const extreme = countingBody(9999);
    extreme.traffic_counting.mean_vehicles_in_view = 500;
    extreme.traffic_counting.frames = [{ t: 0, boxes: Array.from({ length: 500 }, () => [0, 0, 9, 9, 2, 0.9, 1]) }];
    expect(assess(extreme)).toEqual(without);
  });
});

describe('green time from a 2-second average', () => {
  const LANE_NAMES = ['North', 'East', 'South', 'West'];
  // counts: boxes in each sampled frame, half a second apart. Fixture values, not measurements.
  const bodyOf = (counts) => ({
    ...detectBody(7),
    traffic_counting: {
      method_version: 'fixture', confidence: 0.25, analysed_seconds: counts.length / 2,
      mean_vehicles_in_view: counts.reduce((a, b) => a + b, 0) / counts.length, unique_vehicles_estimate: null,
      frames: counts.map((n, i) => ({ t: i / 2, boxes: Array.from({ length: n }, () => [0, 0, 9, 9, 2, 0.5, 1]) }))
    }
  });
  const flat = (n) => Array(40).fill(n);
  const north = async (counts) => {
    await analyseBody(bodyOf(counts), { location_id: 'hitec-city', approach: 'North' });
    return (await getSignal('hitec-city')).body.lanes.North;
  };

  // Only North has a video here, so North gets all of Webster's effective green: C - L + 4 (C capped at 120).
  test.each([['light', 3, 33], ['medium', 14, 58], ['heavy', 26, 83], ['very heavy', 60, 88]])(
    '%s traffic: %i vehicles -> %i s', async (_name, n, seconds) => {
      expect(await north(flat(n))).toMatchObject({ vehicles: n, green_seconds: seconds });
    });

  test('a video without vehicles is a measured 0 with the minimum green', async () => {
    expect(await north(flat(0))).toMatchObject({
      vehicles: 0, green_seconds: 16, count_source: { type: 'video_window' }
    });
  });

  test('one bad frame hardly moves the green time', async () => {
    const counts = flat(20);
    counts[0] = 5; // one frame alone would give 5 vehicles instead of 20
    expect(await north(counts)).toMatchObject({ vehicles: 17, green_seconds: 63, video: { vehicles_in_view: 5 } });
  });

  test('counts that jump up and down every frame give a steady green time', () => {
    const { laneVideoFromResult } = require('../utils/laneVideo');
    const { signalPlan } = require('../utils/signalTiming');
    const video = laneVideoFromResult(bodyOf(Array.from({ length: 40 }, (_, i) => (i % 2 ? 24 : 16))));
    const greens = [];
    for (let t = 0; t < 20; t += 0.1) greens.push(signalPlan({ North: video.demandAt(t) }).green_s.North);
    expect(Math.max(...greens) - Math.min(...greens)).toBeLessThanOrEqual(5); // one 5 s cycle step; one frame: 16 or 24 vehicles
  });

  test('the average looks back from the video position and never before the start of the video', () => {
    const { laneVideoFromResult } = require('../utils/laneVideo');
    const video = laneVideoFromResult(bodyOf([...Array(20).fill(4), ...Array(20).fill(24)])); // 24 from t = 10 s
    expect([0, 1, 9.9, 12, 19.9].map(video.demandAt)).toEqual([4, 4, 4, 24, 24]);
    expect(video.demandAt(10.5)).toBe(12); // 2 of 5 frames already show the new traffic
  });

  test('four approaches keep their own counts, busier ones get longer greens, and the order is kept', async () => {
    const counts = { North: 6, East: 24, South: 13, West: 0 };
    const expected = { North: 16, East: 51, South: 29, West: 16 }; // Σn = 43, C = 120, C - L = 84
    for (const lane of LANE_NAMES) {
      await analyseBody(bodyOf(flat(counts[lane])), { location_id: 'hitec-city', approach: lane });
    }
    let t = 0;
    for (const lane of [...LANE_NAMES, 'North']) {
      for (const [phase, light, seconds] of [['green', 'green', expected[lane]], ['yellow', 'yellow', 3], ['all_red', 'red', 2]]) {
        for (const at of [t, t + seconds - 0.1]) {
          fakeNow = at + 0.01;
          const s = (await getSignal('hitec-city')).body;
          expect([s.current_lane, s.phase, s.lanes[lane].light]).toEqual([lane, phase, light]);
          expect(LANE_NAMES.filter((l) => l !== lane).every((l) => s.lanes[l].light === 'red')).toBe(true);
        }
        t += seconds;
      }
      const done = (await getSignal('hitec-city')).body.lanes[lane];
      expect([done.vehicles, done.green_seconds]).toEqual([counts[lane], expected[lane]]);
    }
  });

  test('the green time does not change during a turn, even when the traffic does', async () => {
    await north([...Array(10).fill(20), ...Array(30).fill(2)]);
    for (fakeNow of [1, 10, 30, 44]) {
      expect((await getSignal('hitec-city')).body.lanes.North).toMatchObject({ light: 'green', green_seconds: 68 });
    }
  });
});
