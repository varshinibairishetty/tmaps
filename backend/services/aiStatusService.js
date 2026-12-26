// backend/services/aiStatusService.js
//
// T3.8 (D60): service and model status. The backend calls the AI service GET /health and returns a
// sanitised summary for GET /api/system/status. The response never contains a host, port, URL, path or
// error text. Details go to the server log only (PLATFORM.md, error and health policy, T3.7).
//
// Readiness (model.ready):
//   true   HTTP 200, JSON object, status 'ok' and model_loaded === true
//   false  HTTP 200, JSON object, status 'degraded' and model_loaded === false
//   null   everything else: unreachable, timeout, http_error, bad_response.
//          Socket or backend connectivity never sets ready.
//
// Cache: the last real check (success or failure) is kept in memory for CACHE_TTL_MS (15 s).
// Concurrent callers share one in-flight check. An expired result is never served, and a failed refresh
// returns the failure, not an older success. There is no background polling.
//
// Config:
//   AI_SERVICE_URL   Existing env. Default http://localhost:8000. Trailing slashes are stripped.
//   The check timeout is fixed at CHECK_TIMEOUT_MS (3 s). No new env var.

const logger = require('../utils/logger');

const DEFAULT_AI_SERVICE_URL = 'http://localhost:8000';
const HEALTH_PATH = '/health';
const CHECK_TIMEOUT_MS = 3000;
const CACHE_TTL_MS = 15000;
// Server-side log only: diagnostic detail is capped at this length.
const MAX_LOG_DETAIL = 300;

const AI_STATUS = Object.freeze({
  OK: 'ok',
  DEGRADED: 'degraded',
  UNREACHABLE: 'unreachable',
  TIMEOUT: 'timeout',
  HTTP_ERROR: 'http_error',
  BAD_RESPONSE: 'bad_response'
});

// Last real check: { checkedAt: ms, result: { ai_service, model } }.
let cache = null;
// Shared promise for the check that is currently running, or null.
let inFlight = null;

function resolveAiServiceUrl() {
  const raw = typeof process.env.AI_SERVICE_URL === 'string' ? process.env.AI_SERVICE_URL.trim() : '';
  return (raw || DEFAULT_AI_SERVICE_URL).replace(/\/+$/, '');
}

/** Server-side log detail only: name and message, capped. Never returned to the API. */
function errorDetail(err) {
  const name = err && typeof err.name === 'string' ? err.name : 'Error';
  const message = err && typeof err.message === 'string' ? err.message : String(err);
  const text = `${name}: ${message}`;
  return text.length > MAX_LOG_DETAIL ? `${text.slice(0, MAX_LOG_DETAIL)}...` : text;
}

/** File name only: strips any directory part, for either path separator. */
function modelNameOnly(value) {
  if (typeof value !== 'string') return null;
  const parts = value.split(/[\\/]/).filter((part) => part.length > 0);
  return parts.length > 0 ? parts[parts.length - 1] : null;
}

function failureResult(status, httpStatus, latencyMs) {
  return {
    ai_service: {
      status,
      http_status: httpStatus,
      latency_ms: latencyMs,
      reported_at: null
    },
    model: { ready: null, name: null }
  };
}

/**
 * Classifies a received HTTP response. Pure: no I/O, never throws.
 * @param {number} httpStatus
 * @param {string} text   Raw response body.
 * @param {number} latencyMs
 */
function classifyResponse(httpStatus, text, latencyMs) {
  if (httpStatus < 200 || httpStatus > 299) {
    return failureResult(AI_STATUS.HTTP_ERROR, httpStatus, latencyMs);
  }
  if (httpStatus !== 200) {
    return failureResult(AI_STATUS.BAD_RESPONSE, httpStatus, latencyMs);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return failureResult(AI_STATUS.BAD_RESPONSE, httpStatus, latencyMs);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return failureResult(AI_STATUS.BAD_RESPONSE, httpStatus, latencyMs);
  }

  const reportedAt = typeof parsed.timestamp === 'string' ? parsed.timestamp : null;
  const status = parsed.status;
  const loaded = parsed.model_loaded;

  // status and model_loaded must agree, and status must be one of the two known values.
  const valid = typeof loaded === 'boolean'
    && (status === AI_STATUS.OK || status === AI_STATUS.DEGRADED)
    && (status === AI_STATUS.OK) === loaded;
  if (!valid) {
    return {
      ai_service: { status: AI_STATUS.BAD_RESPONSE, http_status: httpStatus, latency_ms: latencyMs, reported_at: reportedAt },
      model: { ready: null, name: null }
    };
  }

  return {
    ai_service: { status, http_status: httpStatus, latency_ms: latencyMs, reported_at: reportedAt },
    model: { ready: loaded, name: modelNameOnly(parsed.model_name) }
  };
}

/**
 * Makes one real check against AI GET /health. It never throws for network, timeout or body problems.
 * @returns {Promise<{checkedAt: number, result: object}>}
 */
async function performCheck(now) {
  const checkedAt = now();
  const started = Date.now();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, CHECK_TIMEOUT_MS);

  let httpStatus = null;
  let text = null;
  try {
    const res = await fetch(`${resolveAiServiceUrl()}${HEALTH_PATH}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });
    httpStatus = res.status;
    text = await res.text();
  } catch (err) {
    const latencyMs = Date.now() - started;
    clearTimeout(timer);
    if (timedOut) {
      logger.warn('AI_STATUS', 'AI service status check timed out', { latency_ms: latencyMs, detail: errorDetail(err) });
      return { checkedAt, result: failureResult(AI_STATUS.TIMEOUT, httpStatus, latencyMs) };
    }
    if (httpStatus !== null) {
      logger.warn('AI_STATUS', 'AI service response body could not be read', { http_status: httpStatus, detail: errorDetail(err) });
      return { checkedAt, result: failureResult(AI_STATUS.BAD_RESPONSE, httpStatus, latencyMs) };
    }
    logger.warn('AI_STATUS', 'AI service unreachable', { detail: errorDetail(err) });
    return { checkedAt, result: failureResult(AI_STATUS.UNREACHABLE, null, latencyMs) };
  }
  clearTimeout(timer);

  const latencyMs = Date.now() - started;
  const result = classifyResponse(httpStatus, text, latencyMs);
  if (result.ai_service.status !== AI_STATUS.OK && result.ai_service.status !== AI_STATUS.DEGRADED) {
    logger.warn('AI_STATUS', `AI service status check: ${result.ai_service.status}`, {
      http_status: httpStatus,
      latency_ms: latencyMs
    });
  }
  return { checkedAt, result };
}

function isFresh(entry, nowMs) {
  const age = nowMs - entry.checkedAt;
  return age >= 0 && age < CACHE_TTL_MS;
}

function buildBody(entry, { cached, nowMs }) {
  return {
    checked_at: new Date(entry.checkedAt).toISOString(),
    cached,
    age_ms: cached ? nowMs - entry.checkedAt : 0,
    backend: { status: 'ok' },
    ai_service: { ...entry.result.ai_service },
    model: { ...entry.result.model }
  };
}

/**
 * Returns the sanitised AI service and model status.
 * @param {{now?: () => number}} [options] `now` returns epoch milliseconds (injectable for tests).
 * @returns {Promise<object>} { checked_at, cached, age_ms, backend, ai_service, model }
 */
async function getSystemStatus({ now = Date.now } = {}) {
  const nowMs = now();
  if (cache && isFresh(cache, nowMs)) {
    return buildBody(cache, { cached: true, nowMs });
  }

  if (!inFlight) {
    inFlight = performCheck(now)
      .then((entry) => {
        cache = entry;
        return entry;
      })
      .finally(() => {
        inFlight = null;
      });
  }
  const entry = await inFlight;
  return buildBody(entry, { cached: false, nowMs: entry.checkedAt });
}

/** Test-only: clears the cached result and any in-flight check. */
function _resetCacheForTests() {
  cache = null;
  inFlight = null;
}

module.exports = {
  getSystemStatus,
  _resetCacheForTests,
  AI_STATUS,
  CACHE_TTL_MS,
  CHECK_TIMEOUT_MS
};
