// backend/config/paths.js
//
// Single place that resolves runtime-data locations (T1.1).
//
//   DATA_DIR              Writable JSON stores (users, incidents, notifications).
//                         Default: <repo>/backend/data
//   DETECTION_OUTPUT_PATH Detection feed written by the video processors and read by server.js.
//                         Default: <repo>/ai-service/detection_output.json
//   UPLOAD_DIR            Folder where uploaded videos are saved (T1.3). Read at upload time.
//                         Default: <repo>/ai-service/uploads (the folder the AI service reads)
//                         Must be inside the repository root (under NODE_ENV=test, also inside os.tmpdir()).
//
// Resolution rules (identical for all settings):
//   • Unset or blank  -> default above.
//   • Absolute path  -> used as-is.
//   • Relative path  -> resolved from the backend/ directory (matches backend/.env.example).
//
// The environment is read on every access, so tests can set it before a module is required.
// Stores that are singletons still resolve their file path once, at require time.

const os = require('os');
const path = require('path');

const BACKEND_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(BACKEND_DIR, '..');

const DEFAULT_DATA_DIR = path.resolve(BACKEND_DIR, 'data');
const DEFAULT_DETECTION_OUTPUT_PATH = path.resolve(REPO_ROOT, 'ai-service', 'detection_output.json');
const DEFAULT_UPLOAD_DIR = path.resolve(REPO_ROOT, 'ai-service', 'uploads');

/**
 * Resolves a configured value: absolute as-is, relative from backend/.
 * @param {string} value
 * @returns {string}
 */
function resolveFromBackend(value) {
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(BACKEND_DIR, value);
}

function readEnv(name) {
  const raw = process.env[name];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

/** @returns {string} Absolute directory for JSON stores. */
function resolveDataDir() {
  const configured = readEnv('DATA_DIR');
  return configured ? resolveFromBackend(configured) : DEFAULT_DATA_DIR;
}

/** @returns {string} Absolute path of the detection output file. */
function resolveDetectionOutputPath() {
  const configured = readEnv('DETECTION_OUTPUT_PATH');
  return configured ? resolveFromBackend(configured) : DEFAULT_DETECTION_OUTPUT_PATH;
}

/**
 * True when `child` is `parent` or located inside it. Case-insensitive on win32.
 * @param {string} child
 * @param {string} parent
 * @returns {boolean}
 */
function isInsideDir(child, parent) {
  const norm = (p) => {
    const abs = path.resolve(p);
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  };
  const rel = path.relative(norm(parent), norm(child));
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  if (rel === '..' || rel.startsWith('..' + path.sep)) return false;
  return true;
}

/**
 * Resolves the upload directory at call time and validates it.
 * Must be inside the repository root. Under NODE_ENV=test, a directory inside os.tmpdir() is also allowed.
 * Does not create the directory.
 * @returns {string} Absolute directory for uploaded videos.
 * @throws {Error} with code 'UPLOAD_DIR_OUTSIDE_REPO' when the resolved path is not allowed.
 */
function resolveUploadDir() {
  const configured = readEnv('UPLOAD_DIR');
  const resolved = configured ? resolveFromBackend(configured) : DEFAULT_UPLOAD_DIR;

  if (isInsideDir(resolved, REPO_ROOT)) return resolved;
  if (process.env.NODE_ENV === 'test' && isInsideDir(resolved, os.tmpdir())) return resolved;

  const err = new Error(
    `Upload directory resolves to ${resolved}, which is outside the repository. UPLOAD_DIR must be inside the repository (${REPO_ROOT}).`
  );
  err.code = 'UPLOAD_DIR_OUTSIDE_REPO';
  throw err;
}

module.exports = {
  BACKEND_DIR,
  REPO_ROOT,
  DEFAULT_DATA_DIR,
  DEFAULT_DETECTION_OUTPUT_PATH,
  DEFAULT_UPLOAD_DIR,
  resolveFromBackend,
  resolveDataDir,
  resolveDetectionOutputPath,
  resolveUploadDir,
  isInsideDir,
  // Live views: evaluated on each access.
  get DATA_DIR() {
    return resolveDataDir();
  },
  get DETECTION_OUTPUT_PATH() {
    return resolveDetectionOutputPath();
  }
};
