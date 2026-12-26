// backend/services/accidentStatisticsService.js
//
// S1: official aggregate road-accident statistics for Telangana state (Transport Department, yearly
// totals 2014-2024). Reference data only. These totals are background context: they are never written to
// accident_records or accident_location_links, never used in the Provisional Risk Index or any risk score,
// and never used for a prediction.
//
// The file is read-only. It is validated, never patched: a gap year, a negative or non-integer value, a
// published text that does not match its number, or missing provenance makes the load throw. Nothing is
// filled in, interpolated or corrected. The default file is loaded once and cached.

const fs = require('fs');
const path = require('path');

const DEFAULT_FILE = path.resolve(__dirname, '..', 'reference', 'telangana_transport_accident_totals.json');

const DISCLAIMER = 'Official state-level aggregate totals for Telangana. Background context only: not used in the Provisional Risk Index or any risk score, not Hyderabad- or junction-specific, and not a prediction of future accidents.';

const EXPECTED_FROM_YEAR = 2014;
const EXPECTED_TO_YEAR = 2024;
const METRICS = ['accidents', 'fatalities', 'injuries'];
const REQUIRED_STRINGS = [
  'dataset_id', 'publisher', 'table_title', 'source_url', 'retrieved_on', 'source_last_modified',
  'geographic_coverage', 'reuse_terms', 'reuse_terms_url', 'data_category'
];
// A published cell: digits, optionally grouped with commas (e.g. "22,811" or "22811").
const PUBLISHED_NUMBER = /^\d{1,3}(,\d{3})+$|^\d+$/;

let defaultCache = null;

function invalid(reason) {
  throw new Error(`Official accident statistics file is invalid: ${reason}`);
}

function validateRow(row, expectedYear) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) invalid(`row for ${expectedYear} is not an object`);
  if (row.year !== expectedYear) invalid(`expected year ${expectedYear} at this position, found ${String(row.year)}`);
  if (!row.published_text || typeof row.published_text !== 'object') invalid(`row ${expectedYear} has no published_text`);
  for (const metric of METRICS) {
    const value = row[metric];
    if (!Number.isInteger(value) || value < 0) invalid(`${metric} for ${expectedYear} is not a non-negative integer`);
    const text = row.published_text[metric];
    if (typeof text !== 'string' || !PUBLISHED_NUMBER.test(text)) invalid(`published_text for ${metric} ${expectedYear} is not a published number`);
    if (text.replace(/,/g, '') !== String(value)) invalid(`published_text for ${metric} ${expectedYear} does not match its value`);
  }
}

// Throws on any problem. Returns a new object; the input is not modified.
function buildStatistics(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) invalid('top level is not an object');

  for (const key of REQUIRED_STRINGS) {
    if (typeof data[key] !== 'string' || data[key].trim() === '') invalid(`missing provenance field ${key}`);
  }

  const period = data.reporting_period;
  if (!period || typeof period !== 'object' || period.from_year !== EXPECTED_FROM_YEAR || period.to_year !== EXPECTED_TO_YEAR
    || typeof period.basis !== 'string' || period.basis.trim() === '') {
    invalid('reporting_period is missing or not 2014-2024');
  }

  const fields = data.fields;
  if (!Array.isArray(fields) || fields.length !== METRICS.length
    || fields.some((f, i) => !f || f.key !== METRICS[i] || typeof f.published_label !== 'string' || f.published_label.trim() === '')) {
    invalid('fields do not match the three published measures');
  }

  if (!Array.isArray(data.source_observations) || data.source_observations.some((s) => typeof s !== 'string' || s.trim() === '')) {
    invalid('source_observations must be a list of non-empty strings');
  }

  const rows = data.rows;
  const expectedCount = EXPECTED_TO_YEAR - EXPECTED_FROM_YEAR + 1;
  if (!Array.isArray(rows) || rows.length !== expectedCount) invalid(`expected ${expectedCount} yearly rows`);
  rows.forEach((row, i) => validateRow(row, EXPECTED_FROM_YEAR + i));

  return {
    ...data,
    reporting_period: { ...period },
    fields: fields.map((f) => ({ ...f })),
    source_observations: [...data.source_observations],
    rows: rows.map((row) => ({ ...row, published_text: { ...row.published_text } })),
    disclaimer: DISCLAIMER
  };
}

/**
 * Reads and validates a statistics file. Throws if it cannot be read, is not JSON, or fails validation.
 * @param {string} [filePath] Defaults to backend/reference/telangana_transport_accident_totals.json.
 */
function loadStatistics(filePath = DEFAULT_FILE) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    invalid('file could not be read');
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    invalid('file is not valid JSON');
  }
  return buildStatistics(data);
}

/** The default file, loaded and validated once. A failed load is not cached, so the next call retries. */
function getStatistics() {
  if (!defaultCache) defaultCache = loadStatistics(DEFAULT_FILE);
  return defaultCache;
}

function _resetCacheForTests() {
  defaultCache = null;
}

module.exports = {
  DEFAULT_FILE,
  DISCLAIMER,
  loadStatistics,
  getStatistics,
  _resetCacheForTests
};
