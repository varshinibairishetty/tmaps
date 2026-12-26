// backend/config/riskConfig.js
//
// Single source of configuration for the risk tiers, the Provisional Risk Index
// weights (pri-2 since D99) and the mandatory label. Mirrored (tiers only) in
// ai-service/risk_calculator.py; keep both in sync and update
// docs/AI_AND_RISK_METHODOLOGY.md in the same task.

/**
 * Provisional Risk Index weights, method pri-2 (owner decision D99, 2026-12-21).
 * D4 still holds: T is required; W and H are optional.
 *
 *   base   = (0.60·T + 0.40·H) / (sum of the base weights available)   (H missing -> base = T)
 *   extra  = 0.25·W                                                    (W missing -> nothing added)
 *   R      = min(100, base + extra)
 *
 * Weather is an add-on: bad weather raises the score by up to 25 points; clear weather (W = 0) no
 * longer holds a quarter of the score at zero. pri-1 (0.45/0.25/0.30, all renormalised) is kept in
 * saved assessments as they were.
 */
const WEIGHTS = Object.freeze({
  T: 0.60,
  H: 0.40,
});

/** Weather add-on: points added = W_ADDON × W (W is 0-100, so at most 25 points). */
const W_ADDON = 0.25;

/** Maximum points each input can supply; completeness_pct = available maximum / total maximum. */
const MAX_POINTS = Object.freeze({ T: 60, H: 40, W: 25 });

/**
 * One tier table (D3). `below` is an upper-exclusive bound: a score is in the
 * first tier whose `below` is greater than the score. The last tier has
 * `below: null` (no upper bound), which covers 85-100.
 *   Low 0-34 | Medium 35-66 | High 67-84 | Critical 85-100
 */
const TIERS = Object.freeze([
  Object.freeze({ category: 'Low', below: 35 }),
  Object.freeze({ category: 'Medium', below: 67 }),
  Object.freeze({ category: 'High', below: 85 }),
  Object.freeze({ category: 'Critical', below: null }),
]);

/** Mandatory label wherever a Provisional Risk Index score appears (AGENTS.md §4). */
const LABEL = 'Provisional Risk Index — not a validated accident probability';

/** Version recorded with every index result. */
const METHOD_VERSION = 'pri-2';

/** Category used when the required input T is missing (no score is produced). */
const INSUFFICIENT_DATA_CATEGORY = 'Insufficient data';

module.exports = Object.freeze({
  WEIGHTS,
  W_ADDON,
  MAX_POINTS,
  TIERS,
  LABEL,
  METHOD_VERSION,
  INSUFFICIENT_DATA_CATEGORY,
});
