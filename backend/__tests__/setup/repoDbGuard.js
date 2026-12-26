// backend/__tests__/setup/repoDbGuard.js
//
// Test-only helper: proves a test file neither creates nor changes the real runtime
// database (backend/data/roadsense.db).
//
// The earlier guards asserted that the file does not exist at all. That made the suite
// fail whenever the owner's running server had created its own database, although no
// test had touched it. The intent of those guards is "tests never create or modify the
// repository database", so the check now compares the file's state before and after:
//   - absent before  → must still be absent (a test must not create it);
//   - present before → same size and same SHA-256 (a test must not write to it).
// It only reads the file; it never opens it as a database.
//
// Note: a server writing to that same file while the tests run would also change it
// and make this guard fail. That is reported, not hidden.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REPO_DB_FILE = path.resolve(__dirname, '..', '..', 'data', 'roadsense.db');

function snapshotRepoDb(file = REPO_DB_FILE) {
  if (!fs.existsSync(file)) return { file, exists: false };
  const bytes = fs.readFileSync(file);
  return {
    file,
    exists: true,
    size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex')
  };
}

// Returns the current state in the same shape, for expect(...).toEqual(before).
function currentRepoDbState(before) {
  return snapshotRepoDb(before.file);
}

module.exports = { REPO_DB_FILE, snapshotRepoDb, currentRepoDbState };
