// backend/__tests__/userSeeding.test.js
//
// T1.5: dev seeding and load-error behaviour of the user store.
//
// Every test builds fresh UserStore instances on its own temp directory (fs.mkdtempSync under
// os.tmpdir()). Nothing here touches backend/data. SEED_* values are set per test and restored
// afterwards. The seed values come from the environment that setup/testEnv.js provides, so no
// credential literal is written in this file.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { UserStore } = require('../utils/userStore');

const ALL_SEED_VARS = [
  'SEED_ADMIN_EMAIL',
  'SEED_ADMIN_PASSWORD',
  'SEED_OPERATOR_EMAIL',
  'SEED_OPERATOR_PASSWORD'
];
const ENV_KEYS = ['NODE_ENV', ...ALL_SEED_VARS];

// Snapshot of the dummy values set by setup/testEnv.js, taken before any test changes env.
const SEED = {
  adminEmail: process.env.SEED_ADMIN_EMAIL,
  adminPassword: process.env.SEED_ADMIN_PASSWORD,
  operatorEmail: process.env.SEED_OPERATOR_EMAIL,
  operatorPassword: process.env.SEED_OPERATOR_PASSWORD
};

let savedEnv;
let tempDirs;
let warnSpy;
let errorSpy;

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadsense-seed-'));
  tempDirs.push(dir);
  return dir;
}

function usersFileIn(dir) {
  return path.join(dir, 'users.json');
}

// Sets the four SEED_* variables from the snapshot, then removes any listed in `unset`.
function setSeedVars({ unset = [] } = {}) {
  process.env.SEED_ADMIN_EMAIL = SEED.adminEmail;
  process.env.SEED_ADMIN_PASSWORD = SEED.adminPassword;
  process.env.SEED_OPERATOR_EMAIL = SEED.operatorEmail;
  process.env.SEED_OPERATOR_PASSWORD = SEED.operatorPassword;
  for (const name of unset) {
    delete process.env[name];
  }
}

function logText(spy) {
  return spy.mock.calls.map((args) => args.map(String).join(' ')).join('\n');
}

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
  process.env.NODE_ENV = 'development';
  tempDirs = [];
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('UserStore dev seeding from SEED_* (T1.5)', () => {
  test('1. missing file, all four variables, development: seeds admin and operator, creates the file, hashes validate', () => {
    setSeedVars();
    const file = usersFileIn(makeTempDir());

    const store = new UserStore(file);

    expect(store.getAll()).toHaveLength(2);
    expect(fs.existsSync(file)).toBe(true);
    const admin = store.findByEmail(SEED.adminEmail);
    const operator = store.findByEmail(SEED.operatorEmail);
    expect(admin.role).toBe('admin');
    expect(operator.role).toBe('operator');
    expect(store.validatePassword(SEED.adminPassword, admin.passwordHash)).toBe(true);
    expect(store.validatePassword(SEED.operatorPassword, operator.passwordHash)).toBe(true);
    expect(store.validatePassword('not-the-seed-password', admin.passwordHash)).toBe(false);
    expect(admin.passwordHash.startsWith('$2')).toBe(true);
    // The file stores hashes only, never the plaintext seed password.
    expect(fs.readFileSync(file, 'utf8')).not.toContain(SEED.adminPassword);
    expect(store.loadError).toBeNull();
  });

  test('2. operator password unset: only admin seeded, warning names SEED_OPERATOR_PASSWORD and no value', () => {
    setSeedVars({ unset: ['SEED_OPERATOR_PASSWORD'] });
    const file = usersFileIn(makeTempDir());

    const store = new UserStore(file);

    expect(store.getAll()).toHaveLength(1);
    expect(store.findByEmail(SEED.adminEmail).role).toBe('admin');
    expect(store.findByEmail(SEED.operatorEmail)).toBeNull();
    const warnings = logText(warnSpy);
    expect(warnings).toContain('SEED_OPERATOR_PASSWORD');
    expect(warnings).not.toContain('SEED_OPERATOR_EMAIL');
    expect(warnings).not.toContain(SEED.adminPassword);
    expect(warnings).not.toContain(SEED.operatorPassword);
  });

  test('3. missing file, no variables: no users, file not created, warning lists all four names', () => {
    setSeedVars({ unset: ALL_SEED_VARS });
    const file = usersFileIn(makeTempDir());

    const store = new UserStore(file);

    expect(store.getAll()).toHaveLength(0);
    expect(fs.existsSync(file)).toBe(false);
    const warnings = logText(warnSpy);
    for (const name of ALL_SEED_VARS) {
      expect(warnings).toContain(name);
    }
    expect(warnings).not.toContain(SEED.adminPassword);
    expect(warnings).not.toContain(SEED.operatorPassword);
  });

  test('4. NODE_ENV=production with all variables: no users, file not created, production warning', () => {
    process.env.NODE_ENV = 'production';
    setSeedVars();
    const file = usersFileIn(makeTempDir());

    const store = new UserStore(file);

    expect(store.getAll()).toHaveLength(0);
    expect(fs.existsSync(file)).toBe(false);
    expect(logText(warnSpy)).toContain('production mode: seeding disabled');
    expect(logText(warnSpy)).not.toContain(SEED.adminPassword);
  });

  test('5. populated users file: loaded unchanged, byte-identical afterwards, nothing seeded', () => {
    const file = usersFileIn(makeTempDir());
    const original = JSON.stringify([
      {
        id: 'USR-900',
        email: 'existing-user@roadsense.test',
        name: 'Existing User',
        role: 'operator',
        passwordHash: 'placeholder-hash-not-verified',
        created_at: '2026-01-01T00:00:00.000Z'
      }
    ], null, 2);
    fs.writeFileSync(file, original, 'utf8');
    const before = fs.readFileSync(file);
    setSeedVars();

    const store = new UserStore(file);

    expect(store.getAll()).toEqual([
      {
        id: 'USR-900',
        email: 'existing-user@roadsense.test',
        name: 'Existing User',
        role: 'operator',
        created_at: '2026-01-01T00:00:00.000Z'
      }
    ]);
    expect(store.findByEmail(SEED.adminEmail)).toBeNull();
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test.each([
    ['empty file', ''],
    ['empty array', '[]']
  ])('6. %s with all variables, development: seeding happens and the file is written', (_label, content) => {
    const file = usersFileIn(makeTempDir());
    fs.writeFileSync(file, content, 'utf8');
    setSeedVars();

    const store = new UserStore(file);

    expect(store.getAll()).toHaveLength(2);
    expect(store.findByEmail(SEED.adminEmail).role).toBe('admin');
    expect(store.findByEmail(SEED.operatorEmail).role).toBe('operator');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toHaveLength(2);
    expect(store.loadError).toBeNull();
  });

  test.each([
    ['invalid JSON', '{not json'],
    ['valid JSON that is not an array', '{"a":1}']
  ])('7. %s: file byte-identical, loadError set, createUser and _persist refuse to write', (_label, content) => {
    const file = usersFileIn(makeTempDir());
    fs.writeFileSync(file, content, 'utf8');
    const before = fs.readFileSync(file);
    setSeedVars();

    const store = new UserStore(file);

    expect(typeof store.loadError).toBe('string');
    expect(store.loadError.length).toBeGreaterThan(0);
    expect(store.getAll()).toHaveLength(0);
    // The error log names the path but never the file content.
    expect(errorSpy).toHaveBeenCalled();
    const errors = logText(errorSpy);
    expect(errors).toContain(file);
    expect(errors).not.toContain(content);

    expect(() =>
      store.createUser({ email: 'new-user@roadsense.test', password: 'new-user-dummy-password', name: 'New User' })
    ).toThrow('User store is unavailable: users file could not be read. It was left untouched.');
    expect(fs.readFileSync(file).equals(before)).toBe(true);

    // Second guard: a direct persist attempt must also leave the file alone.
    store._persist();
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });
});
