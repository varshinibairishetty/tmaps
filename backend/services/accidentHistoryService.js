// backend/services/accidentHistoryService.js
//
// Historical accident context (T4.2).
//
// Real records only (D87): the verified_official rows of accident_records that are linked to a location
// (accident_location_links, L4: within 500 m of the registry point). Counts are per location and by the
// source's own severity labels. No score, no hotspot. With no linked records the result is an honest
// empty one (D40). The old demonstration fixtures and DEMO_MODE are no longer read.

const accidentRecordRepository = require('../repositories/accidentRecordRepository');

const NO_SOURCE = 'No verified accident source in local store';
const NO_RECORDS_NOTE = 'no records in local store — not evidence of low risk';
const NO_PERIOD_RECORDS_NOTE = 'no linked records in the requested period — not evidence of low risk';

// L4: real-mode lookups use the links made by services/accidentLinker.js (within LINK_RADIUS_M of the point).
const LINK_RADIUS_M = 500;
const SCOPE = 'within_500_m';
const LIMITATION = 'A nearby record is not evidence that traffic in any video caused it. Links use the location\'s '
  + 'approximate registry point (distance only), not the exact place of the accident.';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A bad query (for example a malformed from/to). The route turns it into HTTP 400. */
class HistoryQueryError extends Error {}

function isCalendarDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/**
 * Validates an optional inclusive period (YYYY-MM-DD) from a query object.
 * @param {{from?: unknown, to?: unknown}} [query]
 * @returns {{from: string|null, to: string|null}}
 * @throws {HistoryQueryError} For a malformed date or from after to.
 */
function parseHistoryPeriod(query = {}) {
  const period = { from: null, to: null };
  for (const name of ['from', 'to']) {
    const value = query[name];
    if (value === undefined || value === null) continue; // absent: no bound on that side
    if (!isCalendarDate(value)) {
      throw new HistoryQueryError(`${name} must be a date in YYYY-MM-DD form (for example 2024-01-31)`);
    }
    period[name] = value;
  }
  if (period.from && period.to && period.from > period.to) {
    throw new HistoryQueryError('from must not be after to');
  }
  return period;
}

/** Output shape of one stored record (the source's own severity label, never a score). */
function toApiRecord(record) {
  return {
    id: record.id,
    occurred_at: record.occurred_at,
    date_precision: record.attributes?.date_precision ?? null,
    severity: record.severity,
    location_precision: record.location_precision,
    verification_status: record.verification_status,
    source_id: record.source_id,
    source_name: record.source_name
  };
}

/** One entry per source (source_id), with the manifest fields that describe it. */
function sourcesOf(records) {
  const bySource = new Map();
  for (const record of records) {
    if (bySource.has(record.source_id)) continue;
    bySource.set(record.source_id, {
      source_id: record.source_id,
      source_name: record.source_name,
      source_reference: record.source_url ?? null,
      licence: record.licence ?? null,
      period: record.period ?? null
    });
  }
  return [...bySource.values()];
}

function countBySeverity(records) {
  const counts = {};
  for (const record of records) {
    const label = record.severity ?? 'not reported';
    counts[label] = (counts[label] || 0) + 1;
  }
  return counts;
}

/**
 * Listing for GET /api/accidents/historical.
 * @returns {Object} Verified records, or an honest empty listing.
 */
function getAccidentListing() {
  // L4 (owner 2026-12-17): every distinct verified_official record, linked or not. Each record is listed once, so
  // total_accidents is a count of DISTINCT record ids. linked_locations lists its links (retired ones included).
  const linked = accidentRecordRepository.listVerifiedRecordsDistinct({ statuses: ['verified_official'] });
  if (linked.length === 0) {
    return {
      data_provenance: 'HISTORICAL_RECORD',
      verification_status: 'no_verified_data',
      is_official_verified: false,
      source: NO_SOURCE,
      total_accidents: 0,
      accidents: [],
      note: NO_RECORDS_NOTE
    };
  }
  const distinctIds = new Set(linked.map((record) => record.id));
  const sources = sourcesOf(linked);
  return {
    data_provenance: 'HISTORICAL_RECORD',
    verification_status: 'verified_official',
    is_official_verified: true,
    source: sources.map((s) => s.source_name).join('; '),
    sources,
    scope: 'all_verified_records',
    link_radius_m: LINK_RADIUS_M,
    note: 'linked_locations is empty for a record that is not linked (for example named_place_only or area precision, or no location within 500 m). Do not add counts across locations.',
    total_accidents: distinctIds.size,
    accidents: linked.map((record) => ({
      ...toApiRecord(record),
      linked_locations: record.linked_locations
    })),
    limitation: LIMITATION
  };
}

/**
 * Real-mode lookup (L4): verified records linked to this location (within 500 m of its registry point).
 * No score and no hotspot. Counts are by the source's own severity labels, for THIS location only.
 * @param {string} cleanId Lower-case, trimmed location id.
 * @param {{from: string|null, to: string|null, includePending: boolean}} options
 */
function linkedLocationHistory(cleanId, { from, to, includePending }) {
  const statuses = includePending ? ['verified_official', 'pending_verification'] : ['verified_official'];
  const records = accidentRecordRepository.findLinkedRecords({ locationId: cleanId, from, to, statuses });
  const period = from || to ? { from, to } : null;

  if (records.length === 0) {
    return {
      location_id: cleanId,
      data_provenance: 'HISTORICAL_RECORD',
      verification_status: 'no_verified_data',
      is_official_verified: false,
      source: NO_SOURCE,
      sources: [],
      scope: SCOPE,
      link_radius_m: LINK_RADIUS_M,
      period,
      total_recorded_accidents: 0,
      counts_by_severity: {},
      accidents: [],
      limitation: LIMITATION,
      note: period ? NO_PERIOD_RECORDS_NOTE : NO_RECORDS_NOTE
    };
  }

  const allVerified = records.every((r) => r.verification_status === 'verified_official');
  const sources = sourcesOf(records);
  return {
    location_id: cleanId,
    data_provenance: 'HISTORICAL_RECORD',
    verification_status: allVerified ? 'verified_official' : 'includes_pending_verification',
    is_official_verified: allVerified,
    source: sources.map((s) => s.source_name).join('; '),
    sources,
    scope: SCOPE,
    link_radius_m: LINK_RADIUS_M,
    period,
    total_recorded_accidents: records.length,
    counts_by_severity: countBySeverity(records),
    accidents: records.map((record) => ({ ...toApiRecord(record), link: record.link })),
    limitation: LIMITATION
  };
}

/**
 * Historical accident context for one location.
 * @param {string} locationId
 * @param {{from?: string, to?: string, includePending?: boolean}} [options]
 *   from/to: optional inclusive YYYY-MM-DD period (validated, see parseHistoryPeriod).
 *   includePending: also return pending_verification records (default false).
 * @returns {Object} The linked
 *   verified records for this location, or an honest empty result. Never a score.
 * @throws {HistoryQueryError} For a malformed period.
 */
function getLocationAccidentHistory(locationId, options = {}) {
  const cleanId = String(locationId || '').toLowerCase().trim();

  const period = parseHistoryPeriod(options);
  return linkedLocationHistory(cleanId, { ...period, includePending: options.includePending === true });
}

module.exports = {
  getAccidentListing,
  getLocationAccidentHistory,
  parseHistoryPeriod,
  HistoryQueryError
};
