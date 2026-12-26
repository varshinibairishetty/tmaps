-- RoadSense AI, accident-record to location links (L4), migration 003.
--
-- Adds ONE new table. It does not alter or rewrite accident_records or locations, and it inserts no rows.
-- Source accident records are never edited (D29): a link is a separate row that points at a record and a
-- location. Links are only added by the linker (services/accidentLinker.js, INSERT OR IGNORE); nothing deletes them.
--
-- method:      distance_to_registry_point (D66: haversine from the record to the location's registry point)
--              or manual_admin (reserved for a later admin task; not written by the linker).
-- distance_m:  haversine distance in metres, NULL for manual links.
-- confidence:  low while the location is unverified or its coordinate_precision is area_centroid (D66); medium
--              otherwise; high is reserved and not written automatically.
-- A record that is ~300 m from two locations gets two rows here; any total over records must count DISTINCT
-- accident_record_id (owner, 2026-12-17).

CREATE TABLE accident_location_links (
  accident_record_id TEXT NOT NULL REFERENCES accident_records(id) ON DELETE RESTRICT,
  location_id TEXT NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  method TEXT NOT NULL CHECK (method IN ('distance_to_registry_point','manual_admin')),
  distance_m REAL CHECK (distance_m IS NULL OR distance_m >= 0),
  confidence TEXT NOT NULL CHECK (confidence IN ('low','medium','high')),
  created_at TEXT NOT NULL,
  created_by TEXT,
  PRIMARY KEY (accident_record_id, location_id),
  CHECK (method <> 'distance_to_registry_point' OR distance_m IS NOT NULL)
) STRICT;
CREATE INDEX idx_accident_location_links_location_id ON accident_location_links(location_id);
