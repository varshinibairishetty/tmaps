// backend/config/locations.js
//
// This file is SEED and COMPATIBILITY data plus HYDERABAD_METRO_BBOX.
// - The six entries below are seed/compatibility data. Migration 002 seeds copies of them into SQLite
//   (locationRepository.test.js keeps the copies equal). They are not the product's geographic scope.
// - Madhapur is retired (D76): migration 006 sets its SQLite status to 'retired', so it is in no active list. Its entry
//   stays here only because migration 002 seeds it and old records still point to it.
// - Runtime location reads go through the SQLite registry (backend/repositories/locationRepository.js, L2):
//   the legacy upload tagging and the telemetry, weather and traffic helpers. Nothing reads this array for
//   runtime location lookups any more; HYDERABAD_LOCATIONS and getLocationById/isRegistryLocationId remain
//   only for seeding, compatibility and existing tests.
// - D98 (2026-12-21): migration 010 retires Gachibowli, Kukatpally and Punjagutta and adds Miyapur, KPHB Colony and
//   Khairatabad (places with published accident history). The new locations exist only in SQLite; the entries below
//   stay unchanged because migration 002 seeds them and old records still point to them.
// - HYDERABAD_METRO_BBOX is still read from here (trafficService.getActiveIncidents).
//
// Configuration of core monitored traffic locations in Hyderabad, Telangana, India.
// Provides approximate geographic coordinates (WGS84), nominal speed limits,
// and metropolitan bounding box for incident and flow querying.

const HYDERABAD_LOCATIONS = [
  {
    id: 'hitec-city',
    name: 'HITEC City (Cyber Towers Junction)',
    short_name: 'HITEC City',
    corridor: 'Madhapur - Gachibowli Arterial',
    category: 'IT Corridor / Multi-way Overpass',
    latitude: 17.4504,
    longitude: 78.3808,
    speed_limit_kmh: 50,
    speed_limit_provenance: 'unverified nominal value',
    coordinate_provenance: 'approximate area centroid (unverified)',
    verified: false,
    description: 'Major intersection connecting Cyber Towers, Mindspace, and the Financial District.'
  },
  {
    id: 'gachibowli',
    name: 'Gachibowli Junction (ORR Interlink)',
    short_name: 'Gachibowli',
    corridor: 'Outer Ring Road (ORR) Arterial',
    category: 'Arterial Expressway Interlink',
    latitude: 17.4401,
    longitude: 78.3489,
    speed_limit_kmh: 60,
    speed_limit_provenance: 'unverified nominal value',
    coordinate_provenance: 'approximate area centroid (unverified)',
    verified: false,
    description: 'High-speed junction connecting Financial District, ORR flyover, and HCU.'
  },
  {
    id: 'madhapur',
    name: 'Madhapur (Mindspace / Durgam Cheruvu)',
    short_name: 'Madhapur',
    corridor: 'Durgam Cheruvu Incline Corridor',
    category: 'Urban Bottleneck Corridor',
    latitude: 17.4481,
    longitude: 78.3915,
    speed_limit_kmh: 40,
    speed_limit_provenance: 'unverified nominal value',
    coordinate_provenance: 'approximate area centroid (unverified)',
    verified: false,
    description: 'High-density link road approaching Durgam Cheruvu Cable Bridge.'
  },
  {
    id: 'kukatpally',
    name: 'Kukatpally (Y-Junction / NH 65)',
    short_name: 'Kukatpally',
    corridor: 'National Highway 65 / Balanagar Link',
    category: 'Dense Commercial Transit Node',
    latitude: 17.4875,
    longitude: 78.4037,
    speed_limit_kmh: 50,
    speed_limit_provenance: 'unverified nominal value',
    coordinate_provenance: 'approximate area centroid (unverified)',
    verified: false,
    description: 'Major transit choke-point connecting Northern suburbs and industrial zones.'
  },
  {
    id: 'punjagutta',
    name: 'Punjagutta (Central Flyover Hub)',
    short_name: 'Punjagutta',
    corridor: 'Central Hyderabad Inner Ring',
    category: 'High-Volume Central Flyover Node',
    latitude: 17.4265,
    longitude: 78.4526,
    speed_limit_kmh: 40,
    speed_limit_provenance: 'unverified nominal value',
    coordinate_provenance: 'approximate area centroid (unverified)',
    verified: false,
    description: 'Historic commercial junction with multi-tier flyover connecting Banjara Hills and Begumpet.'
  },
  {
    id: 'secunderabad',
    name: 'Secunderabad (Clock Tower / Station Corridor)',
    short_name: 'Secunderabad',
    corridor: 'Twin City Connector Arterial',
    category: 'Mixed Transit Hub & Rail Terminal Link',
    latitude: 17.4411,
    longitude: 78.4983,
    speed_limit_kmh: 40,
    speed_limit_provenance: 'unverified nominal value',
    coordinate_provenance: 'approximate area centroid (unverified)',
    verified: false,
    description: 'Transit hub adjacent to major railway terminal and intercity bus stands.'
  }
];

// Bounding box for Greater Hyderabad metropolitan area [minLon, minLat, maxLon, maxLat]
const HYDERABAD_METRO_BBOX = {
  min_lon: 78.30,
  min_lat: 17.34,
  max_lon: 78.56,
  max_lat: 17.52
};

function getLocationById(id) {
  if (!id) return null;
  const target = String(id).toLowerCase().trim();
  return HYDERABAD_LOCATIONS.find(loc => 
    loc.id.toLowerCase() === target || 
    loc.short_name.toLowerCase() === target
  ) || null;
}

// T4.3: exact, case-sensitive match on the registry `id` only (no short_name matching).
// Used to decide whether a pushed frame may create an incident. Returns false for any non-string.
function isRegistryLocationId(id) {
  if (typeof id !== 'string') return false;
  return HYDERABAD_LOCATIONS.some(loc => loc.id === id);
}

module.exports = {
  HYDERABAD_LOCATIONS,
  HYDERABAD_METRO_BBOX,
  getLocationById,
  isRegistryLocationId
};
