// backend/services/areaHistoryService.js
//
// D97 (2026-12-21): accident history (H) for the Provisional Risk Index, rebuilt after D96.
// Source: The Footpath Initiative's study of fatal pedestrian crashes per GHMC ward, 2017-2019 (police FIRs),
// read from the published top-15 ward table (see the reference file for links).
//
// Each location is matched to the one ward that contains it. If that ward's count is published, H is the
// ward total scaled against the highest ward in the study (33 = 100). If it is not published, H is missing,
// with a reason. Nothing is guessed, filled in or averaged.
//
// The file is read-only and validated on load: year counts must add up to the total, the scale maximum must
// match the highest ward, and every link must name a known location id. A bad file throws.

const fs = require('fs');
const path = require('path');

const DEFAULT_FILE = path.resolve(__dirname, '..', 'reference', 'hyderabad_ward_pedestrian_fatal_crashes_2017_2019.json');
const METHOD = 'ward-fpc-2';
const REASON_NOT_PUBLISHED = 'ward_count_not_published';
const REASON_NO_WARD = 'historical_context_not_available';

let cache = null;

function isCount(n) {
  return Number.isInteger(n) && n >= 0;
}

/**
 * Reads and validates the reference file. Throws on any problem.
 * @param {string} [file]
 */
function loadReference(file = DEFAULT_FILE) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const key of ['dataset_id', 'publisher', 'source_url', 'retrieved_on', 'metric']) {
    if (typeof data[key] !== 'string' || data[key] === '') throw new Error(`Area history file: missing ${key}`);
  }
  if (!/^https:\/\//.test(data.source_url)) throw new Error('Area history file: source_url must be https');
  if (!Array.isArray(data.wards) || data.wards.length === 0) throw new Error('Area history file: no wards');

  const wards = new Map();
  for (const w of data.wards) {
    if (!isCount(w.ward_no) || typeof w.name !== 'string') throw new Error('Area history file: bad ward row');
    for (const k of ['y2017', 'y2018', 'y2019', 'total']) {
      if (!isCount(w[k])) throw new Error(`Area history file: ward ${w.ward_no} has a bad ${k}`);
    }
    if (w.y2017 + w.y2018 + w.y2019 !== w.total) throw new Error(`Area history file: ward ${w.ward_no} years do not add up`);
    if (wards.has(w.ward_no)) throw new Error(`Area history file: ward ${w.ward_no} repeated`);
    wards.set(w.ward_no, w);
  }

  const max = data.scale && data.scale.max_ward_total;
  const highest = Math.max(...[...wards.values()].map((w) => w.total));
  if (!isCount(max) || max === 0 || max !== highest) throw new Error('Area history file: scale maximum does not match the highest ward');

  const links = new Map();
  for (const l of (data.location_wards && data.location_wards.links) || []) {
    if (typeof l.location_id !== 'string' || !isCount(l.ward_no) || typeof l.ward_name !== 'string') {
      throw new Error('Area history file: bad location link');
    }
    if (links.has(l.location_id)) throw new Error(`Area history file: location ${l.location_id} linked twice`);
    links.set(l.location_id, l);
  }
  return { data, wards, links, max };
}

function reference() {
  if (!cache) cache = loadReference();
  return cache;
}

/**
 * History input for one location.
 * @param {string|null} locationId
 * @param {object} [ref] A loaded reference (tests); defaults to the cached file.
 * @returns {object|null} { value, method, wards, ... } when available; { value: null, reason, ... } when the
 *   ward count is not published; null when the location has no ward link.
 */
function getHistoryForLocation(locationId, ref = reference()) {
  if (!locationId) return null;
  const link = ref.links.get(locationId);
  if (!link) return null;
  const { data } = ref;
  const common = {
    method: METHOD,
    metric: data.metric,
    period: `${data.reporting_period.from_year}-${data.reporting_period.to_year}`,
    publisher: data.publisher,
    source_url: data.source_url
  };
  const ward = ref.wards.get(link.ward_no);
  if (!ward) {
    return { value: null, reason: REASON_NOT_PUBLISHED, ward_no: link.ward_no, ward_name: link.ward_name, ...common };
  }
  const value = Math.round((ward.total / ref.max) * 1000) / 10;
  return {
    value,
    ...common,
    scale_max: ref.max,
    wards: [{ ward_no: ward.ward_no, name: `Ward ${ward.ward_no} ${ward.name}`, exact: true, count_min: ward.total, count_max: ward.total }]
  };
}

module.exports = { getHistoryForLocation, loadReference, METHOD, REASON_NOT_PUBLISHED, DEFAULT_FILE };
