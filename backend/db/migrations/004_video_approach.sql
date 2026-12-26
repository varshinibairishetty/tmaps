-- RoadSense AI, lane (approach) on uploaded videos (SG1, D72), migration 004.
--
-- Extends the EXISTING video_assets table from 001_init.sql with ONE nullable column.
-- No row is inserted or rewritten; existing uploads keep approach NULL.
--
-- approach: the approach (lane) a video was recorded from, used by the virtual signal (D72).
-- NULL when the upload named no lane.
-- Migration files are immutable once applied.

ALTER TABLE video_assets ADD COLUMN approach TEXT
  CHECK (approach IS NULL OR approach IN ('North','East','South','West'));
