// backend/repositories/weatherRepository.js
//
// SQLite access for weather_records (T4.1, F5). Uses the existing table from migration 001; no schema change.
// Plain prepared statements. Ids are crypto.randomUUID(); timestamps are ISO-8601 UTC strings.
// variables_json holds the variables, units, precipitation interval, provider time, time basis and missing_inputs.

const crypto = require('crypto');
const { getDb } = require('../db');

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Stores one weather record (the shape returned by weatherService.fetchWeatherForRecording).
 * @param {object} record
 * @returns {string} The new record id.
 * @throws {Error} When a required field is missing or the variables are not an object.
 */
function insertWeatherRecord(record) {
  if (!record || typeof record !== 'object') throw new Error('Weather record must be an object');
  if (!isNonEmptyString(record.provider)) throw new Error('Weather record needs a provider');
  if (!isNonEmptyString(record.requested_time)) throw new Error('Weather record needs requested_time');
  if (!isNonEmptyString(record.retrieved_at)) throw new Error('Weather record needs retrieved_at');
  if (!isNonEmptyString(record.kind)) throw new Error('Weather record needs kind');
  if (!record.variables || typeof record.variables !== 'object') throw new Error('Weather record needs variables');

  const id = crypto.randomUUID();
  getDb()
    .prepare(`
      INSERT INTO weather_records (id, provider, requested_lat, requested_lon, requested_time, observed_time,
        retrieved_at, variables_json, freshness, kind)
      VALUES (@id, @provider, @requested_lat, @requested_lon, @requested_time, @observed_time,
        @retrieved_at, @variables_json, @freshness, @kind)
    `)
    .run({
      id,
      provider: record.provider,
      requested_lat: record.requested_lat,
      requested_lon: record.requested_lon,
      requested_time: record.requested_time,
      observed_time: record.observed_time ?? null,
      retrieved_at: record.retrieved_at,
      variables_json: JSON.stringify(record.variables),
      freshness: record.freshness ?? null,
      kind: record.kind
    });
  return id;
}

/**
 * @param {string} id
 * @returns {object|null} The record with variables parsed from variables_json, or null.
 */
function getWeatherRecord(id) {
  const row = getDb().prepare('SELECT * FROM weather_records WHERE id = ?').get(String(id));
  if (!row) return null;
  return {
    id: row.id,
    provider: row.provider,
    requested_lat: row.requested_lat,
    requested_lon: row.requested_lon,
    requested_time: row.requested_time,
    observed_time: row.observed_time ?? null,
    retrieved_at: row.retrieved_at,
    variables: JSON.parse(row.variables_json),
    freshness: row.freshness ?? null,
    kind: row.kind
  };
}

module.exports = {
  insertWeatherRecord,
  getWeatherRecord
};
