-- RoadSense AI, location model (L1), migration 002.
--
-- Extends the EXISTING locations table from 001_init.sql with ALTER TABLE ... ADD COLUMN only.
-- The table is not dropped or recreated, so pre-existing rows and references
-- (video_assets.location_id, accident_records.location_id, risk_assessments.location_id) are untouched.
--
-- New columns: location_type, geometry_type, geometry_json (optional GeoJSON LineString or Polygon;
-- NULL for points), coordinate_source (a named source with its retrieval date), coordinate_precision,
-- speed_limit_provenance, verified_by, verified_at, verification_note, status (active | proposed | retired),
-- created_at, updated_at. latitude and longitude remain the representative point.
--
-- NOT NULL columns use a non-NULL DEFAULT so that ADD COLUMN accepts them on existing rows.
--
-- Seeds: the six legacy locations from backend/config/locations.js are inserted with INSERT OR IGNORE,
-- so a row that already exists with the same id is never overwritten. They are compatibility seeds,
-- not the product's geographic scope. Their coordinates are area centroids (location_type 'area',
-- coordinate_precision 'area_centroid'), verified = 0, status 'active'.
--
-- Stable ids: a row is retired by setting status 'retired' (never deleted), so history stays resolvable.
-- Migration files are immutable once applied.

ALTER TABLE locations ADD COLUMN location_type TEXT NOT NULL DEFAULT 'area'
  CHECK (location_type IN ('junction','road_segment','corridor','neighbourhood','area'));
ALTER TABLE locations ADD COLUMN geometry_type TEXT NOT NULL DEFAULT 'point'
  CHECK (geometry_type IN ('point','line','polygon'));
ALTER TABLE locations ADD COLUMN geometry_json TEXT
  CHECK (geometry_json IS NULL OR json_valid(geometry_json));
ALTER TABLE locations ADD COLUMN coordinate_source TEXT;
ALTER TABLE locations ADD COLUMN coordinate_precision TEXT NOT NULL DEFAULT 'unknown'
  CHECK (coordinate_precision IN ('exact','approximate','area_centroid','unknown'));
ALTER TABLE locations ADD COLUMN speed_limit_provenance TEXT;
ALTER TABLE locations ADD COLUMN verified_by TEXT;
ALTER TABLE locations ADD COLUMN verified_at TEXT;
ALTER TABLE locations ADD COLUMN verification_note TEXT;
ALTER TABLE locations ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
  CHECK (status IN ('active','proposed','retired'));
ALTER TABLE locations ADD COLUMN created_at TEXT;
ALTER TABLE locations ADD COLUMN updated_at TEXT;

CREATE INDEX idx_locations_status ON locations(status);
CREATE INDEX idx_locations_type ON locations(location_type);

INSERT OR IGNORE INTO locations (
  id, name, short_name, corridor, category, latitude, longitude, speed_limit_kmh, description,
  coordinate_provenance, speed_limit_provenance, verified,
  location_type, geometry_type, geometry_json, coordinate_source, coordinate_precision,
  status, created_at, updated_at
) VALUES
  ('hitec-city', 'HITEC City (Cyber Towers Junction)', 'HITEC City', 'Madhapur - Gachibowli Arterial',
   'IT Corridor / Multi-way Overpass', 17.4504, 78.3808, 50,
   'Major intersection connecting Cyber Towers, Mindspace, and the Financial District.',
   'approximate area centroid (unverified)', 'unverified nominal value', 0,
   'area', 'point', NULL, 'legacy seed (backend/config/locations.js); no named source recorded', 'area_centroid',
   'active', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z'),
  ('gachibowli', 'Gachibowli Junction (ORR Interlink)', 'Gachibowli', 'Outer Ring Road (ORR) Arterial',
   'Arterial Expressway Interlink', 17.4401, 78.3489, 60,
   'High-speed junction connecting Financial District, ORR flyover, and HCU.',
   'approximate area centroid (unverified)', 'unverified nominal value', 0,
   'area', 'point', NULL, 'legacy seed (backend/config/locations.js); no named source recorded', 'area_centroid',
   'active', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z'),
  ('madhapur', 'Madhapur (Mindspace / Durgam Cheruvu)', 'Madhapur', 'Durgam Cheruvu Incline Corridor',
   'Urban Bottleneck Corridor', 17.4481, 78.3915, 40,
   'High-density link road approaching Durgam Cheruvu Cable Bridge.',
   'approximate area centroid (unverified)', 'unverified nominal value', 0,
   'area', 'point', NULL, 'legacy seed (backend/config/locations.js); no named source recorded', 'area_centroid',
   'active', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z'),
  ('kukatpally', 'Kukatpally (Y-Junction / NH 65)', 'Kukatpally', 'National Highway 65 / Balanagar Link',
   'Dense Commercial Transit Node', 17.4875, 78.4037, 50,
   'Major transit choke-point connecting Northern suburbs and industrial zones.',
   'approximate area centroid (unverified)', 'unverified nominal value', 0,
   'area', 'point', NULL, 'legacy seed (backend/config/locations.js); no named source recorded', 'area_centroid',
   'active', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z'),
  ('punjagutta', 'Punjagutta (Central Flyover Hub)', 'Punjagutta', 'Central Hyderabad Inner Ring',
   'High-Volume Central Flyover Node', 17.4265, 78.4526, 40,
   'Historic commercial junction with multi-tier flyover connecting Banjara Hills and Begumpet.',
   'approximate area centroid (unverified)', 'unverified nominal value', 0,
   'area', 'point', NULL, 'legacy seed (backend/config/locations.js); no named source recorded', 'area_centroid',
   'active', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z'),
  ('secunderabad', 'Secunderabad (Clock Tower / Station Corridor)', 'Secunderabad', 'Twin City Connector Arterial',
   'Mixed Transit Hub & Rail Terminal Link', 17.4411, 78.4983, 40,
   'Transit hub adjacent to major railway terminal and intercity bus stands.',
   'approximate area centroid (unverified)', 'unverified nominal value', 0,
   'area', 'point', NULL, 'legacy seed (backend/config/locations.js); no named source recorded', 'area_centroid',
   'active', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z');
