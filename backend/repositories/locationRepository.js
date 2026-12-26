// backend/repositories/locationRepository.js
//
// SQLite access for the locations table (L1, migration 002). SQLite is the source of truth for
// server.js location reads. backend/config/locations.js is the seed and compatibility source until L2.
//
// Rules:
//   • Ids are stable: createLocation checks the format and rejects any id already present (any status).
//     No function changes an id. Retirement is setLocationStatus(id, 'retired'). There is no delete.
//   • Coordinates need a named coordinate_source and a coordinate_precision. Geometry is optional GeoJSON
//     (LineString or Polygon). latitude/longitude stay the representative point.
//   • Full records map every column: verified is a boolean, geometry_json is parsed as `geometry`.
//   • toLegacyLocation() gives the exact object shape of backend/config/locations.js.
//   • No bounding-box check is made here (the Hyderabad boundary is decision D31, still open).

const { getDb } = require('../db');

const LOCATION_TYPES = ['junction', 'road_segment', 'corridor', 'neighbourhood', 'area'];
const GEOMETRY_TYPES = ['point', 'line', 'polygon'];
const COORDINATE_PRECISIONS = ['exact', 'approximate', 'area_centroid', 'unknown'];
const LOCATION_STATUSES = ['active', 'proposed', 'retired'];

const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ID_MAX_LENGTH = 64;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Maps one locations row to the full record. */
function toRecord(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    short_name: row.short_name ?? null,
    corridor: row.corridor ?? null,
    category: row.category ?? null,
    latitude: row.latitude,
    longitude: row.longitude,
    speed_limit_kmh: row.speed_limit_kmh ?? null,
    speed_limit_provenance: row.speed_limit_provenance ?? null,
    coordinate_provenance: row.coordinate_provenance ?? null,
    verified: row.verified === 1,
    description: row.description ?? null,
    location_type: row.location_type,
    geometry_type: row.geometry_type,
    geometry: row.geometry_json === null || row.geometry_json === undefined ? null : JSON.parse(row.geometry_json),
    coordinate_source: row.coordinate_source ?? null,
    coordinate_precision: row.coordinate_precision,
    verified_by: row.verified_by ?? null,
    verified_at: row.verified_at ?? null,
    verification_note: row.verification_note ?? null,
    status: row.status,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null
  };
}

/**
 * @param {{status?: 'active'|'proposed'|'retired'|'all'}} [options] Default 'active'. 'all' returns every status.
 * @returns {object[]} Full records ordered by id.
 */
// Order: rowid (insertion order). The six seeds (five active, Madhapur retired by 006) are in the order of config/locations.js, so the
// zones and /api/locations keep today's order. VACUUM may renumber rowids; the app never runs VACUUM.
function listLocations({ status = 'active' } = {}) {
  const db = getDb();
  if (status === 'all') {
    return db.prepare('SELECT * FROM locations ORDER BY rowid').all().map(toRecord);
  }
  if (!LOCATION_STATUSES.includes(status)) {
    throw new Error(`Invalid status filter "${status}"; expected one of ${LOCATION_STATUSES.join(', ')} or all`);
  }
  return db.prepare('SELECT * FROM locations WHERE status = ? ORDER BY rowid').all(status).map(toRecord);
}

/**
 * Exact, case-sensitive id match, any status (history stays resolvable).
 * @param {string} id
 * @returns {object|null} Full record, or null (also for non-string input).
 */
function getLocation(id) {
  if (typeof id !== 'string') return null;
  return toRecord(getDb().prepare('SELECT * FROM locations WHERE id = ?').get(id));
}

/**
 * COMPATIBILITY lookup (same semantics as the former getLocationById): case-insensitive, trimmed match
 * on id OR short_name, active rows only.
 * @param {string} idOrName
 * @returns {object|null} Full record, or null.
 */
function findActiveLocation(idOrName) {
  if (!idOrName) return null;
  const target = String(idOrName).toLowerCase().trim();
  if (target === '') return null;
  const hit = listLocations({ status: 'active' }).find(
    (loc) =>
      loc.id.toLowerCase() === target ||
      (loc.short_name !== null && loc.short_name.toLowerCase() === target)
  );
  return hit || null;
}

/**
 * Exact, case-sensitive id, must be a string and active (same as the former isRegistryLocationId plus the active check).
 * @param {string} id
 * @returns {boolean}
 */
function isActiveLocationId(id) {
  if (typeof id !== 'string') return false;
  const row = getDb().prepare("SELECT 1 AS found FROM locations WHERE id = ? AND status = 'active'").get(id);
  return !!row;
}

/** True only when the stored speed limit has a stated source that is not a guess. */
function hasRealSpeedLimit(record) {
  return isFiniteNumber(record.speed_limit_kmh) && isNonEmptyString(record.speed_limit_provenance)
    && !/unverified|nominal|assumed/i.test(record.speed_limit_provenance);
}

/**
 * The exact object shape of backend/config/locations.js entries (same keys, same order).
 * @param {object|null} record Full record from this repository.
 * @returns {object|null}
 */
function toLegacyLocation(record) {
  if (!record) return null;
  return {
    id: record.id,
    name: record.name,
    short_name: record.short_name,
    corridor: record.corridor,
    category: record.category,
    latitude: record.latitude,
    longitude: record.longitude,
    // D87: the stored limits are assumed ('unverified nominal value'), so they are reported as missing.
    speed_limit_kmh: hasRealSpeedLimit(record) ? record.speed_limit_kmh : null,
    speed_limit_provenance: hasRealSpeedLimit(record) ? record.speed_limit_provenance : null,
    coordinate_provenance: record.coordinate_provenance,
    verified: record.verified === true,
    description: record.description
  };
}

function validatePosition(position, where) {
  if (!Array.isArray(position) || position.length !== 2) {
    throw new Error(`${where} must be a [longitude, latitude] position`);
  }
  const [lon, lat] = position;
  if (!isFiniteNumber(lon) || lon < -180 || lon > 180) throw new Error(`${where} has an invalid longitude`);
  if (!isFiniteNumber(lat) || lat < -90 || lat > 90) throw new Error(`${where} has an invalid latitude`);
}

/**
 * Validates geometry for the geometry type and returns the normalised GeoJSON object (or null for points).
 */
function normaliseGeometry(geometryType, geometry) {
  if (geometryType === 'point') {
    if (geometry !== undefined && geometry !== null) {
      throw new Error('geometry must be null or omitted for a point location');
    }
    return null;
  }

  if (!geometry || typeof geometry !== 'object') {
    throw new Error(`geometry is required for a ${geometryType} location`);
  }

  if (geometryType === 'line') {
    if (geometry.type !== 'LineString' || !Array.isArray(geometry.coordinates)) {
      throw new Error('line geometry must be a GeoJSON LineString');
    }
    if (geometry.coordinates.length < 2) {
      throw new Error('LineString needs at least 2 positions');
    }
    geometry.coordinates.forEach((pos, i) => validatePosition(pos, `LineString position ${i}`));
    return { type: 'LineString', coordinates: geometry.coordinates.map((p) => [p[0], p[1]]) };
  }

  // polygon
  if (geometry.type !== 'Polygon' || !Array.isArray(geometry.coordinates) || geometry.coordinates.length !== 1) {
    throw new Error('polygon geometry must be a GeoJSON Polygon with exactly one ring');
  }
  const ring = geometry.coordinates[0];
  if (!Array.isArray(ring) || ring.length < 4) {
    throw new Error('Polygon ring needs at least 4 positions');
  }
  ring.forEach((pos, i) => validatePosition(pos, `Polygon position ${i}`));
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) {
    throw new Error('Polygon ring must be closed (first position equals last position)');
  }
  return { type: 'Polygon', coordinates: [ring.map((p) => [p[0], p[1]])] };
}

// coordinate_source text of the six legacy seeds (migration 002). It names no source, so it cannot support verification.
const LEGACY_SEED_SOURCE_PREFIX = 'legacy seed';

function isValidPastTimestamp(value) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms <= Date.now();
}

// Verification needs a named coordinate source and a known precision.
function assertVerifiableSource(coordinateSource, coordinatePrecision) {
  if (!isNonEmptyString(coordinateSource) || coordinateSource.trim().toLowerCase().startsWith(LEGACY_SEED_SOURCE_PREFIX)) {
    throw new Error('A location can only be verified when it has a named coordinate_source (legacy seeds have none)');
  }
  if (coordinatePrecision === 'unknown') {
    throw new Error('A location with coordinate_precision "unknown" cannot be verified');
  }
}

function optionalString(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error(`${field} must be a string when given`);
  return value;
}

/**
 * Validates and inserts a new location. Defaults: geometry_type 'point', status 'proposed', verified false.
 * @param {object} input
 * @returns {object} The inserted full record.
 * @throws {Error} With a clear message when the input is invalid. Ids are never reused.
 */
function createLocation(input) {
  if (!input || typeof input !== 'object') throw new Error('Location input must be an object');

  const id = input.id;
  if (typeof id !== 'string' || id.length > ID_MAX_LENGTH || !ID_PATTERN.test(id)) {
    throw new Error(`Invalid location id: must match ${ID_PATTERN} and be at most ${ID_MAX_LENGTH} characters`);
  }
  if (getLocation(id) !== null) {
    throw new Error(`Location id "${id}" already exists; ids are never reused`);
  }

  if (!isNonEmptyString(input.name)) throw new Error('name must be a non-empty string');

  if (!LOCATION_TYPES.includes(input.location_type)) {
    throw new Error(`location_type must be one of ${LOCATION_TYPES.join(', ')}`);
  }

  if (!isFiniteNumber(input.latitude) || input.latitude < -90 || input.latitude > 90) {
    throw new Error('latitude must be a finite number between -90 and 90');
  }
  if (!isFiniteNumber(input.longitude) || input.longitude < -180 || input.longitude > 180) {
    throw new Error('longitude must be a finite number between -180 and 180');
  }

  if (!isNonEmptyString(input.coordinate_source)) {
    throw new Error('coordinate_source must be a non-empty string (coordinates need a named source)');
  }
  if (!COORDINATE_PRECISIONS.includes(input.coordinate_precision)) {
    throw new Error(`coordinate_precision must be one of ${COORDINATE_PRECISIONS.join(', ')}`);
  }

  const geometryType = input.geometry_type === undefined ? 'point' : input.geometry_type;
  if (!GEOMETRY_TYPES.includes(geometryType)) {
    throw new Error(`geometry_type must be one of ${GEOMETRY_TYPES.join(', ')}`);
  }
  const geometry = normaliseGeometry(geometryType, input.geometry);

  const status = input.status === undefined ? 'proposed' : input.status;
  if (!LOCATION_STATUSES.includes(status)) {
    throw new Error(`status must be one of ${LOCATION_STATUSES.join(', ')}`);
  }

  if (input.verified !== undefined && typeof input.verified !== 'boolean') {
    throw new Error('verified must be a boolean when given');
  }
  const verified = input.verified === true;
  const verifiedBy = optionalString(input.verified_by, 'verified_by');
  const verifiedAt = optionalString(input.verified_at, 'verified_at');
  const verificationNote = optionalString(input.verification_note, 'verification_note');
  if (verified) {
    // A verified location needs who, when and the supporting evidence (L1 review).
    if (!isNonEmptyString(verifiedBy) || !isNonEmptyString(verifiedAt) || !isNonEmptyString(verificationNote)) {
      throw new Error('verified true requires a non-empty verified_by, verified_at and verification_note (evidence)');
    }
    if (!isValidPastTimestamp(verifiedAt)) {
      throw new Error('verified_at must be a valid ISO-8601 timestamp that is not in the future');
    }
    assertVerifiableSource(input.coordinate_source, input.coordinate_precision);
  } else if (verifiedBy !== null || verifiedAt !== null) {
    throw new Error('verified_by and verified_at may only be given when verified is true');
  }

  let speedLimit = null;
  if (input.speed_limit_kmh !== undefined && input.speed_limit_kmh !== null) {
    if (!isFiniteNumber(input.speed_limit_kmh)) throw new Error('speed_limit_kmh must be a finite number or null');
    speedLimit = input.speed_limit_kmh;
  }

  const now = new Date().toISOString();
  const params = {
    id,
    name: input.name,
    short_name: optionalString(input.short_name, 'short_name'),
    corridor: optionalString(input.corridor, 'corridor'),
    category: optionalString(input.category, 'category'),
    latitude: input.latitude,
    longitude: input.longitude,
    speed_limit_kmh: speedLimit,
    description: optionalString(input.description, 'description'),
    coordinate_provenance: optionalString(input.coordinate_provenance, 'coordinate_provenance'),
    speed_limit_provenance: optionalString(input.speed_limit_provenance, 'speed_limit_provenance'),
    verified: verified ? 1 : 0,
    location_type: input.location_type,
    geometry_type: geometryType,
    geometry_json: geometry === null ? null : JSON.stringify(geometry),
    coordinate_source: input.coordinate_source,
    coordinate_precision: input.coordinate_precision,
    verified_by: verifiedBy,
    verified_at: verifiedAt,
    verification_note: verificationNote,
    status,
    created_at: now,
    updated_at: now
  };

  getDb()
    .prepare(`
      INSERT INTO locations (id, name, short_name, corridor, category, latitude, longitude, speed_limit_kmh,
        description, coordinate_provenance, speed_limit_provenance, verified, location_type, geometry_type,
        geometry_json, coordinate_source, coordinate_precision, verified_by, verified_at, verification_note,
        status, created_at, updated_at)
      VALUES (@id, @name, @short_name, @corridor, @category, @latitude, @longitude, @speed_limit_kmh,
        @description, @coordinate_provenance, @speed_limit_provenance, @verified, @location_type, @geometry_type,
        @geometry_json, @coordinate_source, @coordinate_precision, @verified_by, @verified_at, @verification_note,
        @status, @created_at, @updated_at)
    `)
    .run(params);

  return getLocation(id);
}

/**
 * Changes the status of an existing location. Never deletes.
 * @param {string} id
 * @param {'active'|'proposed'|'retired'} status
 * @returns {object} The updated full record.
 */
function setLocationStatus(id, status) {
  if (!LOCATION_STATUSES.includes(status)) {
    throw new Error(`status must be one of ${LOCATION_STATUSES.join(', ')}`);
  }
  if (getLocation(id) === null) throw new Error(`Unknown location id "${id}"`);
  getDb()
    .prepare('UPDATE locations SET status = ?, updated_at = ? WHERE id = ?')
    .run(status, new Date().toISOString(), id);
  return getLocation(id);
}

/**
 * Records a verification: verified = 1, verified_by, verified_at = now, verification_note = the evidence.
 * Refused for retired locations and for locations without a named coordinate source (the legacy seeds
 * have none, so they cannot be verified until a source is recorded). The note always replaces any older
 * note, so earlier evidence is never attributed to a new verifier.
 * @param {string} id
 * @param {{verified_by: string, verification_note: string}} details
 * @returns {object} The updated full record.
 */
function markLocationVerified(id, { verified_by, verification_note } = {}) {
  if (!isNonEmptyString(verified_by)) throw new Error('verified_by must be a non-empty string');
  if (!isNonEmptyString(verification_note)) {
    throw new Error('verification_note must be a non-empty string describing the evidence');
  }
  const record = getLocation(id);
  if (record === null) throw new Error(`Unknown location id "${id}"`);
  if (record.status === 'retired') throw new Error(`Location "${id}" is retired and cannot be verified`);
  assertVerifiableSource(record.coordinate_source, record.coordinate_precision);
  const now = new Date().toISOString();
  getDb()
    .prepare(`
      UPDATE locations
         SET verified = 1, verified_by = ?, verified_at = ?, verification_note = ?, updated_at = ?
       WHERE id = ?
    `)
    .run(verified_by, now, verification_note, now, id);
  return getLocation(id);
}

/**
 * D85: replaces a location's point with one from a named source and records the verification. The evidence
 * goes in verification_note. Same rules as markLocationVerified.
 * @returns {object} The updated full record.
 */
function setVerifiedPoint(id, input = {}) {
  if (!isFiniteNumber(input.latitude) || input.latitude < -90 || input.latitude > 90) {
    throw new Error('latitude must be a finite number between -90 and 90');
  }
  if (!isFiniteNumber(input.longitude) || input.longitude < -180 || input.longitude > 180) {
    throw new Error('longitude must be a finite number between -180 and 180');
  }
  if (!isNonEmptyString(input.coordinate_source)) throw new Error('coordinate_source must be a non-empty string');
  if (!isNonEmptyString(input.coordinate_provenance)) throw new Error('coordinate_provenance must be a non-empty string');
  if (!COORDINATE_PRECISIONS.includes(input.coordinate_precision)) {
    throw new Error(`coordinate_precision must be one of ${COORDINATE_PRECISIONS.join(', ')}`);
  }
  if (getLocation(id) === null) throw new Error(`Unknown location id "${id}"`);
  const db = getDb();
  return db.transaction(() => {
    db.prepare(`
      UPDATE locations
         SET latitude = ?, longitude = ?, coordinate_source = ?, coordinate_provenance = ?, coordinate_precision = ?
       WHERE id = ?
    `).run(input.latitude, input.longitude, input.coordinate_source, input.coordinate_provenance, input.coordinate_precision, id);
    return markLocationVerified(id, input);
  })();
}

module.exports = {
  setVerifiedPoint,
  LOCATION_TYPES,
  GEOMETRY_TYPES,
  COORDINATE_PRECISIONS,
  LOCATION_STATUSES,
  listLocations,
  getLocation,
  findActiveLocation,
  isActiveLocationId,
  toLegacyLocation,
  createLocation,
  setLocationStatus,
  markLocationVerified
};
