// backend/__tests__/uploadPath.test.js
//
// T1.3: upload directory resolution and the upload route checks.
// T3.5b: the old upload routes have been removed (404), so the route checks run on POST /api/analyses (the AI
// service is never reached: fetch is stubbed). They check only where the uploaded file is saved and
// what happens when UPLOAD_DIR is outside the repo. The old processUploadedVideo stub is no longer needed.

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

const { app, server } = require('../server');
const { REPO_ROOT, DEFAULT_UPLOAD_DIR, resolveUploadDir, isInsideDir } = require('../config/paths');

// The folder the bug used to write to (Desktop/ai-service/uploads). Must never be written to by tests.
const OLD_BUG_DIR = path.resolve(REPO_ROOT, '..', 'ai-service', 'uploads');

function countEntries(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir).length : null;
}

const SAVED_ENV = { ...process.env };

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in SAVED_ENV)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(SAVED_ENV)) {
    process.env[key] = value;
  }
}

afterEach(() => {
  restoreEnv();
});

afterAll((done) => {
  if (server && server.listening) {
    server.close(done);
  } else {
    done();
  }
});

describe('resolveUploadDir (T1.3 unit tests)', () => {
  test('(a) unset resolves to <repo>/ai-service/uploads and is inside the repo root', () => {
    delete process.env.UPLOAD_DIR;
    const resolved = resolveUploadDir();
    expect(resolved).toBe(path.resolve(REPO_ROOT, 'ai-service', 'uploads'));
    expect(resolved).toBe(DEFAULT_UPLOAD_DIR);
    expect(isInsideDir(resolved, REPO_ROOT)).toBe(true);
  });

  test('(b) blank or whitespace resolves to the default', () => {
    process.env.UPLOAD_DIR = '';
    expect(resolveUploadDir()).toBe(DEFAULT_UPLOAD_DIR);
    process.env.UPLOAD_DIR = '   ';
    expect(resolveUploadDir()).toBe(DEFAULT_UPLOAD_DIR);
  });

  test('(c) relative value resolves from backend/ to <repo>/ai-service/uploads', () => {
    process.env.UPLOAD_DIR = '../ai-service/uploads';
    expect(resolveUploadDir()).toBe(path.resolve(REPO_ROOT, 'ai-service', 'uploads'));
  });

  test('(d) absolute path inside the repo is used as-is', () => {
    const abs = path.resolve(REPO_ROOT, 'ai-service', 'uploads');
    process.env.UPLOAD_DIR = abs;
    expect(resolveUploadDir()).toBe(abs);
  });

  test('(e) the old bug location (outside the repo) throws UPLOAD_DIR_OUTSIDE_REPO', () => {
    process.env.UPLOAD_DIR = OLD_BUG_DIR;
    let caught;
    try {
      resolveUploadDir();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(caught.code).toBe('UPLOAD_DIR_OUTSIDE_REPO');
    expect(caught.message).toContain(OLD_BUG_DIR);
    expect(caught.message).toContain('UPLOAD_DIR must be inside the repository');
  });

  test('(f) the old bug string "../../ai-service/uploads" throws', () => {
    process.env.UPLOAD_DIR = '../../ai-service/uploads';
    let caught;
    try {
      resolveUploadDir();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(caught.code).toBe('UPLOAD_DIR_OUTSIDE_REPO');
  });

  test('(g) an absolute temp dir is allowed under NODE_ENV=test and rejected under production', () => {
    const tmpTarget = path.join(os.tmpdir(), 'roadsense-uploadpath-check', 'uploads');
    process.env.UPLOAD_DIR = tmpTarget;

    process.env.NODE_ENV = 'test';
    expect(resolveUploadDir()).toBe(path.resolve(tmpTarget));

    process.env.NODE_ENV = 'production';
    let caught;
    try {
      resolveUploadDir();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(caught.code).toBe('UPLOAD_DIR_OUTSIDE_REPO');
  });

  test('(h) the temp dir set by testEnv.js resolves inside os.tmpdir() and not inside the repo', () => {
    expect(process.env.UPLOAD_DIR).toBeTruthy();
    const resolved = resolveUploadDir();
    expect(isInsideDir(resolved, os.tmpdir())).toBe(true);
    expect(isInsideDir(resolved, REPO_ROOT)).toBe(false);
  });
});

// T3.5b: the old upload routes have been removed (404). The T1.3 route checks (server-generated name inside
// UPLOAD_DIR; an outside-repo UPLOAD_DIR is refused and nothing is written) now run on POST /api/analyses.
describe('upload routes (T1.3 checks, moved to POST /api/analyses in T3.5b)', () => {
  const analysisJobService = require('../services/analysisJobService');
  // Minimal MP4-style header followed by filler bytes.
  const fakeMp4 = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftypmp42'),
    Buffer.alloc(64, 0x01)
  ]);

  async function adminToken() {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: process.env.SEED_ADMIN_EMAIL, password: process.env.SEED_ADMIN_PASSWORD });
    return res.body.token;
  }

  test.each(['/api/upload-video', '/api/videos/upload'])('%s has been removed: 404, nothing saved', async (route) => {
    const uploadDir = process.env.UPLOAD_DIR;
    const before = countEntries(uploadDir);
    const res = await request(app).post(route).attach('video', fakeMp4, 'clip.mp4');
    expect(res.status).toBe(404);
    expect(countEntries(uploadDir)).toBe(before);
  });

  test('(i) a small upload is saved under UPLOAD_DIR with a server-generated name', async () => {
    const uploadDir = process.env.UPLOAD_DIR;
    expect(uploadDir).toBeTruthy();
    // The background job must not reach any AI service: fetch is stubbed to fail.
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    const before = new Set(fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir) : []);
    try {
      const res = await request(app)
        .post('/api/analyses')
        .set('Authorization', `Bearer ${await adminToken()}`)
        .field('location_id', 'hitec-city')
        .attach('video', fakeMp4, 'clip.mp4');

      expect(res.status).toBe(202);
      const created = fs.readdirSync(uploadDir).filter((f) => !before.has(f));
      expect(created).toHaveLength(1);
      expect(created[0]).not.toBe('clip.mp4');
      expect(created[0]).toMatch(/^[0-9a-f-]{36}\.mp4$/);
      expect(isInsideDir(path.resolve(uploadDir, created[0]), path.resolve(uploadDir))).toBe(true);
    } finally {
      await analysisJobService.waitForIdle();
      fetchSpy.mockRestore();
    }
  });

  test('(j) with an outside-repo UPLOAD_DIR the route returns 500 and writes nothing', async () => {
    const token = await adminToken();
    const before = countEntries(OLD_BUG_DIR);
    process.env.UPLOAD_DIR = OLD_BUG_DIR;

    const res = await request(app)
      .post('/api/analyses')
      .set('Authorization', `Bearer ${token}`)
      .field('location_id', 'hitec-city')
      .attach('video', fakeMp4, 'clip.mp4');

    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Upload directory misconfigured');
    expect(typeof res.body.message).toBe('string');

    // Nothing was saved and the folder was not created or changed.
    expect(countEntries(OLD_BUG_DIR)).toBe(before);
  });
});
