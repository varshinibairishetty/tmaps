// backend/scripts/verifyLocations.js
//
// D85: replaces the five legacy map points with OpenStreetMap points and records the verification (D28).
//
//   node scripts/verifyLocations.js                                  (dry run, the default: writes nothing)
//   node scripts/verifyLocations.js --commit --verified-by <user id>
//
// The points were read from OpenStreetMap (Nominatim search) on 2026-12-18. Each one names its OSM object, so it
// can be checked again at https://www.openstreetmap.org/<type>/<id>. Data © OpenStreetMap contributors, ODbL.
// Gachibowli and Kukatpally are verified as areas: no OSM object was found for the junction in their names.
// D98 (2026-12-21): Miyapur, KPHB Colony and Khairatabad (migration 010) were added; their points were read from
// OpenStreetMap on 2026-12-21 and checked to lie inside their GHMC wards.
// All points are written in one transaction, or none. A location that is already verified is left as it is.
// A retired location (Gachibowli, Kukatpally, Punjagutta since D98) is skipped.

const { getDb, closeDb } = require('../db');
const locationRepository = require('../repositories/locationRepository');

const CHECKED_ON = '2026-12-18';
const AREA_NOTE = 'Verified as an area only: no OpenStreetMap object was found for the junction in the name.';

const POINTS = Object.freeze([
  { id: 'hitec-city', latitude: 17.4516131, longitude: 78.3811018, object: 'way/435248359', label: 'Cyber Towers Junction', precision: 'approximate' },
  { id: 'gachibowli', latitude: 17.4436222, longitude: 78.3519638, object: 'node/701232038', label: 'Gachibowli area', precision: 'area_centroid', note: AREA_NOTE },
  { id: 'kukatpally', latitude: 17.4930841, longitude: 78.4054408, object: 'node/1184187429', label: 'Kukatpally area', precision: 'area_centroid', note: AREA_NOTE },
  { id: 'punjagutta', latitude: 17.4271001, longitude: 78.4525454, object: 'way/312362150', label: 'Punjagutta Flyover', precision: 'approximate' },
  { id: 'secunderabad', latitude: 17.4409014, longitude: 78.4985547, object: 'node/321710524', label: 'Clock Tower', precision: 'approximate' },
  // D98: added 2026-12-21.
  { id: 'miyapur', latitude: 17.4967452, longitude: 78.3632758, object: 'node/7836396286', label: 'Miyapur X Road Bus Stop', precision: 'approximate', checkedOn: '2026-12-21' },
  { id: 'kphb-colony', latitude: 17.4957767, longitude: 78.3948668, object: 'node/11736385868', label: 'Jntu Bus Station', precision: 'approximate', checkedOn: '2026-12-21' },
  { id: 'khairatabad', latitude: 17.4129744, longitude: 78.4610582, object: 'node/289582025', label: 'Khairatabad metro station', precision: 'approximate', checkedOn: '2026-12-21' }
]);

function verifyLocations({ commit = false, verifiedBy = null } = {}) {
  const report = [];
  const apply = () => {
    for (const point of POINTS) {
      const before = locationRepository.getLocation(point.id);
      if (!before) throw new Error(`Unknown location id "${point.id}"`);
      if (before.verified) {
        report.push({ id: point.id, result: 'already verified' });
        continue;
      }
      if (before.status === 'retired') {
        report.push({ id: point.id, result: 'retired, skipped' });
        continue;
      }
      if (commit) {
        locationRepository.setVerifiedPoint(point.id, {
          latitude: point.latitude,
          longitude: point.longitude,
          coordinate_source: `OpenStreetMap ${point.object}`,
          coordinate_provenance: `OpenStreetMap: ${point.label}`,
          coordinate_precision: point.precision,
          verified_by: verifiedBy,
          verification_note: `${point.label} found in OpenStreetMap (${point.object}) on ${point.checkedOn || CHECKED_ON}. `
            + (before.coordinate_source === `OpenStreetMap ${point.object}`
              ? `Point added from this source by migration 010 (D98): ${before.latitude}, ${before.longitude}.`
              : `Previous point: ${before.latitude}, ${before.longitude}, with no named source.`)
            + (point.note ? ` ${point.note}` : '')
        });
      }
      report.push({
        id: point.id,
        result: commit ? 'verified' : 'would be verified',
        from: [before.latitude, before.longitude],
        to: [point.latitude, point.longitude]
      });
    }
  };
  if (commit) getDb().transaction(apply)();
  else apply();
  return report;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const commit = args.includes('--commit');
  const at = args.indexOf('--verified-by');
  const verifiedBy = at >= 0 ? args[at + 1] : null;
  try {
    console.log(JSON.stringify(verifyLocations({ commit, verifiedBy }), null, 2));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  } finally {
    closeDb();
  }
}

module.exports = { POINTS, verifyLocations };
