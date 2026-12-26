-- RoadSense AI, migration 010: replaces three locations with places that have published accident history
-- (owner decision D98, 2026-12-21).
--
-- Gachibowli, Kukatpally and Punjagutta are retired: their GHMC wards have no published fatal pedestrian crash
-- count in the Footpath Initiative study (2017-2019). They are replaced by Miyapur (Ward 108), KPHB Colony
-- (Ward 114) and Khairatabad (Ward 91), which do. Active locations after this step: HITEC City, Miyapur,
-- KPHB Colony, Khairatabad and Secunderabad.
--
-- Retired rows are kept, so old videos, analyses, assessments, alerts and accident links that point to them
-- stay resolvable. Nothing is deleted. The new points were read from OpenStreetMap on 2026-12-21 and each was
-- checked to lie inside its ward (Nominatim reverse, and Overpass is_in where Overpass answered).
-- Speed limits are not known, so they are left empty. Verification is recorded separately (verifyLocations.js).
-- Migration files are immutable once applied.

INSERT OR IGNORE INTO locations (
  id, name, short_name, corridor, category, latitude, longitude, speed_limit_kmh, description,
  coordinate_provenance, verified, location_type, geometry_type, geometry_json, coordinate_source,
  coordinate_precision, speed_limit_provenance, status, created_at, updated_at
) VALUES
  ('miyapur', 'Miyapur (X Roads / NH 65)', 'Miyapur', 'National Highway 65', 'Highway Junction',
   17.4967452, 78.3632758, NULL,
   'Miyapur X Roads on NH 65. The Footpath Initiative study names NH 65 at Miyapur as the most dangerous road for pedestrians in Hyderabad (2017-2019).',
   'OpenStreetMap: Miyapur X Road Bus Stop', 0, 'junction', 'point', NULL, 'OpenStreetMap node/7836396286',
   'approximate', NULL, 'active', '2026-12-21T00:00:00.000Z', '2026-12-21T00:00:00.000Z'),
  ('kphb-colony', 'KPHB Colony (JNTU Junction / NH 65)', 'KPHB Colony', 'National Highway 65', 'Highway Junction',
   17.4957767, 78.3948668, NULL,
   'JNTU junction on NH 65 at KPHB Colony, Kukatpally.',
   'OpenStreetMap: Jntu Bus Station', 0, 'junction', 'point', NULL, 'OpenStreetMap node/11736385868',
   'approximate', NULL, 'active', '2026-12-21T00:00:00.000Z', '2026-12-21T00:00:00.000Z'),
  ('khairatabad', 'Khairatabad (Metro Station / Flyover)', 'Khairatabad', 'Central Hyderabad', 'Central Commercial Node',
   17.4129744, 78.4610582, NULL,
   'Khairatabad metro station by the Khairatabad flyover, central Hyderabad, next to Punjagutta.',
   'OpenStreetMap: Khairatabad metro station', 0, 'area', 'point', NULL, 'OpenStreetMap node/289582025',
   'approximate', NULL, 'active', '2026-12-21T00:00:00.000Z', '2026-12-21T00:00:00.000Z');

UPDATE locations
SET status = 'retired', updated_at = '2026-12-21T00:00:00.000Z'
WHERE id IN ('gachibowli', 'kukatpally', 'punjagutta') AND status = 'active';
