-- RoadSense AI, migration 009: removes the ward-level accident history (owner request, D96, 2026-12-21).
--
-- The owner asked for the accident history feature to be emptied and rebuilt later, with no backup.
-- Migrations 007 and 008, which created and filled these tables, were deleted at the same time, so a new
-- database never creates them; IF EXISTS makes this step safe there. The links table goes first because it
-- refers to the statistics table. Saved risk assessments are not touched by this migration.
DROP TABLE IF EXISTS location_ward_shares;
DROP TABLE IF EXISTS ward_crash_statistics;
