// backend/__tests__/liveDataFoundation.test.js
//
// Unit and integration tests for Phase 2 Live Data Foundation:
//   • Hyderabad locations catalog & bounding box
//   • Live weather normalization & caching
//   • Traffic flow normalization & unconfigured credential handling
//   • Network guard (T1.2): no test reaches Open-Meteo or TomTom
//
// T1.2: the provider calls below are answered by a stub (fixtures chosen by URL), not
// the network. The dummy TomTom key and the cleared OpenWeather key are set BEFORE the
// services are required, because trafficService.js and weatherService.js call dotenv at
// require time and dotenv never overrides a variable that is already set.

// ---- Environment (must run before the service requires below) -------------------
const ORIGINAL_TOMTOM_KEY = process.env.TOMTOM_API_KEY;
const ORIGINAL_OPENWEATHER_KEY = process.env.OPENWEATHER_API_KEY;
process.env.TOMTOM_API_KEY = 'test-key-not-real';
delete process.env.OPENWEATHER_API_KEY;

const { HYDERABAD_LOCATIONS, HYDERABAD_METRO_BBOX, getLocationById } = require('../config/locations');
const { interpretWeatherCode, getLocationWeather } = require('../services/weatherService');
const { normalizeTrafficFlow, isTomTomConfigured, getLocationTrafficFlow } = require('../services/trafficService');

// ---- Test fixtures ----------------------------------------------------------------
// TEST FIXTURES: every value below is invented for the test. None is a real observation.

// Open-Meteo `current` block, read by weatherService.fetchFromOpenMeteo.
const FIXTURE_WEATHER = {
  current: {
    temperature_2m: 28.5,
    relative_humidity_2m: 64,
    precipitation: 2.5,
    weather_code: 61,
    wind_speed_10m: 12.4,
    visibility: 8000
  }
};

// TomTom flowSegmentData, read by trafficService.normalizeTrafficFlow.
const FIXTURE_FLOW = {
  flowSegmentData: {
    currentSpeed: 22,
    freeFlowSpeed: 40,
    currentTravelTime: 180,
    freeFlowTravelTime: 90,
    confidence: 0.9,
    roadClosure: false
  }
};

// TomTom incidentDetails, read by trafficService.getActiveIncidents. One fake incident.
const FIXTURE_INCIDENTS = {
  incidents: [{
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [78.3808, 17.4504] },
    properties: {
      id: 'TEST-FIXTURE-INCIDENT-1',
      iconCategory: 1,
      magnitudeOfDelay: 2,
      events: [{ description: 'TEST FIXTURE - not a real incident', code: 0 }],
      startTime: '2000-01-01T00:00:00Z',
      endTime: null,
      from: 'TEST FIXTURE junction A',
      to: 'TEST FIXTURE junction B',
      length: 500
    }
  }]
};

// ---- Stub fetch -------------------------------------------------------------------
// Captured before the spy is installed: this is the network guard from testEnv.js,
// which lets local hosts through to the real fetch.
const realFetchForLocal = global.fetch;
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

function jsonResponse(body) {
  return { ok: true, status: 200, json: async () => body };
}

// Chooses a fake response by URL host and path. Local URLs pass through. Any other URL rejects.
function stubFetch(input, init) {
  const raw = typeof input === 'string' ? input : (input && input.url) || String(input);
  let url;
  try {
    url = new URL(raw);
  } catch {
    return Promise.reject(new Error('Network access blocked in tests: (unparseable URL). Stub fetch in the test.'));
  }
  if (url.hostname === 'api.open-meteo.com' && url.pathname.startsWith('/v1/forecast')) {
    return Promise.resolve(jsonResponse(FIXTURE_WEATHER));
  }
  if (url.hostname === 'api.tomtom.com' && url.pathname.startsWith('/traffic/services/4/flowSegmentData')) {
    return Promise.resolve(jsonResponse(FIXTURE_FLOW));
  }
  if (url.hostname === 'api.tomtom.com' && url.pathname.startsWith('/traffic/services/5/incidentDetails')) {
    return Promise.resolve(jsonResponse(FIXTURE_INCIDENTS));
  }
  if (LOCAL_HOSTS.includes(url.hostname)) {
    return realFetchForLocal(input, init);
  }
  return Promise.reject(new Error(`Network access blocked in tests: ${url.hostname}. Stub fetch in the test.`));
}

let fetchSpy;

beforeAll(() => {
  fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(stubFetch);
});

beforeEach(() => {
  fetchSpy.mockClear();
});

afterAll(() => {
  fetchSpy.mockRestore();
  if (ORIGINAL_TOMTOM_KEY === undefined) delete process.env.TOMTOM_API_KEY;
  else process.env.TOMTOM_API_KEY = ORIGINAL_TOMTOM_KEY;
  if (ORIGINAL_OPENWEATHER_KEY === undefined) delete process.env.OPENWEATHER_API_KEY;
  else process.env.OPENWEATHER_API_KEY = ORIGINAL_OPENWEATHER_KEY;
});

// URLs passed to the stubbed fetch during the current test.
function calledUrls() {
  return fetchSpy.mock.calls.map(([input]) => (typeof input === 'string' ? input : input.url));
}
const isOpenMeteo = (u) => u.includes('api.open-meteo.com');

describe('Phase 2: Live Data Foundation', () => {
  describe('1. Hyderabad Locations Configuration', () => {
    test('contains the 6 seed entries (Madhapur is kept as a seed, retired in SQLite)', () => {
      expect(HYDERABAD_LOCATIONS).toBeDefined();
      expect(HYDERABAD_LOCATIONS.length).toBe(6);

      const expectedIds = ['hitec-city', 'gachibowli', 'madhapur', 'kukatpally', 'punjagutta', 'secunderabad'];
      const actualIds = HYDERABAD_LOCATIONS.map(l => l.id);
      expect(actualIds).toEqual(expect.arrayContaining(expectedIds));
    });

    test('each location has valid coordinates, display names, and speed limits', () => {
      HYDERABAD_LOCATIONS.forEach(loc => {
        expect(loc.id).toBeTruthy();
        expect(loc.name).toBeTruthy();
        expect(loc.latitude).toBeGreaterThan(17.0);
        expect(loc.latitude).toBeLessThan(18.0);
        expect(loc.longitude).toBeGreaterThan(78.0);
        expect(loc.longitude).toBeLessThan(79.0);
        expect(loc.speed_limit_kmh).toBeGreaterThanOrEqual(40);
      });
    });

    test('getLocationById correctly looks up locations by exact ID and short name', () => {
      const hitec = getLocationById('hitec-city');
      expect(hitec).toBeDefined();
      expect(hitec.name).toContain('HITEC City');

      const gachibowli = getLocationById('Gachibowli');
      expect(gachibowli).toBeDefined();
      expect(gachibowli.id).toBe('gachibowli');

      const nonExistent = getLocationById('non-existent-junction');
      expect(nonExistent).toBeNull();
    });

    test('metropolitan bounding box encloses all 6 junctions', () => {
      HYDERABAD_LOCATIONS.forEach(loc => {
        expect(loc.latitude).toBeGreaterThanOrEqual(HYDERABAD_METRO_BBOX.min_lat);
        expect(loc.latitude).toBeLessThanOrEqual(HYDERABAD_METRO_BBOX.max_lat);
        expect(loc.longitude).toBeGreaterThanOrEqual(HYDERABAD_METRO_BBOX.min_lon);
        expect(loc.longitude).toBeLessThanOrEqual(HYDERABAD_METRO_BBOX.max_lon);
      });
    });
  });

  describe('2. Weather Normalization & Code Interpretation', () => {
    test('accurately interprets WMO weather codes', () => {
      expect(interpretWeatherCode(0).condition).toBe('Clear Sky');
      expect(interpretWeatherCode(2).condition).toBe('Partly Cloudy');
      expect(interpretWeatherCode(3).condition).toBe('Overcast');
      expect(interpretWeatherCode(45).condition).toContain('Fog');
      expect(interpretWeatherCode(61).condition).toBe('Rain');
      expect(interpretWeatherCode(65).condition).toBe('Heavy Rain');
      expect(interpretWeatherCode(95).condition).toBe('Thunderstorm');
    });

    test('handles missing or zero precipitation correctly', () => {
      const clear = interpretWeatherCode(0, 0);
      expect(clear.category).toBe('clear');

      const rainByPrecip = interpretWeatherCode(0, 3.5);
      expect(rainByPrecip.category).toBe('rain');
    });

    test('getLocationWeather returns structured normalized object with freshness indicator', async () => {
      const loc = HYDERABAD_LOCATIONS[0];
      // forceRefresh=true bypasses the module-level cache, so the result does not depend on test order.
      const result = await getLocationWeather(loc, true);

      expect(result).toBeDefined();
      expect(result.location_id).toBe(loc.id);
      expect(result.provider).toBeTruthy();
      expect(result.conditions).toBeDefined();
      expect(['live', 'cached', 'stale', 'unavailable']).toContain(result.data_freshness);

      // T1.2: the stubbed Open-Meteo response was used and normalized from the fixture.
      expect(calledUrls().filter(isOpenMeteo)).toHaveLength(1);
      expect(result.provider).toBe('Open-Meteo REST API');
      expect(result.data_freshness).toBe('live');
      expect(result.missing_attributes).toEqual([]);
      expect(result.conditions.temperature_c).toBe(28.5);
      expect(result.conditions.precipitation_mm).toBe(2.5);
      expect(result.conditions.weather_code).toBe(61);
      expect(result.conditions.condition_text).toBe('Rain');
    });
  });

  describe('3. Traffic Flow Normalization & Data Integrity', () => {
    test('accurately computes speed ratio, congestion percentage, and delay seconds', () => {
      const rawFlow = {
        currentSpeed: 20,
        freeFlowSpeed: 50,
        currentTravelTime: 360,
        freeFlowTravelTime: 144,
        confidence: 0.95,
        roadClosure: false
      };

      const normalized = normalizeTrafficFlow('hitec-city', rawFlow);

      expect(normalized.location_id).toBe('hitec-city');
      expect(normalized.metrics.current_speed_kmh).toBe(20);
      expect(normalized.metrics.free_flow_speed_kmh).toBe(50);
      expect(normalized.metrics.speed_ratio).toBe(0.4);
      // Congestion: 1 - 0.4 = 60%
      expect(normalized.metrics.congestion_level_pct).toBe(60);
      expect(normalized.metrics.delay_seconds).toBe(216);
      expect(normalized.metrics.road_closure).toBe(false);
    });

    test('correctly handles zero speed degradation as 0% congestion', () => {
      const freeFlow = {
        currentSpeed: 60,
        freeFlowSpeed: 60,
        currentTravelTime: 120,
        freeFlowTravelTime: 120,
        confidence: 1.0,
        roadClosure: false
      };

      const normalized = normalizeTrafficFlow('gachibowli', freeFlow);
      expect(normalized.metrics.congestion_level_pct).toBe(0);
      expect(normalized.metrics.delay_seconds).toBe(0);
    });

    test('reports unconfigured status transparently without inventing synthetic speeds when key is missing', async () => {
      const originalKey = process.env.TOMTOM_API_KEY;
      delete process.env.TOMTOM_API_KEY;

      const loc = HYDERABAD_LOCATIONS[1];
      // forceRefresh=true: the key check must run, not a cached flow result.
      const result = await getLocationTrafficFlow(loc, true);

      expect(result.data_freshness).toBe('unconfigured');
      expect(result.status).toBe('unconfigured');
      expect(result.message).toContain('TOMTOM_API_KEY');
      expect(result.metrics).toBeNull();
      // No provider call is attempted without a key.
      expect(calledUrls()).toHaveLength(0);

      if (originalKey) process.env.TOMTOM_API_KEY = originalKey;
    });
  });

  describe('4. Network guard (T1.2)', () => {
    test('after the stub is removed, a non-local fetch is rejected by the guard', async () => {
      // Restores the real guard from testEnv.js (the spy wraps it, so mockRestore puts it back).
      fetchSpy.mockRestore();
      await expect(fetch('https://example.com/x')).rejects.toThrow(
        'Network access blocked in tests: example.com. Stub fetch in the test.'
      );
    });
  });
});
