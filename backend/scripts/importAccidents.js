// backend/scripts/importAccidents.js
//
// Imports accident records with provenance into accident_records (T4.2, D6, D66, D67).
//
//   node scripts/importAccidents.js --csv <records.csv> --manifest <source.json>            (dry run, the default)
//   node scripts/importAccidents.js --csv <records.csv> --manifest <source.json> --commit   (writes)
//   node scripts/importAccidents.js --relink   (L4: adds missing accident-location links for ALL linkable
//                                               records; never deletes. Reads no CSV. See services/accidentLinker.js)
//
// After --commit, the records of this import are linked to active locations within 500 m (L4, D66); the report
// gives links_created. A dry run links nothing.
//
// Input 1: manifest JSON (required fields):
//   source_id, source_name, source_reference (URL or letter/RTI reference), licence_or_permission,
//   period: { from, to } (YYYY-MM-DD, inclusive), verification_status: verified_official | pending_verification.
//   demo_fixture is rejected: the hand-authored fixtures are never imported (D67).
//   source_id must not contain ":" (record ids are <source_id>:<source_record_id>).
//
// Input 2: CSV with a header row. Required columns: source_record_id, occurred_at, date_precision, severity,
//   location_precision. Columns latitude, longitude, named_location and notes may be present or absent.
//   occurred_at: datetime needs a time zone (for example 2024-03-01T08:30:00+05:30); date is YYYY-MM-DD;
//   month is YYYY-MM. date_precision must match the form. Coordinates: both or neither; named_location
//   is free text. Surrounding spaces in a field are removed; the rest of the value is kept as given.
//
// Rules: a row with a problem is rejected and listed with its line number and reason codes. A row whose
// occurred_at day (month: whole month) does not overlap the manifest period (inclusive) is rejected with
// outside_manifest_period (a datetime is judged on the date as written in the source, with its offset). Nothing is filled in or guessed. A duplicate id inside the file rejects every copy. An existing id with the same
// content is skipped; an existing id with different content is reported as a conflict and not overwritten.
// The report is printed as JSON. Exit code 0 = processed, 2 = input file error, 1 = other failure.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseCsv } = require('../utils/csv');
const accidentRecordRepository = require('../repositories/accidentRecordRepository');
const accidentLinker = require('../services/accidentLinker');

const VERIFICATION_STATUSES = ['verified_official', 'pending_verification'];
const DATE_PRECISIONS = ['datetime', 'date', 'month'];
const LOCATION_PRECISIONS = ['exact', 'approximate', 'area', 'named_place_only'];
const REQUIRED_COLUMNS = ['source_record_id', 'occurred_at', 'date_precision', 'severity', 'location_precision'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const NUMBER_RE = /^[+-]?\d+(\.\d+)?$/;

/** A problem with the input files as a whole (nothing is imported). */
class ImportInputError extends Error {}

function isCalendarDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function isValidMonth(value) {
  if (typeof value !== 'string' || !MONTH_RE.test(value)) return false;
  const m = Number(value.slice(5));
  return m >= 1 && m <= 12;
}

/**
 * Checks the manifest and returns its normalised form.
 * @throws {ImportInputError}
 */
function validateManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ImportInputError('manifest must be a JSON object');
  }
  if (raw.verification_status === 'demo_fixture') {
    throw new ImportInputError('manifest verification_status "demo_fixture" is rejected: fixtures are never imported (D67)');
  }
  const problems = [];
  const text = (key) => {
    const value = raw[key];
    if (typeof value !== 'string' || value.trim() === '') {
      problems.push(`${key} is required`);
      return null;
    }
    return value.trim();
  };

  const sourceId = text('source_id');
  if (sourceId !== null && sourceId.includes(':')) problems.push('source_id must not contain ":"');
  const sourceName = text('source_name');
  const sourceReference = text('source_reference');
  const licence = text('licence_or_permission');

  let period = null;
  if (!raw.period || typeof raw.period !== 'object' || Array.isArray(raw.period)) {
    problems.push('period with from and to is required');
  } else {
    const { from, to } = raw.period;
    if (!isCalendarDate(from)) problems.push('period.from must be a YYYY-MM-DD date');
    if (!isCalendarDate(to)) problems.push('period.to must be a YYYY-MM-DD date');
    if (isCalendarDate(from) && isCalendarDate(to) && from > to) problems.push('period.from is after period.to');
    period = { from, to };
  }

  if (!VERIFICATION_STATUSES.includes(raw.verification_status)) {
    problems.push(`verification_status must be one of ${VERIFICATION_STATUSES.join(', ')}`);
  }
  if (problems.length > 0) throw new ImportInputError(`invalid manifest: ${problems.join('; ')}`);

  return {
    source_id: sourceId,
    source_name: sourceName,
    source_reference: sourceReference,
    licence_or_permission: licence,
    period,
    verification_status: raw.verification_status
  };
}

/**
 * Returns { value } for a valid occurred_at, or { reason } with a reason code.
 * The written form is ISO UTC for datetime, YYYY-MM-DD for date and YYYY-MM for month.
 */
function normaliseOccurredAt(text, precision) {
  let kind = null;
  if (DATETIME_RE.test(text) && !Number.isNaN(Date.parse(text))) kind = 'datetime';
  else if (isCalendarDate(text)) kind = 'date';
  else if (isValidMonth(text)) kind = 'month';

  if (kind === null) return { reason: 'invalid_occurred_at' };
  if (kind !== precision) return { reason: 'date_precision_mismatch' };
  if (kind === 'datetime') return { value: new Date(text).toISOString() };
  return { value: text };
}

/**
 * Inclusive YYYY-MM-DD range covered by a normalised occurred_at. A datetime is compared on its UTC date
 * (the normalised value is ISO UTC); a date covers its day; a month covers the whole month.
 */
function coveredDays(value, precision) {
  if (precision === 'month') {
    const year = value.slice(0, 4);
    const month = value.slice(5, 7);
    const last = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
    return [`${year}-${month}-01`, `${year}-${month}-${String(last).padStart(2, '0')}`];
  }
  const day = value.slice(0, 10);
  return [day, day];
}

function isInsidePeriod(value, precision, period) {
  const [start, end] = coveredDays(value, precision);
  return end >= period.from && start <= period.to;
}

function parseCoordinate(text, limit, invalidReason) {
  if (text === '') return { value: null };
  if (!NUMBER_RE.test(text)) return { reason: invalidReason };
  const number = Number(text);
  if (Math.abs(number) > limit) return { reason: invalidReason };
  return { value: number };
}

/**
 * Validates one data row. Returns { line, source_record_id, reasons } when rejected, or { line, record }.
 */
function validateRow(fields, header, line, manifest, meta) {
  if (fields.length !== header.length) {
    return { line, source_record_id: null, reasons: ['wrong_column_count'] };
  }
  const col = (name) => {
    const index = header.indexOf(name);
    return index === -1 ? '' : fields[index].trim();
  };

  const reasons = [];
  const sourceRecordId = col('source_record_id');
  if (sourceRecordId === '') reasons.push('missing_source_record_id');

  const severity = col('severity');
  if (severity === '') reasons.push('missing_severity');

  const datePrecision = col('date_precision');
  if (datePrecision === '') reasons.push('missing_date_precision');
  else if (!DATE_PRECISIONS.includes(datePrecision)) reasons.push('invalid_date_precision');

  let occurredAt = null;
  const occurredRaw = col('occurred_at');
  if (occurredRaw === '') {
    reasons.push('missing_occurred_at');
  } else if (DATE_PRECISIONS.includes(datePrecision)) {
    const result = normaliseOccurredAt(occurredRaw, datePrecision);
    if (result.reason) reasons.push(result.reason);
    else occurredAt = result.value;
  }
  // outside_manifest_period: the day(s) the record covers must overlap the manifest period (inclusive).
  // A datetime is judged on the calendar date as written in the source (its own offset), not the UTC date.
  if (occurredAt !== null) {
    const dayAsWritten = datePrecision === 'datetime' ? occurredRaw : occurredAt;
    if (!isInsidePeriod(dayAsWritten, datePrecision, manifest.period)) {
      reasons.push('outside_manifest_period');
    }
  }

  const locationPrecision = col('location_precision');
  if (locationPrecision === '') reasons.push('missing_location_precision');
  else if (!LOCATION_PRECISIONS.includes(locationPrecision)) reasons.push('invalid_location_precision');

  const latText = col('latitude');
  const lonText = col('longitude');
  const lat = parseCoordinate(latText, 90, 'invalid_latitude');
  const lon = parseCoordinate(lonText, 180, 'invalid_longitude');
  if (lat.reason) reasons.push(lat.reason);
  if (lon.reason) reasons.push(lon.reason);
  if ((latText === '') !== (lonText === '')) reasons.push('incomplete_coordinates');

  const namedLocation = col('named_location') || null;
  const hasCoordinates = lat.value !== null && lon.value !== null && latText !== '' && lonText !== '';
  if (!hasCoordinates && namedLocation === null && latText === '' && lonText === '') {
    reasons.push('missing_location');
  }
  if ((locationPrecision === 'exact' || locationPrecision === 'approximate') && !hasCoordinates
    && latText === '' && lonText === '') {
    reasons.push('coordinates_required_for_precision');
  }

  if (reasons.length > 0) {
    return { line, source_record_id: sourceRecordId || null, reasons };
  }

  const notes = col('notes') || null;
  // The calendar day as written in the source (datetime: its own date with its offset). The period check
  // (lookup and importer) uses this, so a datetime is judged on the day the source wrote, not its UTC day.
  const occurredDateAsWritten = occurredAt === null
    ? null
    : (datePrecision === 'datetime' ? occurredRaw.slice(0, 10) : occurredAt);
  return {
    line,
    record: {
      id: `${manifest.source_id}:${sourceRecordId}`,
      occurred_at: occurredAt,
      severity,
      latitude: hasCoordinates ? lat.value : null,
      longitude: hasCoordinates ? lon.value : null,
      attributes: {
        date_precision: datePrecision,
        occurred_date_as_written: occurredDateAsWritten,
        named_location: namedLocation,
        notes,
        imported_at: meta.importedAt,
        import_file_sha256: meta.sha256,
        manifest: { ...manifest, period: { ...manifest.period } }
      },
      source_id: manifest.source_id,
      source_name: manifest.source_name,
      source_url: manifest.source_reference,
      licence: manifest.licence_or_permission,
      period: JSON.stringify(manifest.period),
      location_precision: locationPrecision,
      verification_status: manifest.verification_status
    }
  };
}

/**
 * Runs one import. Dry run by default: nothing is written unless commit is true.
 * @param {{ csvPath: string, manifestPath: string, commit?: boolean, now?: Date }} options
 * @returns {object} The report.
 * @throws {ImportInputError} For a bad manifest, an unreadable or malformed CSV, or a missing header column.
 */
function runImport({ csvPath, manifestPath, commit = false, now = new Date() }) {
  const csvBytes = fs.readFileSync(csvPath);
  const sha256 = crypto.createHash('sha256').update(csvBytes).digest('hex');

  let manifest;
  try {
    manifest = validateManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
  } catch (err) {
    if (err instanceof SyntaxError) throw new ImportInputError(`manifest is not valid JSON: ${err.message}`);
    throw err;
  }

  let rows;
  try {
    rows = parseCsv(csvBytes.toString('utf8'));
  } catch (err) {
    throw new ImportInputError(err.message);
  }
  if (rows.length === 0) throw new ImportInputError('CSV has no header row');

  const header = rows[0].fields.map((name) => name.trim());
  const duplicateColumn = header.find((name, index) => header.indexOf(name) !== index);
  if (duplicateColumn !== undefined) throw new ImportInputError(`CSV header repeats column "${duplicateColumn}"`);
  const missing = REQUIRED_COLUMNS.filter((name) => !header.includes(name));
  if (missing.length > 0) throw new ImportInputError(`CSV is missing required column(s): ${missing.join(', ')}`);

  const meta = { importedAt: now.toISOString(), sha256 };
  const checked = rows.slice(1).map((row) => validateRow(row.fields, header, row.line, manifest, meta));

  const idCount = new Map();
  for (const item of checked) {
    if (item.record) idCount.set(item.record.id, (idCount.get(item.record.id) || 0) + 1);
  }

  const accepted = [];
  const rejected = [];
  for (const item of checked) {
    if (item.reasons) {
      rejected.push({ line: item.line, source_record_id: item.source_record_id, reasons: item.reasons });
    } else if (idCount.get(item.record.id) > 1) {
      rejected.push({
        line: item.line,
        source_record_id: item.record.id.slice(manifest.source_id.length + 1),
        reasons: ['duplicate_id_in_file']
      });
    } else {
      accepted.push(item);
    }
  }

  const outcome = accidentRecordRepository.insertRecords(
    accepted.map((item) => item.record),
    { dryRun: !commit }
  );
  const lineById = new Map(accepted.map((item) => [item.record.id, item.line]));

  // L4: after the insert transaction, link the records this import holds as stored (new or identical).
  // Conflicts are not linked. A dry run writes nothing, so it links nothing.
  const linking = commit
    ? accidentLinker.linkRecords([...outcome.inserted, ...outcome.identical])
    : null;

  return {
    mode: commit ? 'commit' : 'dry_run',
    written: commit,
    links_created: linking ? linking.links_created : null,
    linking,
    csv_file: path.basename(csvPath),
    manifest_file: path.basename(manifestPath),
    import_file_sha256: sha256,
    manifest: {
      source_id: manifest.source_id,
      source_name: manifest.source_name,
      source_reference: manifest.source_reference,
      licence_or_permission: manifest.licence_or_permission,
      period: manifest.period,
      verification_status: manifest.verification_status
    },
    rows_read: checked.length,
    accepted: accepted.length,
    rejected_count: rejected.length,
    rejected_rows: rejected,
    would_insert: outcome.would_insert,
    inserted: outcome.inserted,
    identical_skipped: outcome.identical,
    conflicts: outcome.conflicts.map((id) => ({
      id,
      line: lineById.get(id) ?? null,
      reason: 'same id with different content; not overwritten'
    }))
  };
}

const USAGE = 'usage: node scripts/importAccidents.js --csv <file> --manifest <file> [--commit]\n'
  + '       node scripts/importAccidents.js --relink   (adds missing links for every linkable record; deletes nothing)';

/**
 * L4 relink: adds the missing accident-location links for every linkable record. Writes only new link rows.
 * @returns {object} The report (same counts as the linker).
 */
function runRelink() {
  const linking = accidentLinker.linkRecords();
  return { mode: 'relink', written: true, links_created: linking.links_created, linking };
}

function parseArgs(argv) {
  const args = { csv: null, manifest: null, commit: false, dryRun: false, relink: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--csv') args.csv = argv[++i];
    else if (arg === '--manifest') args.manifest = argv[++i];
    else if (arg === '--commit') args.commit = true;
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--relink') args.relink = true;
    else throw new ImportInputError(`unknown argument ${arg}`);
  }
  if (args.relink) {
    if (args.csv || args.manifest || args.commit || args.dryRun) {
      throw new ImportInputError('--relink takes no other option');
    }
    return args;
  }
  if (!args.csv || !args.manifest) throw new ImportInputError(USAGE);
  if (args.commit && args.dryRun) throw new ImportInputError('use either --commit or --dry-run, not both');
  return args;
}

function main(argv) {
  const { closeDb } = require('../db');
  try {
    require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });
    const args = parseArgs(argv);
    const report = args.relink
      ? runRelink()
      : runImport({
        csvPath: path.resolve(args.csv),
        manifestPath: path.resolve(args.manifest),
        commit: args.commit
      });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`Import failed: ${err.message}\n`);
    return err instanceof ImportInputError ? 2 : 1;
  } finally {
    closeDb();
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { runImport, runRelink, validateManifest, validateRow, ImportInputError, main };
