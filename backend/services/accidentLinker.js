// backend/services/accidentLinker.js
//
// Links accident records to registry locations (L4, D29, D66). Nothing here changes a source record.
//
// Rule (D66):
//   • A record links to EVERY active location whose registry point (latitude, longitude) is within
//     LINK_RADIUS_M (500 m) of the record's coordinates (haversine, sphere R = 6371000 m).
//   • Only records with coordinates and location_precision exact or approximate are linked. area and
//     named_place_only records are not auto-linked (a later admin task may link them by hand).
//   • confidence is 'low' while the location is unverified or its coordinate_precision is 'area_centroid'
//     (all six seed locations today). Otherwise it is 'medium'. 'high' is never written automatically.
//   • method is 'distance_to_registry_point'; distance_m is stored (rounded to 2 decimals).
//
// Re-running adds missing links and deletes nothing (INSERT OR IGNORE, see accidentRecordRepository.insertLinks).
// A link is not evidence that traffic in any video caused the accident.

const { getDb } = require('../db');
const accidentRecordRepository = require('../repositories/accidentRecordRepository');
const locationRepository = require('../repositories/locationRepository');

const LINK_RADIUS_M = 500;
const LINK_METHOD = 'distance_to_registry_point';

/**
 * Pure: distance in metres between two WGS84 points (haversine).
 * @returns {number}
 */
function distanceM(lat1, lon1, lat2, lon2) {
  return accidentRecordRepository.haversineM(lat1, lon1, lat2, lon2);
}

/**
 * Pure: the link confidence for a location (D66).
 * @param {{ verified: boolean, coordinate_precision: string }} location
 * @returns {'low'|'medium'}
 */
function linkConfidence(location) {
  if (location.verified !== true) return 'low';
  if (location.coordinate_precision === 'area_centroid') return 'low';
  return 'medium';
}

/**
 * Pure: the links one record should have, given the active locations. The record is not checked for
 * precision here (see linkRecords); callers pass only linkable records.
 * @param {{ id: string, latitude: number, longitude: number }} record
 * @param {object[]} locations Full location records (locationRepository shape).
 * @returns {{ accident_record_id: string, location_id: string, method: string, distance_m: number, confidence: string }[]}
 */
function planLinksForRecord(record, locations) {
  const links = [];
  for (const location of locations) {
    const distance = distanceM(record.latitude, record.longitude, location.latitude, location.longitude);
    if (distance > LINK_RADIUS_M) continue;
    links.push({
      accident_record_id: record.id,
      location_id: location.id,
      method: LINK_METHOD,
      distance_m: Math.round(distance * 100) / 100,
      confidence: linkConfidence(location)
    });
  }
  return links;
}

/**
 * Adds the missing links for the given records (or for every linkable record when recordIds is omitted).
 * Never deletes. Reads active locations only. Writes one transaction after the planning is done.
 * @param {string[]} [recordIds] Optional list of accident record ids.
 * @returns {{
 *   radius_m: number, locations_considered: number, records_considered: number,
 *   records_linkable: number, missing_record_ids: string[], links_planned: number, links_created: number,
 *   links_already_present: number
 * }}
 */
function linkRecords(recordIds) {
  getDb(); // opens the database and applies pending migrations (including 003)
  const locations = locationRepository.listLocations({ status: 'active' });
  const { records, missing_ids } = accidentRecordRepository.getLinkableRecords(recordIds);

  const plan = [];
  for (const record of records) {
    plan.push(...planLinksForRecord(record, locations));
  }

  const created = accidentRecordRepository.insertLinks(plan);
  const considered = recordIds === undefined ? records.length : new Set(recordIds).size;
  return {
    radius_m: LINK_RADIUS_M,
    locations_considered: locations.length,
    records_considered: considered,
    records_linkable: records.length,
    missing_record_ids: missing_ids,
    links_planned: plan.length,
    links_created: created,
    links_already_present: plan.length - created
  };
}

module.exports = {
  LINK_RADIUS_M,
  LINK_METHOD,
  distanceM,
  linkConfidence,
  planLinksForRecord,
  linkRecords
};
