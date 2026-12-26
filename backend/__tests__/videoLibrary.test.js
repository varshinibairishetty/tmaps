// backend/__tests__/videoLibrary.test.js
//
// D107: the project's video folder offered on the Signals page. Uses temp folders only; the real videos/
// folder and backend/data/roadsense.db are never touched. createAnalysis is stubbed, so no job is created.

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

const { app } = require('../server');
const analysisJobService = require('../services/analysisJobService');
const { listLibraryVideos, analyseForLane } = require('../services/videoLibraryService');

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(32)]);

let libDir;
let uploadDir;

beforeEach(() => {
  libDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-lib-'));
  uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-up-'));
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(libDir, { recursive: true, force: true });
  fs.rmSync(uploadDir, { recursive: true, force: true });
});

describe('listLibraryVideos', () => {
  it('lists only .mp4/.avi/.mov files, in number order (Video 2 before Video 10)', () => {
    for (const n of ['Video 10.mp4', 'Video 2.mp4', 'Video 1.mov', 'notes.txt']) fs.writeFileSync(path.join(libDir, n), MP4);
    fs.mkdirSync(path.join(libDir, 'sub.mp4'));
    expect(listLibraryVideos(libDir).map((v) => v.name)).toEqual(['Video 1.mov', 'Video 2.mp4', 'Video 10.mp4']);
    expect(listLibraryVideos(libDir)[0].size_bytes).toBe(MP4.length);
  });

  it('returns an empty list when the folder does not exist', () => {
    expect(listLibraryVideos(path.join(libDir, 'missing'))).toEqual([]);
  });
});

describe('analyseForLane', () => {
  it('copies the folder video under a server-generated name, keeps the original, and starts a lane analysis', () => {
    fs.writeFileSync(path.join(libDir, 'Video 3.mp4'), MP4);
    const spy = jest.spyOn(analysisJobService, 'createAnalysis').mockReturnValue({ id: 'job-1' });

    const out = analyseForLane({ name: 'Video 3.mp4', locationId: 'hitec-city', lane: 'North', userId: 'u1', dir: libDir, uploadDir });

    expect(out).toEqual({ status: 'queued', job_id: 'job-1' });
    expect(fs.readFileSync(path.join(libDir, 'Video 3.mp4'))).toEqual(MP4); // original unchanged
    const copies = fs.readdirSync(uploadDir);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatch(/^[0-9a-f-]{36}\.mp4$/);
    const args = spy.mock.calls[0][0];
    expect(args).toMatchObject({ locationId: 'hitec-city', approach: 'North', recordedAt: null, userId: 'u1' });
    expect(args.fileInfo).toMatchObject({ filename: 'Video 3.mp4', savedAs: copies[0], size: MP4.length });
  });

  it('refuses names that are not in the folder, including paths, without copying anything', () => {
    fs.writeFileSync(path.join(libDir, 'Video 1.mp4'), MP4);
    const spy = jest.spyOn(analysisJobService, 'createAnalysis');
    for (const name of ['Video 9.mp4', '../Video 1.mp4', '..\\secret.mp4', '', undefined]) {
      const out = analyseForLane({ name, locationId: 'x', lane: 'North', userId: 'u1', dir: libDir, uploadDir });
      expect(['not_found', 'invalid']).toContain(out.status);
    }
    expect(spy).not.toHaveBeenCalled();
    expect(fs.readdirSync(uploadDir)).toHaveLength(0);
  });

  it('refuses a file whose bytes are not a real video', () => {
    fs.writeFileSync(path.join(libDir, 'fake.mp4'), Buffer.from('not a video at all, just text'));
    const spy = jest.spyOn(analysisJobService, 'createAnalysis');
    const out = analyseForLane({ name: 'fake.mp4', locationId: 'x', lane: 'North', userId: 'u1', dir: libDir, uploadDir });
    expect(out.status).toBe('invalid');
    expect(spy).not.toHaveBeenCalled();
    expect(fs.readdirSync(uploadDir)).toHaveLength(0);
  });

  it('removes the copy when the job cannot be created', () => {
    fs.writeFileSync(path.join(libDir, 'Video 1.mp4'), MP4);
    jest.spyOn(analysisJobService, 'createAnalysis').mockImplementation(() => { throw new Error('db down'); });
    expect(() => analyseForLane({ name: 'Video 1.mp4', locationId: 'x', lane: 'North', userId: 'u1', dir: libDir, uploadDir })).toThrow('db down');
    expect(fs.readdirSync(uploadDir)).toHaveLength(0);
  });
});

describe('routes need a login', () => {
  it('GET /api/video-library without a token is 401', async () => {
    const res = await request(app).get('/api/video-library');
    expect(res.status).toBe(401);
  });

  it('POST /api/signals/:locationId/lanes/:lane/library-video without a token is 401', async () => {
    const res = await request(app).post('/api/signals/hitec-city/lanes/North/library-video').send({ name: 'Video 1.mp4' });
    expect(res.status).toBe(401);
  });
});
