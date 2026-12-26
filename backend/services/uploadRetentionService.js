// backend/services/uploadRetentionService.js
//
// T7.3: upload retention. Deletes uploaded VIDEO FILES only; database rows (video_assets,
// analysis_jobs, assessments, alerts) are kept, so analysis history stays intact.
// The one exception is deleteJob (D82): an admin deletes one job with everything made from it.
//
// Safety rules:
//   - Retention is OFF unless UPLOAD_RETENTION_DAYS is a positive whole number. Unset, empty, 0 or an
//     invalid value never deletes anything (an invalid value is logged).
//   - Only files referenced by a video_assets row are considered; other files in the upload folder
//     are never touched.
//   - A file is deleted only when its resolved path is inside the configured upload directory.
//   - A video with a queued or running job is never deleted.
//   - Responses carry no file paths; details go to the server log.

const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger');
const analysisRepository = require('../repositories/analysisRepository');
const { resolveUploadDir, isInsideDir } = require('../config/paths');

const DAY_MS = 24 * 60 * 60 * 1000;
const DAYS_PATTERN = /^\d+$/;

/**
 * @returns {number|null} The retention period in days, or null when retention is off.
 */
function resolveRetentionDays() {
  const raw = process.env.UPLOAD_RETENTION_DAYS;
  if (raw === undefined || String(raw).trim() === '') return null;
  const text = String(raw).trim();
  if (!DAYS_PATTERN.test(text)) {
    logger.warn('RETENTION', 'UPLOAD_RETENTION_DAYS is not a whole number; retention is off.');
    return null;
  }
  const days = Number(text);
  if (!Number.isSafeInteger(days) || days <= 0) return null;
  return days;
}

/**
 * Path of a stored video to READ. The database keeps the full path from the day of the upload, so it is wrong
 * after the project folder moves. Only the file name is taken from it and looked up in the current upload folder.
 * @returns {string|null}
 */
function storedVideoPath(storagePath) {
  if (typeof storagePath !== 'string' || storagePath === '') return null;
  const name = path.win32.basename(storagePath); // works for Windows and POSIX separators
  const uploadDir = resolveUploadDir();
  const file = path.join(uploadDir, name);
  return name && isInsideDir(file, uploadDir) && file !== path.resolve(uploadDir) ? file : null;
}

/** Deletes one stored video file. Returns 'deleted', 'absent' or 'outside_upload_dir'. */
function removeStoredFile(storagePath, uploadDir) {
  // Strictly inside the upload directory (never the directory itself), after resolving any "..".
  if (typeof storagePath !== 'string' || storagePath === '' || !isInsideDir(storagePath, uploadDir)
      || path.resolve(storagePath) === path.resolve(uploadDir)) {
    return 'outside_upload_dir';
  }
  try {
    // Only a regular file (or a link, which unlink removes without touching its target) is deleted.
    const stat = fs.lstatSync(storagePath);
    if (!stat.isFile() && !stat.isSymbolicLink()) return 'outside_upload_dir';
    fs.unlinkSync(storagePath);
    return 'deleted';
  } catch (err) {
    if (err && err.code === 'ENOENT') return 'absent';
    throw err;
  }
}

/**
 * Admin deletion of a job's uploaded video file (DELETE /api/analyses/:id/video).
 * @param {string} jobId
 * @param {{actorId?: string|null}} [options]
 * @returns {{status: 'not_found'} | {status: 'busy'} | {status: 'refused'} |
 *           {status: 'ok', video_id: string, deleted: boolean, already_absent: boolean}}
 */
function deleteJobVideo(jobId, { actorId = null } = {}) {
  const video = analysisRepository.getVideoForJob(jobId);
  if (!video) return { status: 'not_found' };
  if (video.active_jobs > 0) return { status: 'busy', video_id: video.video_id };

  const uploadDir = resolveUploadDir();
  const outcome = removeStoredFile(video.storage_path, uploadDir);
  if (outcome === 'outside_upload_dir') {
    logger.warn('RETENTION', `Video ${video.video_id} not deleted: stored path is outside the upload directory`, { job_id: String(jobId), actor: actorId });
    return { status: 'refused', video_id: video.video_id };
  }
  logger.info('RETENTION', `Admin video deletion for job ${jobId}: ${outcome}`, { video_id: video.video_id, actor: actorId });
  return {
    status: 'ok',
    video_id: video.video_id,
    deleted: outcome === 'deleted',
    already_absent: outcome === 'absent'
  };
}

/**
 * D82, admin: deletes a job with everything made from it (analysisRepository.deleteJobCascade), then its
 * video file. The file is looked up by name in the current upload folder only. If the file cannot be removed
 * (for example it is open), the records are already gone; that is logged and reported as file 'failed'.
 * @returns {{status: 'not_found'}|{status: 'busy'}|{status: 'ok', deleted: object, file: 'deleted'|'absent'|'kept'|'failed'}}
 */
function deleteJob(jobId, { actorId = null } = {}) {
  const outcome = analysisRepository.deleteJobCascade(jobId);
  if (outcome.status !== 'ok') return outcome;
  let file = 'kept';
  if (outcome.storage_path) {
    try {
      const stored = storedVideoPath(outcome.storage_path);
      const removed = stored ? removeStoredFile(stored, resolveUploadDir()) : 'absent';
      file = removed === 'outside_upload_dir' ? 'kept' : removed;
    } catch (err) {
      file = 'failed';
      logger.error('RETENTION', `Job ${jobId} deleted, but its video file could not be removed: ${err.message}`);
    }
  }
  logger.info('RETENTION', `Admin deleted job ${jobId}`, { ...outcome.deleted, file, actor: actorId });
  return { status: 'ok', deleted: outcome.deleted, file };
}

/**
 * Startup cleanup: deletes video files uploaded more than UPLOAD_RETENTION_DAYS ago.
 * @param {{now?: number, days?: number|null}} [options] days overrides the env value (tests).
 * @returns {{enabled: boolean, retention_days: number|null, cutoff: string|null, checked: number,
 *            deleted: number, already_absent: number, skipped_active: number, skipped_outside: number, errors: number}}
 */
function cleanupExpiredUploads({ now = Date.now(), days } = {}) {
  const retentionDays = days === undefined ? resolveRetentionDays() : days;
  const summary = {
    enabled: false,
    retention_days: null,
    cutoff: null,
    checked: 0,
    deleted: 0,
    already_absent: 0,
    skipped_active: 0,
    skipped_outside: 0,
    errors: 0
  };
  if (!Number.isSafeInteger(retentionDays) || retentionDays <= 0) return summary;

  summary.enabled = true;
  summary.retention_days = retentionDays;
  summary.cutoff = new Date(now - retentionDays * DAY_MS).toISOString();

  const uploadDir = resolveUploadDir();
  const candidates = analysisRepository.listVideosUploadedBefore(summary.cutoff);
  for (const video of candidates) {
    summary.checked += 1;
    if (video.active_jobs > 0) {
      summary.skipped_active += 1;
      continue;
    }
    try {
      const outcome = removeStoredFile(video.storage_path, uploadDir);
      if (outcome === 'deleted') summary.deleted += 1;
      else if (outcome === 'absent') summary.already_absent += 1;
      else summary.skipped_outside += 1;
    } catch (err) {
      summary.errors += 1;
      logger.error('RETENTION', `Could not delete expired video ${video.video_id}: ${err.message}`);
    }
  }
  logger.info('RETENTION', `Startup cleanup (${retentionDays} days): ${summary.deleted} deleted, ${summary.already_absent} already absent, ${summary.skipped_active} active, ${summary.skipped_outside} outside the upload directory, ${summary.errors} errors`);
  return summary;
}

module.exports = {
  storedVideoPath,
  resolveRetentionDays,
  deleteJobVideo,
  deleteJob,
  cleanupExpiredUploads
};
