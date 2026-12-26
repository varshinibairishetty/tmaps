// backend/__tests__/apiEndpoints.test.js
//
// Integration & unit tests for key Express API endpoints using Supertest.
//
// T1.2: the risk route calls Open-Meteo and TomTom. Those calls are answered by a stub
// (fixtures chosen by URL), not the network. The dummy TomTom key and the cleared
// OpenWeather key are set BEFORE the server is required, because server.js and the
// services call dotenv at require time and dotenv never overrides a variable that is
// already set.

// ---- Environment (must run before the server require below) ---------------------
const ORIGINAL_TOMTOM_KEY = process.env.TOMTOM_API_KEY;
const ORIGINAL_OPENWEATHER_KEY = process.env.OPENWEATHER_API_KEY;
process.env.TOMTOM_API_KEY = 'test-key-not-real';
delete process.env.OPENWEATHER_API_KEY;

const request = require('supertest');
const { app, server } = require('../server');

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

// TomTom incidentDetails. One fake incident.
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

// URLs passed to the stubbed fetch during the current test.
function calledUrls() {
  return fetchSpy.mock.calls.map(([input]) => (typeof input === 'string' ? input : input.url));
}
const isOpenMeteo = (u) => u.includes('api.open-meteo.com');
const isTomTomFlow = (u) => u.includes('api.tomtom.com/traffic/services/4/flowSegmentData');

// Every TomTom request must carry the dummy key, never the real one.
function expectOnlyDummyTomTomKey(urls) {
  urls.filter(u => u.includes('api.tomtom.com')).forEach(u => {
    expect(new URL(u).searchParams.get('key')).toBe('test-key-not-real');
  });
}

describe('Backend REST API Endpoints', () => {
  beforeAll(() => {
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(stubFetch);
  });

  beforeEach(() => {
    fetchSpy.mockClear();
  });

  afterAll((done) => {
    fetchSpy.mockRestore();
    if (ORIGINAL_TOMTOM_KEY === undefined) delete process.env.TOMTOM_API_KEY;
    else process.env.TOMTOM_API_KEY = ORIGINAL_TOMTOM_KEY;
    if (ORIGINAL_OPENWEATHER_KEY === undefined) delete process.env.OPENWEATHER_API_KEY;
    else process.env.OPENWEATHER_API_KEY = ORIGINAL_OPENWEATHER_KEY;
    if (server && server.listening) {
      server.close(done);
    } else {
      done();
    }
  });

  describe('GET /health & /api/health (Production Healthcheck)', () => {
    test('returns 200 with the structured JSON health status', async () => {
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(res.body.status).toBe('healthy');
      expect(res.body.service).toBe('roadsense-backend');
      expect(Number.isNaN(Date.parse(res.body.timestamp))).toBe(false);
      expect(Object.keys(res.body).sort()).toEqual(['checks', 'service', 'status', 'timestamp']);
      expect(Object.keys(res.body.checks).sort()).toEqual(['database', 'system', 'websocket']);
      expect(res.body.checks.database).toEqual({ status: 'healthy' });
      expect(res.body.checks.websocket.status).toBe('healthy');
      expect(typeof res.body.checks.websocket.connected_clients).toBe('number');
      expect(typeof res.body.checks.system.uptime_seconds).toBe('number');
      expect(typeof res.body.checks.system.memory_rss_mb).toBe('number');
    });

    // T6.10 (D65): the public health check names no file path and no URL.
    test.each(['/health', '/api/health'])('%s exposes no file paths or URLs', async (route) => {
      const res = await request(app).get(route);
      expect(res.status).toBe(200);
      const text = res.text;
      expect(text).not.toMatch(/[A-Za-z]:\\|\/(Users|home|tmp|srv|var)\//);
      expect(text).not.toMatch(/\.json|\.mp4|\.db\b/i);
      expect(text).not.toMatch(/https?:\/\/|stream_url|\/videos\/|\/stream/i);
      expect(text).not.toContain(process.env.DETECTION_OUTPUT_PATH);
      expect(text).not.toContain(process.env.DATA_DIR);
      expect(res.body.checks).not.toHaveProperty('storage');
      expect(res.body.checks).not.toHaveProperty('surveillance');
    });

    test('/api/health alias matches the /health response shape', async () => {
      const [plain, alias] = await Promise.all([request(app).get('/health'), request(app).get('/api/health')]);
      expect(alias.status).toBe(plain.status);
      expect(alias.body.service).toBe('roadsense-backend');
      expect(alias.body.status).toBe(plain.body.status);
      expect(Object.keys(alias.body).sort()).toEqual(Object.keys(plain.body).sort());
      expect(Object.keys(alias.body.checks).sort()).toEqual(Object.keys(plain.body.checks).sort());
      expect(Object.keys(alias.body.checks.system).sort()).toEqual(Object.keys(plain.body.checks.system).sort());
      expect(Object.keys(alias.body.checks.websocket).sort()).toEqual(Object.keys(plain.body.checks.websocket).sort());
    });
  });

  describe('removed legacy routes', () => {
    test.each([
      '/api/zones',
      '/api/incidents',
      '/api/cameras',
      '/api/analytics/summary',
      '/api/risk',
      '/api/detections',
      '/api/videos'
    ])('GET %s returns 404', async (route) => {
      const res = await request(app).get(route);
      expect(res.status).toBe(404);
    });
  });

  describe('GET /api/risk/location/:locationId (no removed UK STATS19 model surface)', () => {
    test('returns Mode B risk analysis with explicit completeness and provenance', async () => {
      // refresh=true bypasses the route's cache, so the stubbed provider calls always happen.
      const res = await request(app).get('/api/risk/location/hitec-city?refresh=true');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.location.id).toBe('hitec-city');
      // T5.2 (D41): the route is context-only, so there is no score block; the note points to /api/assessments.
      expect(res.body.risk_assessment).toBeNull();
      expect(res.body.assessment_note).toBe('Risk is assessed per analysed video. See /api/assessments.');
      // T4.2: DEMO_MODE is off in this suite, so no fixture is served and the context is an honest empty result.
      expect(res.body.accident_history.verification_status).toBe('no_verified_data');

      // T1.2: the stubbed Open-Meteo and TomTom flow responses were used, with the dummy key.
      const urls = calledUrls();
      expect(urls.some(isOpenMeteo)).toBe(true);
      expect(urls.some(isTomTomFlow)).toBe(true);
      expectOnlyDummyTomTomKey(urls);

      // T1.2: results are live and match the fixtures.
      expect(res.body.weather.data_freshness).toBe('live');
      expect(res.body.traffic_flow.data_freshness).toBe('live');
      expect(res.body.weather.conditions.temperature_c).toBe(28.5);
      expect(res.body.traffic_flow.metrics.current_speed_kmh).toBe(22);
      expect(res.body.traffic_flow.metrics.free_flow_speed_kmh).toBe(40);
      // Congestion = 1 - 22/40 = 45 is still reported as context in traffic_flow (it is no longer a score input).
      expect(res.body.traffic_flow.metrics.congestion_pct).toBe(45);
    });

    test('returns 404 for unknown Hyderabad location ID', async () => {
      const res = await request(app).get('/api/risk/location/unknown-place');
      expect(res.status).toBe(404);
    });

    test('GET /api/ml/severity/metadata is removed and returns 404 (T1.8)', async () => {
      const res = await request(app).get('/api/ml/severity/metadata');
      expect(res.status).toBe(404);
    });

    test('risk response contains no UK STATS19 or XGBoost surface (T1.8)', async () => {
      const res = await request(app).get('/api/risk/location/hitec-city?refresh=true');
      expect(res.status).toBe(200);
      const body = JSON.stringify(res.body).toLowerCase();
      expect(body).not.toContain('xgboost');
      expect(body).not.toContain('stats19');
    });

    test('GET /api/accidents/historical has no ml_training_dataset property (T1.8)', async () => {
      const res = await request(app).get('/api/accidents/historical');
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty('ml_training_dataset');
    });
  });
});
