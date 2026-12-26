// backend/utils/multipartParser.js
//
// Zero-dependency streaming multipart/form-data parser for Node.js Express.
// Extracts one uploaded video file with a strict size limit, filename sanitization,
// an extension allowlist (.mp4, .avi, .mov), a magic-byte check and optional metadata fields.
//
// T3.4 changes (shared with the legacy upload routes):
//   • .mkv is no longer accepted.
//   • File-signature check: .mp4/.mov need 'ftyp' at bytes 4..8; .avi needs 'RIFF' at 0..4 and 'AVI ' at 8..12.
//   • Rejections carry err.statusCode: 415 (bad extension or bad signature), 400 (empty file), 413 (too large).
//   • The file is saved under a server-generated name (<uuid><ext>). `filename` keeps the sanitised original name for display.
//   • All checks run before anything is written. Nothing is written on rejection.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_MAX_UPLOAD_MB = parseInt(process.env.MAX_UPLOAD_MB, 10) || 100;
const MAX_UPLOAD_BYTES = DEFAULT_MAX_UPLOAD_MB * 1024 * 1024;
const ALLOWED_EXTS = ['.mp4', '.avi', '.mov'];

/**
 * True when the leading bytes match the container signature for the extension.
 * @param {Buffer} data
 * @param {string} ext lower-case extension from ALLOWED_EXTS
 * @returns {boolean}
 */
function hasValidSignature(data, ext) {
  if (ext === '.mp4' || ext === '.mov') {
    return data.length >= 8 && data.toString('latin1', 4, 8) === 'ftyp';
  }
  if (ext === '.avi') {
    return data.length >= 12 &&
      data.toString('latin1', 0, 4) === 'RIFF' &&
      data.toString('latin1', 8, 12) === 'AVI ';
  }
  return false;
}

function httpError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

/**
 * Parses a single file from multipart/form-data request stream.
 * @param {import('express').Request} req
 * @param {string} destinationDir
 * @param {number} [maxBytes=MAX_UPLOAD_BYTES]
 * @returns {Promise<{ filename: string, savedAs: string, filepath: string, size: number, mimetype: string, fields: Object }>}
 */
function parseVideoUpload(req, destinationDir, maxBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    const contentType = req.headers['content-type'] || '';
    if (!contentType.includes('multipart/form-data')) {
      return reject(new Error('Invalid content type. Expected multipart/form-data.'));
    }

    const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    if (!boundaryMatch) {
      return reject(new Error('Multipart boundary not found in request headers.'));
    }
    const boundary = boundaryMatch[1] || boundaryMatch[2];

    const chunks = [];
    let receivedBytes = 0;
    let overflowed = false;

    // On overflow the request is NOT destroyed: the body keeps draining (discarded below) so the
    // route can send its 413 response over a live connection. Nothing is stored after overflow.
    req.on('data', chunk => {
      if (overflowed) return;
      receivedBytes += chunk.length;
      if (receivedBytes > maxBytes) {
        overflowed = true;
        chunks.length = 0;
        return reject(httpError(
          `Upload exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB.`,
          413
        ));
      }
      chunks.push(chunk);
    });

    req.on('error', err => {
      if (!overflowed) reject(err);
    });

    req.on('end', () => {
      if (overflowed) return;
      try {
        const buffer = Buffer.concat(chunks);
        const boundaryBuffer = Buffer.from(`--${boundary}`);

        const startIndex = buffer.indexOf(boundaryBuffer);
        if (startIndex === -1) {
          return reject(new Error('Could not find multipart boundary in payload.'));
        }

        const headerEndPattern = Buffer.from('\r\n\r\n');

        // The video is the first part that carries a filename. Text fields (location_id, recorded_at)
        // may come before or after it, so the first part is not assumed to be the file.
        let partStart = startIndex;
        let headerEnd = -1;
        let headerText = null;
        while (partStart !== -1) {
          const candidateEnd = buffer.indexOf(headerEndPattern, partStart);
          if (candidateEnd === -1) break;
          const candidateText = buffer.slice(partStart, candidateEnd).toString('utf8');
          if (/filename="[^"]*"/i.test(candidateText)) {
            headerEnd = candidateEnd;
            headerText = candidateText;
            break;
          }
          partStart = buffer.indexOf(boundaryBuffer, candidateEnd);
        }
        if (headerEnd === -1) {
          return reject(httpError('No video file found in the upload. Send the video as a file field.', 400));
        }

        const filenameMatch = headerText.match(/filename="([^"]+)"/i);
        const rawFilename = filenameMatch ? filenameMatch[1] : '';

        const cleanFilename = path.basename(rawFilename).replace(/[^a-zA-Z0-9._-]/g, '_');
        const ext = path.extname(cleanFilename).toLowerCase();

        // Check 1: extension.
        if (!ALLOWED_EXTS.includes(ext)) {
          return reject(httpError(
            `Unsupported video format '${ext}'. Allowed: ${ALLOWED_EXTS.join(', ')}`,
            415
          ));
        }

        const mimetypeMatch = headerText.match(/Content-Type:\s*([^\r\n]+)/i);
        const mimetype = mimetypeMatch ? mimetypeMatch[1].trim() : 'video/mp4';

        const fileContentStart = headerEnd + 4;
        const endBoundaryPattern = Buffer.from(`\r\n--${boundary}`);
        let fileContentEnd = buffer.indexOf(endBoundaryPattern, fileContentStart);
        if (fileContentEnd === -1) {
          fileContentEnd = buffer.lastIndexOf(boundaryBuffer);
          if (fileContentEnd > 2 && buffer[fileContentEnd - 2] === 0x0d && buffer[fileContentEnd - 1] === 0x0a) {
            fileContentEnd -= 2;
          }
        }

        // Check 2: empty file.
        if (fileContentStart >= fileContentEnd) {
          return reject(httpError('Uploaded video file is empty.', 400));
        }

        const fileData = buffer.slice(fileContentStart, fileContentEnd);

        // Check 3: magic bytes must match the extension.
        if (!hasValidSignature(fileData, ext)) {
          return reject(httpError(
            `File content does not match a ${ext} video (bad file signature). Upload a real ${ext} file.`,
            415
          ));
        }

        // Everything is validated. Only now is the destination created and the file written.
        const savedFilename = `${crypto.randomUUID()}${ext}`;
        const resolvedDest = path.resolve(destinationDir);
        const targetPath = path.resolve(resolvedDest, savedFilename);

        if (!targetPath.startsWith(resolvedDest + path.sep)) {
          return reject(new Error('Invalid upload destination path.'));
        }

        if (!fs.existsSync(resolvedDest)) {
          fs.mkdirSync(resolvedDest, { recursive: true });
        }
        fs.writeFileSync(targetPath, fileData);

        const fields = {};
        const fieldMatches = buffer.toString('binary').split(`--${boundary}`);
        for (const part of fieldMatches) {
          if (!part || part.trim() === '--' || part.includes('filename="')) continue;
          const nameMatch = part.match(/name="([^"]+)"/);
          if (nameMatch) {
            const fieldName = nameMatch[1];
            const bodyIdx = part.indexOf('\r\n\r\n');
            if (bodyIdx !== -1) {
              const val = part.substring(bodyIdx + 4).replace(/\r\n$/, '').trim();
              fields[fieldName] = val;
            }
          }
        }

        resolve({
          filename: cleanFilename,
          savedAs: savedFilename,
          filepath: targetPath,
          size: fileData.length,
          mimetype,
          fields
        });
      } catch (err) {
        reject(err);
      }
    });
  });
}

module.exports = {
  parseVideoUpload,
  hasValidSignature,
  MAX_UPLOAD_BYTES,
  ALLOWED_EXTS
};
