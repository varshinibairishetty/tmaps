// backend/repositories/analysisRepository.js
//
// SQLite access for video_assets and analysis_jobs (T3.4, ADR-3).
// Plain prepared statements. Ids are crypto.randomUUID(); timestamps are ISO-8601 UTC.
// JSON columns are parsed on read. storage_path and stored_filename are never part of the API mapping;
// the service reads the storage path through getJobStoragePath().

const crypto = require('crypto');
const { getDb } = require('../db');

const JOB_STATUSES = ['queued', 'running', 'succeeded', 'failed'];

const SELECT_JOIN = `
  SELECT
    j.id AS job_id,
    j.status AS job_status,
    j.created_at AS job_created_at,
    j.started_at AS job_started_at,
    j.finished_at AS job_finished_at,
    j.config_json AS job_config_json,
    j.result_json AS job_result_json,
    j.error_summary AS job_error_summary,
    j.created_by AS job_created_by,
    v.id AS video_id,
    v.original_filename AS video_original_filename,
    v.container_ext AS video_container_ext,
    v.size_bytes AS video_size_bytes,
    v.location_id AS video_location_id,
    v.approach AS video_approach,
    v.recorded_at AS video_recorded_at,
    v.uploaded_by AS video_uploaded_by,
    v.uploaded_at AS video_uploaded_at
  FROM analysis_jobs j
  JOIN video_assets v ON v.id = j.video_id
`;

function parseJsonColumn(text) {
  if (text === null || text === undefined) return null;
  return JSON.parse(text);
}

/**
 * Maps a joined row to the API job shape. `result` is included only when withResult is true.
 * storage_path and stored_filename are deliberately not mapped.
 */
function mapJobRow(row, { withResult }) {
  const job = {
    id: row.job_id,
    status: row.job_status,
    created_at: row.job_created_at,
    started_at: row.job_started_at,
    finished_at: row.job_finished_at,
    error_summary: row.job_error_summary,
    created_by: row.job_created_by,
    config: parseJsonColumn(row.job_config_json),
    video: {
      id: row.video_id,
      original_filename: row.video_original_filename,
      container_ext: row.video_container_ext,
      size_bytes: row.video_size_bytes,
      location_id: row.video_location_id,
      approach: row.video_approach ?? null,
      recorded_at: row.video_recorded_at,
      uploaded_by: row.video_uploaded_by,
      uploaded_at: row.video_uploaded_at
    }
  };
  if (withResult) {
    job.result = parseJsonColumn(row.job_result_json);
  }
  return job;
}

/**
 * Inserts one video_assets row and one analysis_jobs row (status 'queued') in one transaction.
 * @param {{video: object, job: {config_json: object, created_by: string|null}}} input
 * @returns {{video: object, job: object}} The inserted rows (ids included).
 */
function createVideoAndJob({ video, job }) {
  const db = getDb();
  const now = new Date().toISOString();
  const videoRow = {
    id: crypto.randomUUID(),
    original_filename: video.original_filename,
    stored_filename: video.stored_filename,
    storage_path: video.storage_path,
    container_ext: video.container_ext,
    size_bytes: video.size_bytes,
    location_id: video.location_id ?? null,
    approach: video.approach ?? null,
    recorded_at: video.recorded_at ?? null,
    uploaded_by: video.uploaded_by ?? null,
    uploaded_at: now
  };
  const jobRow = {
    id: crypto.randomUUID(),
    video_id: videoRow.id,
    status: 'queued',
    created_at: now,
    config_json: JSON.stringify(job.config_json ?? null),
    created_by: job.created_by ?? null
  };

  const insertVideo = db.prepare(`
    INSERT INTO video_assets (id, original_filename, stored_filename, storage_path, container_ext,
      size_bytes, location_id, approach, recorded_at, uploaded_by, uploaded_at)
    VALUES (@id, @original_filename, @stored_filename, @storage_path, @container_ext,
      @size_bytes, @location_id, @approach, @recorded_at, @uploaded_by, @uploaded_at)
  `);
  const insertJob = db.prepare(`
    INSERT INTO analysis_jobs (id, video_id, status, created_at, config_json, created_by)
    VALUES (@id, @video_id, @status, @created_at, @config_json, @created_by)
  `);

  db.transaction(() => {
    insertVideo.run(videoRow);
    insertJob.run(jobRow);
  })();

  return {
    video: { ...videoRow },
    job: { ...jobRow, config: job.config_json ?? null }
  };
}

/**
 * @param {string} id
 * @returns {object|null} The job with its video and result, or null.
 */
function getJob(id) {
  const row = getDb().prepare(`${SELECT_JOIN} WHERE j.id = ?`).get(String(id));
  return row ? mapJobRow(row, { withResult: true }) : null;
}

/**
 * Internal: the storage path of the job's video. Not part of the API mapping.
 * @param {string} id
 * @returns {string|null}
 */
function getJobStoragePath(id) {
  const row = getDb()
    .prepare('SELECT v.storage_path AS storage_path FROM analysis_jobs j JOIN video_assets v ON v.id = j.video_id WHERE j.id = ?')
    .get(String(id));
  return row ? row.storage_path : null;
}

/**
 * @param {{limit: number, offset: number}} page
 * @returns {{items: object[], total: number}} Newest first; items carry no result.
 */
function listJobs({ limit, offset }) {
  const db = getDb();
  const total = db.prepare('SELECT COUNT(*) AS n FROM analysis_jobs').get().n;
  const rows = db
    .prepare(`${SELECT_JOIN} ORDER BY j.created_at DESC, j.id DESC LIMIT ? OFFSET ?`)
    .all(limit, offset);
  return { items: rows.map((row) => mapJobRow(row, { withResult: false })), total };
}

/** queued -> running. Returns the updated job, or null when the job was not queued. */
function markRunning(id, startedAt) {
  const info = getDb()
    .prepare("UPDATE analysis_jobs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'")
    .run(startedAt, String(id));
  return info.changes === 1 ? getJob(id) : null;
}

/** running -> succeeded with the parsed AI response. Returns the updated job, or null. */
function markSucceeded(id, result, finishedAt) {
  const info = getDb()
    .prepare("UPDATE analysis_jobs SET status = 'succeeded', result_json = ?, finished_at = ? WHERE id = ? AND status = 'running'")
    .run(JSON.stringify(result), finishedAt, String(id));
  return info.changes === 1 ? getJob(id) : null;
}

/** queued|running -> failed with a summary. Returns the updated job, or null. */
function markFailed(id, errorSummary, finishedAt) {
  const info = getDb()
    .prepare("UPDATE analysis_jobs SET status = 'failed', error_summary = ?, finished_at = ? WHERE id = ? AND status IN ('queued','running')")
    .run(errorSummary, finishedAt, String(id));
  return info.changes === 1 ? getJob(id) : null;
}

/**
 * Startup recovery: every queued or running job becomes failed.
 * @returns {number} How many jobs were changed.
 */
function failInterruptedJobs(message, finishedAt) {
  const info = getDb()
    .prepare("UPDATE analysis_jobs SET status = 'failed', error_summary = ?, finished_at = ? WHERE status IN ('queued','running')")
    .run(message, finishedAt);
  return info.changes;
}

/**
 * T7.3 (internal): the job's video and how many jobs of that video are still queued or running.
 * @param {string} id job id
 * @returns {{video_id: string, storage_path: string, active_jobs: number}|null}
 */
function getVideoForJob(id) {
  const row = getDb().prepare(`
    SELECT v.id AS video_id, v.storage_path AS storage_path,
           (SELECT COUNT(*) FROM analysis_jobs a WHERE a.video_id = v.id AND a.status IN ('queued','running')) AS active_jobs
      FROM analysis_jobs j JOIN video_assets v ON v.id = j.video_id
     WHERE j.id = ?
  `).get(String(id));
  return row || null;
}

/**
 * T7.3 (internal): videos uploaded before the cutoff, with their count of queued or running jobs.
 * @param {string} cutoffIso
 * @returns {Array<{video_id: string, storage_path: string, uploaded_at: string, active_jobs: number}>}
 */
function listVideosUploadedBefore(cutoffIso) {
  return getDb().prepare(`
    SELECT v.id AS video_id, v.storage_path AS storage_path, v.uploaded_at AS uploaded_at,
           (SELECT COUNT(*) FROM analysis_jobs a WHERE a.video_id = v.id AND a.status IN ('queued','running')) AS active_jobs
      FROM video_assets v
     WHERE v.uploaded_at < ?
     ORDER BY v.uploaded_at
  `).all(String(cutoffIso));
}

/**
 * D82: deletes one job and everything made from it, in one transaction: alert actions, alerts, risk
 * assessments, lane choices on the virtual signal, the job, and the video row when no other job uses it.
 * Weather, accident and location records are shared, so they are kept. A queued or running job is not deleted.
 * @param {string} id job id
 * @returns {{status: 'not_found'}|{status: 'busy'}|{status: 'ok', storage_path: string|null, deleted: object}}
 *          storage_path is null when another job still uses the video.
 */
function deleteJobCascade(id) {
  const db = getDb();
  const jobId = String(id);
  const assessments = 'SELECT id FROM risk_assessments WHERE analysis_job_id = ?';
  return db.transaction(() => {
    const job = db.prepare(`SELECT j.status AS status, j.video_id AS video_id, v.storage_path AS storage_path
      FROM analysis_jobs j JOIN video_assets v ON v.id = j.video_id WHERE j.id = ?`).get(jobId);
    if (!job) return { status: 'not_found' };
    if (job.status === 'queued' || job.status === 'running') return { status: 'busy' };
    const run = (sql, value) => db.prepare(sql).run(value).changes;
    const deleted = {
      alert_actions: run(`DELETE FROM operator_actions WHERE alert_id IN (SELECT id FROM alerts WHERE assessment_id IN (${assessments}))`, jobId),
      alerts: run(`DELETE FROM alerts WHERE assessment_id IN (${assessments})`, jobId),
      assessments: run('DELETE FROM risk_assessments WHERE analysis_job_id = ?', jobId),
      signal_lanes: run('DELETE FROM signal_lane_videos WHERE job_id = ?', jobId)
    };
    run('DELETE FROM analysis_jobs WHERE id = ?', jobId);
    const othersLeft = db.prepare('SELECT COUNT(*) AS n FROM analysis_jobs WHERE video_id = ?').get(job.video_id).n;
    if (othersLeft === 0) run('DELETE FROM video_assets WHERE id = ?', job.video_id);
    return { status: 'ok', storage_path: othersLeft === 0 ? job.storage_path : null, deleted };
  })();
}

module.exports = {
  deleteJobCascade,
  JOB_STATUSES,
  createVideoAndJob,
  getJob,
  getJobStoragePath,
  listJobs,
  markRunning,
  markSucceeded,
  markFailed,
  failInterruptedJobs,
  getVideoForJob,
  listVideosUploadedBefore
};
