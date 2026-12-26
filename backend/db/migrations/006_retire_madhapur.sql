-- RoadSense AI, retire the Madhapur location (owner decision D76), migration 006.
--
-- The active locations are now five: HITEC City, Gachibowli, Kukatpally, Punjagutta and Secunderabad.
-- The row is kept with status 'retired', so old videos, analyses, assessments, alerts, accident links and
-- lane videos that point to it stay resolvable. Nothing is deleted and no other location changes.
-- Migration files are immutable once applied.

UPDATE locations
SET status = 'retired', updated_at = '2026-12-18T00:00:00.000Z'
WHERE id = 'madhapur' AND status = 'active';
