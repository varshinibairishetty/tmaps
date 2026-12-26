// backend/services/assessmentService.js
//
// T5.2 (decisions D40–D44): builds one RiskAssessment record for a successful analysis job.
// PURE: no database, no file or network I/O. The caller loads the job, location and weather record
// and stores the returned record through assessmentRepository.insertAssessmentForJob().
//
// Components (docs/AI_AND_RISK_METHODOLOGY.md §3.1 and §4):
//   T  Rt of the job's latest frame, from trafficSubindexT(job.result). Observed.
//   W  weatherSubindexW(weather record) from the weather record of the same run. Retrieved context.
//   H  an accident history level passed in by the caller. None is available since D96 (feature removed, to be
//      rebuilt), so H is missing with its reason.
// The index numbers come only from computeRiskIndex(); this module adds no weights, tiers or rounding.

const { trafficSubindexT, computeRiskIndex } = require('../utils/riskIndex');
const { weatherSubindexW } = require('./weatherService');

const H_MISSING_REASON = 'historical_context_not_available';
const NO_LOCATION_REASON = 'no_location';
const NO_WEATHER_RECORD_REASON = 'weather_record_unavailable';

/**
 * @param {{job: object, weatherRecord?: object|null, location?: object|null, history?: object|null, now?: Date|string|number}} input
 *   job: the API job from analysisRepository.getJob (status 'succeeded', with result and video).
 *   weatherRecord: the record from weatherRepository.getWeatherRecord, or null.
 *   location: the full record from locationRepository.getLocation, or null (no location, D42).
 *   history: { value, ...details } or { value: null, reason }, or null (H missing).
 *   now: clock for created_at (default: current time).
 * @returns {object} The record for insertAssessmentForJob. score and category are null when T is missing.
 *   category is the DB form: null when there is no score (the table stores NULL, not 'Insufficient data').
 */
function buildAssessment({ job, weatherRecord = null, location = null, history = null, now } = {}) {
  if (!job || typeof job !== 'object' || typeof job.id !== 'string') {
    throw new Error('buildAssessment needs a job with an id');
  }
  const nowDate = now instanceof Date ? now : (now === undefined || now === null ? new Date() : new Date(now));
  const createdAt = nowDate.toISOString();

  // T: video Rt (required for a score).
  const t = trafficSubindexT(job.result);
  const missingInputs = [];
  if (t.value === null) {
    missingInputs.push({ input: 'T', reasons: [t.missing_reason] });
  }

  // W: weather of the same run.
  let w;
  let wMissing = null;
  if (!location) {
    wMissing = [NO_LOCATION_REASON];
  } else if (!weatherRecord) {
    wMissing = [NO_WEATHER_RECORD_REASON];
  } else {
    const wResult = weatherSubindexW(weatherRecord);
    if (wResult.value === null) {
      wMissing = wResult.missing_inputs;
    } else {
      w = { value: wResult.value, source: 'retrieved_context' };
    }
  }
  if (wMissing !== null) {
    missingInputs.push({ input: 'W', reasons: wMissing });
  }

  // H: accident history. Missing, never 0, when there is no data.
  const hAvailable = !!history && Number.isFinite(history.value);
  const hReason = (history && history.reason) || H_MISSING_REASON;
  if (!hAvailable) {
    missingInputs.push({ input: 'H', reasons: [hReason] });
  }

  const idx = computeRiskIndex({
    T: t.value === null ? null : { value: t.value, source: 'observed' },
    W: w === undefined ? null : w,
    H: hAvailable ? { value: history.value, source: 'reference_statistics' } : null
  });

  const frames = job.result && Number.isFinite(job.result.frames_processed) ? job.result.frames_processed : null;

  return {
    analysis_job_id: job.id,
    location_id: location ? location.id : null,
    score: idx.score,
    category: idx.score === null ? null : idx.category,
    label: idx.label,
    inputs: idx.inputs,
    factors: idx.factors,
    completeness_pct: idx.completeness_pct,
    missing_inputs: missingInputs,
    method_version: idx.method_version,
    sources: {
      T: {
        kind: 'observed',
        analysis_job_id: job.id,
        frames_processed: frames,
        missing_reason: t.missing_reason
      },
      W: {
        kind: 'retrieved_context',
        weather_record_id: weatherRecord ? weatherRecord.id : null,
        provider: weatherRecord ? weatherRecord.provider : null,
        observed_time: weatherRecord ? (weatherRecord.observed_time ?? null) : null,
        freshness: weatherRecord ? (weatherRecord.freshness ?? null) : null,
        time_basis: weatherRecord && weatherRecord.variables ? (weatherRecord.variables.time_basis ?? null) : null
      },
      H: hAvailable ? { kind: 'reference_statistics', ...history } : { kind: 'missing', reason: hReason },
      demo: idx.demo,
      source: idx.source
    },
    location_provenance: location
      ? JSON.stringify({
        location_id: location.id,
        coordinate_source: location.coordinate_source ?? null,
        coordinate_precision: location.coordinate_precision ?? null,
        verified: location.verified === true
      })
      : null,
    created_at: createdAt
  };
}

module.exports = {
  buildAssessment,
  H_MISSING_REASON,
  NO_LOCATION_REASON,
  NO_WEATHER_RECORD_REASON
};
