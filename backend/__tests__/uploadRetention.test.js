// backend/__tests__/uploadRetention.test.js
//
// T7.3: upload retention. The admin DELETE /api/analyses/:id/video route and the startup cleanup.
// Files live in the test UPLOAD_DIR (a temp folder from __tests__/setup/testEnv.js); rows go to the
// isolated test DB. Never touches ai-service/uploads or backend/data.

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { app, server } = require('../server');
const analysisRepository = require('../repositories/analysisRepository');
const retention = require('../services/uploadRetentionService');
const { getDb } = require('../db');
const { resolveUploadDir } = require('../config/paths');

const DAY_MS = 24 * 60 * 60 * 1000;
let uploadDir;
let adminToken;
let operatorToken;
let seq = 0;

async function login(email, password) {
  const res = await request(app).post('/api/auth/login').send({ email, password });
  return res.body.token;
}

/** Creates a stored file plus video and job rows. status: queued|running|succeeded|failed. */
function makeJob({ status = 'succeeded', ageDays = 0, storagePath } = {}) {
  seq += 1;
  const file = storagePath || path.join(uploadDir, `retention-${process.pid}-${seq}.mp4`);
  if (!storagePath) fs.writeFileSync(file, Buffer.from('test video bytes'));
  const { job, video } = analysisRepository.createVideoAndJob({
    video: {
      original_filename: `clip-${seq}.mp4`,
      stored_filename: path.basename(file) + (storagePath ? `-${seq}` : ''),
      storage_path: file,
      container_ext: '.mp4',
      size_bytes: 16,
      uploaded_by: 'USR-TEST'
    },
    job: { config_json: {}, created_by: 'USR-TEST' }
  });
  const now = new Date().toISOString();
  if (status !== 'queued') analysisRepository.markRunning(job.id, now);
  if (status === 'succeeded') analysisRepository.markSucceeded(job.id, { frames: [] }, now);
  if (status === 'failed') analysisRepository.markFailed(job.id, 'Test failure.', now);
  if (ageDays > 0) {
    const uploadedAt = new Date(Date.now() - ageDays * DAY_MS).toISOString();
    getDb().prepare('UPDATE video_assets SET uploaded_at = ? WHERE id = ?').run(uploadedAt, video.id);
  }
  return { jobId: job.id, videoId: video.id, file };
}

function rowCounts(jobId, videoId) {
  const db = getDb();
  return {
    job: db.prepare('SELECT COUNT(*) AS n FROM analysis_jobs WHERE id = ?').get(jobId).n,
    video: db.prepare('SELECT COUNT(*) AS n FROM video_assets WHERE id = ?').get(videoId).n
  };
}

beforeAll(async () => {
  uploadDir = resolveUploadDir();
  expect(path.resolve(uploadDir)).not.toBe(path.resolve(__dirname, '../../ai-service/uploads'));
  fs.mkdirSync(uploadDir, { recursive: true });
  adminToken = await login(process.env.SEED_ADMIN_EMAIL, process.env.SEED_ADMIN_PASSWORD);
  operatorToken = await login(process.env.SEED_OPERATOR_EMAIL, process.env.SEED_OPERATOR_PASSWORD);
  expect(adminToken).toBeTruthy();
  expect(operatorToken).toBeTruthy();
});

afterEach(() => {
  delete process.env.UPLOAD_RETENTION_DAYS;
});

afterAll((done) => {
  if (server && server.listening) server.close(done);
  else done();
});

describe('resolveRetentionDays (T7.3)', () => {
  test.each([
    [undefined, null], ['', null], ['  ', null], ['0', null], ['-5', null], ['7.5', null],
    ['abc', null], ['30', 30], [' 14 ', 14]
  ])('UPLOAD_RETENTION_DAYS=%p → %p', (value, expected) => {
    if (value === undefined) delete process.env.UPLOAD_RETENTION_DAYS;
    else process.env.UPLOAD_RETENTION_DAYS = value;
    expect(retention.resolveRetentionDays()).toBe(expected);
  });
});

describe('DELETE /api/analyses/:id/video (T7.3)', () => {
  test('admin deletes the file of a finished job; job and video rows are kept', async () => {
    const { jobId, videoId, file } = makeJob({ status: 'succeeded' });
    const res = await request(app).delete(`/api/analyses/${jobId}/video`).set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ job_id: jobId, video_id: videoId, deleted: true, already_absent: false });
    expect(fs.existsSync(file)).toBe(false);
    expect(rowCounts(jobId, videoId)).toEqual({ job: 1, video: 1 });
    const job = await request(app).get(`/api/analyses/${jobId}`).set('Authorization', `Bearer ${adminToken}`);
    expect(job.status).toBe(200);
    expect(job.body.status).toBe('succeeded');
    expect(res.text).not.toContain(uploadDir);
  });

  test('deleting again reports already_absent', async () => {
    const { jobId } = makeJob({ status: 'failed' });
    await request(app).delete(`/api/analyses/${jobId}/video`).set('Authorization', `Bearer ${adminToken}`);
    const again = await request(app).delete(`/api/analyses/${jobId}/video`).set('Authorization', `Bearer ${adminToken}`);
    expect(again.status).toBe(200);
    expect(again.body.deleted).toBe(false);
    expect(again.body.already_absent).toBe(true);
  });

  test.each(['queued', 'running'])('a %s job → 409 and the file stays', async (status) => {
    const { jobId, file } = makeJob({ status });
    const res = await request(app).delete(`/api/analyses/${jobId}/video`).set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(409);
    expect(fs.existsSync(file)).toBe(true);
    analysisRepository.markFailed(jobId, 'Test cleanup.', new Date().toISOString());
  });

  test('a stored path outside the upload directory is never deleted (409)', async () => {
    const outside = path.join(os.tmpdir(), `roadsense-outside-${process.pid}-${Date.now()}.mp4`);
    fs.writeFileSync(outside, 'keep me');
    try {
      const { jobId } = makeJob({ status: 'succeeded', storagePath: outside });
      const res = await request(app).delete(`/api/analyses/${jobId}/video`).set('Authorization', `Bearer ${adminToken}`);
      expect(res.status).toBe(409);
      expect(fs.existsSync(outside)).toBe(true);
      expect(res.text).not.toContain(outside);
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });

  test.each([
    ['a ".." path that escapes the upload directory', () => path.join(resolveUploadDir(), '..', `escape-${process.pid}-${Date.now()}.mp4`)],
    ['the upload directory itself', () => resolveUploadDir()],
    ['a sub-folder inside the upload directory', () => {
      const dir = path.join(resolveUploadDir(), `subdir-${process.pid}-${Date.now()}`);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    }]
  ])('%s is never deleted (409) (T7.3 review)', async (_label, makePath) => {
    const target = makePath();
    const isDir = fs.existsSync(target) && fs.statSync(target).isDirectory();
    if (!fs.existsSync(target)) fs.writeFileSync(target, 'keep me');
    try {
      const { jobId } = makeJob({ status: 'succeeded', storagePath: target });
      const res = await request(app).delete(`/api/analyses/${jobId}/video`).set('Authorization', `Bearer ${adminToken}`);
      expect(res.status).toBe(409);
      expect(fs.existsSync(target)).toBe(true);
      expect(res.text).not.toContain(target);
    } finally {
      if (!isDir && target !== resolveUploadDir()) fs.rmSync(target, { force: true });
      if (isDir && target !== resolveUploadDir()) fs.rmSync(target, { recursive: true, force: true });
    }
  });

  test('unknown job → 404; operator → 403; no token → 401', async () => {
    const { jobId, file } = makeJob({ status: 'succeeded' });
    expect((await request(app).delete('/api/analyses/does-not-exist/video').set('Authorization', `Bearer ${adminToken}`)).status).toBe(404);
    expect((await request(app).delete(`/api/analyses/${jobId}/video`).set('Authorization', `Bearer ${operatorToken}`)).status).toBe(403);
    expect((await request(app).delete(`/api/analyses/${jobId}/video`)).status).toBe(401);
    expect(fs.existsSync(file)).toBe(true);
  });
});

describe('cleanupExpiredUploads (T7.3 startup cleanup)', () => {
  test('retention off (unset, 0 or invalid) deletes nothing, even very old files', () => {
    const { file } = makeJob({ status: 'succeeded', ageDays: 400 });
    for (const value of [undefined, '0', 'abc']) {
      if (value === undefined) delete process.env.UPLOAD_RETENTION_DAYS;
      else process.env.UPLOAD_RETENTION_DAYS = value;
      const summary = retention.cleanupExpiredUploads();
      expect(summary.enabled).toBe(false);
      expect(summary.deleted).toBe(0);
    }
    expect(fs.existsSync(file)).toBe(true);
  });

  test('deletes only expired, finished uploads; keeps recent, active and unreferenced files; rows stay', () => {
    const expired = makeJob({ status: 'succeeded', ageDays: 40 });
    const expiredFailed = makeJob({ status: 'failed', ageDays: 31 });
    const recent = makeJob({ status: 'succeeded', ageDays: 5 });
    const activeOld = makeJob({ status: 'running', ageDays: 90 });
    const stray = path.join(uploadDir, `not-in-db-${process.pid}.mp4`);
    fs.writeFileSync(stray, 'unreferenced');
    const oldTime = new Date(Date.now() - 365 * DAY_MS);
    fs.utimesSync(stray, oldTime, oldTime);

    process.env.UPLOAD_RETENTION_DAYS = '30';
    const summary = retention.cleanupExpiredUploads();
    expect(summary.enabled).toBe(true);
    expect(summary.retention_days).toBe(30);
    expect(summary.deleted).toBeGreaterThanOrEqual(2);
    expect(summary.skipped_active).toBeGreaterThanOrEqual(1);

    expect(fs.existsSync(expired.file)).toBe(false);
    expect(fs.existsSync(expiredFailed.file)).toBe(false);
    expect(fs.existsSync(recent.file)).toBe(true);
    expect(fs.existsSync(activeOld.file)).toBe(true);
    expect(fs.existsSync(stray)).toBe(true);
    for (const j of [expired, expiredFailed, recent, activeOld]) {
      expect(rowCounts(j.jobId, j.videoId)).toEqual({ job: 1, video: 1 });
    }

    fs.rmSync(stray, { force: true });
    analysisRepository.markFailed(activeOld.jobId, 'Test cleanup.', new Date().toISOString());
  });

  test('the cutoff is exact: one second inside the period is kept', () => {
    const justInside = makeJob({ status: 'succeeded' });
    const uploadedAt = new Date(Date.now() - 10 * DAY_MS + 1000).toISOString();
    getDb().prepare('UPDATE video_assets SET uploaded_at = ? WHERE id = ?').run(uploadedAt, justInside.videoId);
    const summary = retention.cleanupExpiredUploads({ days: 10 });
    expect(summary.enabled).toBe(true);
    expect(fs.existsSync(justInside.file)).toBe(true);
  });

  test('an expired row whose file is already gone counts as already_absent, not an error', () => {
    const gone = makeJob({ status: 'succeeded', ageDays: 50 });
    fs.rmSync(gone.file);
    const summary = retention.cleanupExpiredUploads({ days: 30 });
    expect(summary.errors).toBe(0);
    expect(summary.already_absent).toBeGreaterThanOrEqual(1);
  });
});
