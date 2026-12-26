// backend/__tests__/dataIsolation.test.js
// Proves that the test run writes runtime data only under the per-file temp directory (T1.1).

const fs = require('fs');
const os = require('os');
const path = require('path');
const paths = require('../config/paths');
const userStore = require('../utils/userStore');

const BACKEND_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(BACKEND_DIR, '..');
const PROTECTED_DIRS = [path.join(BACKEND_DIR, 'data'), path.join(REPO_ROOT, 'ai-service')];

/** True when child is strictly inside parent (path-segment aware, not a string prefix). */
function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel);
}

function expectInTempNotProtected(p) {
  expect(isInside(p, os.tmpdir())).toBe(true);
  for (const dir of PROTECTED_DIRS) {
    expect(isInside(p, dir)).toBe(false);
  }
}

describe('Test data isolation (T1.1)', () => {
  const tempDataDir = paths.resolveDataDir();

  test('DATA_DIR and DETECTION_OUTPUT_PATH resolve inside the OS temp directory', () => {
    expect(process.env.DATA_DIR).toBe(tempDataDir);
    expectInTempNotProtected(paths.DATA_DIR);
    expectInTempNotProtected(paths.DETECTION_OUTPUT_PATH);
    expect(paths.DETECTION_OUTPUT_PATH).toBe(path.resolve(process.env.DETECTION_OUTPUT_PATH));
    expect(fs.existsSync(tempDataDir)).toBe(true);
  });

  test('the user store keeps its file path inside the temp directory', () => {
    expect(userStore.filePath).toBe(path.join(tempDataDir, 'users.json'));
    expectInTempNotProtected(userStore.filePath);
  });

  test('creating a user writes users.json inside the temp directory', () => {
    const email = 'isolation-check@example.test';
    userStore.createUser({ email, password: 'Isolation@123', name: 'Isolation Check' });

    expect(fs.existsSync(path.join(tempDataDir, 'users.json'))).toBe(true);
    expect(fs.readFileSync(userStore.filePath, 'utf8')).toContain(email);
  });

  describe('paths.js resolution', () => {
    const ORIGINAL = {
      DATA_DIR: process.env.DATA_DIR,
      DETECTION_OUTPUT_PATH: process.env.DETECTION_OUTPUT_PATH
    };

    afterEach(() => {
      for (const key of Object.keys(ORIGINAL)) {
        if (ORIGINAL[key] === undefined) delete process.env[key];
        else process.env[key] = ORIGINAL[key];
      }
    });

    test('absolute values are used as-is', () => {
      const absData = path.join(os.tmpdir(), 'roadsense-abs-data');
      const absDetection = path.join(os.tmpdir(), 'roadsense-abs', 'detection_output.json');
      process.env.DATA_DIR = absData;
      process.env.DETECTION_OUTPUT_PATH = absDetection;

      expect(paths.resolveDataDir()).toBe(path.resolve(absData));
      expect(paths.resolveDetectionOutputPath()).toBe(path.resolve(absDetection));
    });

    test('relative values resolve from the backend/ directory', () => {
      process.env.DATA_DIR = 'custom/store';
      process.env.DETECTION_OUTPUT_PATH = '../ai-service/detection_output.json';

      expect(paths.resolveDataDir()).toBe(path.join(BACKEND_DIR, 'custom', 'store'));
      expect(paths.resolveDetectionOutputPath()).toBe(
        path.join(REPO_ROOT, 'ai-service', 'detection_output.json')
      );
    });

    test('unset or blank values fall back to the repository defaults', () => {
      delete process.env.DATA_DIR;
      delete process.env.DETECTION_OUTPUT_PATH;
      expect(paths.resolveDataDir()).toBe(path.join(BACKEND_DIR, 'data'));
      expect(paths.resolveDetectionOutputPath()).toBe(
        path.join(REPO_ROOT, 'ai-service', 'detection_output.json')
      );

      process.env.DATA_DIR = '   ';
      process.env.DETECTION_OUTPUT_PATH = '';
      expect(paths.resolveDataDir()).toBe(path.join(BACKEND_DIR, 'data'));
      expect(paths.resolveDetectionOutputPath()).toBe(
        path.join(REPO_ROOT, 'ai-service', 'detection_output.json')
      );
    });
  });
});
