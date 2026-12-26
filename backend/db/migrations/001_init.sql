-- RoadSense AI, schema v1 (T2.2).
-- Conventions: TEXT ids; TEXT ISO-8601 UTC timestamps; every *_json column is checked with json_valid;
-- every table is STRICT. No foreign keys to locations or users yet (their records are not in SQLite
-- until T4.3 / T2.3); location_id, uploaded_by, created_by and actor are plain TEXT.
-- migrate.js wraps this file in a transaction and records it in schema_migrations.

-- Reference locations. Left empty in v1 (no seed rows).
CREATE TABLE locations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  short_name TEXT,
  corridor TEXT,
  category TEXT,
  latitude REAL NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude REAL NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  speed_limit_kmh REAL,
  description TEXT,
  coordinate_provenance TEXT,
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0,1))
) STRICT;

-- Uploaded video metadata (F1).
CREATE TABLE video_assets (
  id TEXT PRIMARY KEY,
  original_filename TEXT NOT NULL,
  stored_filename TEXT NOT NULL UNIQUE,
  storage_path TEXT NOT NULL,
  container_ext TEXT NOT NULL CHECK (container_ext IN ('.mp4','.avi','.mov')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  location_id TEXT,
  recorded_at TEXT,
  uploaded_by TEXT,
  uploaded_at TEXT NOT NULL
) STRICT;
CREATE INDEX idx_video_assets_location_id ON video_assets(location_id);
CREATE INDEX idx_video_assets_uploaded_at ON video_assets(uploaded_at);

-- Analysis jobs (F2).
CREATE TABLE analysis_jobs (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL REFERENCES video_assets(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed')),
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  config_json TEXT CHECK (config_json IS NULL OR json_valid(config_json)),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  error_summary TEXT,
  created_by TEXT,
  CHECK (status <> 'failed' OR (error_summary IS NOT NULL AND length(trim(error_summary)) > 0)),
  CHECK (status <> 'succeeded' OR result_json IS NOT NULL)
) STRICT;
CREATE INDEX idx_analysis_jobs_video_id ON analysis_jobs(video_id);
CREATE INDEX idx_analysis_jobs_status ON analysis_jobs(status);
CREATE INDEX idx_analysis_jobs_created_at ON analysis_jobs(created_at);

-- Retrieved weather context (F5).
CREATE TABLE weather_records (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  requested_lat REAL NOT NULL CHECK (requested_lat BETWEEN -90 AND 90),
  requested_lon REAL NOT NULL CHECK (requested_lon BETWEEN -180 AND 180),
  requested_time TEXT NOT NULL,
  observed_time TEXT,
  retrieved_at TEXT NOT NULL,
  variables_json TEXT NOT NULL CHECK (variables_json IS NULL OR json_valid(variables_json)),
  freshness TEXT,
  kind TEXT NOT NULL
) STRICT;
CREATE INDEX idx_weather_records_requested ON weather_records(requested_lat, requested_lon, requested_time);

-- Reference accident records with provenance (F6).
CREATE TABLE accident_records (
  id TEXT PRIMARY KEY,
  location_id TEXT,
  occurred_at TEXT,
  severity TEXT,
  latitude REAL CHECK (latitude IS NULL OR latitude BETWEEN -90 AND 90),
  longitude REAL CHECK (longitude IS NULL OR longitude BETWEEN -180 AND 180),
  attributes_json TEXT CHECK (attributes_json IS NULL OR json_valid(attributes_json)),
  source_id TEXT NOT NULL,
  source_name TEXT NOT NULL,
  source_url TEXT,
  licence TEXT,
  period TEXT NOT NULL,
  location_precision TEXT NOT NULL,
  verification_status TEXT NOT NULL
) STRICT;
CREATE INDEX idx_accident_records_location_id ON accident_records(location_id);
CREATE INDEX idx_accident_records_occurred_at ON accident_records(occurred_at);

-- Provisional Risk Index assessments (F7).
CREATE TABLE risk_assessments (
  id TEXT PRIMARY KEY,
  analysis_job_id TEXT REFERENCES analysis_jobs(id) ON DELETE RESTRICT,
  location_id TEXT,
  score REAL CHECK (score IS NULL OR score BETWEEN 0 AND 100),
  category TEXT CHECK (category IS NULL OR category IN ('Low','Medium','High','Critical')),
  label TEXT NOT NULL,
  inputs_json TEXT CHECK (inputs_json IS NULL OR json_valid(inputs_json)),
  factors_json TEXT CHECK (factors_json IS NULL OR json_valid(factors_json)),
  completeness_pct REAL NOT NULL CHECK (completeness_pct BETWEEN 0 AND 100),
  missing_inputs_json TEXT NOT NULL CHECK (missing_inputs_json IS NULL OR json_valid(missing_inputs_json)),
  method_version TEXT NOT NULL,
  sources_json TEXT CHECK (sources_json IS NULL OR json_valid(sources_json)),
  location_provenance TEXT,
  created_at TEXT NOT NULL,
  CHECK ((score IS NULL) = (category IS NULL))
) STRICT;
CREATE INDEX idx_risk_assessments_analysis_job_id ON risk_assessments(analysis_job_id);
CREATE INDEX idx_risk_assessments_location_id ON risk_assessments(location_id);
CREATE INDEX idx_risk_assessments_created_at ON risk_assessments(created_at);

-- Alerts raised from assessments (F8).
CREATE TABLE alerts (
  id TEXT PRIMARY KEY,
  assessment_id TEXT NOT NULL REFERENCES risk_assessments(id) ON DELETE RESTRICT,
  location_id TEXT,
  category TEXT NOT NULL CHECK (category IN ('Low','Medium','High','Critical')),
  reasons_json TEXT NOT NULL CHECK (reasons_json IS NULL OR json_valid(reasons_json)),
  status TEXT NOT NULL CHECK (status IN ('New','Under Review','Escalated','Resolved','Dismissed')),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX idx_alerts_assessment_id ON alerts(assessment_id);
CREATE INDEX idx_alerts_status ON alerts(status);
CREATE INDEX idx_alerts_created_at ON alerts(created_at);

-- Operator actions on alerts (F8).
CREATE TABLE operator_actions (
  id TEXT PRIMARY KEY,
  alert_id TEXT NOT NULL REFERENCES alerts(id) ON DELETE RESTRICT,
  actor TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  action TEXT NOT NULL,
  note TEXT,
  from_status TEXT CHECK (from_status IS NULL OR from_status IN ('New','Under Review','Escalated','Resolved','Dismissed')),
  to_status TEXT CHECK (to_status IS NULL OR to_status IN ('New','Under Review','Escalated','Resolved','Dismissed'))
) STRICT;
CREATE INDEX idx_operator_actions_alert_timestamp ON operator_actions(alert_id, timestamp);

-- Operator accounts. Left empty in v1; the import from users.json is T2.3.
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT,
  role TEXT NOT NULL CHECK (role IN ('admin','operator')),
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
