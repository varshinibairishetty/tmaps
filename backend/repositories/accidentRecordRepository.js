// backend/repositories/accidentRecordRepository.js
//
// SQLite access for accident_records (T4.2, F6). Uses the table from migration 001; no schema change.
//
// Column mapping for imported rows (set by scripts/importAccidents.js):
//   id                 <source_id>:<source_record_id>
//   location_id        NULL (linking to locations is L4)
//   occurred_at        ISO UTC date-time, YYYY-MM-DD or YYYY-MM, matching attributes.date_precision
//   severity           exactly as the source reports it
//   latitude/longitude REAL or NULL
//   attributes_json    { date_precision, named_location, notes, imported_at, import_file_sha256, manifest }
//   source_id/name    from the manifest
//   source_url         manifest.source_reference (a URL or a letter/RTI reference)
//   licence            manifest.licence_or_permission
//   period             JSON text '{"from":"YYYY-MM-DD","to":"YYYY-MM-DD"}' (manifest.period)
//   location_precision exact | approximate | area | named_place_only
//   verification_status verified_official | pending_verification (demo_fixture is never stored here)
//
// Source records are never edited (D29). insertRecords() writes only new ids. A row whose id exists with the
// same content is reported as identical (skipped). A row whose id exists with different content is reported
// as a conflict and is not written. imported_at and import_file_sha256 are not part of the content.

const fs = require('fs');
const Database = require('better-sqlite3');
const { getDb, resolveDbPath } = require('../db');

const EARTH_RADIUS_M = 6371000;
// Smallest metres-per-degree figure used for the bounding box. Using a smaller value only widens the box,
// so the exact haversine filter below never misses a point inside the radius.
const METRES_PER_DEGREE = 110000;
const MAX_RADIUS_M = 5000;
const ALLOWED_STATUSES = ['verified_official', 'pending_verification'];
const IMPORT_ONLY_ATTRIBUTES = ['imported_at', 'import_file_sha256'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** JSON with object keys sorted, so equal content gives equal text. */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v === undefined ? null : v)).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

/**
 * The content of a record, as the comparison sees it. Works on a stored row (attributes_json text) and on a
 * candidate record (attributes object), so both sides are compared the same way.
 */
function contentKey(record) {
  const attributes = record.attributes ?? parseJsonOrNull(record.attributes_json);
  const contentAttributes = { ...(attributes || {}) };
  for (const key of IMPORT_ONLY_ATTRIBUTES) delete contentAttributes[key];
  return stableStringify({
    occurred_at: record.occurred_at ?? null,
    severity: record.severity ?? null,
    latitude: record.latitude ?? null,
    longitude: record.longitude ?? null,
    source_id: record.source_id,
    source_name: record.source_name,
    source_url: record.source_url ?? null,
    licence: record.licence ?? null,
    period: record.period ?? null,
    location_precision: record.location_precision,
    verification_status: record.verification_status,
    attributes: contentAttributes
  });
}

function parseJsonOrNull(text) {
  if (text === null || text === undefined) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function validateRecordForInsert(record) {
  if (!record || typeof record !== 'object') throw new Error('Accident record must be an object');
  if (!isNonEmptyString(record.id)) throw new Error('Accident record needs an id');
  if (!isNonEmptyString(record.source_id)) throw new Error(`Accident record ${record.id} needs a source_id`);
  if (!isNonEmptyString(record.source_name)) throw new Error(`Accident record ${record.id} needs a source_name`);
  if (!isNonEmptyString(record.period)) throw new Error(`Accident record ${record.id} needs a period`);
  if (!isNonEmptyString(record.location_precision)) {
    throw new Error(`Accident record ${record.id} needs a location_precision`);
  }
  if (!ALLOWED_STATUSES.includes(record.verification_status)) {
    throw new Error(`Accident record ${record.id} has verification_status outside ${ALLOWED_STATUSES.join(', ')}`);
  }
  if (record.location_id !== undefined && record.location_id !== null) {
    throw new Error('Imported accident records must leave location_id NULL (linking is L4)');
  }
}

/**
 * Opens the database read-only for a dry run. Returns null when there is nothing to read (no file, or no
 * accident_records table yet), so a dry run never creates or migrates the database.
 * @returns {import('better-sqlite3').Database|null}
 */
function openReadOnlyIfPresent() {
  const file = resolveDbPath();
  if (!fs.existsSync(file)) return null;
  const db = new Database(file, { readonly: true, fileMustExist: true });
  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'accident_records'")
    .get();
  if (!table) {
    db.close();
    return null;
  }
  return db;
}

function rawRow(db, id) {
  if (!db) return null;
  return db.prepare('SELECT * FROM accident_records WHERE id = ?').get(id) || null;
}

/**
 * Sorts candidates into the three outcomes. Pure apart from the reads through `db`.
 * @returns {{ toInsert: object[], identical: string[], conflicts: string[] }}
 */
function classify(records, db) {
  const toInsert = [];
  const identical = [];
  const conflicts = [];
  for (const record of records) {
    const stored = rawRow(db, record.id);
    if (!stored) {
      toInsert.push(record);
    } else if (contentKey(stored) === contentKey(record)) {
      identical.push(record.id);
    } else {
      conflicts.push(record.id);
    }
  }
  return { toInsert, identical, conflicts };
}

/**
 * Writes new accident records in one immediate transaction. Identical rows are skipped and conflicting rows
 * are reported, not overwritten. With { dryRun: true } nothing is written, and the database is not created
 * or migrated.
 * @param {object[]} records  Normalised records (see the column mapping at the top of this file).
 * @param {{ dryRun?: boolean }} [options]
 * @returns {{ dry_run: boolean, would_insert: string[], inserted: string[], identical: string[], conflicts: string[] }}
 * @throws {Error} On a record that breaks the table rules, or on a duplicate id inside the batch.
 */
function insertRecords(records, { dryRun = false } = {}) {
  if (!Array.isArray(records)) throw new Error('insertRecords needs an array');
  const seen = new Set();
  for (const record of records) {
    validateRecordForInsert(record);
    if (seen.has(record.id)) throw new Error(`Duplicate id in one batch: ${record.id}`);
    seen.add(record.id);
  }

  if (dryRun) {
    const ro = openReadOnlyIfPresent();
    try {
      const plan = classify(records, ro);
      return {
        dry_run: true,
        would_insert: plan.toInsert.map((r) => r.id),
        inserted: [],
        identical: plan.identical,
        conflicts: plan.conflicts
      };
    } finally {
      if (ro) ro.close();
    }
  }

  const db = getDb();
  const insert = db.prepare(`
    INSERT INTO accident_records (id, location_id, occurred_at, severity, latitude, longitude, attributes_json,
      source_id, source_name, source_url, licence, period, location_precision, verification_status)
    VALUES (@id, NULL, @occurred_at, @severity, @latitude, @longitude, @attributes_json,
      @source_id, @source_name, @source_url, @licence, @period, @location_precision, @verification_status)
  `);

  return db
    .transaction(() => {
      const plan = classify(records, db);
      for (const record of plan.toInsert) {
        insert.run({
          id: record.id,
          occurred_at: record.occurred_at ?? null,
          severity: record.severity ?? null,
          latitude: record.latitude ?? null,
          longitude: record.longitude ?? null,
          attributes_json: JSON.stringify(record.attributes ?? {}),
          source_id: record.source_id,
          source_name: record.source_name,
          source_url: record.source_url ?? null,
          licence: record.licence ?? null,
          period: record.period,
          location_precision: record.location_precision,
          verification_status: record.verification_status
        });
      }
      return {
        dry_run: false,
        would_insert: [],
        inserted: plan.toInsert.map((r) => r.id),
        identical: plan.identical,
        conflicts: plan.conflicts
      };
    })
    .immediate();
}

function mapRow(row) {
  if (!row) return null;
  let period = row.period;
  try {
    period = JSON.parse(row.period);
  } catch {
    // Keep the raw text if it is not JSON (not produced by the importer).
  }
  return {
    id: row.id,
    location_id: row.location_id ?? null,
    occurred_at: row.occurred_at ?? null,
    severity: row.severity ?? null,
    latitude: row.latitude ?? null,
    longitude: row.longitude ?? null,
    attributes: parseJsonOrNull(row.attributes_json),
    source_id: row.source_id,
    source_name: row.source_name,
    source_url: row.source_url ?? null,
    licence: row.licence ?? null,
    period,
    location_precision: row.location_precision,
    verification_status: row.verification_status
  };
}

/**
 * @param {string} id
 * @returns {object|null} The stored record (attributes parsed), or null.
 */
function getRecord(id) {
  const row = getDb().prepare('SELECT * FROM accident_records WHERE id = ?').get(String(id));
  return mapRow(row);
}

function haversineM(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Inclusive calendar range [start, end] (YYYY-MM-DD) covered by one stored occurred_at. */
function occurredRange(occurredAt, precision) {
  if (precision === 'month') {
    const [year, month] = occurredAt.slice(0, 7).split('-').map(Number);
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const mm = String(month).padStart(2, '0');
    return [`${year}-${mm}-01`, `${year}-${mm}-${String(lastDay).padStart(2, '0')}`];
  }
  const day = occurredAt.slice(0, 10);
  return [day, day];
}

/**
 * Finds stored records within radiusM metres of a point. The SQL uses a bounding box; the exact distance is
 * haversine (sphere, R = 6371000 m). Records with no coordinates are never returned.
 * @param {{ latitude: number, longitude: number, radiusM: number, from?: string|null, to?: string|null,
 *           statuses?: string[] }} query
 *   radiusM: required, 1 to 5000. from/to: optional YYYY-MM-DD, inclusive; a month-precision record counts
 *   as covering its whole month. statuses: default ['verified_official'].
 * @returns {object[]} Records with distance_m, nearest first.
 * @throws {Error} On an invalid query.
 */
function findNear({ latitude, longitude, radiusM, from = null, to = null, statuses = ['verified_official'] } = {}) {
  if (typeof latitude !== 'number' || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    throw new Error('findNear needs a latitude between -90 and 90');
  }
  if (typeof longitude !== 'number' || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new Error('findNear needs a longitude between -180 and 180');
  }
  if (typeof radiusM !== 'number' || !Number.isFinite(radiusM) || radiusM < 1 || radiusM > MAX_RADIUS_M) {
    throw new Error(`findNear needs radiusM between 1 and ${MAX_RADIUS_M}`);
  }
  for (const [name, value] of [['from', from], ['to', to]]) {
    if (value !== null && value !== undefined && (typeof value !== 'string' || !DATE_RE.test(value))) {
      throw new Error(`findNear ${name} must be YYYY-MM-DD`);
    }
  }
  if (from && to && from > to) throw new Error('findNear from must not be after to');
  if (!Array.isArray(statuses) || statuses.length === 0 || statuses.some((s) => !ALLOWED_STATUSES.includes(s))) {
    throw new Error(`findNear statuses must be a non-empty subset of ${ALLOWED_STATUSES.join(', ')}`);
  }

  const dLat = radiusM / METRES_PER_DEGREE;
  const cosLat = Math.cos((latitude * Math.PI) / 180);
  const dLon = cosLat > 1e-6 ? Math.min(180, radiusM / (METRES_PER_DEGREE * cosLat)) : 180;
  const placeholders = statuses.map(() => '?').join(', ');

  const rows = getDb()
    .prepare(`
      SELECT * FROM accident_records
      WHERE latitude BETWEEN ? AND ?
        AND longitude BETWEEN ? AND ?
        AND verification_status IN (${placeholders})
    `)
    .all(latitude - dLat, latitude + dLat, longitude - dLon, longitude + dLon, ...statuses);

  const results = [];
  for (const row of rows) {
    const distance = haversineM(latitude, longitude, row.latitude, row.longitude);
    if (distance > radiusM) continue;
    if (!overlapsPeriod(row, from, to)) continue;
    const mapped = mapRow(row);
    results.push({ ...mapped, distance_m: Math.round(distance * 100) / 100 });
  }
  results.sort((a, b) => a.distance_m - b.distance_m || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return results;
}

// ---- L4: accident-record to location links (migration 003) ---------------------------------------------
// Links are a separate table (D29). Source rows are never edited, and nothing here deletes a link.

const LINK_METHODS = ['distance_to_registry_point', 'manual_admin'];
const LINK_CONFIDENCES = ['low', 'medium', 'high'];
const LINKABLE_PRECISIONS = ['exact', 'approximate'];

/**
 * Records the linker may consider: coordinates present and location_precision exact or approximate.
 * Every verification status is included (pending records get links too; lookups filter by status).
 * @param {string[]} [ids] When given, only these record ids (unknown ids are returned in missing_ids).
 * @returns {{ records: object[], missing_ids: string[] }} Mapped records (no link fields).
 */
function getLinkableRecords(ids) {
  const db = getDb();
  if (ids === undefined) {
    const rows = db
      .prepare(`
        SELECT * FROM accident_records
        WHERE latitude IS NOT NULL AND longitude IS NOT NULL
          AND location_precision IN (${LINKABLE_PRECISIONS.map(() => '?').join(', ')})
        ORDER BY id
      `)
      .all(...LINKABLE_PRECISIONS);
    return { records: rows.map(mapRow), missing_ids: [] };
  }
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || id === '')) {
    throw new Error('recordIds must be an array of non-empty strings');
  }
  const byId = db.prepare('SELECT * FROM accident_records WHERE id = ?');
  const records = [];
  const missing = [];
  for (const id of [...new Set(ids)]) {
    const row = byId.get(id);
    if (!row) missing.push(id);
    else if (row.latitude !== null && row.longitude !== null && LINKABLE_PRECISIONS.includes(row.location_precision)) {
      records.push(mapRow(row));
    }
  }
  return { records, missing_ids: missing };
}

/**
 * Inserts links that do not exist yet (INSERT OR IGNORE on the primary key). Existing links are never
 * changed or removed. One immediate transaction.
 * @param {{accident_record_id: string, location_id: string, method: string, distance_m: number|null,
 *          confidence: string, created_by?: string|null}[]} links
 * @param {{ createdAt?: string }} [options]
 * @returns {number} Links actually created.
 */
function insertLinks(links, { createdAt = new Date().toISOString() } = {}) {
  if (!Array.isArray(links)) throw new Error('insertLinks needs an array');
  for (const link of links) {
    if (!isNonEmptyString(link.accident_record_id) || !isNonEmptyString(link.location_id)) {
      throw new Error('A link needs accident_record_id and location_id');
    }
    if (!LINK_METHODS.includes(link.method)) throw new Error(`link method must be one of ${LINK_METHODS.join(', ')}`);
    if (!LINK_CONFIDENCES.includes(link.confidence)) throw new Error(`link confidence must be one of ${LINK_CONFIDENCES.join(', ')}`);
  }
  const db = getDb();
  const insert = db.prepare(`
    INSERT OR IGNORE INTO accident_location_links
      (accident_record_id, location_id, method, distance_m, confidence, created_at, created_by)
    VALUES (@accident_record_id, @location_id, @method, @distance_m, @confidence, @created_at, @created_by)
  `);
  return db
    .transaction(() => {
      let created = 0;
      for (const link of links) {
        const result = insert.run({
          accident_record_id: link.accident_record_id,
          location_id: link.location_id,
          method: link.method,
          distance_m: link.distance_m ?? null,
          confidence: link.confidence,
          created_at: createdAt,
          created_by: link.created_by ?? null
        });
        created += result.changes;
      }
      return created;
    })
    .immediate();
}

/** Total number of link rows (any record, any location). */
function countLinks() {
  return getDb().prepare('SELECT COUNT(*) AS n FROM accident_location_links').get().n;
}

/** True when the stored record's date range (its own precision) overlaps the inclusive period. */
function overlapsPeriod(row, from, to) {
  if (!from && !to) return true;
  if (!row.occurred_at) return false; // no date: cannot be shown to fall inside a period
  const attributes = parseJsonOrNull(row.attributes_json) || {};
  // Imported rows carry the day as written in the source (the importer's rule). Rows without it use the stored value.
  const basis = typeof attributes.occurred_date_as_written === 'string'
    ? attributes.occurred_date_as_written
    : row.occurred_at;
  const [start, end] = occurredRange(basis, attributes.date_precision);
  if (from && end < from) return false;
  if (to && start > to) return false;
  return true;
}

function statusPlaceholders(statuses) {
  return statuses.map(() => '?').join(', ');
}

function validateStatuses(statuses) {
  if (!Array.isArray(statuses) || statuses.length === 0 || statuses.some((s) => !ALLOWED_STATUSES.includes(s))) {
    throw new Error(`statuses must be a non-empty subset of ${ALLOWED_STATUSES.join(', ')}`);
  }
}

/**
 * Linked records for one location (L4). Only links to the given location; a record linked to several
 * locations is returned once per link, so callers must not add these counts across locations.
 * @param {{ locationId: string, from?: string|null, to?: string|null, statuses?: string[] }} query
 *   Default statuses: ['verified_official']. from/to are inclusive YYYY-MM-DD (validated by the caller).
 * @returns {object[]} Records with link: { method, distance_m, confidence }, nearest first.
 */
function findLinkedRecords({ locationId, from = null, to = null, statuses = ['verified_official'] } = {}) {
  if (!isNonEmptyString(locationId)) throw new Error('findLinkedRecords needs a locationId');
  validateStatuses(statuses);
  const rows = getDb()
    .prepare(`
      SELECT r.*, l.method AS link_method, l.distance_m AS link_distance_m, l.confidence AS link_confidence
      FROM accident_location_links l
      JOIN accident_records r ON r.id = l.accident_record_id
      WHERE l.location_id = ? AND r.verification_status IN (${statusPlaceholders(statuses)})
    `)
    .all(locationId, ...statuses);
  return rows
    .filter((row) => overlapsPeriod(row, from, to))
    .map((row) => ({
      ...mapRow(row),
      link: {
        method: row.link_method,
        distance_m: row.link_distance_m,
        confidence: row.link_confidence
      }
    }))
    .sort((a, b) => a.link.distance_m - b.link.distance_m || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Every distinct record with the given statuses, linked or not (listing, owner 2026-12-17). Each record appears
 * ONCE. linked_locations lists every link, including links to retired locations (status 'retired'); a record with
 * no links has linked_locations []. Counting the result gives the distinct total.
 * @param {{ statuses?: string[] }} [query] Default statuses: ['verified_official'].
 * @returns {object[]} Records (mapRow shape) with linked_locations: [{ location_id, status, method, distance_m, confidence }].
 */
function listVerifiedRecordsDistinct({ statuses = ['verified_official'] } = {}) {
  validateStatuses(statuses);
  const rows = getDb()
    .prepare(`
      SELECT r.*, l.location_id AS link_location_id, l.method AS link_method,
             l.distance_m AS link_distance_m, l.confidence AS link_confidence, loc.status AS link_location_status
      FROM accident_records r
      LEFT JOIN accident_location_links l ON l.accident_record_id = r.id
      LEFT JOIN locations loc ON loc.id = l.location_id
      WHERE r.verification_status IN (${statusPlaceholders(statuses)})
      ORDER BY r.id, l.location_id
    `)
    .all(...statuses);
  const byId = new Map();
  for (const row of rows) {
    if (!byId.has(row.id)) byId.set(row.id, { ...mapRow(row), linked_locations: [] });
    if (row.link_location_id !== null) {
      byId.get(row.id).linked_locations.push({
        location_id: row.link_location_id,
        status: row.link_location_status,
        method: row.link_method,
        distance_m: row.link_distance_m,
        confidence: row.link_confidence
      });
    }
  }
  return [...byId.values()];
}

module.exports = {
  insertRecords,
  getRecord,
  findNear,
  getLinkableRecords,
  insertLinks,
  countLinks,
  findLinkedRecords,
  listVerifiedRecordsDistinct,
  LINK_METHODS,
  LINK_CONFIDENCES,
  LINKABLE_PRECISIONS,
  // Exposed for the linker, the lookup service and tests.
  haversineM,
  occurredRange,
  contentKey,
  stableStringify
};
