// backend/__tests__/weatherService.test.js
//
// T4.1: weather records for analysis jobs (docs/AI_AND_RISK_METHODOLOGY.md §3.1; decisions D33–D39).
// Covers: hour selection, the forecast/archive/time-mismatch branches, unavailable records, invalid values,
// freshness, the pure W sub-index, the OpenWeatherMap rainfall change (D39), the cache separation,
// the repository round trip, and the job hook (runJob stays 'succeeded').
//
// No network: every fetch is stubbed with jest.spyOn(global, 'fetch') per test, and testEnv.js blocks any other host.
// Temp SQLite database: the per-file temp DATA_DIR from testEnv.js. Nothing is written under backend/data.

// Set before the services are required: dotenv never overrides an existing variable, so no real key is loaded.
process.env.OPENWEATHER_API_KEY = '';

const crypto = require('crypto');
const { snapshotRepoDb, currentRepoDbState } = require('./setup/repoDbGuard');
// Taken before any test in this file runs: the real backend/data/roadsense.db (if any) must end unchanged.
const REPO_DB_BEFORE = snapshotRepoDb();
const fs = require('fs');
const os = require('os');
const path = require('path');

const weatherService = require('../services/weatherService');
const analysisJobService = require('../services/analysisJobService');
const analysisRepository = require('../repositories/analysisRepository');
const weatherRepository = require('../repositories/weatherRepository');
const locationRepository = require('../repositories/locationRepository');
const logger = require('../utils/logger');
const { closeDb, getDb, resolveDbPath } = require('../db');

const { selectHourStamp, fetchWeatherForRecording, weatherSubindexW, getLocationWeather } = weatherService;

// Registry location used by the job tests (seed row from migration 002). Coordinates are the registry's own values.
const MADHAPUR = { id: 'madhapur', latitude: 17.4481, longitude: 78.3915 };
const LAT = MADHAPUR.latitude;
const LON = MADHAPUR.longitude;

// Fixed clock for the injectable `now`: 2026-12-09 12:30 UTC. The forecast window starts 2026-09-08 00:00 UTC.
const NOW = new Date('2026-12-09T12:30:00.000Z');
const ALLOWED_HOSTS = new Set(['api.open-meteo.com', 'archive-api.open-meteo.com']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Fixture defaults for the stubbed hourly series (test fixtures, not production values).
const FIXTURE_DEFAULTS = { precipitation: 0, visibility: 10000, wind_speed_10m: 10 };

function addDays(isoDate, n) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// The stamps the stubbed provider offers: whole days from start to end (inclusive), 24 hours each, GMT.
function stampsFor(params) {
  let start;
  let end;
  if (params.has('start_date')) {
    start = params.get('start_date');
    end = params.get('end_date');
  } else {
    const pastDays = Number(params.get('past_days'));
    const forecastDays = Number(params.get('forecast_days'));
    start = addDays('2026-12-09', -pastDays);
    end = addDays('2026-12-09', forecastDays - 1);
  }
  const stamps = [];
  for (let day = start; day <= end; day = addDays(day, 1)) {
    for (let h = 0; h < 24; h += 1) {
      stamps.push(`${day}T${String(h).padStart(2, '0')}:00`);
    }
  }
  return stamps;
}

// Builds an Open-Meteo style body for the variables and range named in the request URL.
// values: { 'YYYY-MM-DDTHH:00': { precipitation, visibility, wind_speed_10m } } overrides the fixture defaults.
function openMeteoBody(url, values = {}) {
  const params = new URL(url).searchParams;
  const names = params.get('hourly').split(',');
  const time = stampsFor(params);
  const hourly = { time };
  for (const name of names) {
    hourly[name] = time.map((stamp) => (
      values[stamp] && name in values[stamp] ? values[stamp][name] : FIXTURE_DEFAULTS[name]
    ));
  }
  return { latitude: Number(params.get('latitude')), longitude: Number(params.get('longitude')), hourly };
}

function okResponse(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

// A response-like object whose json() returns the value as is (lets a test pass NaN, which JSON cannot carry).
function objectResponse(body) {
  return { ok: true, status: 200, json: async () => body };
}

function stubFetch(handler) {
  return jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => handler(String(url), init));
}

function openMeteoStub(values) {
  return stubFetch((url) => okResponse(openMeteoBody(url, values)));
}

function requestedUrls() {
  return global.fetch.mock.calls.map(([url]) => String(url));
}

function hostsRequested() {
  return new Set(requestedUrls().map((url) => new URL(url).hostname));
}

function createJob({ locationId = null, recordedAt = null } = {}) {
  const { job } = analysisRepository.createVideoAndJob({
    video: {
      original_filename: 'clip.mp4',
      stored_filename: `${crypto.randomUUID()}.mp4`,
      storage_path: path.join(os.tmpdir(), 'roadsense-weather-test-not-read.mp4'),
      container_ext: '.mp4',
      size_bytes: 1024,
      location_id: locationId,
      recorded_at: recordedAt,
      uploaded_by: null
    },
    job: { config_json: { frame_interval: 5, max_frames: 200 }, created_by: null }
  });
  return job.id;
}

// Routes the AI service (/detect) and Open-Meteo separately, for runJob tests.
const DETECT_BODY = {
  source: 'clip.mp4',
  total_frames_in_video: 10,
  frames_processed: 1,
  frame_interval: 5,
  processing_time_sec: 0.1,
  summary: { total_frames_sampled: 1, peak_vehicles_in_frame: 2, avg_vehicles_per_frame: 2 },
  indicators: null,
  frames: [{ frame_index: 0, timestamp_sec: 0, vehicle_count: 2, vehicles: [], density_pct: 4 }]
};

function routeAiAndWeather(weatherHandler) {
  return stubFetch((url, init) => {
    if (url.endsWith('/detect')) return okResponse(DETECT_BODY);
    return weatherHandler(url, init);
  });
}

function rowCount(table) {
  return getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
}

beforeEach(() => {
  // Each test starts with no weather records (the temp DB is shared by the tests of this file).
  getDb().prepare('DELETE FROM weather_records').run();
});

afterEach(() => {
  closeDb();
  jest.restoreAllMocks();
  jest.useRealTimers();
  process.env.OPENWEATHER_API_KEY = '';
});

// ---------------------------------------------------------------------------------------------
describe('selectHourStamp (H = first whole UTC hour at or after recordedAt)', () => {
  test('mid-hour time rounds up to the next whole hour', () => {
    expect(selectHourStamp('2026-12-09T10:20:00.000Z').toISOString()).toBe('2026-12-09T11:00:00.000Z');
  });

  test('exactly on the hour gives the same instant', () => {
    expect(selectHourStamp('2026-12-09T10:00:00.000Z').toISOString()).toBe('2026-12-09T10:00:00.000Z');
  });

  test('one millisecond after the hour rounds up', () => {
    expect(selectHourStamp('2026-12-09T10:00:00.001Z').toISOString()).toBe('2026-12-09T11:00:00.000Z');
  });

  test('accepts a Date; an unparseable value gives null', () => {
    expect(selectHourStamp(new Date('2026-12-09T10:20:00.000Z')).toISOString()).toBe('2026-12-09T11:00:00.000Z');
    expect(selectHourStamp('not a time')).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
describe('fetchWeatherForRecording: forecast branch (recent and older than today)', () => {
  test('recent recording: forecast API, hourly values at H, provider stamp kept, precipitation interval', async () => {
    const spy = openMeteoStub({
      '2026-12-09T11:00': { precipitation: 0.3, visibility: 2500, wind_speed_10m: 40 }
    });

    const record = await fetchWeatherForRecording({
      latitude: LAT, longitude: LON, recordedAt: '2026-12-09T10:20:00.000Z', now: NOW
    });

    expect(spy).toHaveBeenCalledTimes(1);
    const url = new URL(requestedUrls()[0]);
    expect(url.origin + url.pathname).toBe('https://api.open-meteo.com/v1/forecast');
    expect(url.searchParams.get('latitude')).toBe(String(LAT));
    expect(url.searchParams.get('longitude')).toBe(String(LON));
    expect(url.searchParams.get('hourly')).toBe('precipitation,visibility,wind_speed_10m');
    expect(url.searchParams.get('timezone')).toBe('GMT');
    expect(url.searchParams.get('past_days')).toBe('0');
    expect(url.searchParams.get('forecast_days')).toBe('2');

    expect(record.provider).toBe('open-meteo-forecast');
    expect(record.requested_lat).toBe(LAT);
    expect(record.requested_lon).toBe(LON);
    expect(record.requested_time).toBe('2026-12-09T10:20:00.000Z');
    expect(record.observed_time).toBe('2026-12-09T11:00:00.000Z');
    expect(record.retrieved_at).toBe(NOW.toISOString());
    expect(record.kind).toBe('grid model estimate');
    expect(record.freshness).toBe('live');

    const v = record.variables;
    expect(v.provider_time).toBe('2026-12-09T11:00');
    expect(v.precipitation_mm).toBe(0.3);
    expect(v.visibility_m).toBe(2500);
    expect(v.visibility_km).toBe(2.5);
    expect(v.wind_speed_10m_kmh).toBe(40);
    expect(v.precipitation_interval).toEqual({
      start: '2026-12-09T10:00:00.000Z',
      end: '2026-12-09T11:00:00.000Z'
    });
    expect(v.time_basis).toBe('completed_hour');
    expect(v.missing_inputs).toEqual([]);
    expect(v.source_endpoint).toBe('open-meteo-forecast');
    expect(v.units).toEqual({
      precipitation: 'mm (preceding hour total)',
      visibility: 'm (instantaneous at observed_time)',
      wind_speed_10m: 'km/h (instantaneous at observed_time)'
    });
  });

  test('recording exactly on the hour: H is that instant and the interval ends at it', async () => {
    openMeteoStub({});
    const record = await fetchWeatherForRecording({
      latitude: LAT, longitude: LON, recordedAt: '2026-12-09T11:00:00.000Z', now: NOW
    });
    expect(record.observed_time).toBe('2026-12-09T11:00:00.000Z');
    expect(record.variables.precipitation_interval).toEqual({
      start: '2026-12-09T10:00:00.000Z',
      end: '2026-12-09T11:00:00.000Z'
    });
    expect(record.variables.provider_time).toBe('2026-12-09T11:00');
  });

  test('H after the retrieval time: time_basis is forecast_for_unfinished_hour and observed_time is after retrieved_at', async () => {
    openMeteoStub({});
    const record = await fetchWeatherForRecording({
      latitude: LAT, longitude: LON, recordedAt: '2026-12-09T12:20:00.000Z', now: NOW
    });
    expect(record.observed_time).toBe('2026-12-09T13:00:00.000Z');
    expect(record.variables.provider_time).toBe('2026-12-09T13:00');
    expect(record.variables.time_basis).toBe('forecast_for_unfinished_hour');
    expect(Date.parse(record.observed_time)).toBeGreaterThan(Date.parse(record.retrieved_at));
    expect(record.freshness).toBe('live');
  });

  test('recording about 30 days old still uses the forecast API with past_days 30', async () => {
    const spy = openMeteoStub({
      '2026-11-09T11:00': { precipitation: 1.5, visibility: 4000, wind_speed_10m: 12 }
    });
    const record = await fetchWeatherForRecording({
      latitude: LAT, longitude: LON, recordedAt: '2026-11-09T10:20:00.000Z', now: NOW
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(new URL(requestedUrls()[0]).searchParams.get('past_days')).toBe('30');
    expect(record.provider).toBe('open-meteo-forecast');
    expect(record.observed_time).toBe('2026-11-09T11:00:00.000Z');
    expect(record.variables.precipitation_mm).toBe(1.5);
    expect(record.variables.visibility_km).toBe(4);
    expect(record.variables.time_basis).toBe('completed_hour');
  });

  test('forecast window boundary: H at 92 days before today uses the forecast API; one hour earlier uses the archive', async () => {
    openMeteoStub({});
    const inside = await fetchWeatherForRecording({
      latitude: LAT, longitude: LON, recordedAt: '2026-09-07T23:30:00.000Z', now: NOW
    });
    expect(inside.provider).toBe('open-meteo-forecast');
    expect(new URL(requestedUrls()[0]).searchParams.get('past_days')).toBe('92');
    expect(inside.observed_time).toBe('2026-09-08T00:00:00.000Z');

    global.fetch.mockClear();
    const outside = await fetchWeatherForRecording({
      latitude: LAT, longitude: LON, recordedAt: '2026-09-07T22:30:00.000Z', now: NOW
    });
    expect(outside.provider).toBe('open-meteo-archive');
    expect(outside.observed_time).toBe('2026-09-07T23:00:00.000Z');
  });
});

// ---------------------------------------------------------------------------------------------
describe('fetchWeatherForRecording: archive branch (older than 92 days)', () => {
  test('archive API with the H date, no visibility request; visibility missing with its reason; W null; precipitation and wind stored', async () => {
    const spy = openMeteoStub({
      '2026-08-01T11:00': { precipitation: 0.4, wind_speed_10m: 38 }
    });

    const record = await fetchWeatherForRecording({
      latitude: LAT, longitude: LON, recordedAt: '2026-08-01T10:20:00.000Z', now: NOW
    });

    expect(spy).toHaveBeenCalledTimes(1);
    const url = new URL(requestedUrls()[0]);
    expect(url.origin + url.pathname).toBe('https://archive-api.open-meteo.com/v1/archive');
    expect(url.searchParams.get('start_date')).toBe('2026-08-01');
    expect(url.searchParams.get('end_date')).toBe('2026-08-01');
    expect(url.searchParams.get('hourly')).toBe('precipitation,wind_speed_10m');
    expect(url.searchParams.get('timezone')).toBe('GMT');
    expect(url.searchParams.has('past_days')).toBe(false);

    expect(record.provider).toBe('open-meteo-archive');
    expect(record.observed_time).toBe('2026-08-01T11:00:00.000Z');
    expect(record.freshness).toBe('live');
    expect(record.variables.source_endpoint).toBe('open-meteo-archive');
    expect(record.variables.precipitation_mm).toBe(0.4);
    expect(record.variables.wind_speed_10m_kmh).toBe(38);
    expect(record.variables.visibility_m).toBeNull();
    expect(record.variables.visibility_km).toBeNull();
    expect(record.variables.missing_inputs).toEqual(['visibility: not_provided_by_source']);

    const w = weatherSubindexW(record);
    expect(w.value).toBeNull();
    expect(w.missing_inputs).toEqual(['visibility: not_provided_by_source']);
  });

  test('archive has no data for the stamp yet (stamp missing): unavailable, all variables null', async () => {
    stubFetch((url) => {
      const body = openMeteoBody(url);
      body.hourly.time = body.hourly.time.filter((t) => t !== '2026-08-01T11:00');
      return okResponse(body);
    });
    const record = await fetchWeatherForRecording({
      latitude: LAT, longitude: LON, recordedAt: '2026-08-01T10:20:00.000Z', now: NOW
    });
    expect(record.freshness).toBe('unavailable');
    expect(record.observed_time).toBeNull();
    expect(record.variables.precipitation_mm).toBeNull();
    expect(record.variables.wind_speed_10m_kmh).toBeNull();
    expect(record.variables.missing_inputs).toEqual([
      'precipitation: time_not_found',
      'visibility: not_provided_by_source',
      'wind_speed_10m: time_not_found'
    ]);
  });

  test('archive has nulls for the stamp (no data yet): unavailable, not a record of nulls', async () => {
    openMeteoStub({ '2026-08-01T11:00': { precipitation: null, wind_speed_10m: null } });
    const record = await fetchWeatherForRecording({
      latitude: LAT, longitude: LON, recordedAt: '2026-08-01T10:20:00.000Z', now: NOW
    });
    expect(record.freshness).toBe('unavailable');
    expect(record.observed_time).toBeNull();
    expect(weatherSubindexW(record).value).toBeNull();
    expect(record.variables.missing_inputs).toEqual([
      'precipitation: missing_from_response',
      'visibility: not_provided_by_source',
      'wind_speed_10m: missing_from_response'
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
describe('fetchWeatherForRecording: no recordedAt, freshness and hosts', () => {
  test('no recordedAt: requested time is the fetch time, H is taken from it, freshness time_mismatch', async () => {
    const spy = openMeteoStub({});
    const record = await fetchWeatherForRecording({ latitude: LAT, longitude: LON, now: NOW });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(new URL(requestedUrls()[0]).searchParams.get('past_days')).toBe('0');
    expect(record.requested_time).toBe(NOW.toISOString());
    expect(record.observed_time).toBe('2026-12-09T13:00:00.000Z');
    expect(record.freshness).toBe('time_mismatch');
    expect(record.variables.time_basis).toBe('forecast_for_unfinished_hour');
  });

  test('null recordedAt behaves like an absent one', async () => {
    openMeteoStub({});
    const record = await fetchWeatherForRecording({ latitude: LAT, longitude: LON, recordedAt: null, now: NOW });
    expect(record.freshness).toBe('time_mismatch');
    expect(record.requested_time).toBe(NOW.toISOString());
  });

  test('freshness is live when the actual gap is within 3 hours', async () => {
    openMeteoStub({});
    const record = await fetchWeatherForRecording({
      latitude: LAT, longitude: LON, recordedAt: '2026-12-09T12:00:00.000Z', now: NOW
    });
    expect(record.freshness).toBe('live');
  });

  test('every request goes only to the two Open-Meteo hosts', async () => {
    openMeteoStub({});
    await fetchWeatherForRecording({ latitude: LAT, longitude: LON, recordedAt: '2026-12-09T10:20:00.000Z', now: NOW });
    await fetchWeatherForRecording({ latitude: LAT, longitude: LON, recordedAt: '2026-11-09T10:20:00.000Z', now: NOW });
    await fetchWeatherForRecording({ latitude: LAT, longitude: LON, recordedAt: '2026-08-01T10:20:00.000Z', now: NOW });
    expect(requestedUrls()).toHaveLength(3);
    for (const host of hostsRequested()) {
      expect(ALLOWED_HOSTS.has(host)).toBe(true);
    }
    expect([...hostsRequested()].sort()).toEqual(['api.open-meteo.com', 'archive-api.open-meteo.com']);
  });
});

// ---------------------------------------------------------------------------------------------
describe('fetchWeatherForRecording: failures are stored as unavailable, never filled in', () => {
  const REQUEST = { latitude: LAT, longitude: LON, recordedAt: '2026-12-09T10:20:00.000Z', now: NOW };

  function expectUnavailable(record, reason) {
    expect(record.freshness).toBe('unavailable');
    expect(record.observed_time).toBeNull();
    expect(record.variables.precipitation_mm).toBeNull();
    expect(record.variables.visibility_m).toBeNull();
    expect(record.variables.visibility_km).toBeNull();
    expect(record.variables.wind_speed_10m_kmh).toBeNull();
    expect(record.variables.precipitation_interval).toBeNull();
    expect(record.variables.provider_time).toBeNull();
    expect(record.variables.missing_inputs).toEqual([
      `precipitation: ${reason}`,
      `visibility: ${reason}`,
      `wind_speed_10m: ${reason}`
    ]);
    expect(weatherSubindexW(record).value).toBeNull();
  }

  test('network error: fetch_failed', async () => {
    stubFetch(async () => { throw new TypeError('fetch failed'); });
    expectUnavailable(await fetchWeatherForRecording(REQUEST), 'fetch_failed');
  });

  test('timeout after 5 s (AbortController): timeout', async () => {
    jest.useFakeTimers();
    stubFetch((url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }));
    const pending = fetchWeatherForRecording(REQUEST);
    await jest.advanceTimersByTimeAsync(15010); // three tries of 5 s each (D93)
    const record = await pending;
    jest.useRealTimers();
    expectUnavailable(record, 'timeout');
  });

  test('HTTP 5xx: http_status_503', async () => {
    stubFetch(async () => new Response('service down', { status: 503 }));
    expectUnavailable(await fetchWeatherForRecording(REQUEST), 'http_status_503');
  });

  test('HTTP 503 once, then a good answer: the real weather for the recording hour is used (D93)', async () => {
    let calls = 0;
    stubFetch((url) => {
      calls += 1;
      if (calls === 1) return new Response('service down', { status: 503 });
      return okResponse(openMeteoBody(url, { '2026-12-09T11:00': { precipitation: 2, visibility: 4000, wind_speed_10m: 40 } }));
    });
    const record = await fetchWeatherForRecording(REQUEST);
    expect(calls).toBe(2);
    expect(new Set(requestedUrls()).size).toBe(1);
    expect(record.freshness).toBe('live');
    expect(record.observed_time).toBe('2026-12-09T11:00:00.000Z');
    expect(record.variables.precipitation_mm).toBe(2);
  });

  test.each([
    ['HTTP 503', () => new Response('down', { status: 503 }), 3],
    ['HTTP 429', () => new Response('slow down', { status: 429 }), 3],
    ['no connection', () => { throw new TypeError('fetch failed'); }, 3],
    ['HTTP 400', () => new Response('{"error":true}', { status: 400 }), 1],
    ['malformed JSON', () => new Response('{not json', { status: 200 }), 1]
  ])('%s: asks only for the recording time, never for current weather (D93)', async (_name, answer, tries) => {
    stubFetch(async () => answer());
    const record = await fetchWeatherForRecording(REQUEST);
    expect(global.fetch).toHaveBeenCalledTimes(tries);
    expect(record.freshness).toBe('unavailable');
    expect(requestedUrls().every((url) => url.includes('hourly=') && !url.includes('current='))).toBe(true);
  });

  test('malformed JSON: malformed_json', async () => {
    stubFetch(async () => new Response('{not json', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    expectUnavailable(await fetchWeatherForRecording(REQUEST), 'malformed_json');
  });

  test('missing hourly block: missing_hourly', async () => {
    stubFetch(async () => okResponse({ latitude: LAT, longitude: LON }));
    expectUnavailable(await fetchWeatherForRecording(REQUEST), 'missing_hourly');
  });

  test('hourly block without a time array: missing_hourly', async () => {
    stubFetch(async () => okResponse({ hourly: { precipitation: [0.1], wind_speed_10m: [10], visibility: [1000] } }));
    expectUnavailable(await fetchWeatherForRecording(REQUEST), 'missing_hourly');
  });

  test('stamp not found in the response: time_not_found', async () => {
    stubFetch(async () => okResponse({ hourly: { time: ['2026-12-09T09:00'], precipitation: [0], visibility: [1000], wind_speed_10m: [5] } }));
    expectUnavailable(await fetchWeatherForRecording(REQUEST), 'time_not_found');
  });

  test('a response with one variable array missing keeps the other variables and marks only that one', async () => {
    stubFetch((url) => {
      const body = openMeteoBody(url, { '2026-12-09T11:00': { visibility: 2500, wind_speed_10m: 40 } });
      delete body.hourly.precipitation;
      return okResponse(body);
    });
    const record = await fetchWeatherForRecording(REQUEST);
    expect(record.freshness).toBe('live');
    expect(record.observed_time).toBe('2026-12-09T11:00:00.000Z');
    expect(record.variables.precipitation_mm).toBeNull();
    expect(record.variables.missing_inputs).toEqual(['precipitation: missing_from_response']);
    expect(record.variables.visibility_km).toBe(2.5);
    expect(record.variables.wind_speed_10m_kmh).toBe(40);
  });
});

// ---------------------------------------------------------------------------------------------
describe('fetchWeatherForRecording ignores OPENWEATHER_API_KEY (Open-Meteo only, D36)', () => {
  test('with a key configured, forecast and archive requests still go only to Open-Meteo hosts', async () => {
    const originalKey = process.env.OPENWEATHER_API_KEY;
    process.env.OPENWEATHER_API_KEY = 'dummy-owm-key-for-tests';
    try {
      openMeteoStub({});
      // (a) a past recording inside the forecast window
      await fetchWeatherForRecording({ latitude: LAT, longitude: LON, recordedAt: '2026-11-09T10:20:00.000Z', now: NOW });
      // (b) a recording older than 92 days: archive
      await fetchWeatherForRecording({ latitude: LAT, longitude: LON, recordedAt: '2026-08-01T10:20:00.000Z', now: NOW });

      const urls = requestedUrls();
      expect(urls).toHaveLength(2);
      expect(new URL(urls[0]).hostname).toBe('api.open-meteo.com');
      expect(new URL(urls[1]).hostname).toBe('archive-api.open-meteo.com');
      for (const url of urls) {
        expect(url).not.toMatch(/openweathermap/i);
      }
    } finally {
      if (originalKey === undefined) {
        delete process.env.OPENWEATHER_API_KEY;
      } else {
        process.env.OPENWEATHER_API_KEY = originalKey;
      }
      jest.restoreAllMocks();
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe('fetchWeatherForRecording: an unreadable recorded_at makes no request', () => {
  test('garbage recorded_at: unavailable, no_request_reason recorded_at_invalid, request_made false, fetch not called', async () => {
    const spy = openMeteoStub({});
    const record = await fetchWeatherForRecording({
      latitude: LAT, longitude: LON, recordedAt: 'garbage', now: NOW
    });

    expect(spy).not.toHaveBeenCalled();
    expect(record.provider).toBe('open-meteo-forecast');
    expect(record.requested_time).toBe('garbage');
    expect(record.observed_time).toBeNull();
    expect(record.freshness).toBe('unavailable');

    const v = record.variables;
    expect(v.source_endpoint).toBeNull();
    expect(v.request_made).toBe(false);
    expect(v.no_request_reason).toBe('recorded_at_invalid');
    expect(v.precipitation_mm).toBeNull();
    expect(v.visibility_m).toBeNull();
    expect(v.visibility_km).toBeNull();
    expect(v.wind_speed_10m_kmh).toBeNull();
    expect(v.precipitation_interval).toBeNull();
    expect(v.provider_time).toBeNull();
    expect(v.time_basis).toBeNull();
    expect(v.missing_inputs).toEqual([
      'precipitation: requested_time_invalid',
      'visibility: requested_time_invalid',
      'wind_speed_10m: requested_time_invalid'
    ]);
    expect(weatherSubindexW(record).value).toBeNull();
  });

  test('a record where a request was made carries request_made true and no_request_reason absent', async () => {
    stubFetch(async () => new Response('service down', { status: 503 }));
    const record = await fetchWeatherForRecording({
      latitude: LAT, longitude: LON, recordedAt: '2026-12-09T10:20:00.000Z', now: NOW
    });
    expect(record.freshness).toBe('unavailable');
    expect(record.variables.source_endpoint).toBe('open-meteo-forecast');
    expect(record.variables.request_made).toBe(true);
    expect(record.variables).not.toHaveProperty('no_request_reason');
  });
});

// ---------------------------------------------------------------------------------------------
describe('fetchWeatherForRecording: invalid values are missing, never 0', () => {
  const REQUEST = { latitude: LAT, longitude: LON, recordedAt: '2026-12-09T10:20:00.000Z', now: NOW };
  const STAMP = '2026-12-09T11:00';

  const cases = [
    ['a string', '0.3', 'invalid_value'],
    ['NaN', NaN, 'invalid_value'],
    ['a negative number', -0.5, 'invalid_value'],
    ['null', null, 'missing_from_response']
  ];

  // One test per (variable, invalid value) pair.
  for (const variable of ['precipitation', 'visibility', 'wind_speed_10m']) {
    for (const [label, value, reason] of cases) {
      test(`${variable} is ${label}: null with ${reason}, not 0`, async () => {
        stubFetch((url) => {
          const body = openMeteoBody(url);
          const idx = body.hourly.time.indexOf(STAMP);
          body.hourly[variable][idx] = value;
          return objectResponse(body);
        });
        const record = await fetchWeatherForRecording(REQUEST);
        const key = {
          precipitation: 'precipitation_mm',
          visibility: 'visibility_km',
          wind_speed_10m: 'wind_speed_10m_kmh'
        }[variable];
        expect(record.variables[key]).toBeNull();
        expect(record.variables[key]).not.toBe(0);
        expect(record.variables.missing_inputs).toContain(`${variable}: ${reason}`);
        // The other variables are still stored: the record is partial, not unavailable.
        expect(record.freshness).toBe('live');
        expect(weatherSubindexW(record).value).toBeNull();
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------
describe('weatherSubindexW (methodology §3.1, pure)', () => {
  function rec(variables, freshness = 'live') {
    return {
      freshness,
      variables: {
        precipitation_mm: 0,
        visibility_km: 10,
        wind_speed_10m_kmh: 0,
        missing_inputs: [],
        ...variables
      }
    };
  }

  test('calm, dry and clear gives 0 from genuine observed values', () => {
    const w = weatherSubindexW(rec({}));
    expect(w).toEqual({
      value: 0,
      missing_inputs: [],
      details: { precipitation_term: 0, visibility_term: 0, wind_term: 0 }
    });
  });

  test('precipitation term: min(50, 15 + 6 mm) when mm > 0, exact (no rounding)', () => {
    expect(weatherSubindexW(rec({ precipitation_mm: 0.3 })).value).toBe(16.8);
    expect(weatherSubindexW(rec({ precipitation_mm: 0.1234 })).value).toBe(15 + 6 * 0.1234);
    expect(weatherSubindexW(rec({ precipitation_mm: 5 })).value).toBe(45);
    expect(weatherSubindexW(rec({ precipitation_mm: 10 })).value).toBe(50);
    expect(weatherSubindexW(rec({ precipitation_mm: 10 })).details.precipitation_term).toBe(50);
    expect(weatherSubindexW(rec({ precipitation_mm: 0 })).details.precipitation_term).toBe(0);
  });

  test('visibility bands: < 3 km gives +35, < 6 km gives +15, otherwise 0 (boundaries)', () => {
    expect(weatherSubindexW(rec({ visibility_km: 2.999 })).details.visibility_term).toBe(35);
    expect(weatherSubindexW(rec({ visibility_km: 3 })).details.visibility_term).toBe(15);
    expect(weatherSubindexW(rec({ visibility_km: 5.999 })).details.visibility_term).toBe(15);
    expect(weatherSubindexW(rec({ visibility_km: 6 })).details.visibility_term).toBe(0);
  });

  test('wind threshold: >= 35 km/h gives +15', () => {
    expect(weatherSubindexW(rec({ wind_speed_10m_kmh: 34.999 })).details.wind_term).toBe(0);
    expect(weatherSubindexW(rec({ wind_speed_10m_kmh: 35 })).details.wind_term).toBe(15);
  });

  test('the terms add, and the sum is capped at 100', () => {
    const w = weatherSubindexW(rec({ precipitation_mm: 10, visibility_km: 2, wind_speed_10m_kmh: 40 }));
    expect(w.value).toBe(100);
    expect(w.details).toEqual({ precipitation_term: 50, visibility_term: 35, wind_term: 15 });
    expect(weatherSubindexW(rec({ precipitation_mm: 0.3, visibility_km: 2, wind_speed_10m_kmh: 40 })).value)
      .toBe((15 + 6 * 0.3) + 35 + 15);
  });

  test('an unavailable record gives null for every input', () => {
    const w = weatherSubindexW({
      freshness: 'unavailable',
      variables: { precipitation_mm: null, visibility_km: null, wind_speed_10m_kmh: null, missing_inputs: [] }
    });
    expect(w.value).toBeNull();
    expect(w.missing_inputs).toEqual([
      'precipitation: record_unavailable',
      'visibility: record_unavailable',
      'wind_speed_10m: record_unavailable'
    ]);
    expect(weatherSubindexW(null).value).toBeNull();
  });

  test.each([
    ['precipitation_mm', 'precipitation', null, 'missing_from_record'],
    ['visibility_km', 'visibility', null, 'missing_from_record'],
    ['wind_speed_10m_kmh', 'wind_speed_10m', null, 'missing_from_record']
  ])('missing %s gives null with missing_inputs naming %s', (key, name, value, reason) => {
    const w = weatherSubindexW(rec({ [key]: value }));
    expect(w.value).toBeNull();
    expect(w.details).toBeNull();
    expect(w.missing_inputs).toEqual([`${name}: ${reason}`]);
  });

  test('a recorded reason (such as not_provided_by_source) is kept in missing_inputs', () => {
    const w = weatherSubindexW(rec({
      visibility_km: null,
      missing_inputs: ['visibility: not_provided_by_source']
    }));
    expect(w.value).toBeNull();
    expect(w.missing_inputs).toEqual(['visibility: not_provided_by_source']);
  });

  test.each([
    ['a string', '0.3'],
    ['NaN', NaN],
    ['a negative number', -1]
  ])('an invalid precipitation value (%s) gives null, never 0', (_label, value) => {
    const w = weatherSubindexW(rec({ precipitation_mm: value }));
    expect(w.value).toBeNull();
    expect(w.missing_inputs).toEqual(['precipitation: invalid_value']);
  });
});

// ---------------------------------------------------------------------------------------------
describe('OpenWeatherMap rainfall is never reported (D39)', () => {
  const OWM_BASE = {
    main: { temp: 25.2, humidity: 60 },
    wind: { speed: 5 },
    visibility: 8000,
    weather: [{ id: 800, main: 'Clear', icon: '01d' }]
  };

  beforeEach(() => {
    process.env.OPENWEATHER_API_KEY = 'dummy-owm-key-for-tests';
  });

  test.each([
    ['rain absent', {}],
    ['rain without 1h', { rain: { '3h': 2 } }],
    ['rain.1h numeric', { rain: { '1h': 1.2 } }]
  ])('%s: precipitation_mm null with precipitation missing, never 0', async (_label, extra) => {
    stubFetch(async () => okResponse({ ...OWM_BASE, ...extra }));
    const payload = await getLocationWeather({ id: 'owm-test', latitude: LAT, longitude: LON }, true);

    expect(payload.provider).toBe('OpenWeatherMap API');
    expect(payload.data_freshness).toBe('live');
    expect(payload.conditions.precipitation_mm).toBeNull();
    expect(payload.missing_attributes).toContain('precipitation');
    expect(payload.missing_reasons).toEqual({ precipitation: 'provider_semantics_unverified' });
    expect(payload.conditions.visibility_meters).toBe(8000);
  });
});

// ---------------------------------------------------------------------------------------------
describe('the in-memory cache is never used for recording requests', () => {
  test('a cached current reading is not returned for a past recording time', async () => {
    // Fill the live route's cache with a current reading whose precipitation is clearly not the recording's value.
    stubFetch(async () => okResponse({
      current: {
        temperature_2m: 30,
        relative_humidity_2m: 60,
        precipitation: 99,
        weather_code: 0,
        wind_speed_10m: 10,
        visibility: 9000
      }
    }));
    const cachedLive = await getLocationWeather({ id: 'cache-check', latitude: LAT, longitude: LON }, true);
    expect(cachedLive.conditions.precipitation_mm).toBe(99);

    global.fetch.mockClear();
    stubFetch((url) => okResponse(openMeteoBody(url, { '2026-08-01T11:00': { precipitation: 0.4 } })));

    const record = await fetchWeatherForRecording({
      latitude: LAT, longitude: LON, recordedAt: '2026-08-01T10:20:00.000Z', now: NOW
    });

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(record.provider).toBe('open-meteo-archive');
    expect(record.variables.precipitation_mm).toBe(0.4);
    expect(record.variables.precipitation_mm).not.toBe(99);
  });
});

// ---------------------------------------------------------------------------------------------
describe('weatherRepository: insert and get on the temp database', () => {
  test('insert then get round-trips the record, with variables parsed back from JSON', async () => {
    openMeteoStub({ '2026-08-01T11:00': { precipitation: 0.4, wind_speed_10m: 38 } });
    const record = await fetchWeatherForRecording({
      latitude: LAT, longitude: LON, recordedAt: '2026-08-01T10:20:00.000Z', now: NOW
    });

    const id = weatherRepository.insertWeatherRecord(record);
    expect(id).toMatch(UUID_PATTERN);

    expect(weatherRepository.getWeatherRecord(id)).toEqual({
      id,
      provider: record.provider,
      requested_lat: record.requested_lat,
      requested_lon: record.requested_lon,
      requested_time: record.requested_time,
      observed_time: record.observed_time,
      retrieved_at: record.retrieved_at,
      variables: record.variables,
      freshness: record.freshness,
      kind: record.kind
    });
    expect(weatherRepository.getWeatherRecord(crypto.randomUUID())).toBeNull();
  });

  test('an unavailable record is stored with null observed_time', () => {
    const id = weatherRepository.insertWeatherRecord({
      provider: 'open-meteo-forecast',
      requested_lat: LAT,
      requested_lon: LON,
      requested_time: '2026-12-09T10:20:00.000Z',
      observed_time: null,
      retrieved_at: NOW.toISOString(),
      variables: { precipitation_mm: null, missing_inputs: ['precipitation: timeout'] },
      freshness: 'unavailable',
      kind: 'grid model estimate'
    });
    const got = weatherRepository.getWeatherRecord(id);
    expect(got.observed_time).toBeNull();
    expect(got.freshness).toBe('unavailable');
    expect(got.variables.missing_inputs).toEqual(['precipitation: timeout']);
  });

  test('refuses a record without variables', () => {
    expect(() => weatherRepository.insertWeatherRecord({
      provider: 'open-meteo-forecast',
      requested_lat: LAT,
      requested_lon: LON,
      requested_time: '2026-12-09T10:20:00.000Z',
      retrieved_at: NOW.toISOString(),
      kind: 'grid model estimate'
    })).toThrow(/variables/);
  });

  test('the database used by these tests is a temp file, and backend/data/roadsense.db is not created or modified', () => {
    const file = path.resolve(resolveDbPath());
    expect(file.startsWith(path.resolve(os.tmpdir()) + path.sep)).toBe(true);
    expect(REPO_DB_BEFORE.file).toBe(path.resolve(__dirname, '..', 'data', 'roadsense.db'));
    expect(currentRepoDbState(REPO_DB_BEFORE)).toEqual(REPO_DB_BEFORE);
  });
});

// ---------------------------------------------------------------------------------------------
describe('job hook: recordWeatherForJob and runJob', () => {
  // D94: the score uses the location's current weather, whatever the recording time was.
  test.each([
    ['old recording', '2024-03-10T10:20:00.000Z'],
    ['no recording time', null]
  ])('%s: the current weather at the coordinates of that location is stored', async (_name, recordedAt) => {
    const now = Date.now();
    const stamps = [];
    for (let h = -24; h <= 48; h += 1) stamps.push(`${new Date(now + h * 3600000).toISOString().slice(0, 13)}:00`);
    stubFetch((url) => okResponse({
      hourly: {
        time: stamps,
        precipitation: stamps.map(() => 2),
        // A different value per place, so a mixed-up location would be seen.
        visibility: stamps.map(() => Math.round(Number(new URL(url).searchParams.get('latitude')) * 1000)),
        wind_speed_10m: stamps.map(() => 36)
      }
    }));
    const locations = require('../repositories/locationRepository').listLocations();
    expect(locations.length).toBeGreaterThan(1);
    for (const location of locations) {
      const jobId = createJob({ locationId: location.id, recordedAt });
      const result = await analysisJobService.recordWeatherForJob(jobId);
      expect(result.weather_record_id).toMatch(UUID_PATTERN);
      expect(result.freshness).toBe('live');
      const stored = weatherRepository.getWeatherRecord(result.weather_record_id);
      expect(stored.provider).toBe('open-meteo-forecast');
      expect(stored.requested_lat).toBe(location.latitude);
      expect(stored.requested_lon).toBe(location.longitude);
      expect(stored.variables.visibility_m).toBe(Math.round(location.latitude * 1000));
      expect(Math.abs(Date.parse(stored.requested_time) - Date.now())).toBeLessThan(60000);
      expect(Math.abs(Date.parse(stored.observed_time) - Date.now())).toBeLessThanOrEqual(3600000 + 60000);
      expect(weatherSubindexW(stored).value).toBe(42); // 15 + 6 x 2 mm rain, +15 wind
    }
    expect(new Set(requestedUrls()).size).toBe(locations.length);
  });

  test('runJob: the job is succeeded and exactly one weather record is stored', async () => {
    const jobId = createJob({ locationId: MADHAPUR.id, recordedAt: '2024-03-10T10:20:00.000Z' });
    routeAiAndWeather((url) => okResponse(openMeteoBody(url)));

    await analysisJobService.runJob(jobId);

    expect(analysisRepository.getJob(jobId).status).toBe('succeeded');
    expect(rowCount('weather_records')).toBe(1);
    const weatherCalls = requestedUrls().filter((url) => !url.endsWith('/detect'));
    expect(weatherCalls).toHaveLength(1);
  });

  test('no location: no weather fetch and no record; the id is null', async () => {
    const jobId = createJob({ locationId: null, recordedAt: '2024-03-10T10:20:00.000Z' });
    const spy = routeAiAndWeather(() => okResponse({}));

    expect(await analysisJobService.recordWeatherForJob(jobId)).toEqual({
      weather_record_id: null,
      reason: 'no_location'
    });

    await analysisJobService.runJob(jobId);
    expect(analysisRepository.getJob(jobId).status).toBe('succeeded');
    expect(requestedUrls().every((url) => url.endsWith('/detect'))).toBe(true);
    expect(spy.mock.calls.length).toBe(1);
    expect(rowCount('weather_records')).toBe(0);
  });

  test('location not in the registry: no fetch and no record', async () => {
    const jobId = createJob({ locationId: 'no-such-location', recordedAt: '2024-03-10T10:20:00.000Z' });
    const spy = openMeteoStub({});
    expect(await analysisJobService.recordWeatherForJob(jobId)).toEqual({
      weather_record_id: null,
      reason: 'location_not_found'
    });
    expect(spy).not.toHaveBeenCalled();
    expect(rowCount('weather_records')).toBe(0);
  });

  test('unknown job id: never throws, returns a null id', async () => {
    expect(await analysisJobService.recordWeatherForJob(crypto.randomUUID())).toEqual({
      weather_record_id: null,
      reason: 'job_not_found'
    });
  });

  test('the weather fetch throws: the job stays succeeded', async () => {
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const jobId = createJob({ locationId: MADHAPUR.id, recordedAt: '2024-03-10T10:20:00.000Z' });
    routeAiAndWeather(() => okResponse({}));
    jest.spyOn(weatherService, 'fetchWeatherForRecording').mockRejectedValue(new Error('weather exploded'));

    await analysisJobService.runJob(jobId);

    expect(analysisRepository.getJob(jobId).status).toBe('succeeded');
    expect(rowCount('weather_records')).toBe(0);
    expect(errorSpy).toHaveBeenCalled();
  });

  test('the weather provider fails (network error): the job stays succeeded and an unavailable record is stored', async () => {
    const jobId = createJob({ locationId: MADHAPUR.id, recordedAt: '2024-03-10T10:20:00.000Z' });
    routeAiAndWeather(async () => { throw new TypeError('fetch failed'); });

    await analysisJobService.runJob(jobId);

    expect(analysisRepository.getJob(jobId).status).toBe('succeeded');
    const rows = getDb().prepare('SELECT freshness FROM weather_records').all();
    expect(rows).toEqual([{ freshness: 'unavailable' }]);
  });

  test('persisting the record fails: the job stays succeeded and the hook reports error', async () => {
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const jobId = createJob({ locationId: MADHAPUR.id, recordedAt: '2024-03-10T10:20:00.000Z' });
    routeAiAndWeather((url) => okResponse(openMeteoBody(url)));
    jest.spyOn(weatherRepository, 'insertWeatherRecord').mockImplementation(() => {
      throw new Error('disk full');
    });

    await analysisJobService.runJob(jobId);

    expect(analysisRepository.getJob(jobId).status).toBe('succeeded');
    expect(errorSpy).toHaveBeenCalled();
    expect(await analysisJobService.recordWeatherForJob(jobId)).toEqual({ weather_record_id: null, reason: 'error' });
  });
});
