-- RoadSense AI, video chosen for a signal lane, migration 005.
--
-- One row per location and lane: an operator chose an already analysed video for that lane.
-- No existing row is changed. The upload's own location and approach stay as they were recorded.
-- A video uploaded for the lane after assigned_at replaces the choice (signalLaneRepository.js).
-- Migration files are immutable once applied.

CREATE TABLE signal_lane_videos (
  location_id TEXT NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  approach TEXT NOT NULL CHECK (approach IN ('North','East','South','West')),
  job_id TEXT NOT NULL REFERENCES analysis_jobs(id) ON DELETE RESTRICT,
  assigned_by TEXT,
  assigned_at TEXT NOT NULL,
  PRIMARY KEY (location_id, approach)
) STRICT;
