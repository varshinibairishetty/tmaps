// scripts/e2e-smoke.mjs
//
// T7.6: dependency-free end-to-end smoke test (Node 22 built-ins only; no npm or pip packages added).
//
// It starts its OWN AI service (default port 8100) and its OWN backend (default port 5100) against a temp
// DATA_DIR and temp SQLite database, then runs these named steps:
//   setup, health, login-negative, login, auth-guard, upload, poll, assessment, alert, alert-action,
//   cleanup, shutdown
// Each step prints `PASS <step> (<ms> ms)` or `FAIL <step>: <detail>`. A failed step stops the remaining
// steps, but cleanup and shutdown always run. The last line is `SMOKE: <n> passed, <m> failed, <k> not exercised`.
//
// The real app (ports 8000 / 5000) should not be in use during the run. Uploads or data changes made by it while
// this runs are reported as cleanup or shutdown failures, and are never deleted by this script.
//
// Isolation:
//   - Never calls ports 8000 or 5000. Before anything starts, ports 8100/5100 must be free: nothing may accept a
//     connection on 127.0.0.1 or ::1, and binding 127.0.0.1, 0.0.0.0, ::1 and :: must not fail with EADDRINUSE or
//     EACCES (an address family this machine does not have is skipped). If not, setup fails before any child starts
//     and before the temp dir is made.
//   - Each service must prove it is OURS before setup passes. The AI service must print its own uvicorn startup line
//     ("Uvicorn running on http://127.0.0.1:<port>") and answer /health. The backend must accept a login with this
//     run's random operator password, which only this run's backend was seeded with. A child that exits is a failure.
//   - Uses a synthetic clip generated in the temp dir (scripts/make_synthetic_clip.py). It never reads or
//     restores the relocated sample videos.
//   - Uploads go to the default ai-service/uploads folder (the only root the AI service accepts). The run's stored
//     file is identified by SHA-256: a new entry since the run began, with the clip's size and hash, and the only
//     such match. Only that file is deleted: through the API first, or directly after the services are stopped. The listing is compared before and after.
//   - Never writes backend/data, roadsense.db, or the protected runtime files. Their hashes are compared.
//   - Passwords and the JWT secret are generated per run and passed only in the child environment.
//   - Ctrl+C, SIGTERM or SIGHUP stops the waits at their next check; cleanup and shutdown still run and the exit code
//     is 130. A second signal forces exit at once: children are killed and cleanup and shutdown are skipped.
//
// Usage (from the repo root):
//   node scripts/e2e-smoke.mjs [--ai-port 8100] [--backend-port 5100] [--timeout 180] [--keep-temp]
//   --timeout is the analysis poll limit in seconds (default 180).

import { spawn, spawnSync, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SCRIPT_DIR, '..');
const BACKEND_DIR = path.join(REPO, 'backend');
const AI_DIR = path.join(REPO, 'ai-service');
const UPLOADS_DIR = path.join(AI_DIR, 'uploads');
const CLIP_SCRIPT = path.join(SCRIPT_DIR, 'make_synthetic_clip.py');
const IS_WIN = process.platform === 'win32';
const PY = IS_WIN
  ? path.join(AI_DIR, '.venv', 'Scripts', 'python.exe')
  : path.join(AI_DIR, '.venv', 'bin', 'python');

// The seven protected runtime files. Their hashes must be identical before and after the run.
// backend/.env is hashed only: its contents are never printed.
const PROTECTED_FILES = [
  'backend/data/users.json',
  'backend/data/notifications.json',
  'backend/data/notification_config.json',
  'backend/data/incidents.json',
  'backend/data/roadsense.db',
  'backend/.env',
  'ai-service/detection_output.json'
];

const RESERVED_PORTS = [8000, 5000];
const ADMIN_EMAIL = 'smoke-admin@example.test';
const OPERATOR_EMAIL = 'smoke-operator@example.test';
const LOCATION_ID = 'miyapur'; // D98: active location (Gachibowli was retired)
const RISK_LEVELS = ['Low', 'Medium', 'High', 'Critical'];
const NO_SCORE_CATEGORY = 'Insufficient data';
const ALERT_CATEGORIES = ['High', 'Critical'];
const PROVISIONAL_LABEL_TEXT = 'Provisional Risk Index';
const ERROR_BODY_LIMIT = 500;
const LOG_TAIL_LINES = 40;
const AI_HEALTH_TIMEOUT_MS = 60000;
const BACKEND_HEALTH_TIMEOUT_MS = 30000;
const UPLOAD_REMOVE_ATTEMPTS = 10;
const UPLOAD_REMOVE_DELAY_MS = 500;
const BIND_BUSY_CODES = ['EADDRINUSE', 'EACCES'];
const BIND_UNAVAILABLE_CODES = ['EAFNOSUPPORT', 'EADDRNOTAVAIL'];
const uvicornReadyLine = (port) => `Uvicorn running on http://127.0.0.1:${port}`;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const enc = (value) => encodeURIComponent(String(value));

let interrupted = false;
let activeCtx = null;
function checkInterrupted() {
  if (interrupted) throw new Error('interrupted by a stop signal');
}

// Values that must never be printed. Filled in during setup and after login.
const secretValues = new Set();

function redact(text) {
  let out = String(text ?? '');
  for (const secret of secretValues) {
    if (secret) out = out.split(secret).join('<redacted>');
  }
  return out.replace(/"token"\s*:\s*"[^"]*"/g, '"token":"<redacted>"');
}

function truncate(text, limit = ERROR_BODY_LIMIT) {
  const s = String(text ?? '');
  return s.length > limit ? `${s.slice(0, limit)}...(truncated)` : s;
}

function describeResponse(res) {
  return `HTTP ${res.status}, body: ${truncate(redact(res.text))}`;
}

function expectStatus(res, expected, what) {
  const list = Array.isArray(expected) ? expected : [expected];
  if (!list.includes(res.status)) {
    throw new Error(`${what}: expected HTTP ${list.join(' or ')}, got ${describeResponse(res)}`);
  }
}

function parsePort(text, flag) {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) {
    throw new Error(`${flag} must be a whole port number from 1024 to 65535`);
  }
  if (RESERVED_PORTS.includes(n)) {
    throw new Error(`${flag} ${n} is not allowed: this smoke test never uses ports 8000 or 5000`);
  }
  return n;
}

function parseArgs(argv) {
  const opts = { aiPort: 8100, backendPort: 5100, timeoutSec: 180, keepTemp: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`);
      i += 1;
      return argv[i];
    };
    if (flag === '--ai-port') opts.aiPort = parsePort(value(), flag);
    else if (flag === '--backend-port') opts.backendPort = parsePort(value(), flag);
    else if (flag === '--timeout') {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 10 || n > 900) throw new Error('--timeout must be a whole number of seconds from 10 to 900');
      opts.timeoutSec = n;
    } else if (flag === '--keep-temp') opts.keepTemp = true;
    else throw new Error(`unknown argument ${flag}`);
  }
  if (opts.aiPort === opts.backendPort) throw new Error('--ai-port and --backend-port must differ');
  return opts;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

async function call(method, url, { token, json, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  let payload;
  if (json !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(json);
  } else if (body !== undefined) {
    payload = body;
  }
  let res;
  try {
    res = await fetch(url, { method, headers, body: payload, signal: AbortSignal.timeout(30000) });
  } catch (err) {
    const code = err && err.cause && err.cause.code ? err.cause.code : err.name;
    throw new Error(`${method} ${url} got no response (${code}: ${err.message})`);
  }
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  return { status: res.status, text, data };
}

// ---------------------------------------------------------------------------
// Ports, files, processes
// ---------------------------------------------------------------------------

// Resolves true when a TCP connection to host:port succeeds.
function portOpen(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(1500, () => done(false));
  });
}

// Binds host:port once, then closes it. IPv6 binds are ipv6Only so they do not collide with the IPv4 binds.
// Resolves { ok: true } or { ok: false, code }.
function tryBind(host, port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (err) => resolve({ ok: false, code: err.code || err.message }));
    const options = { host, port };
    if (host.includes(':')) options.ipv6Only = true;
    server.listen(options, () => server.close(() => resolve({ ok: true })));
  });
}

// Returns null when the port is free, or a reason when it is busy or cannot be proven free.
async function portProblem(port) {
  for (const host of ['127.0.0.1', '::1']) {
    if (await portOpen(port, host)) return `something accepts connections on ${host}:${port}`;
  }
  for (const host of ['127.0.0.1', '0.0.0.0', '::1', '::']) {
    const bind = await tryBind(host, port);
    if (bind.ok) continue;
    if (BIND_BUSY_CODES.includes(bind.code)) return `cannot bind ${host}:${port} (${bind.code})`;
    if (BIND_UNAVAILABLE_CODES.includes(bind.code)) continue; // this machine has no such address family
    return `cannot verify that ${host}:${port} is free (${bind.code})`;
  }
  return null;
}

function sha256File(abs) {
  return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
}

// Like sha256File, but returns null instead of throwing (used where a throw would hide another error).
function safeHash(abs) {
  try {
    return sha256File(abs);
  } catch {
    return null;
  }
}

function hashProtectedFiles() {
  const out = {};
  for (const rel of PROTECTED_FILES) {
    const abs = path.join(REPO, rel);
    out[rel] = fs.existsSync(abs) ? sha256File(abs) : 'absent';
  }
  return out;
}

// Upload folder listing: name, size and whether it is a file. Read-only.
function listUploads() {
  if (!fs.existsSync(UPLOADS_DIR)) return [];
  return fs
    .readdirSync(UPLOADS_DIR)
    .map((name) => {
      const st = fs.statSync(path.join(UPLOADS_DIR, name));
      return { name, size: st.size, isFile: st.isFile() };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const listingKey = (entries) => entries.map((e) => `${e.name}:${e.size}`).join('\n');

function describeListingDiff(before, after) {
  const b = new Map(before.map((e) => [e.name, e.size]));
  const a = new Map(after.map((e) => [e.name, e.size]));
  const added = [...a.keys()].filter((n) => !b.has(n));
  const removed = [...b.keys()].filter((n) => !a.has(n));
  const changed = [...a.keys()].filter((n) => b.has(n) && b.get(n) !== a.get(n));
  const show = (list) => `${list.slice(0, 5).join(', ')}${list.length > 5 ? ', ...' : ''}`;
  const parts = [];
  if (added.length) parts.push(`added ${added.length}: ${show(added)}`);
  if (removed.length) parts.push(`removed ${removed.length}: ${show(removed)}`);
  if (changed.length) parts.push(`size changed ${changed.length}: ${show(changed)}`);
  return parts.join('; ') || 'same names and sizes in a different order';
}

const children = [];

function startChild(name, cmd, args, { cwd, env }) {
  const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const svc = { name, child, lines: [], exited: false, exitCode: null, exitSignal: null, owned: false };
  const onChunk = (chunk) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) {
      if (line) svc.lines.push(line);
    }
    if (svc.lines.length > 400) svc.lines.splice(0, svc.lines.length - 400);
  };
  child.stdout.on('data', onChunk);
  child.stderr.on('data', onChunk);
  child.on('exit', (code, signal) => {
    svc.exited = true;
    svc.exitCode = code;
    svc.exitSignal = signal;
  });
  child.on('error', (err) => {
    svc.exited = true;
    svc.lines.push(`spawn error: ${err.message}`);
  });
  children.push(svc);
  return svc;
}

function logTail(svc) {
  return redact(svc.lines.slice(-LOG_TAIL_LINES).join('\n')) || '(no output)';
}

function assertAlive(svc) {
  if (svc.exited) {
    throw new Error(
      `${svc.name} exited (code ${svc.exitCode}, signal ${svc.exitSignal}). Last ${LOG_TAIL_LINES} lines:\n${logTail(svc)}`
    );
  }
}

// Waits until the health probe passes AND ownProof() is true AND the child is still alive.
// The caller sets svc.owned after its own proof has passed.
async function waitReady(svc, url, isReady, timeoutMs, ownProof) {
  const deadline = Date.now() + timeoutMs;
  let last = 'no response yet';
  for (;;) {
    checkInterrupted();
    assertAlive(svc);
    let ready = false;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      last = `HTTP ${res.status}` + (data && typeof data.model_loaded === 'boolean' ? `, model_loaded=${data.model_loaded}` : '');
      if (res.status === 200 && isReady(data)) {
        if (ownProof()) ready = true;
        else last += `, but ${svc.name} has not shown its own startup output`;
      }
    } catch (err) {
      last = (err.cause && err.cause.code) || err.message;
    }
    if (ready) {
      assertAlive(svc); // a child that died (e.g. EADDRINUSE) may still be answered by another process
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `${svc.name} not healthy at ${url} after ${Math.round(timeoutMs / 1000)} s (last: ${last}). ` +
          `Last ${LOG_TAIL_LINES} lines:\n${logTail(svc)}`
      );
    }
    await sleep(1000);
  }
}

// Windows: taskkill /T /F kills the whole tree (uvicorn may run under a launcher child). Elsewhere: SIGTERM.
function stopChild(svc) {
  return new Promise((resolve) => {
    if (!svc || svc.child.pid === undefined || svc.exited) return resolve();
    const timer = setTimeout(() => {
      try {
        svc.child.kill('SIGKILL');
      } catch {
        // already gone
      }
      resolve();
    }, 10000);
    svc.child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    if (IS_WIN) {
      spawnSync('taskkill', ['/pid', String(svc.child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      svc.child.kill('SIGTERM');
    }
  });
}

// Proof that the backend on the port is this run's child: only it was seeded with the per-run operator password.
async function proveBackendIsOurs(ctx, port, beBase) {
  assertAlive(ctx.backend);
  let res;
  try {
    res = await call('POST', `${beBase}/api/auth/login`, {
      json: { email: OPERATOR_EMAIL, password: ctx.passwords.operator }
    });
  } catch (err) {
    throw new Error(`backend ownership check on port ${port} failed: ${redact(err.message)}`);
  }
  assertAlive(ctx.backend);
  const token = res.data && res.data.token;
  if (res.status !== 200 || typeof token !== 'string' || token.length < 10) {
    throw new Error(
      `port ${port} answers /api/health but did not accept this run's operator login (HTTP ${res.status}). ` +
        `It is not the backend this run started, or that backend failed to start. Stop the other process and retry.`
    );
  }
  secretValues.add(token);
  ctx.backend.owned = true;
}

// ---------------------------------------------------------------------------
// Step runner
// ---------------------------------------------------------------------------

const outcomes = []; // { name, status: 'PASS' | 'FAIL' | 'NOT_EXERCISED' }

class StepFailed extends Error {}

async function step(name, fn) {
  const started = Date.now();
  try {
    const value = await fn();
    outcomes.push({ name, status: 'PASS' });
    console.log(`PASS ${name} (${Date.now() - started} ms)`);
    return value;
  } catch (err) {
    outcomes.push({ name, status: 'FAIL' });
    console.log(`FAIL ${name}: ${redact(err.message)}`);
    throw new StepFailed(name);
  }
}

// The run's stored upload: a new entry in ai-service/uploads (not in uploadsBefore) that is a file, has the clip's
// size and the clip's SHA-256. Only a unique match is accepted. Anything else is left alone and reported.
// The API does not expose the stored filename, so the hash is the proof that the file is ours.
function identifyStoredFile(ctx) {
  const beforeNames = new Set(ctx.uploadsBefore.map((e) => e.name));
  const fresh = listUploads().filter((e) => !beforeNames.has(e.name));
  const matches = fresh.filter(
    (e) => e.isFile && e.size === ctx.clipSize && safeHash(path.join(UPLOADS_DIR, e.name)) === ctx.clipHash
  );
  ctx.storedFile = matches.length === 1 ? path.join(UPLOADS_DIR, matches[0].name) : null;
  ctx.storedFileNote =
    `${fresh.length} new entr${fresh.length === 1 ? 'y' : 'ies'} in ai-service/uploads since the run began, ` +
    `${matches.length} byte-identical to the clip`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const aiBase = `http://127.0.0.1:${opts.aiPort}`;
  const beBase = `http://127.0.0.1:${opts.backendPort}`;
  const timeoutMs = opts.timeoutSec * 1000;

  const ctx = {
    tempDir: null,
    dataDir: null,
    clipPath: null,
    clipSize: null,
    clipHash: null,
    passwords: {},
    tokens: {},
    userIds: {},
    uploadsBefore: null,
    protectedBefore: null,
    alertsBefore: null,
    jobId: null,
    storedFile: null,
    storedFileNote: null,
    assessment: null,
    alert: null,
    ai: null,
    backend: null,
    failedAt: null
  };
  activeCtx = ctx;

  console.log(`RoadSense AI E2E smoke (T7.6): AI port ${opts.aiPort}, backend port ${opts.backendPort}, poll limit ${opts.timeoutSec} s`);

  // Main flow. Any StepFailed stops the flow; cleanup and shutdown run in finally.
  try {
    await step('setup', async () => {
      for (const [flag, port] of [['AI', opts.aiPort], ['backend', opts.backendPort]]) {
        const problem = await portProblem(port);
        if (problem) {
          throw new Error(
            `port ${port} (${flag}) is not free: ${problem}. Stop that process or pass --${flag === 'AI' ? 'ai' : 'backend'}-port.`
          );
        }
      }
      if (!fs.existsSync(PY)) {
        throw new Error(`ai-service venv interpreter not found at ${PY}. Create ai-service/.venv first.`);
      }
      ctx.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadsense-smoke-'));
      ctx.dataDir = path.join(ctx.tempDir, 'data');
      fs.mkdirSync(ctx.dataDir, { recursive: true });
      ctx.protectedBefore = hashProtectedFiles();
      ctx.uploadsBefore = listUploads();

      ctx.clipPath = path.join(ctx.tempDir, 'smoke-synthetic.mp4');
      try {
        execFileSync(PY, [CLIP_SCRIPT, ctx.clipPath], {
          cwd: REPO,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 60000,
          windowsHide: true
        });
      } catch (err) {
        throw new Error(`synthetic clip generation failed: ${truncate(redact(err.stderr || err.message), 300)}`);
      }
      ctx.clipSize = fs.statSync(ctx.clipPath).size;
      ctx.clipHash = sha256File(ctx.clipPath);

      // Per-run secrets. They go only into the child environment.
      ctx.passwords.admin = crypto.randomBytes(24).toString('base64url');
      ctx.passwords.operator = crypto.randomBytes(24).toString('base64url');
      const jwtSecret = crypto.randomBytes(32).toString('base64url');
      secretValues.add(ctx.passwords.admin);
      secretValues.add(ctx.passwords.operator);
      secretValues.add(jwtSecret);

      const aiEnv = { ...process.env, PYTHONUNBUFFERED: '1' };
      ctx.ai = startChild(
        'ai-service',
        PY,
        ['-m', 'uvicorn', 'main:app', '--port', String(opts.aiPort), '--host', '127.0.0.1'],
        { cwd: AI_DIR, env: aiEnv }
      );
      // Proof of ownership: this child's own output shows it is serving on our port.
      await waitReady(
        ctx.ai,
        `${aiBase}/health`,
        (d) => Boolean(d) && d.status === 'ok' && d.model_loaded === true,
        AI_HEALTH_TIMEOUT_MS,
        () => ctx.ai.lines.some((line) => line.includes(uvicornReadyLine(opts.aiPort)))
      );
      ctx.ai.owned = true;

      const backendEnv = {
        ...process.env,
        NODE_ENV: 'development',
        PORT: String(opts.backendPort),
        AI_SERVICE_URL: aiBase,
        DATA_DIR: ctx.dataDir,
        DB_PATH: path.join(ctx.dataDir, 'roadsense.db'),
        DETECTION_OUTPUT_PATH: path.join(ctx.tempDir, 'detection_output.json'),
        UPLOAD_DIR: UPLOADS_DIR,
        UPLOAD_RETENTION_DAYS: '',
        TOMTOM_API_KEY: '',
        JWT_SECRET: jwtSecret,
        SEED_ADMIN_EMAIL: ADMIN_EMAIL,
        SEED_ADMIN_PASSWORD: ctx.passwords.admin,
        SEED_OPERATOR_EMAIL: OPERATOR_EMAIL,
        SEED_OPERATOR_PASSWORD: ctx.passwords.operator
      };
      ctx.backend = startChild('backend', process.execPath, ['server.js'], { cwd: BACKEND_DIR, env: backendEnv });
      // The health probe alone is not proof (another server could answer). The login proof below is.
      await waitReady(
        ctx.backend,
        `${beBase}/api/health`,
        (d) => Boolean(d) && d.status === 'healthy' && d.service === 'roadsense-backend',
        BACKEND_HEALTH_TIMEOUT_MS,
        () => true
      );
      await proveBackendIsOurs(ctx, opts.backendPort, beBase);
    });

    await step('health', async () => {
      const ai = await call('GET', `${aiBase}/health`);
      expectStatus(ai, 200, 'AI GET /health');
      if (!ai.data || ai.data.status !== 'ok') throw new Error(`AI /health status is ${ai.data && ai.data.status}, expected ok. ${describeResponse(ai)}`);
      if (ai.data.model_loaded !== true) throw new Error('AI /health reports model_loaded is not true');

      const be = await call('GET', `${beBase}/api/health`);
      expectStatus(be, 200, 'backend GET /api/health');
      if (!be.data || be.data.status !== 'healthy' || be.data.service !== 'roadsense-backend') {
        throw new Error(`backend /api/health unexpected body: ${describeResponse(be)}`);
      }
      if (!be.data.checks || !be.data.checks.database || be.data.checks.database.status !== 'healthy') throw new Error('backend /api/health: checks.database is not healthy');
    });

    await step('login-negative', async () => {
      const res = await call('POST', `${beBase}/api/auth/login`, {
        json: { email: OPERATOR_EMAIL, password: 'not-the-smoke-password' }
      });
      expectStatus(res, 401, 'login with a wrong password');
    });

    await step('login', async () => {
      for (const role of ['operator', 'admin']) {
        const email = role === 'admin' ? ADMIN_EMAIL : OPERATOR_EMAIL;
        const res = await call('POST', `${beBase}/api/auth/login`, {
          json: { email, password: ctx.passwords[role] }
        });
        expectStatus(res, 200, `login as ${role}`);
        const token = res.data && res.data.token;
        if (typeof token !== 'string' || token.length < 10) throw new Error(`login as ${role}: no token in the response`);
        secretValues.add(token);
        const me = await call('GET', `${beBase}/api/auth/me`, { token });
        expectStatus(me, 200, `GET /api/auth/me as ${role}`);
        const user = me.data && me.data.user;
        if (!user || user.role !== role) throw new Error(`/api/auth/me returned role ${user && user.role}, expected ${role}`);
        ctx.tokens[role] = token;
        ctx.userIds[role] = user.id;
      }
    });

    await step('auth-guard', async () => {
      const res = await call('POST', `${beBase}/api/analyses`, { json: {} });
      expectStatus(res, 401, 'POST /api/analyses without a token');
    });

    await step('upload', async () => {
      const before = await call('GET', `${beBase}/api/alerts?limit=1`, { token: ctx.tokens.operator });
      expectStatus(before, 200, 'GET /api/alerts before upload');
      ctx.alertsBefore = before.data.total;

      const form = new FormData();
      form.append('video', new Blob([fs.readFileSync(ctx.clipPath)], { type: 'video/mp4' }), 'smoke-synthetic.mp4');
      form.append('location_id', LOCATION_ID);
      form.append('recorded_at', new Date().toISOString());
      let res;
      try {
        res = await call('POST', `${beBase}/api/analyses`, { token: ctx.tokens.operator, body: form });
      } finally {
        // Identify the stored file whatever the response was, so that cleanup can remove it.
        identifyStoredFile(ctx);
      }
      expectStatus(res, 202, 'POST /api/analyses (upload)');
      const jobId = res.data && res.data.job_id;
      if (jobId === undefined || jobId === null || String(jobId).trim() === '') {
        throw new Error(`upload response has no job_id: ${describeResponse(res)}`);
      }
      ctx.jobId = String(jobId);
      if (!['queued', 'running'].includes(res.data.status)) {
        throw new Error(`upload initial status is '${res.data.status}', expected queued or running`);
      }
      if (!ctx.storedFile) {
        throw new Error(`could not identify the run's stored upload (${ctx.storedFileNote})`);
      }
    });

    await step('poll', async () => {
      const deadline = Date.now() + timeoutMs;
      let current = null;
      for (;;) {
        checkInterrupted();
        const res = await call('GET', `${beBase}/api/analyses/${enc(ctx.jobId)}`, { token: ctx.tokens.operator });
        expectStatus(res, 200, `GET /api/analyses/${ctx.jobId}`);
        current = res.data;
        if (current.status === 'succeeded' || current.status === 'failed') break;
        if (Date.now() >= deadline) {
          throw new Error(`job ${ctx.jobId} still '${current.status}' after ${opts.timeoutSec} s`);
        }
        await sleep(2000);
      }
      if (current.status !== 'succeeded') {
        throw new Error(`job ${ctx.jobId} ended '${current.status}': ${truncate(current.error_summary || 'no error_summary')}`);
      }
      const r = current.result;
      if (!r || typeof r !== 'object') throw new Error('succeeded job has no result object');
      if (!r.summary || typeof r.summary !== 'object') throw new Error('result has no summary object');
      if (!Object.prototype.hasOwnProperty.call(r, 'indicators')) throw new Error('result has no indicators key (null is allowed)');
      for (const key of ['total_frames_in_video', 'frames_processed', 'frame_interval', 'processing_time_sec']) {
        const v = r[key];
        if (!(v === null || typeof v === 'number')) throw new Error(`result.${key} is ${JSON.stringify(v)}, expected a number or null`);
      }
      if (!Array.isArray(r.frames)) throw new Error('result.frames is not an array');
      console.log(
        `INFO detection: frames_processed=${r.frames_processed} total_frames_in_video=${r.total_frames_in_video} ` +
          `indicators=${r.indicators === null ? 'null' : 'object'}`
      );
      return current;
    });

    const assessment = await step('assessment', async () => {
      const deadline = Date.now() + timeoutMs;
      let items = [];
      for (;;) {
        checkInterrupted();
        const res = await call('GET', `${beBase}/api/assessments?analysis_job_id=${enc(ctx.jobId)}&limit=5`, {
          token: ctx.tokens.operator
        });
        expectStatus(res, 200, 'GET /api/assessments?analysis_job_id');
        items = res.data.items || [];
        if (items.length > 0) break;
        // The job is 'succeeded' before the backend fetches weather and writes the assessment, so wait (bounded).
        if (Date.now() >= deadline) {
          throw new Error(`no assessment for job ${ctx.jobId} after ${opts.timeoutSec} s (the job had succeeded)`);
        }
        await sleep(2000);
      }
      if (items.length !== 1) throw new Error(`expected 1 assessment for job ${ctx.jobId}, found ${items.length}`);
      const a = items[0];
      if (a.analysis_job_id !== ctx.jobId) throw new Error('assessment analysis_job_id does not match the job');
      if (typeof a.label !== 'string' || !a.label.includes(PROVISIONAL_LABEL_TEXT)) {
        throw new Error(`assessment label does not carry the "${PROVISIONAL_LABEL_TEXT}" disclaimer: ${JSON.stringify(a.label)}`);
      }
      const hasScore = typeof a.score === 'number';
      if (a.score !== null && !hasScore) throw new Error(`assessment score is ${JSON.stringify(a.score)}, expected a number or null`);
      if (hasScore && (a.score < 0 || a.score > 100)) throw new Error(`assessment score ${a.score} is outside 0-100`);
      if (RISK_LEVELS.includes(a.category)) {
        if (!hasScore) throw new Error(`category ${a.category} without a numeric score`);
      } else if (a.category === NO_SCORE_CATEGORY) {
        if (a.score !== null) throw new Error(`category "${NO_SCORE_CATEGORY}" but score is ${a.score}, expected null`);
        if (!Array.isArray(a.missing_inputs) || a.missing_inputs.length === 0) {
          throw new Error('score is null but missing_inputs is empty');
        }
      } else {
        throw new Error(`unexpected assessment category ${JSON.stringify(a.category)}`);
      }
      console.log(
        `INFO assessment: category=${a.category} score=${a.score} missing_inputs=${JSON.stringify(a.missing_inputs)}`
      );
      return a;
    });
    ctx.assessment = assessment;

    const alertResult = await step('alert', async () => {
      const a = ctx.assessment;
      const linked = await call('GET', `${beBase}/api/alerts?assessment_id=${enc(a.id)}&limit=5`, {
        token: ctx.tokens.operator
      });
      expectStatus(linked, 200, 'GET /api/alerts?assessment_id');
      const total = await call('GET', `${beBase}/api/alerts?limit=1`, { token: ctx.tokens.operator });
      expectStatus(total, 200, 'GET /api/alerts after assessment');
      const linkedItems = linked.data.items || [];
      const newAlerts = total.data.total - ctx.alertsBefore;
      if (ALERT_CATEGORIES.includes(a.category)) {
        if (newAlerts !== 1) {
          throw new Error(`category ${a.category} must create exactly one alert: total went ${ctx.alertsBefore} -> ${total.data.total}`);
        }
        if (linkedItems.length !== 1) throw new Error(`expected 1 alert linked to assessment ${a.id}, found ${linkedItems.length}`);
        const alert = linkedItems[0];
        if (alert.assessment_id !== a.id) throw new Error('alert assessment_id does not match the assessment');
        if (alert.category !== a.category) throw new Error(`alert category ${alert.category} does not match assessment ${a.category}`);
        if (alert.status !== 'New') throw new Error(`new alert status is '${alert.status}', expected 'New'`);
        ctx.alert = alert;
        return { raised: true };
      }
      if (newAlerts !== 0 || linkedItems.length !== 0) {
        throw new Error(`category ${a.category} must create no alert: total went ${ctx.alertsBefore} -> ${total.data.total}, linked ${linkedItems.length}`);
      }
      return { raised: false };
    });

    if (alertResult.raised) {
      await step('alert-action', async () => {
        const id = enc(ctx.alert.id);
        const op = ctx.tokens.operator;
        const opId = ctx.userIds.operator;
        const change = await call('PATCH', `${beBase}/api/alerts/${id}/status`, {
          token: op,
          json: { status: 'Under Review', note: 'T7.6 smoke: status change' }
        });
        expectStatus(change, 200, 'PATCH /api/alerts/:id/status');
        if (!change.data || !change.data.alert || change.data.alert.status !== 'Under Review') {
          throw new Error(`status change response does not show 'Under Review': ${describeResponse(change)}`);
        }
        if (!change.data.action || change.data.action.action !== 'status_change' || change.data.action.actor !== opId) {
          throw new Error(`status change action is wrong or the actor is not the JWT user: ${describeResponse(change)}`);
        }
        const note = await call('POST', `${beBase}/api/alerts/${id}/actions`, {
          token: op,
          json: { note: 'T7.6 smoke: operator note' }
        });
        expectStatus(note, 201, 'POST /api/alerts/:id/actions');
        if (!note.data || !note.data.action || note.data.action.action !== 'note' || note.data.action.actor !== opId) {
          throw new Error(`note action is wrong or the actor is not the JWT user: ${describeResponse(note)}`);
        }
        const history = await call('GET', `${beBase}/api/alerts/${id}/actions`, { token: op });
        expectStatus(history, 200, 'GET /api/alerts/:id/actions');
        const items = history.data.items || [];
        if (items.length !== 2) throw new Error(`expected 2 action rows, found ${items.length}`);
        if (items[0].action !== 'status_change' || items[1].action !== 'note') {
          throw new Error(`action history order is ${items.map((i) => i.action).join(', ')}, expected status_change, note`);
        }
        if (items.some((i) => i.actor !== opId)) throw new Error('an action row has an actor other than the JWT user');
      });
    } else {
      console.log(`alert action step NOT exercised: assessment category ${ctx.assessment.category} raises no alert (D3)`);
      outcomes.push({ name: 'alert-action', status: 'NOT_EXERCISED' });
    }
  } catch (err) {
    if (err instanceof StepFailed) {
      ctx.failedAt = err.message;
    } else {
      ctx.failedAt = 'unexpected';
      console.log(`FAIL unexpected: ${redact(err && err.message)}`);
      outcomes.push({ name: 'unexpected', status: 'FAIL' });
    }
  } finally {
    await runCleanupAndShutdown(ctx, opts);
  }

  const passed = outcomes.filter((o) => o.status === 'PASS').length;
  const failed = outcomes.filter((o) => o.status === 'FAIL').length;
  const notExercised = outcomes.filter((o) => o.status === 'NOT_EXERCISED').length;
  console.log(`SMOKE: ${passed} passed, ${failed} failed, ${notExercised} not exercised`);
  if (interrupted) return 130;
  return failed === 0 && ctx.failedAt === null ? 0 : 1;
}

// Cleanup and shutdown, in this order:
//   1. cleanup, part 1: admin deletes the job's video through the T7.3 route while the backend still runs.
//   2. shutdown, part 1: stop only the children this run started; check the ports of the proven ones closed;
//      compare the protected-file hashes.
//   3. cleanup, part 2: remove the run's stored upload directly if the API did not (retries after the services
//      stopped), then compare the uploads listing with the listing taken before the run.
//   4. Print cleanup; then remove the temp dir (unless --keep-temp) and print shutdown.
async function runCleanupAndShutdown(ctx, opts) {
  const cleanupStarted = Date.now();
  let cleanupProblems = [];
  let shutdownProblems = [];
  try {
    cleanupProblems = await apiCleanup(ctx, opts);
  } catch (err) {
    cleanupProblems.push(`cleanup error: ${err.message}`);
  }

  const shutdownStarted = Date.now();
  try {
    shutdownProblems = await stopServices(ctx, opts);
  } catch (err) {
    shutdownProblems.push(`shutdown error: ${err.message}`);
  }

  try {
    cleanupProblems = cleanupProblems.concat(await finishUploads(ctx));
  } catch (err) {
    cleanupProblems.push(`cleanup error: ${err.message}`);
  }

  if (cleanupProblems.length === 0) {
    outcomes.push({ name: 'cleanup', status: 'PASS' });
    console.log(`PASS cleanup (${Date.now() - cleanupStarted} ms)`);
  } else {
    outcomes.push({ name: 'cleanup', status: 'FAIL' });
    const note = ctx.storedFileNote ? ` (upload identification: ${ctx.storedFileNote})` : '';
    console.log(`FAIL cleanup: ${redact(cleanupProblems.join('; '))}${note}`);
  }

  if (ctx.tempDir) {
    if (opts.keepTemp) {
      console.log(`INFO temp dir kept (--keep-temp): ${ctx.tempDir}`);
    } else {
      let removed = false;
      for (let attempt = 0; attempt < 5 && !removed; attempt += 1) {
        try {
          fs.rmSync(ctx.tempDir, { recursive: true, force: true });
          removed = true;
        } catch (err) {
          if (attempt === 4) shutdownProblems.push(`temp dir not removed: ${err.message}`);
          else await sleep(1000);
        }
      }
    }
  }
  if (shutdownProblems.length === 0) {
    outcomes.push({ name: 'shutdown', status: 'PASS' });
    console.log(`PASS shutdown (${Date.now() - shutdownStarted} ms)`);
  } else {
    outcomes.push({ name: 'shutdown', status: 'FAIL' });
    console.log(`FAIL shutdown: ${redact(shutdownProblems.join('; '))}`);
  }
}

// Cleanup part 1: runs while the backend is still up. Returns the problems found.
async function apiCleanup(ctx, opts) {
  const problems = [];
  if (!ctx.jobId) return problems;
  if (!ctx.backend || ctx.backend.exited) {
    problems.push('backend not running; API video deletion was not attempted');
    return problems;
  }
  if (!ctx.tokens.admin) {
    problems.push('admin token not available; API video deletion was not attempted');
    return problems;
  }
  const deadline = Date.now() + 60000;
  let res;
  for (;;) {
    res = await call('DELETE', `http://127.0.0.1:${opts.backendPort}/api/analyses/${enc(ctx.jobId)}/video`, {
      token: ctx.tokens.admin
    });
    if (res.status !== 409 || Date.now() >= deadline) break;
    await sleep(2000);
  }
  if (res.status !== 200) {
    problems.push(`DELETE /api/analyses/:id/video: ${describeResponse(res)}`);
  } else if (res.data.deleted !== true) {
    problems.push(`DELETE returned deleted=${res.data.deleted} already_absent=${res.data.already_absent}`);
  }
  return problems;
}

// Shutdown part 1: stop the children, check the ports of the services this run proved to be its own, and compare
// the protected-file hashes. A foreign listener on a port is never blamed on this run.
async function stopServices(ctx, opts) {
  const problems = [];
  for (const svc of children) {
    await stopChild(svc);
  }
  if (ctx.ai && ctx.ai.owned && (await portOpen(opts.aiPort))) {
    problems.push(`port ${opts.aiPort} still open after stopping the AI service`);
  }
  if (ctx.backend && ctx.backend.owned && (await portOpen(opts.backendPort))) {
    problems.push(`port ${opts.backendPort} still open after stopping the backend`);
  }
  if (ctx.protectedBefore) {
    const after = hashProtectedFiles();
    for (const rel of PROTECTED_FILES) {
      if (after[rel] !== ctx.protectedBefore[rel]) problems.push(`protected file changed during the run: ${rel}`);
    }
  }
  return problems;
}

// Cleanup part 2: after the services are stopped. Removes the run's stored upload only if the API did not, only
// that exact file, and only while its SHA-256 still matches the clip. Then compares the uploads listing.
async function finishUploads(ctx) {
  const problems = [];
  if (ctx.storedFile && fs.existsSync(ctx.storedFile)) {
    problems.push("the run's stored upload still existed after the API cleanup");
    const outcome = await removeRunUpload(ctx);
    problems.push(
      outcome.removed
        ? `it was then removed by the smoke test after ${outcome.attempts} attempt(s)`
        : `it was NOT removed and remains in ai-service/uploads (${outcome.error})`
    );
  }
  if (ctx.uploadsBefore) {
    const after = listUploads();
    if (listingKey(after) !== listingKey(ctx.uploadsBefore)) {
      problems.push(`ai-service/uploads listing differs from the listing before the run (${describeListingDiff(ctx.uploadsBefore, after)})`);
    }
  }
  return problems;
}

async function removeRunUpload(ctx) {
  const file = ctx.storedFile;
  const hash = safeHash(file);
  if (hash === null) return { removed: false, attempts: 0, error: 'its hash could not be read, so it was not deleted' };
  if (hash !== ctx.clipHash) return { removed: false, attempts: 0, error: 'its SHA-256 no longer matches the clip, so it was not deleted' };
  let lastError = 'unknown error';
  for (let attempt = 1; attempt <= UPLOAD_REMOVE_ATTEMPTS; attempt += 1) {
    try {
      fs.unlinkSync(file);
      return { removed: true, attempts: attempt };
    } catch (err) {
      if (err.code === 'ENOENT') return { removed: true, attempts: attempt };
      lastError = err.code || err.message;
    }
    if (attempt < UPLOAD_REMOVE_ATTEMPTS) await sleep(UPLOAD_REMOVE_DELAY_MS);
  }
  return { removed: false, attempts: UPLOAD_REMOVE_ATTEMPTS, error: `${lastError} after ${UPLOAD_REMOVE_ATTEMPTS} attempts` };
}

// Ctrl+C, SIGTERM or SIGHUP: the waits stop at their next check, cleanup and shutdown still run. A second signal
// kills the children at once and exits. Cleanup and shutdown are then skipped, and nothing is deleted.
function forceStop(signal) {
  console.log(`${signal} received again: forcing exit. Cleanup and shutdown are skipped.`);
  for (const svc of children) {
    if (svc.child.pid === undefined || svc.exited) continue;
    if (IS_WIN) {
      spawnSync('taskkill', ['/pid', String(svc.child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      try {
        svc.child.kill('SIGKILL');
      } catch {
        // already gone
      }
    }
  }
  if (activeCtx && activeCtx.tempDir) console.log(`temp dir left in place: ${activeCtx.tempDir}`);
  if (activeCtx && activeCtx.storedFile && fs.existsSync(activeCtx.storedFile)) {
    console.log(`the run's upload was left in place, not deleted: ${activeCtx.storedFile}`);
  }
  process.exit(130);
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    if (interrupted) {
      forceStop(signal);
    } else {
      interrupted = true;
      console.log(`${signal} received: stopping after the current wait. Send it again to force exit.`);
    }
  });
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.log(`FAIL unexpected: ${redact(err && err.message)}`);
    process.exit(1);
  }
);
