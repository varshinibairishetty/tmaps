// backend/services/videoLibraryService.js
//
// D107: the project's video folder (videos/ at the repository root) as a list the Signals page can offer.
// Choosing a video that has not been analysed yet copies it into the upload folder under a server-generated
// name and starts a normal analysis job for that location and lane, exactly as a lane upload would.
// The original file in videos/ is never moved, renamed or changed. Names are checked against the folder
// listing, so no path from the client is ever used.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { REPO_ROOT, resolveUploadDir } = require('../config/paths');
const { hasValidSignature, ALLOWED_EXTS, MAX_UPLOAD_BYTES } = require('../utils/multipartParser');
const analysisJobService = require('./analysisJobService');

const LIBRARY_DIR = path.join(REPO_ROOT, 'videos');

// "Video 2" before "Video 10".
const naturalCompare = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

/** @returns {{name: string, size_bytes: number}[]} video files in videos/, natural order. Empty when the folder is missing. */
function listLibraryVideos(dir = LIBRARY_DIR) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return entries
    .filter((e) => e.isFile() && ALLOWED_EXTS.includes(path.extname(e.name).toLowerCase()))
    .map((e) => ({ name: e.name, size_bytes: fs.statSync(path.join(dir, e.name)).size }))
    .sort((a, b) => naturalCompare(a.name, b.name));
}

function failure(status, message) {
  return { status, message };
}

/**
 * Starts an analysis of a library video for one lane.
 * @returns {{status: 'queued', job_id: string} | {status: 'not_found'|'invalid'|'too_large', message: string}}
 */
function analyseForLane({ name, locationId, lane, userId, dir = LIBRARY_DIR, uploadDir = resolveUploadDir() }) {
  if (typeof name !== 'string' || name.trim() === '') return failure('invalid', 'name is required');
  const entry = listLibraryVideos(dir).find((v) => v.name === name);
  if (!entry) return failure('not_found', 'This video is not in the video folder.');
  if (entry.size_bytes > MAX_UPLOAD_BYTES) return failure('too_large', 'This video is larger than the upload limit.');

  const source = path.join(dir, entry.name);
  const ext = path.extname(entry.name).toLowerCase();
  const head = Buffer.alloc(16);
  const fd = fs.openSync(source, 'r');
  try {
    fs.readSync(fd, head, 0, 16, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (!hasValidSignature(head, ext)) return failure('invalid', `This file is not a real ${ext} video.`);

  fs.mkdirSync(uploadDir, { recursive: true });
  const savedAs = `${crypto.randomUUID()}${ext}`;
  const target = path.join(uploadDir, savedAs);
  fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);

  try {
    const job = analysisJobService.createAnalysis({
      fileInfo: { filename: entry.name, savedAs, filepath: target, size: entry.size_bytes },
      locationId,
      approach: lane,
      recordedAt: null,
      userId
    });
    return { status: 'queued', job_id: job.id };
  } catch (err) {
    try { fs.unlinkSync(target); } catch { /* the copy is removed when possible */ }
    throw err;
  }
}

module.exports = { LIBRARY_DIR, listLibraryVideos, analyseForLane };
