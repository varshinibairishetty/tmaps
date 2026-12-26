// backend/utils/csv.js
//
// Small RFC 4180 CSV reader for the accident importer (T4.2). No dependency.
//   • A field may be quoted. Inside quotes, "" is one quote character, and commas and line breaks are data.
//   • LF, CRLF and bare CR all end a record. A leading UTF-8 BOM is removed.
//   • Records made only of whitespace (blank lines) are skipped.
//   • Each record carries the 1-based physical line where it starts, for error reports.
//   • Malformed input throws: an unterminated quote, a quote inside an unquoted field, or text after a
//     closing quote. The caller treats that as a file-level error (nothing is imported).

/**
 * @param {string} text
 * @returns {{ line: number, fields: string[] }[]}
 * @throws {Error} On malformed CSV, with the line number.
 */
function parseCsv(text) {
  let src = String(text);
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);

  const records = [];
  let fields = [];
  let field = '';
  let inQuotes = false;
  let quoted = false; // the current field began with a quote
  let closedQuote = false; // the current field has seen its closing quote
  let line = 1;
  let recordLine = 1;
  let hasContent = false;

  const endRecord = () => {
    fields.push(field);
    const isBlank = fields.length === 1 && !quoted && field.trim() === '';
    if (hasContent && !isBlank) records.push({ line: recordLine, fields });
    fields = [];
    field = '';
    quoted = false;
    closedQuote = false;
    hasContent = false;
  };

  const n = src.length;
  let i = 0;
  while (i < n) {
    const ch = src[i];

    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        closedQuote = true;
        i += 1;
        continue;
      }
      if (ch === '\n') line += 1;
      field += ch;
      i += 1;
      continue;
    }

    if (ch === '\r' && src[i + 1] === '\n') {
      i += 1; // the LF of a CRLF pair ends the record
      continue;
    }

    if (ch === '\n' || ch === '\r') {
      endRecord();
      line += 1;
      recordLine = line;
      i += 1;
      continue;
    }

    if (ch === ',') {
      fields.push(field);
      field = '';
      quoted = false;
      closedQuote = false;
      hasContent = true;
      i += 1;
      continue;
    }

    if (ch === '"') {
      if (field !== '' || closedQuote) {
        throw new Error(`CSV line ${line}: quote character inside an unquoted field`);
      }
      inQuotes = true;
      quoted = true;
      hasContent = true;
      i += 1;
      continue;
    }

    if (closedQuote) {
      throw new Error(`CSV line ${line}: text after a closing quote`);
    }

    field += ch;
    hasContent = true;
    i += 1;
  }

  if (inQuotes) {
    throw new Error(`CSV: unterminated quoted field that starts on line ${recordLine}`);
  }
  if (hasContent || fields.length > 0) endRecord();

  return records;
}

module.exports = { parseCsv };
