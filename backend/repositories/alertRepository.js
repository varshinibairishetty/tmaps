// backend/repositories/alertRepository.js
//
// SQLite access for alerts (T5.3, F8) and alert status changes and operator actions (T5.4, F8). Uses the existing
// `alerts` and `operator_actions` tables from migration 001; no schema change.
// Plain prepared statements. Ids are crypto.randomUUID(); timestamps are ISO-8601 UTC.
//
// Rules:
//   • One alert per assessment (D45), enforced here in code (check-then-insert in one immediate transaction).
//     There is no UNIQUE index, so the guarantee covers writes through createAlertForAssessment() only.
//   • Only High and Critical assessments raise an alert (D3). The category check is in the table too.
//   • Every new alert is 'New'.
//   • Status changes follow ALLOWED_TRANSITIONS (FEATS F8). changeAlertStatus() and addAlertNote() each write their
//     operator_actions row in the same immediate transaction as the alert update (or the existence check).
//     The UPDATE is guarded by the from-status, so a concurrent change cannot be applied twice.
//   • actor is the JWT user id, passed in by the route. It is never read from the request body.
//   • reasons_json is parsed on read. No notification and no socket event is sent from here (D49, T5.5).

const crypto = require('crypto');
const { getDb } = require('../db');

const ALERT_CATEGORIES = Object.freeze(['High', 'Critical']);
const ALERT_STATUSES = Object.freeze(['New', 'Under Review', 'Escalated', 'Resolved', 'Dismissed']);

// FEATS F8. A status not listed here (including the same status) is a forbidden transition.
const ALLOWED_TRANSITIONS = Object.freeze({
  'New': Object.freeze(['Under Review', 'Dismissed']),
  'Under Review': Object.freeze(['Escalated', 'Resolved', 'Dismissed']),
  'Escalated': Object.freeze(['Resolved', 'Dismissed']),
  'Resolved': Object.freeze(['Under Review']),
  'Dismissed': Object.freeze(['Under Review'])
});

const SELECT_COLUMNS = 'id, assessment_id, location_id, category, reasons_json, status, created_at';
const ACTION_COLUMNS = 'id, alert_id, actor, timestamp, action, note, from_status, to_status';

const INSERT_SQL = `
  INSERT INTO alerts (id, assessment_id, location_id, category, reasons_json, status, created_at)
  VALUES (@id, @assessment_id, @location_id, @category, @reasons_json, @status, @created_at)
`;

const INSERT_ACTION_SQL = `
  INSERT INTO operator_actions (id, alert_id, actor, timestamp, action, note, from_status, to_status)
  VALUES (@id, @alert_id, @actor, @timestamp, @action, @note, @from_status, @to_status)
`;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function allowedFrom(fromStatus) {
  return Object.prototype.hasOwnProperty.call(ALLOWED_TRANSITIONS, fromStatus)
    ? ALLOWED_TRANSITIONS[fromStatus].slice()
    : [];
}

/**
 * @param {string} fromStatus
 * @param {string} toStatus
 * @returns {boolean} True only for the transitions listed in FEATS F8.
 */
function isAllowedTransition(fromStatus, toStatus) {
  return allowedFrom(fromStatus).includes(toStatus);
}

/** Maps a row to the API shape. reasons is the parsed reasons_json array. */
function mapRow(row) {
  return {
    id: row.id,
    assessment_id: row.assessment_id,
    location_id: row.location_id ?? null,
    category: row.category,
    reasons: JSON.parse(row.reasons_json),
    status: row.status,
    created_at: row.created_at
  };
}

/** Maps an operator_actions row (or an equivalent object) to the API shape. */
function mapAction(row) {
  return {
    id: row.id,
    alert_id: row.alert_id,
    actor: row.actor,
    timestamp: row.timestamp,
    action: row.action,
    note: row.note ?? null,
    from_status: row.from_status ?? null,
    to_status: row.to_status ?? null
  };
}

function requireAlertId(alertId) {
  // An unknown or malformed id is not an error here: it simply matches no row.
  if (typeof alertId !== 'string') throw new Error('Alert id must be a string');
  return alertId;
}

function requireActor(actor) {
  if (!isNonEmptyString(actor)) throw new Error('Operator action needs an actor (the JWT user id)');
}

function requireNote(note) {
  if (note !== undefined && note !== null && typeof note !== 'string') {
    throw new Error('Operator action note must be a string or null');
  }
}

function requireTimestamp(now) {
  if (now === undefined) return new Date().toISOString();
  if (!isNonEmptyString(now)) throw new Error('Operator action timestamp must be a non-empty string');
  return now;
}

/**
 * Stores the alert for an assessment, or returns the existing one. Runs in one immediate transaction.
 * @param {{assessment_id: string, location_id?: string|null, category: string, reasons: object[], created_at: string}} record
 * @returns {{id: string, created: boolean}} created is false when the assessment already has an alert (nothing inserted).
 * @throws {Error} When a required field is missing or invalid, or the assessment does not exist (foreign key).
 */
function createAlertForAssessment(record) {
  if (!record || typeof record !== 'object') throw new Error('Alert record must be an object');
  if (!isNonEmptyString(record.assessment_id)) throw new Error('Alert record needs assessment_id');
  if (!ALERT_CATEGORIES.includes(record.category)) throw new Error('Alert category must be High or Critical');
  if (!Array.isArray(record.reasons)) throw new Error('Alert record needs reasons as an array');
  if (!isNonEmptyString(record.created_at)) throw new Error('Alert record needs created_at');
  if (record.location_id !== undefined && record.location_id !== null && !isNonEmptyString(record.location_id)) {
    throw new Error('Alert location_id must be a non-empty string or null');
  }
  const reasonsJson = JSON.stringify(record.reasons);

  const db = getDb();
  const findStmt = db.prepare('SELECT id FROM alerts WHERE assessment_id = ?');
  const insertStmt = db.prepare(INSERT_SQL);

  return db.transaction(() => {
    const existing = findStmt.get(record.assessment_id);
    if (existing) return { id: existing.id, created: false };

    const id = crypto.randomUUID();
    insertStmt.run({
      id,
      assessment_id: record.assessment_id,
      location_id: record.location_id ?? null,
      category: record.category,
      reasons_json: reasonsJson,
      status: 'New',
      created_at: record.created_at
    });
    return { id, created: true };
  }).immediate();
}

/**
 * @param {string} id
 * @returns {object|null} The alert in API shape, or null.
 */
function getAlert(id) {
  const row = getDb().prepare(`SELECT ${SELECT_COLUMNS} FROM alerts WHERE id = ?`).get(String(id));
  return row ? mapRow(row) : null;
}

/**
 * @param {{limit: number, offset: number, assessment_id?: string, location_id?: string, status?: string, category?: string}} options
 * @returns {{items: object[], total: number}} Newest first (created_at DESC, id DESC).
 */
function listAlerts({ limit, offset, assessment_id: assessmentId, location_id: locationId, status, category } = {}) {
  const db = getDb();
  const where = [];
  const params = [];
  if (assessmentId !== undefined && assessmentId !== null) {
    where.push('assessment_id = ?');
    params.push(String(assessmentId));
  }
  if (locationId !== undefined && locationId !== null) {
    where.push('location_id = ?');
    params.push(String(locationId));
  }
  if (status !== undefined && status !== null) {
    where.push('status = ?');
    params.push(String(status));
  }
  if (category !== undefined && category !== null) {
    where.push('category = ?');
    params.push(String(category));
  }
  const clause = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM alerts${clause}`).get(...params).n;
  const rows = db
    .prepare(`SELECT ${SELECT_COLUMNS} FROM alerts${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);
  return { items: rows.map(mapRow), total };
}

/**
 * Changes an alert's status and writes one operator_actions row (action 'status_change'), in one immediate
 * transaction. Any thrown error rolls back both writes.
 * @param {{alertId: string, toStatus: string, actor: string, note?: string|null, now?: string}} change
 * @returns {{ok: true, alert: object, action: object}
 *   | {ok: false, reason: 'not_found'}
 *   | {ok: false, reason: 'forbidden_transition', from_status: string, allowed: string[]}
 *   | {ok: false, reason: 'conflict', from_status: string, allowed: string[]}}
 *   conflict means the status changed between the read and the guarded UPDATE; nothing was written.
 * @throws {Error} On invalid input, or on a database error (the transaction is rolled back).
 */
function changeAlertStatus({ alertId, toStatus, actor, note, now } = {}) {
  const id = requireAlertId(alertId);
  if (!ALERT_STATUSES.includes(toStatus)) throw new Error(`Alert toStatus must be one of ${ALERT_STATUSES.join(', ')}`);
  requireActor(actor);
  requireNote(note);
  const timestamp = requireTimestamp(now);
  const noteValue = note ?? null;

  const db = getDb();
  const selectStmt = db.prepare(`SELECT ${SELECT_COLUMNS} FROM alerts WHERE id = ?`);
  const updateStmt = db.prepare('UPDATE alerts SET status = ? WHERE id = ? AND status = ?');
  const insertActionStmt = db.prepare(INSERT_ACTION_SQL);

  return db.transaction(() => {
    const row = selectStmt.get(id);
    if (!row) return { ok: false, reason: 'not_found' };

    const fromStatus = row.status;
    if (!isAllowedTransition(fromStatus, toStatus)) {
      return { ok: false, reason: 'forbidden_transition', from_status: fromStatus, allowed: allowedFrom(fromStatus) };
    }

    const updated = updateStmt.run(toStatus, id, fromStatus);
    if (updated.changes !== 1) {
      return { ok: false, reason: 'conflict', from_status: fromStatus, allowed: allowedFrom(fromStatus) };
    }

    const action = {
      id: crypto.randomUUID(),
      alert_id: id,
      actor,
      timestamp,
      action: 'status_change',
      note: noteValue,
      from_status: fromStatus,
      to_status: toStatus
    };
    insertActionStmt.run(action);

    return { ok: true, alert: mapRow(selectStmt.get(id)), action: mapAction(action) };
  }).immediate();
}

/**
 * Adds a note to an alert without a status change (operator_actions action 'note', from/to status null).
 * The existence check and the insert run in one immediate transaction.
 * @param {{alertId: string, actor: string, note: string, now?: string}} input
 * @returns {{ok: true, action: object} | {ok: false, reason: 'not_found'}}
 * @throws {Error} On invalid input, or on a database error (the transaction is rolled back).
 */
function addAlertNote({ alertId, actor, note, now } = {}) {
  const id = requireAlertId(alertId);
  requireActor(actor);
  if (!isNonEmptyString(note)) throw new Error('Alert note must be a non-empty string');
  const timestamp = requireTimestamp(now);

  const db = getDb();
  const existsStmt = db.prepare('SELECT id FROM alerts WHERE id = ?');
  const insertActionStmt = db.prepare(INSERT_ACTION_SQL);

  return db.transaction(() => {
    if (!existsStmt.get(id)) return { ok: false, reason: 'not_found' };

    const action = {
      id: crypto.randomUUID(),
      alert_id: id,
      actor,
      timestamp,
      action: 'note',
      note,
      from_status: null,
      to_status: null
    };
    insertActionStmt.run(action);
    return { ok: true, action: mapAction(action) };
  }).immediate();
}

/**
 * Operator actions for one alert, oldest first. Repository function only: no route reads it yet (T6.5 will need one).
 * @param {string} alertId
 * @returns {object[]} Empty when the alert has no actions or does not exist.
 */
function listAlertActions(alertId) {
  const id = requireAlertId(alertId);
  const rows = getDb()
    .prepare(`SELECT ${ACTION_COLUMNS} FROM operator_actions WHERE alert_id = ? ORDER BY timestamp ASC, rowid ASC`)
    .all(id);
  return rows.map(mapAction);
}

module.exports = {
  ALERT_CATEGORIES,
  ALERT_STATUSES,
  ALLOWED_TRANSITIONS,
  createAlertForAssessment,
  getAlert,
  listAlerts,
  isAllowedTransition,
  changeAlertStatus,
  addAlertNote,
  listAlertActions
};
