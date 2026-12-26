// backend/services/analysisJobService.js
//
// Analysis jobs (T3.4, ADR-3). The backend queues an uploaded video, calls the AI service
// POST /detect for it, and stores the real response. It writes no detection file. After a successful job it
// stores one weather record (T4.1) and one RiskAssessment (T5.2); the index itself is computed by
// backend/utils/riskIndex.js through assessmentService. T5.3: a newly created High or Critical assessment
// also gets one alert (alertRepository), in its own error handling.
//
// Config:
//   AI_SERVICE_URL   Existing env. Default http://localhost:8000.
//   AI_TIMEOUT_MS    Read on every run. Positive integer; anything else uses the default 300000.
//   FRAME_INTERVAL and MAX_FRAMES are fixed here (owner decision, 2026-12-09).
//
// Queue: an in-process FIFO, one job at a time, started with setImmediate.
// Status changes go to the emitter set with setEmitter(); the payload has only job_id, status and updated_at.

const path = require('path');
const analysisRepository = require('../repositories/analysisRepository');
const locationRepository = require('../repositories/locationRepository');
const weatherRepository = require('../repositories/weatherRepository'); // T4.1
const areaHistoryService = require('./areaHistoryService'); // D97
const weatherService = require('./weatherService'); // T4.1
const assessmentService = require('./assessmentService'); // T5.2 (D44)
const assessmentRepository = require('../repositories/assessmentRepository'); // T5.2 (D43)
const alertRepository = require('../repositories/alertRepository'); // T5.3 (D45)
const logger = require('../utils/logger');

const FRAME_INTERVAL = 5;
const MAX_FRAMES = 200;
const DEFAULT_AI_TIMEOUT_MS = 300000;
const AI_ENDPOINT = '/detect';
const DEFAULT_AI_SERVICE_URL = 'http://localhost:8000';
const INTERRUPTED_MESSAGE = 'Interrupted by backend restart';
// Server-side log only: the diagnostic detail is capped at this length before it is logged.
const MAX_DETAIL_LENGTH = 1000;

/**
 * Public error_summary texts (T3.7). These are the only failure texts the API returns.
 * They carry no server detail: no paths, hosts, ports, stack traces or AI response text.
 * The full diagnostic goes to the server log only, prefixed with the job ID.
 */
const PUBLIC_ERROR_MESSAGES = Object.freeze({
  AI_DECODE_422: 'The video could not be decoded by the AI service (HTTP 422). Check that it is a valid, uncorrupted .mp4, .avi or .mov file.',
  AI_NOT_FOUND_404: 'The AI service could not find the stored video (HTTP 404).',
  AI_UNAVAILABLE_503: 'The AI service is unavailable: the detection model is not loaded (HTTP 503).',
  AI_HTTP_ERROR: (status) => `The AI service returned an error (HTTP ${status}).`,
  AI_TIMEOUT: (timeoutMs) => `The AI service did not respond within ${timeoutMs} ms.`,
  AI_UNREACHABLE: 'The AI service could not be reached.',
  AI_INVALID_RESPONSE: 'The AI service returned an invalid response.',
  INTERNAL: 'Internal error while processing the analysis job.'
});

let emitter = null;
const queue = [];
let draining = false;
let idleWaiters = [];

function nowIso() {
  return new Date().toISOString();
}

/** Caps a diagnostic string for the server log. */
function capDetail(text) {
  const s = String(text);
  return s.length > MAX_DETAIL_LENGTH ? `${s.slice(0, MAX_DETAIL_LENGTH)}...` : s;
}

function errorMessage(err) {
  return err && typeof err.message === 'string' ? err.message : String(err);
}

/** Public message for a non-2xx AI status. Only the numeric status is used. */
function publicMessageForHttpStatus(status) {
  if (status === 422) return PUBLIC_ERROR_MESSAGES.AI_DECODE_422;
  if (status === 404) return PUBLIC_ERROR_MESSAGES.AI_NOT_FOUND_404;
  if (status === 503) return PUBLIC_ERROR_MESSAGES.AI_UNAVAILABLE_503;
  return PUBLIC_ERROR_MESSAGES.AI_HTTP_ERROR(status);
}

/** @returns {number} AI_TIMEOUT_MS from the environment (positive integer), else the default. */
function resolveAiTimeoutMs() {
  const raw = typeof process.env.AI_TIMEOUT_MS === 'string' ? process.env.AI_TIMEOUT_MS.trim() : '';
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  return DEFAULT_AI_TIMEOUT_MS;
}

function resolveAiServiceUrl() {
  const raw = typeof process.env.AI_SERVICE_URL === 'string' ? process.env.AI_SERVICE_URL.trim() : '';
  return (raw || DEFAULT_AI_SERVICE_URL).replace(/\/+$/, '');
}

/**
 * Sets the function that receives status changes: fn({ job_id, status, updated_at }).
 * Pass null to stop emitting.
 */
function setEmitter(fn) {
  emitter = typeof fn === 'function' ? fn : null;
}

/** @returns {Function|null} The current emitter, so a caller can restore it. */
function getEmitter() {
  return emitter;
}

function emitStatus(jobId, status, updatedAt) {
  if (!emitter) return;
  try {
    emitter({ job_id: jobId, status, updated_at: updatedAt });
  } catch (err) {
    logger.error('ANALYSIS', `Status emit failed for job ${jobId}: ${errorMessage(err)}`);
  }
}

function notifyIdle() {
  if (draining || queue.length > 0) return;
  const waiters = idleWaiters;
  idleWaiters = [];
  for (const resolve of waiters) resolve();
}

/**
 * Resolves when the queue is empty and no job is running. Intended for tests.
 * @returns {Promise<void>}
 */
function waitForIdle() {
  if (!draining && queue.length === 0) return Promise.resolve();
  return new Promise((resolve) => idleWaiters.push(resolve));
}

function enqueue(jobId) {
  queue.push(jobId);
  if (!draining) {
    draining = true;
    setImmediate(drain);
  }
}

async function drain() {
  while (queue.length > 0) {
    const jobId = queue.shift();
    try {
      await runJob(jobId);
    } catch (err) {
      // runJob handles its own errors; this guard keeps the queue alive if something unexpected escapes.
      logger.error('ANALYSIS', `Unexpected worker error for job ${jobId}: ${errorMessage(err)}`);
    }
  }
  draining = false;
  notifyIdle();
}

/**
 * Calls the AI service once. Resolves with { ok: true, result } or
 * { ok: false, error, detail }: error is the public message, detail is server-side diagnostics only. Never throws.
 */
async function callAiService(storagePath, timeoutMs) {
  const url = `${resolveAiServiceUrl()}${AI_ENDPOINT}`;
  const body = JSON.stringify({
    video_path: storagePath,
    frame_interval: FRAME_INTERVAL,
    max_frames: MAX_FRAMES
  });

  let status;
  let text;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(timeoutMs)
    });
    status = response.status;
    text = await response.text();
  } catch (err) {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return {
        ok: false,
        error: PUBLIC_ERROR_MESSAGES.AI_TIMEOUT(timeoutMs),
        detail: `timeout after ${timeoutMs} ms`
      };
    }
    return {
      ok: false,
      error: PUBLIC_ERROR_MESSAGES.AI_UNREACHABLE,
      detail: `fetch failed: ${errorMessage(err)}`
    };
  }

  if (status < 200 || status > 299) {
    let detail = text;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed.detail === 'string') detail = parsed.detail;
    } catch {
      // Not JSON: keep the response text as the detail.
    }
    return {
      ok: false,
      error: publicMessageForHttpStatus(status),
      detail: `AI HTTP ${status}: ${detail}`
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      error: PUBLIC_ERROR_MESSAGES.AI_INVALID_RESPONSE,
      detail: 'body is not valid JSON'
    };
  }

  const hasSummary = parsed && typeof parsed === 'object' && !Array.isArray(parsed.summary) &&
    parsed.summary !== null && typeof parsed.summary === 'object';
  const hasFrames = parsed && typeof parsed === 'object' && Array.isArray(parsed.frames);
  if (!hasSummary || !hasFrames) {
    return {
      ok: false,
      error: PUBLIC_ERROR_MESSAGES.AI_INVALID_RESPONSE,
      detail: "missing object 'summary' or array 'frames'"
    };
  }

  // The parsed response is stored as returned. Missing indicators stay null; nothing is invented.
  return {
    ok: true,
    result: {
      source: parsed.source,
      total_frames_in_video: parsed.total_frames_in_video,
      frames_processed: parsed.frames_processed,
      frame_interval: parsed.frame_interval,
      processing_time_sec: parsed.processing_time_sec,
      summary: parsed.summary,
      indicators: parsed.indicators === undefined ? null : parsed.indicators,
      frames: parsed.frames,
      traffic_counting: parsed.traffic_counting === undefined ? null : parsed.traffic_counting // signal boxes and counts
    }
  };
}

/**
 * Runs one queued job: queued -> running -> succeeded|failed. Never throws.
 * @param {string} jobId
 */
async function runJob(jobId) {
  const startedAt = nowIso();
  let started;
  try {
    started = analysisRepository.markRunning(jobId, startedAt);
  } catch (err) {
    logger.error('ANALYSIS', `Could not mark job ${jobId} running: ${errorMessage(err)}`);
    return;
  }
  if (!started) return;
  emitStatus(jobId, 'running', startedAt);

  let outcome;
  try {
    const storagePath = analysisRepository.getJobStoragePath(jobId);
    if (!storagePath) {
      outcome = { ok: false, error: PUBLIC_ERROR_MESSAGES.INTERNAL, detail: 'stored video path not found' };
    } else {
      outcome = await callAiService(storagePath, resolveAiTimeoutMs());
    }
  } catch (err) {
    outcome = { ok: false, error: PUBLIC_ERROR_MESSAGES.INTERNAL, detail: `unexpected error: ${errorMessage(err)}` };
  }

  const finishedAt = nowIso();
  let weatherRecordId = null; // T4.1: set after success; T5.2 links it through risk_assessments.sources_json.
  try {
    if (outcome.ok) {
      analysisRepository.markSucceeded(jobId, outcome.result, finishedAt);
      emitStatus(jobId, 'succeeded', finishedAt);
      // T4.1 (D35): one weather record when the job has a registry location. The job is already 'succeeded',
      // and this step has its own try/catch, so a weather failure never changes the job's status.
      try {
        weatherRecordId = (await recordWeatherForJob(jobId)).weather_record_id;
      } catch (err) {
        logger.error('WEATHER', `Weather step for job ${jobId} failed: ${capDetail(errorMessage(err))}`);
      }
      // T5.2 (D42-D44): one RiskAssessment per successful job. Its own try/catch (inside recordAssessmentForJob
      // and here) means an assessment failure can never change the job's 'succeeded' status.
      let assessment = null;
      try {
        assessment = recordAssessmentForJob(jobId, weatherRecordId);
      } catch (err) {
        logger.error('ASSESSMENT', `Assessment step for job ${jobId} failed: ${capDetail(errorMessage(err))}`);
      }
      // T5.3 (D3, D45): an alert only for an assessment created by this call (a repeat creates none).
      // Its own try/catch: an alert failure is logged under ALERT and never changes the job's status.
      if (assessment && assessment.created === true) {
        try {
          recordAlertForAssessment(assessment.assessment_id);
        } catch (err) {
          logger.error('ALERT', `Alert step for job ${jobId} failed: ${capDetail(errorMessage(err))}`);
        }
      }
    } else {
      // Server-side diagnostics only; the API stores and returns just outcome.error.
      logger.error('ANALYSIS', `Job ${jobId} failed: ${capDetail(outcome.detail)}`);
      analysisRepository.markFailed(jobId, outcome.error, finishedAt);
      emitStatus(jobId, 'failed', finishedAt);
    }
  } catch (err) {
    const message = PUBLIC_ERROR_MESSAGES.INTERNAL;
    logger.error('ANALYSIS', `Job ${jobId} could not be saved: ${capDetail(errorMessage(err))}`);
    try {
      analysisRepository.markFailed(jobId, message, nowIso());
      emitStatus(jobId, 'failed', nowIso());
    } catch (inner) {
      logger.error('ANALYSIS', `Job ${jobId} could not be marked failed: ${errorMessage(inner)}`);
    }
  }
}

/**
 * T4.1 (D35, D94): stores one record of the location's current weather for a job whose video has a registry location. Never throws.
 * No location: no fetch and no record. Location not in the registry: no fetch and no record.
 * @param {string} jobId
 * @returns {Promise<{weather_record_id: string|null, freshness?: string, reason?: string}>}
 */
async function recordWeatherForJob(jobId) {
  try {
    const job = analysisRepository.getJob(jobId);
    if (!job) return { weather_record_id: null, reason: 'job_not_found' };
    const locationId = job.video ? job.video.location_id : null;
    if (!locationId) return { weather_record_id: null, reason: 'no_location' };
    const location = locationRepository.getLocation(locationId);
    if (!location) return { weather_record_id: null, reason: 'location_not_found' };
    const record = await weatherService.fetchWeatherForRecording({
      latitude: location.latitude,
      longitude: location.longitude,
      recordedAt: new Date() // D94: the location's current weather, not the weather at the recording time
    });
    const weatherRecordId = weatherRepository.insertWeatherRecord(record);
    return { weather_record_id: weatherRecordId, freshness: record.freshness };
  } catch (err) {
    logger.error('WEATHER', `Weather record for job ${jobId} failed: ${capDetail(errorMessage(err))}`);
    return { weather_record_id: null, reason: 'error' };
  }
}

/**
 * T5.2 (D42–D44): builds and stores the RiskAssessment for a job. Never throws.
 * A failed job (status not 'succeeded') gets no assessment. A repeated call for the same job returns the
 * existing assessment id and inserts nothing (D43). A job with no registry location still gets an assessment
 * (location null; W and H missing, D42).
 * @param {string} jobId
 * @param {string|null} weatherRecordId The weather record of this run (from the T4.1 step), or null.
 * @returns {{assessment_id: string|null, created: boolean, reason?: string}}
 */
function recordAssessmentForJob(jobId, weatherRecordId) {
  try {
    const job = analysisRepository.getJob(jobId);
    if (!job) return { assessment_id: null, created: false, reason: 'job_not_found' };
    if (job.status !== 'succeeded') return { assessment_id: null, created: false, reason: 'job_not_succeeded' };

    const locationId = job.video ? job.video.location_id : null;
    const location = locationId ? locationRepository.getLocation(locationId) : null;
    const weatherRecord = weatherRecordId ? weatherRepository.getWeatherRecord(weatherRecordId) : null;

    // D97: accident history from the ward study (areaHistoryService). Missing when the ward count is not published.
    const history = areaHistoryService.getHistoryForLocation(locationId);

    const record = assessmentService.buildAssessment({ job, weatherRecord, location, history, now: new Date() });
    const stored = assessmentRepository.insertAssessmentForJob(record);
    return { assessment_id: stored.id, created: stored.created };
  } catch (err) {
    logger.error('ASSESSMENT', `Assessment for job ${jobId} failed: ${capDetail(errorMessage(err))}`);
    return { assessment_id: null, created: false, reason: 'error' };
  }
}

/**
 * T5.3 (D3, D45): builds the reasons for an alert from a saved assessment. Values are copied from the stored
 * assessment; nothing is recomputed. Missing inputs keep their stored reasons (for example
 * 'historical_context_not_available' for a location with no area history).
 * @param {object} assessment The API shape from assessmentRepository.getAssessment.
 * @returns {object[]} JSON-serialisable reasons.
 */
function buildAlertReasons(assessment) {
  const reasons = [];
  for (const factor of Array.isArray(assessment.factors) ? assessment.factors : []) {
    reasons.push({
      type: 'factor',
      input: factor.input ?? null,
      value: factor.value ?? null,
      weight: factor.weight ?? null,
      contribution: factor.contribution ?? null
    });
  }
  for (const missing of Array.isArray(assessment.missing_inputs) ? assessment.missing_inputs : []) {
    reasons.push({
      type: 'missing_input',
      input: missing.input ?? null,
      reasons: Array.isArray(missing.reasons) ? missing.reasons : []
    });
  }
  reasons.push({ type: 'label', text: assessment.label ?? null });
  reasons.push({
    type: 'score',
    score: assessment.score ?? null,
    category: assessment.category ?? null,
    method_version: assessment.method_version ?? null,
    completeness_pct: assessment.completeness_pct ?? null
  });
  return reasons;
}

/**
 * T5.3 (D3, D45): creates the alert for one saved assessment when its category is High or Critical.
 * Low, Medium, 'Insufficient data' (no score) and unknown assessments create nothing. A repeat returns the
 * existing alert (created false). Never throws: a failure is logged under 'ALERT' and reported in the result.
 * @param {string} assessmentId
 * @returns {{alert_id: string|null, created: boolean, reason?: string}}
 */
function recordAlertForAssessment(assessmentId) {
  try {
    const assessment = assessmentRepository.getAssessment(assessmentId);
    if (!assessment) return { alert_id: null, created: false, reason: 'assessment_not_found' };
    if (assessment.score === null || assessment.score === undefined) {
      return { alert_id: null, created: false, reason: 'no_score' };
    }
    if (!alertRepository.ALERT_CATEGORIES.includes(assessment.category)) {
      return { alert_id: null, created: false, reason: 'below_alert_category' };
    }

    const stored = alertRepository.createAlertForAssessment({
      assessment_id: assessment.id,
      location_id: assessment.location_id ?? null,
      category: assessment.category,
      reasons: buildAlertReasons(assessment),
      created_at: nowIso()
    });
    return stored.created
      ? { alert_id: stored.id, created: true }
      : { alert_id: stored.id, created: false, reason: 'already_exists' };
  } catch (err) {
    logger.error('ALERT', `Alert for assessment ${assessmentId} failed: ${capDetail(errorMessage(err))}`);
    return { alert_id: null, created: false, reason: 'error' };
  }
}

/**
 * Stores the video and queued job, emits 'queued', enqueues the job and returns it.
 * SG1 (D72): approach is the lane the video was recorded from. It is stored only with a locationId
 * (the route enforces this); null otherwise.
 * @param {{fileInfo: object, locationId: string|null, approach?: string|null, recordedAt: string|null, userId: string}} input
 * @returns {object} The API job (status 'queued').
 */
function createAnalysis({ fileInfo, locationId, approach, recordedAt, userId }) {
  const containerExt = path.extname(fileInfo.savedAs).toLowerCase();
  const { job } = analysisRepository.createVideoAndJob({
    video: {
      original_filename: fileInfo.filename,
      stored_filename: fileInfo.savedAs,
      storage_path: fileInfo.filepath,
      container_ext: containerExt,
      size_bytes: fileInfo.size,
      location_id: locationId || null,
      approach: locationId && approach ? approach : null,
      recorded_at: recordedAt || null,
      uploaded_by: userId
    },
    job: {
      config_json: {
        frame_interval: FRAME_INTERVAL,
        max_frames: MAX_FRAMES,
        ai_timeout_ms: resolveAiTimeoutMs(),
        ai_endpoint: AI_ENDPOINT
      },
      created_by: userId
    }
  });

  emitStatus(job.id, 'queued', job.created_at);
  enqueue(job.id);
  return analysisRepository.getJob(job.id);
}

/**
 * Startup recovery: marks every queued or running job failed. No retry.
 * @returns {number} How many jobs were marked failed.
 */
function recoverInterruptedJobs() {
  return analysisRepository.failInterruptedJobs(INTERRUPTED_MESSAGE, nowIso());
}

/** @returns {{items: object[], total: number}} */
function listAnalyses({ limit, offset }) {
  return analysisRepository.listJobs({ limit, offset });
}

/** @returns {object|null} The job with its result, or null. */
function getAnalysis(id) {
  return analysisRepository.getJob(id);
}

module.exports = {
  FRAME_INTERVAL,
  MAX_FRAMES,
  DEFAULT_AI_TIMEOUT_MS,
  INTERRUPTED_MESSAGE,
  PUBLIC_ERROR_MESSAGES,
  resolveAiTimeoutMs,
  setEmitter,
  getEmitter,
  createAnalysis,
  runJob,
  recordWeatherForJob,
  recordAssessmentForJob,
  recordAlertForAssessment,
  buildAlertReasons,
  recoverInterruptedJobs,
  listAnalyses,
  getAnalysis,
  waitForIdle
};
