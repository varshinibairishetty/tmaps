// backend/__tests__/multipartParser.test.js
// Unit tests for zero-dependency multipart video parser (T3.4: magic-byte check, .mkv dropped, UUID names)

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { parseVideoUpload, ALLOWED_EXTS } = require('../utils/multipartParser');
const { resolveDataDir } = require('../config/paths');

const BOUNDARY = '----WebKitFormBoundaryX9aZ8';
const SAVED_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(mp4|avi|mov)$/;

// Valid container bytes: MP4/MOV have 'ftyp' at offset 4; AVI has RIFF....AVI.
const VALID_MP4 = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(32, 0x01)]);
const VALID_MOV = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x14]), Buffer.from('ftypqt  '), Buffer.alloc(32, 0x02)]);
const VALID_AVI = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x20, 0x00, 0x00, 0x00]), Buffer.from('AVI '), Buffer.alloc(32, 0x03)]);

function buildBody(filename, content) {
  return Buffer.concat([
    Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="video"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    content,
    Buffer.from(`\r\n--${BOUNDARY}--\r\n`)
  ]);
}

// Drives parseVideoUpload with a fake request: emits data and end synchronously after the call.
function parseWith(bodyBuffer, dir, maxBytes) {
  const req = new EventEmitter();
  req.destroy = jest.fn();
  req.headers = { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` };
  const promise = maxBytes === undefined ? parseVideoUpload(req, dir) : parseVideoUpload(req, dir, maxBytes);
  req.emit('data', bodyBuffer);
  req.emit('end');
  return promise;
}

describe('Zero-Dependency Multipart Video Parser', () => {
  // Per-test-file temp DATA_DIR (set by __tests__/setup/testEnv.js), never backend/data.
  const tmpDir = path.join(resolveDataDir(), 'test_uploads');

  afterAll(() => {
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('allowed extensions are exactly .mp4, .avi and .mov (.mkv dropped)', () => {
    expect(ALLOWED_EXTS).toEqual(['.mp4', '.avi', '.mov']);
  });

  test('parses a valid mp4 payload, keeps the sanitised original name for display and saves under a UUID name', async () => {
    const result = await parseWith(buildBody('test_feed.mp4', VALID_MP4), tmpDir);

    expect(result.filename).toBe('test_feed.mp4');
    expect(result.size).toBe(VALID_MP4.length);
    expect(result.savedAs).toMatch(SAVED_NAME_RE);
    expect(path.basename(result.filepath)).toBe(result.savedAs);
    expect(fs.existsSync(result.filepath)).toBe(true);
    expect(fs.readFileSync(result.filepath).equals(VALID_MP4)).toBe(true);
  });

  test('accepts a valid avi payload (RIFF ... AVI  signature)', async () => {
    const result = await parseWith(buildBody('clip.avi', VALID_AVI), tmpDir);
    expect(result.savedAs).toMatch(SAVED_NAME_RE);
    expect(result.savedAs.endsWith('.avi')).toBe(true);
    expect(fs.readFileSync(result.filepath).equals(VALID_AVI)).toBe(true);
  });

  test('accepts a valid mov payload (ftyp at offset 4)', async () => {
    const result = await parseWith(buildBody('clip.mov', VALID_MOV), tmpDir);
    expect(result.savedAs.endsWith('.mov')).toBe(true);
  });

  test('rejects unsupported file formats with 415', async () => {
    const parsePromise = parseWith(buildBody('script.exe', Buffer.from('EXEC')), tmpDir);
    await expect(parsePromise).rejects.toMatchObject({ statusCode: 415 });
    await expect(parseWith(buildBody('script.exe', Buffer.from('EXEC')), tmpDir))
      .rejects.toThrow(/Unsupported video format '\.exe'\. Allowed: \.mp4, \.avi, \.mov/);
  });

  test('.mkv is rejected with 415 even when the bytes are a valid container', async () => {
    const mkvBytes = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(40, 0x04)]);
    await expect(parseWith(buildBody('clip.mkv', mkvBytes), tmpDir))
      .rejects.toMatchObject({ statusCode: 415, message: expect.stringContaining("Unsupported video format '.mkv'") });
  });

  test('an mp4 name without ftyp at offset 4 is rejected with 415', async () => {
    const badBytes = Buffer.from('FAKE_MP4_HEADER_BINARY_DATA_TEST_12345');
    await expect(parseWith(buildBody('fake.mp4', badBytes), tmpDir))
      .rejects.toMatchObject({ statusCode: 415, message: expect.stringContaining('bad file signature') });
  });

  test('an avi name without RIFF/AVI signature is rejected with 415', async () => {
    const badBytes = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WAVE'), Buffer.alloc(32)]);
    await expect(parseWith(buildBody('fake.avi', badBytes), tmpDir))
      .rejects.toMatchObject({ statusCode: 415 });
  });

  test('an empty file is rejected with 400', async () => {
    await expect(parseWith(buildBody('empty.mp4', Buffer.alloc(0)), tmpDir))
      .rejects.toMatchObject({ statusCode: 400, message: 'Uploaded video file is empty.' });
  });

  test('nothing is written on rejection (bad extension, bad signature, empty file)', async () => {
    const dir = path.join(tmpDir, 'no-write-check');
    const existed = fs.existsSync(dir);

    await expect(parseWith(buildBody('clip.mkv', VALID_MP4), dir)).rejects.toMatchObject({ statusCode: 415 });
    await expect(parseWith(buildBody('bad.mp4', Buffer.from('NOPE_NOPE_NOPE')), dir)).rejects.toMatchObject({ statusCode: 415 });
    await expect(parseWith(buildBody('empty.mp4', Buffer.alloc(0)), dir)).rejects.toMatchObject({ statusCode: 400 });

    // Neither the directory nor any file was created by the rejected requests.
    expect(fs.existsSync(dir)).toBe(existed);

    // An existing directory keeps the same number of entries after a rejection.
    const before = fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir).length : 0;
    await expect(parseWith(buildBody('bad.mp4', Buffer.from('NOPE_NOPE_NOPE')), tmpDir)).rejects.toMatchObject({ statusCode: 415 });
    expect(fs.readdirSync(tmpDir).length).toBe(before);
  });

  test('two uploads with the same original name are saved as two distinct files', async () => {
    const a = await parseWith(buildBody('same.mp4', VALID_MP4), tmpDir);
    const b = await parseWith(buildBody('same.mp4', VALID_MP4), tmpDir);
    expect(a.savedAs).not.toBe(b.savedAs);
    expect(a.filename).toBe('same.mp4');
    expect(b.filename).toBe('same.mp4');
  });

  test('enforces maximum upload size limit with 413 statusCode', async () => {
    const oversizedChunk = Buffer.alloc(2048, 'A');
    const req = new EventEmitter();
    req.destroy = jest.fn();
    req.headers = {
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`
    };

    const parsePromise = parseVideoUpload(req, tmpDir, 1024);
    req.emit('data', oversizedChunk);
    // The rest of the body keeps arriving and is discarded; 'end' after the rejection must not write anything.
    req.emit('data', Buffer.alloc(2048, 'B'));
    req.emit('end');

    await expect(parsePromise).rejects.toMatchObject({
      statusCode: 413,
      message: expect.stringContaining('maximum allowed size')
    });
    // Strict 413: the request is not destroyed, so the route can still send its response.
    expect(req.destroy).not.toHaveBeenCalled();
  });
});
