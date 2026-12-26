// backend/__tests__/locationRegistry.test.js
//
// T4.3: single location registry. Checks the registry provenance fields and the exact-id helper,
// plus static checks that server.js keeps no hard-coded zones, no invented fallbacks and no legacy
// live-detection socket handlers (the zones, analytics and incident routes have been removed).
//
// No network: the local test env (__tests__/setup/testEnv.js) blocks non-local fetch.

const fs = require('fs');
const path = require('path');
const { server } = require('../server');
const { HYDERABAD_LOCATIONS, isRegistryLocationId } = require('../config/locations');

const EXPECTED_IDS = ['gachibowli', 'hitec-city', 'kukatpally', 'madhapur', 'punjagutta', 'secunderabad']; // seed entries
const SERVER_SRC = fs.readFileSync(path.resolve(__dirname, '../server.js'), 'utf8');

afterAll((done) => {
  if (server && server.listening) server.close(done);
  else done();
});

describe('location registry (backend/config/locations.js)', () => {
  test('has exactly the six canonical ids', () => {
    expect(HYDERABAD_LOCATIONS.map(l => l.id).sort()).toEqual(EXPECTED_IDS);
  });

  test('every entry carries the provenance fields with verified === false', () => {
    for (const loc of HYDERABAD_LOCATIONS) {
      expect(loc.coordinate_provenance).toBe('approximate area centroid (unverified)');
      expect(loc.verified).toBe(false);
      expect(loc.speed_limit_provenance).toBe('unverified nominal value');
    }
  });

  test('isRegistryLocationId is true for the six registry ids', () => {
    for (const id of EXPECTED_IDS) {
      expect(isRegistryLocationId(id)).toBe(true);
    }
  });

  test('isRegistryLocationId is false for dropped ids, short names, empty and non-string values', () => {
    expect(isRegistryLocationId('kondapur')).toBe(false);
    expect(isRegistryLocationId('HITEC City')).toBe(false);
    expect(isRegistryLocationId('Hitec-City')).toBe(false);
    expect(isRegistryLocationId('')).toBe(false);
    expect(isRegistryLocationId(null)).toBe(false);
    expect(isRegistryLocationId(undefined)).toBe(false);
    expect(isRegistryLocationId(42)).toBe(false);
  });
});

describe('static checks on server.js', () => {
  test('server.js contains no HYDERABAD_ZONES, no readAndRespond(42) and no "|| 72" fallback', () => {
    expect(SERVER_SRC).not.toMatch(/HYDERABAD_ZONES/);
    expect(SERVER_SRC).not.toMatch(/readAndRespond\(42\)/);
    expect(SERVER_SRC).not.toMatch(/\|\| 72/);
  });

  test('server.js has no legacy live-detection socket handlers and no live_traffic_update broadcast', () => {
    expect(SERVER_SRC).not.toMatch(/frame_index \|\| 0\) %/);
    expect(SERVER_SRC).not.toMatch(/push_detection_frame|resolve_incident|update_incident_status/);
    expect(SERVER_SRC).not.toMatch(/live_traffic_update/);
    expect(SERVER_SRC).not.toMatch(/isSocketIncidentTrigger|buildSocketIncident|buildBroadcastPayload/);
  });
});
