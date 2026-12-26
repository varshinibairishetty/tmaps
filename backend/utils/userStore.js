// backend/utils/userStore.js
//
// Persistent local storage layer for user accounts and RBAC roles.
// Uses structured JSON file storage at `DATA_DIR/users.json` (default `backend/data/users.json`).
// Passwords are hashed with bcryptjs (cost factor 10).
//
// Seeding (T1.5): there are no built-in accounts and no credentials in source. Development
// accounts are created from the SEED_ADMIN_* and SEED_OPERATOR_* variables, and only when the
// users file is missing, zero-byte/whitespace-only, or an empty array, outside production.
// Each account (admin, operator) is seeded independently when its pair of variables is set.
//
// Load errors (T1.5): a users file that cannot be read, is not valid JSON, or is not an array
// is never overwritten. The store enters a load-error state (`loadError`), holds no users, and
// refuses to write (createUser throws, _persist refuses).

const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { resolveDataDir } = require('../config/paths');

const DATA_DIR = resolveDataDir();
const USERS_FILE = path.resolve(DATA_DIR, 'users.json');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Seed account definitions. Email and password values are read from process.env at init.
const SEED_ACCOUNTS = [
  {
    id: 'USR-001',
    name: 'Traffic System Admin',
    role: 'admin',
    emailVar: 'SEED_ADMIN_EMAIL',
    passwordVar: 'SEED_ADMIN_PASSWORD'
  },
  {
    id: 'USR-002',
    name: 'Cyberabad Control Operator',
    role: 'operator',
    emailVar: 'SEED_OPERATOR_EMAIL',
    passwordVar: 'SEED_OPERATOR_PASSWORD'
  }
];

function isSet(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Builds the seed users the environment allows. Each account is independent: a complete pair
 * seeds that account even when the other pair is missing.
 * Returns the records and the NAMES of missing variables. Values are never returned as warnings.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} createdAt ISO timestamp for the new records
 * @returns {{ users: object[], missing: string[] }}
 */
function buildSeedUsers(env, createdAt) {
  const users = [];
  const missing = [];
  for (const account of SEED_ACCOUNTS) {
    const email = env[account.emailVar];
    const password = env[account.passwordVar];
    const pairMissing = [];
    if (!isSet(email)) pairMissing.push(account.emailVar);
    if (!isSet(password)) pairMissing.push(account.passwordVar);
    if (pairMissing.length > 0) {
      missing.push(...pairMissing);
      continue;
    }
    users.push({
      id: account.id,
      email: email.toLowerCase().trim(),
      name: account.name,
      role: account.role,
      passwordHash: bcrypt.hashSync(password, 10),
      created_at: createdAt
    });
  }
  return { users, missing };
}

class UserStore {
  /**
   * @param {string} [filePath] Users file. Defaults to DATA_DIR/users.json. Tests pass temp paths.
   */
  constructor(filePath = USERS_FILE) {
    this.filePath = filePath;
    this.users = [];
    this.loadError = null;
    this.initStore();
  }

  initStore() {
    let raw = null;
    try {
      if (fs.existsSync(this.filePath)) {
        raw = fs.readFileSync(this.filePath, 'utf8');
      }
    } catch (err) {
      this._enterLoadError(err.message);
      return;
    }

    if (raw !== null && raw.trim() !== '') {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        this._enterLoadError(`file is not valid JSON (${err.name})`);
        return;
      }
      if (!Array.isArray(parsed)) {
        this._enterLoadError('file does not contain a JSON array');
        return;
      }
      if (parsed.length > 0) {
        // Populated file: load as-is. Never rewritten at init.
        this.users = parsed;
        return;
      }
    }

    // Missing, zero-byte/whitespace-only, or an empty array: seeding may apply.
    this._seedFromEnv();
  }

  _seedFromEnv() {
    if (process.env.NODE_ENV === 'production') {
      console.warn('[UserStore] No accounts seeded: production mode: seeding disabled.');
      this.users = [];
      return;
    }

    const { users, missing } = buildSeedUsers(process.env, new Date().toISOString());
    if (missing.length > 0) {
      console.warn(
        `[UserStore] Seed accounts not created. Missing variables: ${missing.join(', ')}. Values are never logged.`
      );
    }

    this.users = users;
    // Persist only when at least one account was seeded. Otherwise the file is not created.
    if (users.length > 0) {
      this._persist();
    }
  }

  _enterLoadError(message) {
    this.users = [];
    this.loadError = message;
    console.error(
      `[UserStore] Users file could not be loaded (${this.filePath}): ${message}. ` +
        'The file was left untouched. No accounts are available and writes are disabled.'
    );
  }

  _persist() {
    if (this.loadError) {
      console.error('[UserStore] Refusing to write users file: it could not be read at load time.');
      return;
    }
    try {
      fs.writeFileSync(this.filePath, JSON.stringify(this.users, null, 2), 'utf8');
    } catch (err) {
      console.error('[UserStore] Failed writing users.json:', err.message);
    }
  }

  findByEmail(email) {
    if (!email) return null;
    return this.users.find(u => u.email.toLowerCase() === email.toLowerCase().trim()) || null;
  }

  findById(id) {
    if (!id) return null;
    return this.users.find(u => u.id === id) || null;
  }

  validatePassword(plainPassword, passwordHash) {
    if (!plainPassword || !passwordHash) return false;
    return bcrypt.compareSync(plainPassword, passwordHash);
  }

  createUser({ email, password, name, allowAdminRole = false, role = 'operator' }) {
    if (this.loadError) {
      throw new Error('User store is unavailable: users file could not be read. It was left untouched.');
    }

    const existing = this.findByEmail(email);
    if (existing) {
      throw new Error(`User with email '${email}' already exists.`);
    }

    // Prevent privilege escalation on public self-registration:
    // only explicitly privileged internal calls may assign 'admin'.
    const assignedRole = (allowAdminRole && role === 'admin') ? 'admin' : 'operator';
    const newUser = {
      id: `USR-${String(this.users.length + 1).padStart(3, '0')}`,
      email: email.toLowerCase().trim(),
      name: name || email.split('@')[0],
      role: assignedRole,
      passwordHash: bcrypt.hashSync(password, 10),
      created_at: new Date().toISOString()
    };

    this.users.push(newUser);
    this._persist();

    const { passwordHash: _, ...safeUser } = newUser;
    return safeUser;
  }

  getAll() {
    return this.users.map(({ passwordHash: _, ...user }) => user);
  }
}

const userStore = new UserStore();
module.exports = userStore;
// Exposed so tests can build fresh instances on temp files.
module.exports.UserStore = UserStore;
