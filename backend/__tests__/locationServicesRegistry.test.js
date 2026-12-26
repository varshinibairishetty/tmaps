// backend/__tests__/locationServicesRegistry.test.js
//
// L2: remaining backend location reads come from the SQLite registry (locationRepository).
//   a) the five active seeds: the weather and traffic list helpers keep ids, order and count
//   b) a SQLite-only active location is listed after the seeds
//   c) retired ids are absent from the lists
//   d) route level: POST /api/upload-video has been removed (404); uploads go through POST /api/analyses
//
// No real network: global fetch is stubbed for Open-Meteo and TomTom.
// Runtime data goes to the per-file temp DATA_DIR and UPLOAD_DIR from __tests__/setup/testEnv.js.

// ---- Environment (must run before the service and server requires below) --------
// dotenv never overrides a variable that is already set, so these values win over backend/.env.
const ORIGINAL_TOMTOM_KEY = process.env.TOMTOM_API_KEY;
const ORIGINAL_OPENWEATHER_KEY = process.env.OPENWEATHER_API_KEY;
process.env.TOMTOM_API_KEY = 'test-key-not-real';
delete process.env.OPENWEATHER_API_KEY;

const fs = require('fs');
const path = require('path');
const request = require('supertest');

const { resolveDetectionOutputPath } = require('../config/paths');
const locationRepository = require('../repositories/locationRepository');
const { getAllLocationsWeather } = require('../services/weatherService');
const { getAllLocationsTrafficFlow } = require('../services/trafficService');
const { app, server } = require('../server');
const { closeDb } = require('../db');

// ---- Fixtures -----------------------------------------------------------------------
// TEST FIXTURES: every value below is invented for the test. None is a real observation.

// The active locations in registry order: Madhapur is retired by migration 006; migration 010 (D98) retires
// Gachibowli, Kukatpally and Punjagutta and adds Miyapur, KPHB Colony and Khairatabad.
const { ACTIVE_ORDER: SEED_IDS } = require('./setup/activeLocations');

const NEW_ID = 'l2-test-shadow-road';
const NEW_NAME = 'L2 Test Shadow Road Junction';
const NEW_SHORT = 'L2 Shadow Rd';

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

// TomTom incidentDetails, read by trafficService.getActiveIncidents. No incidents needed here.
const FIXTURE_INCIDENTS = { incidents: [] };

// Minimal MP4-style header followed by filler bytes (magic-byte check passes).
const FAKE_MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypmp42'),
  Buffer.alloc(64, 0x01)
]);

// ---- Stub fetch ---------------------------------------------------------------------
// Replaces the testEnv guard for this file only. Any URL that is not stubbed is rejected.
function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function stubFetch(input) {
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
  return Promise.reject(new Error(`Network access blocked in tests: ${url.hostname}. Stub fetch in the test.`));
}

function uploadDir() {
  return process.env.UPLOAD_DIR;
}

function uploadEntries() {
  const dir = uploadDir();
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

// Removes only the uploads a test created (files that were not there before the test).
function removeUploadsSince(before) {
  for (const name of uploadEntries()) {
    if (!before.includes(name)) fs.rmSync(path.join(uploadDir(), name), { force: true });
  }
}

const detectionPath = () => resolveDetectionOutputPath();

let fetchSpy;

beforeAll(() => {
  fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(stubFetch);
});

afterAll((done) => {
  fetchSpy.mockRestore();
  if (ORIGINAL_TOMTOM_KEY === undefined) delete process.env.TOMTOM_API_KEY;
  else process.env.TOMTOM_API_KEY = ORIGINAL_TOMTOM_KEY;
  if (ORIGINAL_OPENWEATHER_KEY === undefined) delete process.env.OPENWEATHER_API_KEY;
  else process.env.OPENWEATHER_API_KEY = ORIGINAL_OPENWEATHER_KEY;
  closeDb();
  if (server && server.listening) server.close(done);
  else done();
});

// ---- a) active-seed parity ----------------------------------------------------------------
// Runs first: the registry holds only the seeds at this point.
describe('a) five active locations: outputs unchanged', () => {
  test('the weather and traffic list helpers return the five active ids in registry order', async () => {
    const weather = await getAllLocationsWeather(true);
    expect(weather.map((w) => w.location_id)).toEqual(SEED_IDS);

    const traffic = await getAllLocationsTrafficFlow(true);
    expect(traffic.map((t) => t.location_id)).toEqual(SEED_IDS);
  });
});

// ---- b) SQLite-only active location -------------------------------------------------------
describe('b) a SQLite-only active location is listed', () => {
  beforeAll(() => {
    locationRepository.createLocation({
      id: NEW_ID,
      name: NEW_NAME,
      short_name: NEW_SHORT,
      location_type: 'junction',
      latitude: 17.41,
      longitude: 78.42,
      coordinate_source: 'TEST FIXTURE coordinate source (invented for this test; not a real location)',
      coordinate_precision: 'approximate'
    });
    locationRepository.setLocationStatus(NEW_ID, 'active');
  });

  test('the weather and traffic list helpers include it after the seeds', async () => {
    const expected = [...SEED_IDS, NEW_ID];

    const weather = await getAllLocationsWeather(true);
    expect(weather.map((w) => w.location_id)).toEqual(expected);

    const traffic = await getAllLocationsTrafficFlow(true);
    expect(traffic.map((t) => t.location_id)).toEqual(expected);
  });
});

// ---- c) retired ids ------------------------------------------------------
describe('c) retired ids are absent from lists', () => {
  beforeAll(() => {
    locationRepository.setLocationStatus(NEW_ID, 'retired');
  });

  test('retired locations are absent from the list helpers', async () => {
    const weather = await getAllLocationsWeather(true);
    expect(weather.map((w) => w.location_id)).toEqual(SEED_IDS);

    const traffic = await getAllLocationsTrafficFlow(true);
    expect(traffic.map((t) => t.location_id)).toEqual(SEED_IDS);
  });
});

// ---- d) route level -------------------------------------------------------------------------
// POST /api/upload-video has been removed (it was retired with 410 in T3.5b). The upload cases are covered on
// POST /api/analyses: registry failure → httpDbFailure.test.js; AI failure → analyses.test.js test 2;
// unsupported type → 7a/7b (415); oversize → 7g (413).
describe('d) POST /api/upload-video has been removed', () => {
  test('returns 404 without reading the registry or saving anything', async () => {
    const before = uploadEntries();
    const spy = jest.spyOn(locationRepository, 'findActiveLocation');
    try {
      const res = await request(app)
        .post('/api/upload-video')
        .field('location_id', 'hitec-city')
        .attach('video', FAKE_MP4, 'clip.mp4');

      expect(res.status).toBe(404);
      expect(spy).not.toHaveBeenCalled();
      expect(uploadEntries()).toEqual(before);
    } finally {
      spy.mockRestore();
      removeUploadsSince(before);
    }
    expect(fs.existsSync(detectionPath())).toBe(false);
  });
});
