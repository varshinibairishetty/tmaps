// backend/repositories/signalLaneRepository.js
//
// Which analysed video belongs to a signal lane. Two ways, the newer one wins:
//   - a video uploaded with this location and lane (video_assets.approach), once its analysis succeeded;
//   - an analysed video an operator chose for the lane (signal_lane_videos).
// These queries return ids only. The large result is read once per job (signalService.js).

const { getDb } = require('../db');

/** @returns {string|null} The job whose video the lane uses, or null. */
function getLaneJobId(locationId, approach) {
  const row = getDb().prepare(`
    SELECT job_id FROM (
      SELECT * FROM (
        SELECT j.id AS job_id, j.finished_at AS at, j.created_at AS made
          FROM analysis_jobs j JOIN video_assets v ON v.id = j.video_id
         WHERE j.status = 'succeeded' AND v.location_id = @locationId AND v.approach = @approach
         ORDER BY j.finished_at DESC, j.created_at DESC, j.id DESC LIMIT 1)
      UNION ALL
      SELECT job_id, assigned_at AS at, assigned_at AS made
        FROM signal_lane_videos WHERE location_id = @locationId AND approach = @approach
    ) ORDER BY at DESC, made DESC LIMIT 1`).get({ locationId: String(locationId), approach: String(approach) });
  return row ? row.job_id : null;
}

/** The newest upload for the lane, whatever its status: lets the page show "analysing" and "failed". */
function getNewestUpload(locationId, approach) {
  return getDb().prepare(`
    SELECT j.id AS job_id, j.status AS status, j.error_summary AS error_summary,
           v.original_filename AS original_filename
      FROM analysis_jobs j JOIN video_assets v ON v.id = j.video_id
     WHERE v.location_id = ? AND v.approach = ?
     ORDER BY j.created_at DESC, j.id DESC LIMIT 1`).get(String(locationId), String(approach)) || null;
}

/** Stores the operator's choice for a lane (replaces an earlier choice). */
function chooseVideo({ locationId, approach, jobId, userId, now }) {
  getDb().prepare(`
    INSERT INTO signal_lane_videos (location_id, approach, job_id, assigned_by, assigned_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (location_id, approach) DO UPDATE SET
      job_id = excluded.job_id, assigned_by = excluded.assigned_by, assigned_at = excluded.assigned_at`)
    .run(String(locationId), String(approach), String(jobId), userId ?? null, now);
}

module.exports = { getLaneJobId, getNewestUpload, chooseVideo };
