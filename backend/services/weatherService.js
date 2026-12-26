// backend/services/weatherService.js
//
// Live Weather Integration Service for Smart Traffic Management System.
// Fetches real-time meteorological observations for Hyderabad locations.
//
// Provider Architecture:
//   • Primary: Open-Meteo REST API (Zero-cost, no API key required, reliable global models)
//   • Secondary: OpenWeatherMap (activated if OPENWEATHER_API_KEY is configured in .env)
//
// Features:
//   • In-memory caching with 15-minute TTL to respect quotas and prevent rate-limiting
//   • Explicit data freshness indicators ('live', 'cached', 'stale', 'unavailable')
//   • Normalized attributes: temperature (°C), humidity (%), precipitation (mm), visibility (m), wind (km/h)

const path = require('path');
// Ensure environment variables are loaded regardless of process working directory
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

const locationRepository = require('../repositories/locationRepository'); // L2: active locations come from the SQLite registry
const logger = require('../utils/logger');

const CACHE_TTL_MS = parseInt(process.env.WEATHER_CACHE_TTL_MS, 10) || 15 * 60 * 1000; // 15 mins default
const REQUEST_TIMEOUT_MS = 5000;

// In-memory cache keyed by location ID
const weatherCache = new Map();

/**
 * Maps WMO standard weather interpretation codes to readable descriptions and icons.
 */
function interpretWeatherCode(code, precipitation = 0) {
  if (code >= 95) {
    return { condition: 'Thunderstorm', icon: '⛈️', category: 'storm' };
  }
  if (code === 65 || code === 82 || precipitation >= 5.0) {
    return { condition: 'Heavy Rain', icon: '🌧️', category: 'rain' };
  }
  if (code === 61 || code === 63 || (code >= 51 && code <= 55) || precipitation > 0) {
    return { condition: code >= 61 ? 'Rain' : 'Drizzle', icon: '🌦️', category: 'rain' };
  }
  if (code === 45 || code === 48) {
    return { condition: 'Fog / Low Visibility', icon: '🌫️', category: 'fog' };
  }
  if (code === 3) {
    return { condition: 'Overcast', icon: '☁️', category: 'cloudy' };
  }
  if (code === 1 || code === 2) {
    return { condition: 'Partly Cloudy', icon: '⛅', category: 'cloudy' };
  }
  return { condition: 'Clear Sky', icon: '☀️', category: 'clear' };
}

/**
 * Fetches live weather for a single coordinate point from Open-Meteo API.
 */
async function fetchFromOpenMeteo(lat, lon, locationId) {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,precipitation,weather_code,wind_speed_10m,visibility`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`Open-Meteo returned HTTP ${res.status}`);
    }
    const data = await res.json();
    const curr = data.current || {};

    const temp = typeof curr.temperature_2m === 'number' ? curr.temperature_2m : null;
    const humidity = typeof curr.relative_humidity_2m === 'number' ? curr.relative_humidity_2m : null;
    const precip = typeof curr.precipitation === 'number' ? curr.precipitation : null;
    const wind = typeof curr.wind_speed_10m === 'number' ? curr.wind_speed_10m : null;
    const code = typeof curr.weather_code === 'number' ? curr.weather_code : null;
    const visibility = typeof curr.visibility === 'number' ? curr.visibility : null;

    const missingAttributes = [];
    if (temp === null) missingAttributes.push('temperature_2m');
    if (humidity === null) missingAttributes.push('relative_humidity_2m');
    if (precip === null) missingAttributes.push('precipitation');
    if (wind === null) missingAttributes.push('wind_speed_10m');
    if (code === null) missingAttributes.push('weather_code');
    if (visibility === null) missingAttributes.push('visibility');

    const interpretation = code !== null
      ? interpretWeatherCode(code, precip || 0)
      : { condition: 'Unknown', icon: 'ℹ️', category: 'unknown' };

    return {
      location_id: locationId,
      provider: 'Open-Meteo REST API',
      retrieved_at: new Date().toISOString(),
      data_freshness: 'live',
      missing_attributes: missingAttributes,
      data_completeness_pct: Math.round(((6 - missingAttributes.length) / 6) * 100),
      conditions: {
        temperature_c: temp !== null ? Math.round(temp * 10) / 10 : null,
        relative_humidity_pct: humidity !== null ? Math.round(humidity) : null,
        precipitation_mm: precip !== null ? Math.round(precip * 10) / 10 : null,
        visibility_meters: visibility !== null ? Math.round(visibility) : null,
        wind_speed_kmh: wind !== null ? Math.round(wind * 10) / 10 : null,
        weather_code: code,
        condition_text: interpretation.condition,
        category: interpretation.category,
        icon: interpretation.icon
      }
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Fetches live weather from OpenWeatherMap API if API key is provided.
 */
async function fetchFromOpenWeatherMap(lat, lon, locationId, apiKey) {
  const url = `https://api.openweathermap.org/data/2.5/weather?lat=${lat}&lon=${lon}&appid=${apiKey}&units=metric`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`OpenWeatherMap returned HTTP ${res.status}`);
    }
    const data = await res.json();

    const main = data.main || {};
    const wind = data.wind || {};
    const weatherList = data.weather || [];
    const firstWeather = weatherList[0] || {};

    const temp = typeof main.temp === 'number' ? Math.round(main.temp * 10) / 10 : null;
    const humidity = typeof main.humidity === 'number' ? Math.round(main.humidity) : null;
    const visibility = typeof data.visibility === 'number' ? data.visibility : null;
    const windSpeed = typeof wind.speed === 'number' ? Math.round(wind.speed * 3.6 * 10) / 10 : null;
    const code = typeof firstWeather.id === 'number' ? firstWeather.id : null;

    // D39 (T4.1): OpenWeatherMap precipitation is never reported. Its documentation does not establish whether
    // rain['1h'] is a preceding-hour total: openweathermap.org/current says "1h (where available) Precipitation, mm/h",
    // openweathermap.org/weather-data says "Rain volume for last hour, mm" and gives mm/h only for One Call API.
    // Neither states a reference time or whether snow is included (read 2026-12-09). A missing rain value is
    // never 0 mm, so precipitation is always missing from this provider.
    const PRECIPITATION_MISSING_REASON = 'provider_semantics_unverified';

    const missingAttributes = [];
    if (temp === null) missingAttributes.push('temperature');
    if (humidity === null) missingAttributes.push('humidity');
    missingAttributes.push('precipitation');
    if (visibility === null) missingAttributes.push('visibility');
    if (windSpeed === null) missingAttributes.push('wind_speed');

    return {
      location_id: locationId,
      provider: 'OpenWeatherMap API',
      retrieved_at: new Date().toISOString(),
      data_freshness: 'live',
      missing_attributes: missingAttributes,
      missing_reasons: { precipitation: PRECIPITATION_MISSING_REASON },
      data_completeness_pct: Math.round(((5 - missingAttributes.length) / 5) * 100),
      conditions: {
        temperature_c: temp,
        relative_humidity_pct: humidity,
        precipitation_mm: null,
        visibility_meters: visibility,
        wind_speed_kmh: windSpeed,
        weather_code: code,
        condition_text: firstWeather.main || 'Unknown',
        category: firstWeather.main ? firstWeather.main.toLowerCase() : 'unknown',
        icon: firstWeather.icon ? `https://openweathermap.org/img/wn/${firstWeather.icon}@2x.png` : 'ℹ️'
      }
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Fetches current weather for a specific location, using cache if still fresh.
 * 
 * @param {Object} location - Location config object
 * @param {boolean} [forceRefresh=false] - Ignore cache TTL
 * @returns {Promise<Object>} Normalized weather payload
 */
async function getLocationWeather(location, forceRefresh = false) {
  const now = Date.now();
  const cached = weatherCache.get(location.id);

  if (!forceRefresh && cached && (now - cached.cached_at) < CACHE_TTL_MS) {
    return {
      ...cached.payload,
      data_freshness: 'cached'
    };
  }

  const openWeatherKey = process.env.OPENWEATHER_API_KEY;

  try {
    let payload;
    if (openWeatherKey && openWeatherKey.trim() !== '') {
      payload = await fetchFromOpenWeatherMap(location.latitude, location.longitude, location.id, openWeatherKey);
    } else {
      payload = await fetchFromOpenMeteo(location.latitude, location.longitude, location.id);
    }

    weatherCache.set(location.id, {
      cached_at: now,
      payload
    });

    return payload;
  } catch (err) {
    logger.debug(`[WeatherService] Fetch failed for ${location.id}: ${err.message}`);

    // Return stale cache if available
    if (cached) {
      return {
        ...cached.payload,
        data_freshness: 'stale',
        warning: `External API call failed (${err.message}). Showing previous observation.`
      };
    }

    // Default transparent unavailable state (no synthetic data fabrication)
    return {
      location_id: location.id,
      provider: openWeatherKey ? 'OpenWeatherMap API' : 'Open-Meteo REST API',
      retrieved_at: new Date().toISOString(),
      data_freshness: 'unavailable',
      error: err.message,
      conditions: {
        temperature_c: null,
        relative_humidity_pct: null,
        precipitation_mm: null,
        visibility_meters: null,
        wind_speed_kmh: null,
        weather_code: null,
        condition_text: 'Data Unavailable',
        category: 'unknown',
        icon: '⚠️'
      }
    };
  }
}

/**
 * Retrieves weather for all configured Hyderabad locations concurrently.
 * 
 * @param {boolean} [forceRefresh=false]
 * @returns {Promise<Array<Object>>}
 */
async function getAllLocationsWeather(forceRefresh = false) {
  const locations = locationRepository.listLocations().map(locationRepository.toLegacyLocation);
  const promises = locations.map(loc => getLocationWeather(loc, forceRefresh));
  return await Promise.all(promises);
}

// ---------------------------------------------------------------------------------------------
// T4.1: weather records for analysis jobs (docs/AI_AND_RISK_METHODOLOGY.md §3.1, decisions D33–D39).
// These functions never read or write the in-memory cache above. They are not used by the live route.
// ---------------------------------------------------------------------------------------------

const OPEN_METEO_FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
const OPEN_METEO_ARCHIVE_URL = 'https://archive-api.open-meteo.com/v1/archive';
const FORECAST_PAST_DAYS_MAX = 92; // the forecast API's past_days limit
const FORECAST_DAYS = 2; // covers H up to about one day ahead of today (UTC)
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const FRESHNESS_MAX_GAP_MS = 3 * HOUR_MS;
// D93: waits before the second and third try when the provider is down. Tests do not wait.
const RETRY_DELAYS_MS = process.env.NODE_ENV === 'test' ? [0, 0] : [1000, 3000];
const RECORD_KIND = 'grid model estimate';
const FORECAST_PROVIDER = 'open-meteo-forecast';
const ARCHIVE_PROVIDER = 'open-meteo-archive';
const FORECAST_VARIABLES = ['precipitation', 'visibility', 'wind_speed_10m'];
// The archive does not offer visibility, so it is never requested (D38).
const ARCHIVE_VARIABLES = ['precipitation', 'wind_speed_10m'];
const WEATHER_UNITS = Object.freeze({
  precipitation: 'mm (preceding hour total)',
  visibility: 'm (instantaneous at observed_time)',
  wind_speed_10m: 'km/h (instantaneous at observed_time)'
});

/** Milliseconds from a Date, a finite number or a parseable string; NaN otherwise. */
function toMillis(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Date.parse(value);
  return NaN;
}

/**
 * H = the first whole UTC hour at or after recordedAt (exactly on the hour gives the same instant).
 * @param {Date|string|number} recordedAt
 * @returns {Date|null} The hour, or null when recordedAt is not a valid time.
 */
function selectHourStamp(recordedAt) {
  const ms = toMillis(recordedAt);
  if (!Number.isFinite(ms)) return null;
  return new Date(Math.ceil(ms / HOUR_MS) * HOUR_MS);
}

/** Open-Meteo's GMT hourly stamp for an hour: "YYYY-MM-DDTHH:00". */
function providerStamp(hour) {
  return `${hour.toISOString().slice(0, 13)}:00`;
}

function startOfUtcDayMs(ms) {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

function isAbortError(err) {
  return Boolean(err) && err.name === 'AbortError';
}

/**
 * GET + JSON with the same 5 s timeout as the live route. Never throws.
 * @returns {Promise<{ok: true, data: any} | {ok: false, reason: string}>}
 */
async function requestJson(url) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return { ok: false, reason: `http_status_${res.status}` };
    try {
      return { ok: true, data: await res.json() };
    } catch (err) {
      return { ok: false, reason: isAbortError(err) ? 'timeout' : 'malformed_json' };
    }
  } catch (err) {
    return { ok: false, reason: isAbortError(err) ? 'timeout' : 'fetch_failed' };
  } finally {
    clearTimeout(timeoutId);
  }
}

/** Failures that can pass on their own: no connection, a timeout, HTTP 429 and HTTP 5xx. */
function isTemporaryFailure(reason) {
  return reason === 'timeout' || reason === 'fetch_failed' || reason === 'http_status_429' || /^http_status_5\d\d$/.test(reason);
}

/** requestJson, tried again after a temporary failure (D93). Same request each time; the last result is returned. */
async function requestJsonWithRetry(url, delaysMs = RETRY_DELAYS_MS) {
  let result = await requestJson(url);
  for (const delay of delaysMs) {
    if (result.ok || !isTemporaryFailure(result.reason)) return result;
    await new Promise((resolve) => { setTimeout(resolve, delay); });
    result = await requestJson(url);
  }
  return result;
}

/** A provider value is usable only if it is a finite number and not negative. */
function checkHourlyValue(raw) {
  if (raw === null || raw === undefined) return { value: null, reason: 'missing_from_response' };
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return { value: null, reason: 'invalid_value' };
  return { value: raw, reason: null };
}

/**
 * Builds an unavailable record: every variable null, observed_time null, and missing_inputs listing each variable.
 * @param {object} common Provider, coordinates, requested time and retrieval time.
 * @param {string|null} endpoint The provider name of the endpoint that was attempted, or null when no request was made.
 * @param {Object<string,string>} reasons Reason per variable name.
 */
function unavailableRecord(common, endpoint, reasons) {
  const missingInputs = ['precipitation', 'visibility', 'wind_speed_10m'].map((name) => `${name}: ${reasons[name]}`);
  return {
    ...common,
    observed_time: null,
    freshness: 'unavailable',
    variables: {
      precipitation_mm: null,
      visibility_m: null,
      visibility_km: null,
      wind_speed_10m_kmh: null,
      units: { ...WEATHER_UNITS },
      precipitation_interval: null,
      provider_time: null,
      time_basis: null,
      missing_inputs: missingInputs,
      source_endpoint: endpoint,
      request_made: endpoint !== null
    }
  };
}

/**
 * Weather for one job, for one coordinate and one recording time. Uses Open-Meteo only (D36).
 * It never reads or writes the in-memory cache. Failures return a record with freshness 'unavailable'.
 *
 * @param {{latitude: number, longitude: number, recordedAt?: string|Date|null, now?: Date}} input
 *   recordedAt absent or null: the fetch time is used and freshness is 'time_mismatch'.
 *   now: injectable clock for tests (default new Date()).
 * @returns {Promise<object>} { provider, requested_lat, requested_lon, requested_time, observed_time, retrieved_at, variables, freshness, kind }
 */
async function fetchWeatherForRecording({ latitude, longitude, recordedAt, now } = {}) {
  const nowDate = now === undefined || now === null ? new Date() : new Date(toMillis(now));
  const retrievedAt = nowDate.toISOString();
  const recordedGiven = recordedAt !== null && recordedAt !== undefined && recordedAt !== '';
  const requestedMs = recordedGiven ? toMillis(recordedAt) : nowDate.getTime();
  const common = {
    provider: null,
    requested_lat: latitude,
    requested_lon: longitude,
    requested_time: Number.isFinite(requestedMs) ? new Date(requestedMs).toISOString() : String(recordedAt),
    retrieved_at: retrievedAt,
    kind: RECORD_KIND
  };

  if (!Number.isFinite(requestedMs)) {
    // An invalid recordedAt cannot select an hour. Nothing is fetched and nothing is invented.
    // The provider column is NOT NULL, so it keeps the forecast name, but no endpoint was requested.
    const noRequest = unavailableRecord({ ...common, provider: FORECAST_PROVIDER }, null, {
      precipitation: 'requested_time_invalid',
      visibility: 'requested_time_invalid',
      wind_speed_10m: 'requested_time_invalid'
    });
    noRequest.variables.no_request_reason = 'recorded_at_invalid';
    return noRequest;
  }

  const hour = selectHourStamp(requestedMs);
  const hourMs = hour.getTime();
  const todayStartMs = startOfUtcDayMs(nowDate.getTime());
  const useForecast = hourMs >= todayStartMs - FORECAST_PAST_DAYS_MAX * DAY_MS;
  const provider = useForecast ? FORECAST_PROVIDER : ARCHIVE_PROVIDER;
  const variableNames = useForecast ? FORECAST_VARIABLES : ARCHIVE_VARIABLES;
  const endpointName = provider;
  const base = { ...common, provider };

  // Archive reasons are fixed for visibility, because the archive is never asked for it (D38).
  const archiveVisibilityReason = 'not_provided_by_source';

  let url;
  if (useForecast) {
    const pastDays = Math.max(0, Math.round((todayStartMs - startOfUtcDayMs(hourMs)) / DAY_MS));
    url = `${OPEN_METEO_FORECAST_URL}?latitude=${latitude}&longitude=${longitude}`
      + `&hourly=${FORECAST_VARIABLES.join(',')}&timezone=GMT&past_days=${pastDays}&forecast_days=${FORECAST_DAYS}`;
  } else {
    const day = hour.toISOString().slice(0, 10);
    url = `${OPEN_METEO_ARCHIVE_URL}?latitude=${latitude}&longitude=${longitude}`
      + `&start_date=${day}&end_date=${day}&hourly=${ARCHIVE_VARIABLES.join(',')}&timezone=GMT`;
  }

  const allReasons = (reason) => {
    const reasons = {};
    for (const name of variableNames) reasons[name] = reason;
    if (!useForecast) reasons.visibility = archiveVisibilityReason;
    return reasons;
  };

  const fetched = await requestJsonWithRetry(url);
  if (!fetched.ok) {
    return unavailableRecord({ ...base, observed_time: null }, endpointName, {
      precipitation: fetched.reason,
      visibility: useForecast ? fetched.reason : archiveVisibilityReason,
      wind_speed_10m: fetched.reason
    });
  }

  const hourly = fetched.data && typeof fetched.data === 'object' ? fetched.data.hourly : undefined;
  if (!hourly || typeof hourly !== 'object' || !Array.isArray(hourly.time)) {
    return unavailableRecord(base, endpointName, allReasons('missing_hourly'));
  }

  const stamp = providerStamp(hour);
  const index = hourly.time.indexOf(stamp);
  if (index < 0) {
    return unavailableRecord(base, endpointName, allReasons('time_not_found'));
  }
  const providerTime = hourly.time[index];

  const readVariable = (name) => {
    const series = hourly[name];
    if (!Array.isArray(series)) return { value: null, reason: 'missing_from_response' };
    return checkHourlyValue(series[index]);
  };
  const precipitation = readVariable('precipitation');
  const visibility = useForecast ? readVariable('visibility') : { value: null, reason: archiveVisibilityReason };
  const wind = readVariable('wind_speed_10m');

  // "Archive with no data yet" (and any other response with no usable value) is unavailable, not a record of nulls.
  const anyValue = [precipitation, visibility, wind].some((v) => v.value !== null);
  if (!anyValue) {
    return unavailableRecord(base, endpointName, {
      precipitation: precipitation.reason,
      visibility: visibility.reason,
      wind_speed_10m: wind.reason
    });
  }

  const missingInputs = [];
  if (precipitation.value === null) missingInputs.push(`precipitation: ${precipitation.reason}`);
  if (visibility.value === null) missingInputs.push(`visibility: ${visibility.reason}`);
  if (wind.value === null) missingInputs.push(`wind_speed_10m: ${wind.reason}`);

  const gapMs = Math.abs(hourMs - requestedMs);
  const freshness = !recordedGiven || gapMs > FRESHNESS_MAX_GAP_MS ? 'time_mismatch' : 'live';

  return {
    ...base,
    observed_time: hour.toISOString(),
    freshness,
    variables: {
      precipitation_mm: precipitation.value,
      visibility_m: visibility.value,
      visibility_km: visibility.value === null ? null : visibility.value / 1000,
      wind_speed_10m_kmh: wind.value,
      units: { ...WEATHER_UNITS },
      precipitation_interval: {
        start: new Date(hourMs - HOUR_MS).toISOString(),
        end: hour.toISOString()
      },
      provider_time: providerTime,
      time_basis: hourMs > nowDate.getTime() ? 'forecast_for_unfinished_hour' : 'completed_hour',
      missing_inputs: missingInputs,
      source_endpoint: endpointName,
      request_made: true
    }
  };
}

/**
 * W sub-index for analysis jobs (methodology §3.1). Pure: no I/O, no defaults.
 *   precipitation > 0 mm -> min(50, 15 + 6 * mm); visibility < 3 km -> +35, else < 6 km -> +15;
 *   wind >= 35 km/h -> +15; W = min(100, sum). No intermediate rounding (D37).
 * A missing or invalid input (not a finite number, or negative), or an unavailable record, gives value null (D34, D38).
 * @param {object} record A weather record from fetchWeatherForRecording (or getWeatherRecord).
 * @returns {{value: number|null, missing_inputs: string[], details: object|null}}
 */
function weatherSubindexW(record) {
  const inputs = [
    { name: 'precipitation', key: 'precipitation_mm' },
    { name: 'visibility', key: 'visibility_km' },
    { name: 'wind_speed_10m', key: 'wind_speed_10m_kmh' }
  ];
  const variables = record && typeof record === 'object' && record.variables && typeof record.variables === 'object'
    ? record.variables
    : null;
  const recordUnavailable = !record || typeof record !== 'object' || record.freshness === 'unavailable' || !variables;

  const values = {};
  const missingInputs = [];
  for (const { name, key } of inputs) {
    if (recordUnavailable) {
      missingInputs.push(`${name}: record_unavailable`);
      continue;
    }
    const value = variables[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      values[name] = value;
      continue;
    }
    const recorded = Array.isArray(variables.missing_inputs)
      ? variables.missing_inputs.find((entry) => typeof entry === 'string' && entry.startsWith(`${name}: `))
      : undefined;
    const reason = recorded
      ? recorded.slice(name.length + 2)
      : (value === null || value === undefined ? 'missing_from_record' : 'invalid_value');
    missingInputs.push(`${name}: ${reason}`);
  }

  if (missingInputs.length > 0) {
    return { value: null, missing_inputs: missingInputs, details: null };
  }

  const precipitationTerm = values.precipitation > 0 ? Math.min(50, 15 + 6 * values.precipitation) : 0;
  const visibilityKm = values.visibility;
  const visibilityTerm = visibilityKm < 3 ? 35 : (visibilityKm < 6 ? 15 : 0);
  const windTerm = values.wind_speed_10m >= 35 ? 15 : 0;
  const sum = precipitationTerm + visibilityTerm + windTerm;

  return {
    value: Math.min(100, sum),
    missing_inputs: [],
    details: {
      precipitation_term: precipitationTerm,
      visibility_term: visibilityTerm,
      wind_term: windTerm
    }
  };
}

module.exports = {
  getLocationWeather,
  getAllLocationsWeather,
  interpretWeatherCode,
  CACHE_TTL_MS,
  selectHourStamp,
  fetchWeatherForRecording,
  weatherSubindexW
};
