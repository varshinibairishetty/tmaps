// backend/__tests__/setup/testEnv.js
//
// Jest setup for every backend test file. It does two things:
//
// 1. Isolation (T1.1, T1.3): points every runtime-data location at a fresh temp
//    directory for each test file (DATA_DIR, DETECTION_OUTPUT_PATH, UPLOAD_DIR), so
//    the suite never writes under backend/data/, ai-service/ or ai-service/uploads/.
//
// 2. Network guard (T1.2): wraps global.fetch. A request whose host is not localhost,
//    127.0.0.1 or [::1] (any port) rejects with an error, so no unit test can reach
//    Open-Meteo, TomTom or any other external provider by accident. Local hosts pass
//    through to the real fetch (AI service on :8000, mock webhook on :5000). A test
//    that stubs fetch with jest.spyOn replaces this guard for its own scope.
//    Query strings are never printed, because they may contain API keys.
//
// 3. Dev-seed accounts (T1.5): deterministic, obviously-dummy SEED_* values. The
//    UserStore singleton seeds them into this file's temp users.json (never into
//    backend/data). They are throwaway test values, not credentials. Tests read them
//    from process.env instead of hard-coding any account.
//
// Wired as `setupFilesAfterEnv` in backend/package.json. That phase runs before each
// test file's own module requires, so the store singletons (which resolve DATA_DIR at
// require time) pick up the temp paths. Jest gives each test file its own copy of
// process.env, so values set here do not leak between files.

const fs = require('fs');
const os = require('os');
const path = require('path');

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roadsense-test-'));
const dataDir = path.join(testRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });

process.env.DATA_DIR = dataDir;
process.env.DETECTION_OUTPUT_PATH = path.join(testRoot, 'detection_output.json');
// T1.3: uploads go to the temp root too (never to <repo>/ai-service/uploads).
process.env.UPLOAD_DIR = path.join(testRoot, 'uploads');

// T1.5: dummy dev-seed accounts. Assigned (not defaulted) so the values are deterministic.
process.env.SEED_ADMIN_EMAIL = 'test-admin@roadsense.test';
process.env.SEED_ADMIN_PASSWORD = 'dummy-admin-password-for-tests';
process.env.SEED_OPERATOR_EMAIL = 'test-operator@roadsense.test';
process.env.SEED_OPERATOR_PASSWORD = 'dummy-operator-password-for-tests';

// ---- Network guard (T1.2) ----------------------------------------------------
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const realFetch = global.fetch;

function urlOf(input) {
  if (typeof input === 'string') return input;
  if (input && typeof input.url === 'string') return input.url;
  return String(input);
}

// Returns the URL host (lower-case, IPv6 in brackets) or null if the URL cannot be parsed.
function hostOf(input) {
  try {
    return new URL(urlOf(input)).hostname;
  } catch {
    return null;
  }
}

global.fetch = async function guardedFetch(input, init) {
  const host = hostOf(input);
  if (host === null || !LOCAL_HOSTS.has(host)) {
    // Only the host is reported. The query string is never printed (may contain keys).
    throw new Error(
      `Network access blocked in tests: ${host === null ? '(unparseable URL)' : host}. Stub fetch in the test.`
    );
  }
  return realFetch(input, init);
};

// Remove the whole per-file temp root after this file's tests finish, and put the
// real fetch back so nothing outside this test file is affected.
// L1: close any SQLite handle this file opened (location routes open <DATA_DIR>/roadsense.db);
// Windows cannot delete an open database file (EBUSY).
afterAll(() => {
  global.fetch = realFetch;
  require('../../db').closeDb();
  fs.rmSync(testRoot, { recursive: true, force: true });
});
