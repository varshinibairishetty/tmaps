// backend/utils/riskIndex.js
//
// Provisional Risk Index (ADR-5, T5.1). Pure module: no I/O, no database, no network.
//
//   pri-2 (D99, 2026-12-21):
//   base = (0.60·T + 0.40·H) / (sum of the available base weights)   H missing -> base = T
//   R    = min(100, base + 0.25·W)                                    W missing -> nothing added
//   (pri-1 was R = Σ wᵢ·xᵢ / Σ wᵢ with 0.45 / 0.25 / 0.30.)
//
// T (traffic sub-index, Rt from the analysed video) is required (D4).
// W and H are precomputed by the caller (weather and accident sub-indices are
// owned by T4.1/T4.2/T5.2 and are NOT derived here).
//
// Label on every result: "Provisional Risk Index — not a validated accident probability".
// This is a decision-support heuristic, not a validated accident probability.

const { calculateRisk, getRiskCategory } = require('./riskCalculator');
const {
  WEIGHTS,
  W_ADDON,
  MAX_POINTS,
  LABEL,
  METHOD_VERSION,
  INSUFFICIENT_DATA_CATEGORY,
} = require('../config/riskConfig');

const COMPONENT_KEYS = ['T', 'W', 'H'];

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Traffic sub-index T = Rt of the analysed video (calculateRisk score).
 * Returns a value only when the detection result has at least one frame and the
 * latest frame's vehicle_count is a finite number >= 0 (calculateRisk reads that frame).
 * Anything else is missing (value null with a reason). Never 0 for absent data.
 *
 * @param {Object} detectionResult - AI-service detection result ({ summary, frames })
 * @returns {{ value: number|null, missing_reason: string|null, details: Object|null }}
 */
function trafficSubindexT(detectionResult) {
  if (!detectionResult || typeof detectionResult !== 'object') {
    return { value: null, missing_reason: 'no_detection_result', details: null };
  }

  const frames = Array.isArray(detectionResult.frames) ? detectionResult.frames : [];
  if (frames.length === 0) {
    return { value: null, missing_reason: 'no_frames', details: null };
  }

  const latestFrame = frames[frames.length - 1];
  const latestCount = latestFrame && typeof latestFrame === 'object'
    ? latestFrame.vehicle_count
    : undefined;
  if (!isFiniteNumber(latestCount)) {
    return { value: null, missing_reason: 'latest_frame_vehicle_count_not_numeric', details: null };
  }
  if (latestCount < 0) {
    return { value: null, missing_reason: 'latest_frame_vehicle_count_negative', details: null };
  }

  const result = calculateRisk(detectionResult);
  if (!isFiniteNumber(result.score) || result.score < 0 || result.score > 100) {
    return { value: null, missing_reason: 'rt_not_finite_or_out_of_range', details: null };
  }

  return { value: result.score, missing_reason: null, details: result.details };
}

/**
 * Normalises one component. A component is available only if its value is a
 * finite number within 0-100. Accepts a plain number or { value, source }.
 * Returns null when missing (never coerced to 0).
 */
function normaliseComponent(raw) {
  let value = raw;
  let source = null;
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    value = raw.value;
    source = typeof raw.source === 'string' ? raw.source : null;
  }
  if (!isFiniteNumber(value) || value < 0 || value > 100) {
    return null;
  }
  return { value, source };
}

/**
 * Computes the Provisional Risk Index from precomputed components.
 *
 * @param {{ T?: number|{value,source}|null, W?: number|{value,source}|null, H?: number|{value,source}|null }} components
 * @returns {Object} score, category, label, inputs, weights_used, factors,
 *   completeness_pct, missing_inputs, method_version, source, demo
 */
function computeRiskIndex(components) {
  const input = components || {};
  const normalised = {};
  const missingInputs = [];
  for (const key of COMPONENT_KEYS) {
    normalised[key] = normaliseComponent(input[key]);
    if (!normalised[key]) missingInputs.push(key);
  }

  const availableKeys = COMPONENT_KEYS.filter((key) => normalised[key] !== null);
  const baseKeys = availableKeys.filter((key) => key !== 'W'); // T and H form the base
  const availableBaseWeight = baseKeys.reduce((sum, key) => sum + WEIGHTS[key], 0);
  const totalMax = COMPONENT_KEYS.reduce((sum, key) => sum + MAX_POINTS[key], 0);
  const availableMax = availableKeys.reduce((sum, key) => sum + MAX_POINTS[key], 0);
  const completenessPct = Math.round((availableMax / totalMax) * 100);

  const demo = availableKeys.some((key) => normalised[key].source === 'demo');
  const source = demo ? 'demo' : 'observed_or_derived';

  const inputs = {};
  for (const key of COMPONENT_KEYS) {
    inputs[key] = normalised[key] ? normalised[key].value : null;
  }

  const base = {
    label: LABEL,
    inputs,
    completeness_pct: completenessPct,
    missing_inputs: missingInputs,
    method_version: METHOD_VERSION,
    source,
    demo,
  };

  // T is required: without it no score is produced.
  if (!normalised.T) {
    return {
      score: null,
      category: INSUFFICIENT_DATA_CATEGORY,
      ...base,
      weights_used: {},
      factors: [],
    };
  }

  const weights_used = {};
  const factors = [];
  for (const key of availableKeys) {
    const weight = key === 'W' ? W_ADDON : WEIGHTS[key] / availableBaseWeight;
    const value = normalised[key].value;
    const contribution = weight * value;
    weights_used[key] = weight;
    factors.push({ input: key, value, weight, contribution });
  }

  // Exact-midpoint rounding. The weights are whole hundredths (60/40 and 25), so
  // base = Σ wInt·x / Σ wInt over T and H, and the weather add-on is 25·W / 100. The sum is
  // trimmed to 9 decimal places to remove binary floating-point error, so an exact x.5 cannot
  // become x.4999… and round down. It is capped at 100, then rounded half-up before tiering (D3).
  let numerator = 0;
  let denominator = 0;
  for (const key of baseKeys) {
    const wInt = Math.round(WEIGHTS[key] * 100);
    numerator += wInt * normalised[key].value;
    denominator += wInt;
  }
  const weatherAdd = normalised.W ? (Math.round(W_ADDON * 100) * normalised.W.value) / 100 : 0;
  const trimmed = Number((numerator / denominator + weatherAdd).toFixed(9));
  const score = Math.round(Math.min(100, trimmed));

  return {
    score,
    category: getRiskCategory(score),
    ...base,
    weights_used,
    factors,
  };
}

module.exports = {
  trafficSubindexT,
  computeRiskIndex,
};
