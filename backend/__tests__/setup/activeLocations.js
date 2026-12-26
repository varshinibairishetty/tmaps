// D98 (2026-12-21): the active location set after migration 010, shared by the test suites.
// Migration 010 retires Gachibowli, Kukatpally and Punjagutta and adds Miyapur, KPHB Colony and Khairatabad.
// Registry lists are in rowid order: the two remaining seeds first, then the three rows added by 010.
const { HYDERABAD_LOCATIONS } = require('../../config/locations');

const RETIRED_BY_010 = ['gachibowli', 'kukatpally', 'punjagutta'];
const RETIRED_IDS = ['gachibowli', 'kukatpally', 'madhapur', 'punjagutta'];
const NEW_IDS = ['miyapur', 'kphb-colony', 'khairatabad'];
const ACTIVE_ORDER = ['hitec-city', 'secunderabad', 'miyapur', 'kphb-colony', 'khairatabad'];
const ACTIVE_IDS = [...ACTIVE_ORDER].sort();

// D87: the config speed limits are assumed values, so the API shape reports them as missing.
const withoutAssumedLimit = (l) => ({ ...l, speed_limit_kmh: null, speed_limit_provenance: null });

/** The legacy API shape (config/locations.js keys and order) of the three rows added by migration 010. */
const NEW_LEGACY = [
  {
    id: 'miyapur', name: 'Miyapur (X Roads / NH 65)', short_name: 'Miyapur', corridor: 'National Highway 65',
    category: 'Highway Junction', latitude: 17.4967452, longitude: 78.3632758, speed_limit_kmh: null,
    speed_limit_provenance: null, coordinate_provenance: 'OpenStreetMap: Miyapur X Road Bus Stop', verified: false,
    description: 'Miyapur X Roads on NH 65. The Footpath Initiative study names NH 65 at Miyapur as the most dangerous road for pedestrians in Hyderabad (2017-2019).'
  },
  {
    id: 'kphb-colony', name: 'KPHB Colony (JNTU Junction / NH 65)', short_name: 'KPHB Colony', corridor: 'National Highway 65',
    category: 'Highway Junction', latitude: 17.4957767, longitude: 78.3948668, speed_limit_kmh: null,
    speed_limit_provenance: null, coordinate_provenance: 'OpenStreetMap: Jntu Bus Station', verified: false,
    description: 'JNTU junction on NH 65 at KPHB Colony, Kukatpally.'
  },
  {
    id: 'khairatabad', name: 'Khairatabad (Metro Station / Flyover)', short_name: 'Khairatabad', corridor: 'Central Hyderabad',
    category: 'Central Commercial Node', latitude: 17.4129744, longitude: 78.4610582, speed_limit_kmh: null,
    speed_limit_provenance: null, coordinate_provenance: 'OpenStreetMap: Khairatabad metro station', verified: false,
    description: 'Khairatabad metro station by the Khairatabad flyover, central Hyderabad, next to Punjagutta.'
  }
];

/** The active locations in the legacy API shape, in registry order. */
const ACTIVE_LEGACY = [
  ...HYDERABAD_LOCATIONS.filter((l) => !RETIRED_IDS.includes(l.id)).map(withoutAssumedLimit),
  ...NEW_LEGACY
];

/** updated_at of each seed row after all migrations. */
function seedUpdatedAt(id) {
  if (id === 'madhapur') return '2026-12-18T00:00:00.000Z';
  if (RETIRED_BY_010.includes(id)) return '2026-12-21T00:00:00.000Z';
  return '2026-12-09T00:00:00.000Z';
}

module.exports = {
  RETIRED_BY_010, RETIRED_IDS, NEW_IDS, ACTIVE_ORDER, ACTIVE_IDS, NEW_LEGACY, ACTIVE_LEGACY,
  withoutAssumedLimit, seedUpdatedAt
};
