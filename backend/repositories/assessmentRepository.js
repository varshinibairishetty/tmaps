// backend/repositories/assessmentRepository.js
//
// SQLite access for risk_assessments (T5.2, F7). Uses the existing table from migration 001; no schema change.
// Plain prepared statements. Ids are crypto.randomUUID(); timestamps are ISO-8601 UTC.
//
// Rules:
//   • One assessment per analysis job (D43), enforced here in code (check-then-insert in one transaction).
//   • The table stores category NULL when score is NULL (its CHECK allows only Low/Medium/High/Critical).
//     The API maps a NULL category to INSUFFICIENT_DATA_CATEGORY ("Insufficient data").
//   • JSON columns are parsed on read. location_provenance is JSON text, parsed on read too.

const crypto = require('crypto');
const { getDb } = require('../db');
const { INSUFFICIENT_DATA_CATEGORY } = require('../config/riskConfig');

const SELECT_COLUMNS = `
  id, analysis_job_id, location_id, score, category, label, inputs_json, factors_json,
  completeness_pct, missing_inputs_json, method_version, sources_json, location_provenance, created_at
`;

const INSERT_SQL = `
  INSERT INTO risk_assessments (id, analysis_job_id, location_id, score, category, label, inputs_json,
    factors_json, completeness_pct, missing_inputs_json, method_version, sources_json, location_provenance, created_at)
  VALUES (@id, @analysis_job_id, @location_id, @score, @category, @label, @inputs_json,
    @factors_json, @completeness_pct, @missing_inputs_json, @method_version, @sources_json, @location_provenance, @created_at)
`;

function parseJsonColumn(text) {
  if (text === null || text === undefined) return null;
  return JSON.parse(text);
}

/** Maps a row to the API shape. A NULL stored category becomes "Insufficient data"; label is always present. */
function mapRow(row) {
  return {
    id: row.id,
    analysis_job_id: row.analysis_job_id,
    location_id: row.location_id ?? null,
    score: row.score ?? null,
    category: row.category === null || row.category === undefined ? INSUFFICIENT_DATA_CATEGORY : row.category,
    label: row.label,
    inputs: parseJsonColumn(row.inputs_json),
    factors: parseJsonColumn(row.factors_json),
    completeness_pct: row.completeness_pct,
    missing_inputs: parseJsonColumn(row.missing_inputs_json),
    method_version: row.method_version,
    sources: parseJsonColumn(row.sources_json),
    location_provenance: parseJsonColumn(row.location_provenance),
    created_at: row.created_at
  };
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Stores the assessment for a job, or returns the existing one. Runs in one immediate transaction.
 * @param {object} record The output of assessmentService.buildAssessment().
 * @returns {{id: string, created: boolean}} created is false when the job already had an assessment (nothing inserted).
 * @throws {Error} When the record is missing its job id or a required field.
 */
function insertAssessmentForJob(record) {
  if (!record || typeof record !== 'object') throw new Error('Assessment record must be an object');
  if (!isNonEmptyString(record.analysis_job_id)) throw new Error('Assessment record needs analysis_job_id');
  if (!isNonEmptyString(record.label)) throw new Error('Assessment record needs label');
  if (!isNonEmptyString(record.method_version)) throw new Error('Assessment record needs method_version');
  if (!isNonEmptyString(record.created_at)) throw new Error('Assessment record needs created_at');
  if (typeof record.completeness_pct !== 'number') throw new Error('Assessment record needs completeness_pct');
  if (!Array.isArray(record.missing_inputs)) throw new Error('Assessment record needs missing_inputs');

  const db = getDb();
  const findStmt = db.prepare('SELECT id FROM risk_assessments WHERE analysis_job_id = ?');
  const insertStmt = db.prepare(INSERT_SQL);

  return db.transaction(() => {
    const existing = findStmt.get(record.analysis_job_id);
    if (existing) return { id: existing.id, created: false };

    const id = crypto.randomUUID();
    insertStmt.run({
      id,
      analysis_job_id: record.analysis_job_id,
      location_id: record.location_id ?? null,
      score: record.score ?? null,
      category: record.category ?? null,
      label: record.label,
      inputs_json: JSON.stringify(record.inputs ?? null),
      factors_json: JSON.stringify(record.factors ?? []),
      completeness_pct: record.completeness_pct,
      missing_inputs_json: JSON.stringify(record.missing_inputs),
      method_version: record.method_version,
      sources_json: JSON.stringify(record.sources ?? null),
      location_provenance: record.location_provenance ?? null,
      created_at: record.created_at
    });
    return { id, created: true };
  }).immediate();
}

/**
 * @param {string} id
 * @returns {object|null} The assessment in API shape, or null.
 */
function getAssessment(id) {
  const row = getDb().prepare(`SELECT ${SELECT_COLUMNS} FROM risk_assessments WHERE id = ?`).get(String(id));
  return row ? mapRow(row) : null;
}

/**
 * Provenance of an assessment, from sources_json.$.demo (D59). json_type is used so only a JSON boolean counts:
 * a string "true" or a number 1 is not a demo flag. Missing, null or invalid values are provenance_unknown.
 */
const FLAG_DEMO = "json_type(sources_json, '$.demo') = 'true'";
const FLAG_OBSERVED = "json_type(sources_json, '$.demo') = 'false'";
const FLAG_UNKNOWN = "COALESCE(json_type(sources_json, '$.demo'), '') NOT IN ('true', 'false')";
const ACTIVE_LOCATION_IDS_SQL = "SELECT id FROM locations WHERE status = 'active'";
const REGISTRY_LOCATION_IDS_SQL = 'SELECT id FROM locations';
const CATEGORIES = ['Low', 'Medium', 'High', 'Critical'];

/**
 * @param {{limit: number, offset: number, analysis_job_id?: string, location_id?: string, demo?: boolean}} options
 *   demo: true = demo flag exactly true; false = flag exactly false (observed only); undefined or null = no filter.
 * @returns {{items: object[], total: number}} Newest first.
 */
function listAssessments({ limit, offset, analysis_job_id: analysisJobId, location_id: locationId, demo } = {}) {
  const db = getDb();
  const where = [];
  const params = [];
  if (analysisJobId !== undefined && analysisJobId !== null) {
    where.push('analysis_job_id = ?');
    params.push(String(analysisJobId));
  }
  if (locationId !== undefined && locationId !== null) {
    where.push('location_id = ?');
    params.push(String(locationId));
  }
  if (demo === true) where.push(FLAG_DEMO);
  else if (demo === false) where.push(FLAG_OBSERVED);
  const clause = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM risk_assessments${clause}`).get(...params).n;
  const rows = db
    .prepare(`SELECT ${SELECT_COLUMNS} FROM risk_assessments${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);
  return { items: rows.map(mapRow), total };
}

/** Counts rows in scope for one provenance flag, split into category buckets (NULL score -> insufficient_data). */
function countGroup(db, scopeSql, scopeParams, flagSql) {
  const total = db
    .prepare(`SELECT COUNT(*) AS n FROM risk_assessments WHERE ${scopeSql} AND ${flagSql}`)
    .get(...scopeParams).n;
  const rows = db
    .prepare(`
      SELECT CASE WHEN score IS NULL THEN 1 ELSE 0 END AS is_null, category, COUNT(*) AS n
        FROM risk_assessments
       WHERE ${scopeSql} AND ${flagSql}
       GROUP BY CASE WHEN score IS NULL THEN 1 ELSE 0 END, category
    `)
    .all(...scopeParams);
  const byCategory = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
  let insufficient = 0;
  for (const row of rows) {
    if (row.is_null === 1) insufficient += row.n;
    else if (Object.prototype.hasOwnProperty.call(byCategory, row.category)) byCategory[row.category] += row.n;
  }
  return { total, by_category: byCategory, insufficient_data: insufficient };
}

/**
 * Category summary over the whole table (D59). Never pages. Counting rules:
 *   all_saved: every row in scope, split by provenance (observed = flag exactly false, demo = flag exactly true,
 *   provenance_unknown = anything else). grand_total = observed.total + demo.total + provenance_unknown = COUNT(*).
 *   latest_per_location: each active registry location uses only its latest OBSERVED assessment
 *   (created_at DESC, id DESC). Locations with no observed assessment are not_assessed; demo-only locations are
 *   also listed in demo_only_locations. locations_with_demo lists locations with at least one demo assessment.
 *   Σ by_category + insufficient_data + not_assessed = locations_total.
 *   without_registry_location counts rows whose location_id is NULL or not in the locations table (any status).
 * @param {{location_id?: string}} [options] When given, all_saved and latest_per_location cover only that location.
 *   The caller must check that it is an active registry id.
 * @returns {object} The summary body (generated_at, location_id, all_saved, latest_per_location, method_versions).
 */
function summarizeAssessments({ location_id: locationId } = {}) {
  const db = getDb();
  const hasLocation = locationId !== undefined && locationId !== null;
  const scopeSql = hasLocation ? 'location_id = ?' : '1 = 1';
  const scopeParams = hasLocation ? [String(locationId)] : [];

  return db.transaction(() => {
    const grandTotal = db
      .prepare(`SELECT COUNT(*) AS n FROM risk_assessments WHERE ${scopeSql}`)
      .get(...scopeParams).n;
    const observed = countGroup(db, scopeSql, scopeParams, FLAG_OBSERVED);
    const demo = countGroup(db, scopeSql, scopeParams, FLAG_DEMO);
    const unknownTotal = db
      .prepare(`SELECT COUNT(*) AS n FROM risk_assessments WHERE ${scopeSql} AND ${FLAG_UNKNOWN}`)
      .get(...scopeParams).n;
    const withoutRegistry = db
      .prepare(`SELECT COUNT(*) AS n FROM risk_assessments WHERE ${scopeSql} AND (location_id IS NULL OR location_id NOT IN (${REGISTRY_LOCATION_IDS_SQL}))`)
      .get(...scopeParams).n;
    const methodVersions = db
      .prepare(`SELECT DISTINCT method_version FROM risk_assessments WHERE ${scopeSql} ORDER BY method_version`)
      .all(...scopeParams)
      .map((r) => r.method_version);

    // Active registry locations in table order; optionally just the requested one.
    const activeIds = (hasLocation
      ? db.prepare(`${ACTIVE_LOCATION_IDS_SQL} AND id = ? ORDER BY rowid`).all(String(locationId))
      : db.prepare(`${ACTIVE_LOCATION_IDS_SQL} ORDER BY rowid`).all()
    ).map((r) => r.id);

    const latestRows = db
      .prepare(`
        SELECT location_id, score, category FROM (
          SELECT location_id, score, category,
                 ROW_NUMBER() OVER (PARTITION BY location_id ORDER BY created_at DESC, id DESC) AS rn
            FROM risk_assessments
           WHERE ${FLAG_OBSERVED}
             AND location_id IN (${ACTIVE_LOCATION_IDS_SQL})
             ${hasLocation ? 'AND location_id = ?' : ''}
        ) WHERE rn = 1
      `)
      .all(...scopeParams);
    const latestByLocation = new Map(latestRows.map((r) => [r.location_id, r]));

    const demoLocationIds = new Set(
      db
        .prepare(`
          SELECT DISTINCT location_id FROM risk_assessments
           WHERE ${FLAG_DEMO} AND location_id IN (${ACTIVE_LOCATION_IDS_SQL}) ${hasLocation ? 'AND location_id = ?' : ''}
        `)
        .all(...scopeParams)
        .map((r) => r.location_id)
    );

    const latestByCategory = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
    let latestInsufficient = 0;
    let notAssessed = 0;
    const demoOnly = [];
    const withDemo = [];
    for (const id of activeIds) {
      const latest = latestByLocation.get(id);
      if (demoLocationIds.has(id)) withDemo.push(id);
      if (!latest) {
        notAssessed += 1;
        if (demoLocationIds.has(id)) demoOnly.push(id);
      } else if (latest.score === null) {
        latestInsufficient += 1;
      } else if (Object.prototype.hasOwnProperty.call(latestByCategory, latest.category)) {
        latestByCategory[latest.category] += 1;
      }
    }

    return {
      generated_at: new Date().toISOString(),
      location_id: hasLocation ? String(locationId) : null,
      all_saved: {
        grand_total: grandTotal,
        observed,
        demo,
        provenance_unknown: unknownTotal,
        without_registry_location: withoutRegistry
      },
      latest_per_location: {
        locations_total: activeIds.length,
        by_category: latestByCategory,
        insufficient_data: latestInsufficient,
        not_assessed: notAssessed,
        demo_only_locations: demoOnly,
        locations_with_demo: withDemo
      },
      method_versions: methodVersions
    };
  }).deferred();
}

module.exports = {
  insertAssessmentForJob,
  getAssessment,
  listAssessments,
  summarizeAssessments
};
