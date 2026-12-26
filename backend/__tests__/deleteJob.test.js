// D82: DELETE /api/analyses/:id deletes a job with everything made from it, and nothing else.
// Files live in the test UPLOAD_DIR; rows go to the isolated test DB.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const request = require('supertest');
const { app, server } = require('../server');
const analysisRepository = require('../repositories/analysisRepository');
const signalLaneRepository = require('../repositories/signalLaneRepository');
const { getDb } = require('../db');
const { resolveUploadDir } = require('../config/paths');
const { snapshotRepoDb } = require('./setup/repoDbGuard');

const repoDbBefore = snapshotRepoDb();
const NOW = '2026-12-18T10:00:00.000Z';
let uploadDir;
let admin;
let operator;
let seq = 0;

async function login(email, password) {
  return (await request(app).post('/api/auth/login').send({ email, password })).body.token;
}
const del = (id, token) => {
  const req = request(app).delete(`/api/analyses/${id}`);
  return token ? req.set('Authorization', `Bearer ${token}`) : req;
};
const count = (table, column, id) => getDb().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(id).n;

/** A job with a stored file and, when it succeeded, an assessment, an alert and an alert action. */
function makeJob({ status = 'succeeded', storagePath } = {}) {
  seq += 1;
  const name = `delete-${process.pid}-${seq}.mp4`;
  const file = path.join(uploadDir, name);
  fs.writeFileSync(file, 'test video bytes');
  const { job, video } = analysisRepository.createVideoAndJob({
    video: {
      original_filename: `clip-${seq}.mp4`,
      stored_filename: name,
      storage_path: storagePath ? storagePath(name) : file,
      container_ext: '.mp4',
      size_bytes: 16
    },
    job: { config_json: {}, created_by: 'USR-TEST' }
  });
  if (status !== 'queued') analysisRepository.markRunning(job.id, NOW);
  const ids = {
    job: job.id, video: video.id, file,
    assessment: crypto.randomUUID(), alert: crypto.randomUUID(), action: crypto.randomUUID()
  };
  if (status === 'succeeded') {
    analysisRepository.markSucceeded(job.id, { frames: [] }, NOW);
    const db = getDb();
    db.prepare(`INSERT INTO risk_assessments (id, analysis_job_id, location_id, score, category, label, completeness_pct, missing_inputs_json, method_version, created_at)
      VALUES (?, ?, 'khairatabad', 70, 'High', 'test', 100, '[]', 'pri-1', ?)`).run(ids.assessment, job.id, NOW);
    db.prepare(`INSERT INTO alerts (id, assessment_id, location_id, category, reasons_json, status, created_at)
      VALUES (?, ?, 'khairatabad', 'High', '[]', 'New', ?)`).run(ids.alert, ids.assessment, NOW);
    db.prepare(`INSERT INTO operator_actions (id, alert_id, actor, timestamp, action)
      VALUES (?, ?, 'USR-TEST', ?, 'note')`).run(ids.action, ids.alert, NOW);
  }
  return ids;
}
const remaining = (ids) => [
  count('analysis_jobs', 'id', ids.job), count('video_assets', 'id', ids.video),
  count('risk_assessments', 'id', ids.assessment), count('alerts', 'id', ids.alert),
  count('operator_actions', 'id', ids.action), fs.existsSync(ids.file) ? 1 : 0
];

beforeAll(async () => {
  uploadDir = resolveUploadDir();
  expect(path.resolve(uploadDir)).not.toBe(path.resolve(__dirname, '../../ai-service/uploads'));
  fs.mkdirSync(uploadDir, { recursive: true });
  admin = await login(process.env.SEED_ADMIN_EMAIL, process.env.SEED_ADMIN_PASSWORD);
  operator = await login(process.env.SEED_OPERATOR_EMAIL, process.env.SEED_OPERATOR_PASSWORD);
  expect(admin && operator).toBeTruthy();
});
afterAll((done) => {
  if (server && server.listening) server.close(done);
  else done();
});

describe('DELETE /api/analyses/:id (D82)', () => {
  test('admin deletes the job and everything made from it; another job is untouched', async () => {
    const gone = makeJob();
    const kept = makeJob();
    const lane = { locationId: 'khairatabad', userId: null, now: NOW };
    signalLaneRepository.chooseVideo({ ...lane, approach: 'North', jobId: gone.job });
    signalLaneRepository.chooseVideo({ ...lane, approach: 'East', jobId: kept.job });

    const before = await request(app).get('/api/analyses').set('Authorization', `Bearer ${admin}`);
    expect(before.body.items.find((j) => j.id === gone.job).signal_lanes).toEqual([{ location_id: 'khairatabad', lane: 'North' }]);

    const res = await del(gone.job, admin);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      job_id: gone.job, deleted: { alert_actions: 1, alerts: 1, assessments: 1, signal_lanes: 1 }, file: 'deleted'
    });
    expect(remaining(gone)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(remaining(kept)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(count('signal_lane_videos', 'job_id', kept.job)).toBe(1);

    const signal = await request(app).get('/api/signals/khairatabad').set('Authorization', `Bearer ${admin}`);
    expect(signal.status).toBe(200);
    expect(signal.body.lanes.North.video).toBeNull();
    expect((await del(gone.job, admin)).status).toBe(404);
  });

  test('without a login → 401, as an operator → 403, and nothing is deleted', async () => {
    const ids = makeJob();
    expect((await del(ids.job)).status).toBe(401);
    expect((await del(ids.job, operator)).status).toBe(403);
    expect(remaining(ids)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  test.each(['queued', 'running'])('a %s job → 409 and nothing is deleted', async (status) => {
    const ids = makeJob({ status });
    expect((await del(ids.job, admin)).status).toBe(409);
    expect(count('analysis_jobs', 'id', ids.job)).toBe(1);
    expect(fs.existsSync(ids.file)).toBe(true);
    analysisRepository.markFailed(ids.job, 'Test cleanup.', NOW);
  });

  test('a file outside the upload folder is never touched; a path from before a folder move finds the current file', async () => {
    const outside = path.join(path.dirname(path.resolve(uploadDir)), `outside-${process.pid}.mp4`);
    fs.writeFileSync(outside, 'keep me');
    const ids = makeJob({ storagePath: () => outside });
    const res = await del(ids.job, admin);
    expect(res.body.file).toBe('absent');
    expect(fs.existsSync(outside)).toBe(true);
    fs.unlinkSync(outside);

    const moved = makeJob({ storagePath: (name) => `C:\\old\\project\\uploads\\${name}` });
    expect((await del(moved.job, admin)).body.file).toBe('deleted');
    expect(fs.existsSync(moved.file)).toBe(false);
  });

  test('a video shared with another job is kept', async () => {
    const ids = makeJob();
    getDb().prepare(`INSERT INTO analysis_jobs (id, video_id, status, created_at, error_summary)
      VALUES (?, ?, 'failed', ?, 'Test failure.')`).run(crypto.randomUUID(), ids.video, NOW);
    expect((await del(ids.job, admin)).body.file).toBe('kept');
    expect(fs.existsSync(ids.file)).toBe(true);
    expect(count('video_assets', 'id', ids.video)).toBe(1);
  });

  test('the real database is unchanged', () => {
    expect(snapshotRepoDb()).toEqual(repoDbBefore);
  });
});
