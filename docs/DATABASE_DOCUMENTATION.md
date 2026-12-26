# RoadSense AI — SQLite Database

> Schema v1, added in T2.2 (2026-12-09). **The running app does not read or write this database yet.** The JSON stores (`backend/data/*.json`) remain the live data source until T2.3 (users, incidents) and T3.4 (analysis jobs). Decision D2 in [`tasks.md`](tasks.md): SQLite via `better-sqlite3`.

Source files: `backend/db/index.js` (connection), `backend/db/migrate.js` (migration runner), `backend/db/migrations/001_init.sql` (schema v1). Tests: `backend/__tests__/db.test.js`.

## Conventions

- Ids are `TEXT`.
- Timestamps are `TEXT`, ISO-8601 UTC (for example `2026-12-09T10:00:00.000Z`).
- Every `*_json` column has `CHECK (col IS NULL OR json_valid(col))`.
- Every table is `STRICT`.
- Foreign keys are enforced (`PRAGMA foreign_keys = ON` is set and verified on every `getDb()`).
- `location_id`, `uploaded_by`, `created_by` and `actor` are plain `TEXT`. They have **no foreign key**, see below.
- The default journal mode is used. WAL is not enabled.

## Why location and user ids have no foreign key yet

The owner decided (2026-12-09) that `locations` and `users` are not populated in SQLite yet, so a foreign key to them would reject every real row:

- `locations` is left **empty** in v1. Its rows come with the registry work (T4.3).
- `users` is left **empty** in v1. The one-time import from `backend/data/users.json` is T2.3.

Until then, `location_id`, `uploaded_by`, `created_by` and `actor` hold plain text values. Foreign keys to those tables can be added once their data exists.

## Tables

### `locations` — reference locations (empty in v1)

| Column | Type | Constraints |
|---|---|---|
| `id` | TEXT | PRIMARY KEY |
| `name` | TEXT | NOT NULL |
| `short_name` | TEXT | |
| `corridor` | TEXT | |
| `category` | TEXT | |
| `latitude` | REAL | NOT NULL, BETWEEN -90 AND 90 |
| `longitude` | REAL | NOT NULL, BETWEEN -180 AND 180 |
| `speed_limit_kmh` | REAL | |
| `description` | TEXT | |
| `coordinate_provenance` | TEXT | |
| `verified` | INTEGER | NOT NULL DEFAULT 0, IN (0,1) |

Foreign keys: none. Indexes: none beyond the primary key.

### `video_assets` — uploaded video metadata (F1)

| Column | Type | Constraints |
|---|---|---|
| `id` | TEXT | PRIMARY KEY |
| `original_filename` | TEXT | NOT NULL (client name, never used as a path) |
| `stored_filename` | TEXT | NOT NULL, UNIQUE |
| `storage_path` | TEXT | NOT NULL |
| `container_ext` | TEXT | NOT NULL, IN ('.mp4','.avi','.mov') |
| `size_bytes` | INTEGER | NOT NULL, > 0 |
| `location_id` | TEXT | (no FK, see above) |
| `recorded_at` | TEXT | |
| `uploaded_by` | TEXT | (no FK, see above) |
| `uploaded_at` | TEXT | NOT NULL |

Foreign keys: none. Indexes: `location_id`, `uploaded_at`.

### `analysis_jobs` — one analysis run of a video (F2)

| Column | Type | Constraints |
|---|---|---|
| `id` | TEXT | PRIMARY KEY |
| `video_id` | TEXT | NOT NULL, FK → `video_assets(id)` ON DELETE RESTRICT |
| `status` | TEXT | NOT NULL, IN ('queued','running','succeeded','failed') |
| `created_at` | TEXT | NOT NULL (queued time) |
| `started_at` | TEXT | |
| `finished_at` | TEXT | |
| `config_json` | TEXT | valid JSON or NULL |
| `result_json` | TEXT | valid JSON or NULL |
| `error_summary` | TEXT | |
| `created_by` | TEXT | (no FK, see above) |

Table checks:
- `status = 'failed'` requires a non-blank `error_summary`.
- `status = 'succeeded'` requires `result_json`.

Indexes: `video_id`, `status`, `created_at`.

### `weather_records` — retrieved weather context (F5)

| Column | Type | Constraints |
|---|---|---|
| `id` | TEXT | PRIMARY KEY |
| `provider` | TEXT | NOT NULL |
| `requested_lat` | REAL | NOT NULL, BETWEEN -90 AND 90 |
| `requested_lon` | REAL | NOT NULL, BETWEEN -180 AND 180 |
| `requested_time` | TEXT | NOT NULL |
| `observed_time` | TEXT | |
| `retrieved_at` | TEXT | NOT NULL |
| `variables_json` | TEXT | NOT NULL, variables plus units, valid JSON |
| `freshness` | TEXT | |
| `kind` | TEXT | NOT NULL |

Foreign keys: none. Index: `(requested_lat, requested_lon, requested_time)`.

### `accident_records` — reference accident records with provenance (F6)

| Column | Type | Constraints |
|---|---|---|
| `id` | TEXT | PRIMARY KEY |
| `location_id` | TEXT | (no FK, see above) |
| `occurred_at` | TEXT | |
| `severity` | TEXT | |
| `latitude` | REAL | NULL or BETWEEN -90 AND 90 |
| `longitude` | REAL | NULL or BETWEEN -180 AND 180 |
| `attributes_json` | TEXT | valid JSON or NULL (source-specific attributes) |
| `source_id` | TEXT | NOT NULL |
| `source_name` | TEXT | NOT NULL |
| `source_url` | TEXT | |
| `licence` | TEXT | |
| `period` | TEXT | NOT NULL |
| `location_precision` | TEXT | NOT NULL |
| `verification_status` | TEXT | NOT NULL |

Foreign keys: none. Indexes: `location_id`, `occurred_at`. The table is empty in v1. No Hyderabad accident data is loaded (D6).

### `risk_assessments` — Provisional Risk Index results (F7)

| Column | Type | Constraints |
|---|---|---|
| `id` | TEXT | PRIMARY KEY |
| `analysis_job_id` | TEXT | FK → `analysis_jobs(id)` ON DELETE RESTRICT |
| `location_id` | TEXT | (no FK, see above) |
| `score` | REAL | NULL or BETWEEN 0 AND 100 |
| `category` | TEXT | NULL or IN ('Low','Medium','High','Critical') |
| `label` | TEXT | NOT NULL |
| `inputs_json` | TEXT | valid JSON or NULL |
| `factors_json` | TEXT | valid JSON or NULL |
| `completeness_pct` | REAL | NOT NULL, BETWEEN 0 AND 100 |
| `missing_inputs_json` | TEXT | NOT NULL, valid JSON |
| `method_version` | TEXT | NOT NULL |
| `sources_json` | TEXT | valid JSON or NULL |
| `location_provenance` | TEXT | |
| `created_at` | TEXT | NOT NULL |

Table check: `score` is NULL exactly when `category` is NULL. A missing score is stored as NULL, never as a default value.

Indexes: `analysis_job_id`, `location_id`, `created_at`.

**How T5.2 uses this table (F7, D40–D44).** The label stored on every row is "Provisional Risk Index — not a validated accident probability"; a score is never shown without it.

- **One row per successful analysis job.** `backend/repositories/assessmentRepository.js` `insertAssessmentForJob` checks for an existing row for the job and inserts in one `BEGIN IMMEDIATE` transaction. T5.2 adds no migration and no UNIQUE index on `analysis_job_id`, so the one-per-job guarantee covers writes made through that function only; a direct SQL insert could create a second row.
- **Failed jobs get no row.** Jobs that succeeded before T5.2 are not backfilled.
- **Insufficient data.** When the score is NULL (for example no frames), `category` is stored NULL, because of the table check. The API returns "Insufficient data" for that row.
- **JSON columns.** `inputs_json` holds `{T, W, H}` (each a number or null). `factors_json` holds one entry per available input (`input`, `value`, `weight`, `contribution`). `missing_inputs_json` holds `[{input, reasons}]`. `sources_json` records, per input, the kind and provenance: T as observed (job id, frames processed); W as retrieved context (`weather_record_id`, provider, `observed_time`, freshness, `time_basis`); H as missing with its reason; plus the `demo` and `source` flags.
- **`location_provenance`** is JSON text (location id, coordinate source and precision, `verified`), or NULL when the job has no location (the assessment is still stored; D42).
- **H**: since D97, from a reference file (no table), stored in `sources_json.H` of new assessments. The ward tables were removed earlier (D96, migration 009). Saved assessments keep what is stored in `sources_json.H`.

### `alerts` — alerts raised from assessments (F8)

| Column | Type | Constraints |
|---|---|---|
| `id` | TEXT | PRIMARY KEY |
| `assessment_id` | TEXT | NOT NULL, FK → `risk_assessments(id)` ON DELETE RESTRICT |
| `location_id` | TEXT | (no FK, see above) |
| `category` | TEXT | NOT NULL, IN ('Low','Medium','High','Critical') |
| `reasons_json` | TEXT | NOT NULL, valid JSON |
| `status` | TEXT | NOT NULL, IN ('New','Under Review','Escalated','Resolved','Dismissed') |
| `created_at` | TEXT | NOT NULL |

Indexes: `assessment_id`, `status`, `created_at`. The rule that creates alerts (High and above, D3) is applied by the application, not by the schema (T5.3).

**How T5.3 uses it.** `backend/repositories/alertRepository.js` is the only writer. The analysis job worker calls `recordAlertForAssessment` after it creates a new assessment (`created === true`) whose saved category is High or Critical. The alert gets `status` `New`, `location_id` and `category` copied from the assessment, and `reasons_json` built from the stored factors, the missing inputs (including H `historical_context_not_available`), the label and the score. Nothing is recomputed or defaulted.

**Duplicate guarantee.** One alert per assessment is enforced in code only: `createAlertForAssessment` checks for an existing row and inserts in one immediate transaction. There is no UNIQUE index on `assessment_id`, so the guarantee covers writes through that function only. An alert-save failure is logged under `ALERT` and leaves the job `succeeded`.

**Status changes and operator actions** came in T5.4 (see `operator_actions` below). **Notifications** are T5.5. The legacy JSON incident store is unchanged until T6.5 / T2.3 (D45).

### `operator_actions` — operator history on alerts (F8)

| Column | Type | Constraints |
|---|---|---|
| `id` | TEXT | PRIMARY KEY |
| `alert_id` | TEXT | NOT NULL, FK → `alerts(id)` ON DELETE RESTRICT |
| `actor` | TEXT | NOT NULL (user id from the JWT; no FK, see above) |
| `timestamp` | TEXT | NOT NULL |
| `action` | TEXT | NOT NULL |
| `note` | TEXT | |
| `from_status` | TEXT | NULL or one of the five alert statuses |
| `to_status` | TEXT | NULL or one of the five alert statuses |

Index: `(alert_id, timestamp)`.

**How T5.4 writes it.** `backend/repositories/alertRepository.js` is the only writer: `changeAlertStatus` (status change) and `addAlertNote` (note). Each call runs in one `db.transaction(...).immediate()`. The alert row is read; a status change is applied with `UPDATE alerts SET status = ? WHERE id = ? AND status = <from_status>` (if that matches no row it is a conflict and nothing is written); then the action row is inserted. If any write throws, both writes are rolled back and the route returns 503 with nothing stored.

| `action` | Written by | `from_status` / `to_status` | `note` |
|---|---|---|---|
| `status_change` | `PATCH /api/alerts/:id/status` | the status before and after (FEATS F8 transitions only) | optional; trimmed; at most 2000 characters; otherwise NULL |
| `note` | `POST /api/alerts/:id/actions` | both NULL | required; trimmed; 1 to 2000 characters |

`actor` is `req.user.id` from the JWT. A body `actor` or `from_status` is ignored, and a token without an id gets 401. `timestamp` is the server time of the request (ISO-8601 UTC). There is no route that reads the history yet: `listAlertActions` (repository only) serves the tests and T6.5. No migration was needed.

### `users` — operator accounts (empty in v1)

| Column | Type | Constraints |
|---|---|---|
| `id` | TEXT | PRIMARY KEY |
| `email` | TEXT | NOT NULL, UNIQUE COLLATE NOCASE |
| `name` | TEXT | |
| `role` | TEXT | NOT NULL, IN ('admin','operator') |
| `password_hash` | TEXT | NOT NULL (bcryptjs hash; never a plain password) |
| `created_at` | TEXT | NOT NULL |

Foreign keys: none. The import from `users.json` is T2.3.

### `ward_crash_statistics` and `location_ward_shares`: removed (D96)

Created by migration 007 (D91) and corrected by 008 (D92). Migration 009 drops both tables; 007 and 008 were deleted, so a new database never has them.

Migration 010 (D98, 2026-12-21) retires the locations `gachibowli`, `kukatpally` and `punjagutta` (status and updated_at only) and inserts `miyapur`, `kphb-colony` and `khairatabad`. No table or column changes; nothing is deleted.

### `schema_migrations` — migration ledger (created by `migrate.js`)

| Column | Type | Constraints |
|---|---|---|
| `version` | TEXT | PRIMARY KEY (the numeric file prefix, e.g. `001`) |
| `name` | TEXT | NOT NULL (file name without `.sql`, e.g. `001_init`) |
| `applied_at` | TEXT | NOT NULL |

## Foreign keys at a glance

```
video_assets ──< analysis_jobs ──< risk_assessments ──< alerts ──< operator_actions
   (RESTRICT)          (RESTRICT)             (RESTRICT)        (RESTRICT)
```

Every foreign key uses `ON DELETE RESTRICT`, so a parent row with children cannot be deleted. Deleting a video that has analysis jobs fails with `FOREIGN KEY constraint failed`. Retention deletion (T7.3) must remove children first.

## DB_PATH

| Setting | Value |
|---|---|
| Variable | `DB_PATH` (optional; blank or unset means the default) |
| Default | `<DATA_DIR>/roadsense.db`, i.e. `backend/data/roadsense.db` |
| Relative value | Resolved from `backend/` (same rule as `DATA_DIR`) |
| Absolute value | Used as-is |

The file is gitignored (`*.db`, `*.db-wal`, `*.db-shm`, `*.db-journal` in the root `.gitignore`). The parent directory is created when the database is first opened.

## Migrations

- Files are `backend/db/migrations/NNN_name.sql`. The version is the numeric prefix (`001`). Files run in name order.
- `migrate.js` creates `schema_migrations` if it is missing. Each file that is not yet recorded runs in **one transaction**, together with its ledger row. A failure rolls the whole file back, and the error names the file.
- Re-running is a no-op. Recorded versions are skipped, and existing data is kept.
- Migration files must not contain `BEGIN` or `COMMIT`. The schema file never creates `schema_migrations`.
- Migrations run on the first `getDb()` call. They can also be run by hand:

```powershell
cd backend
node db/migrate.js
```

The script prints the versions it applied and the database path.

## Backup

Copy `roadsense.db` while the backend is **stopped**. Copying a live database file can capture a partial write. The default journal mode (WAL is not enabled) can leave a `roadsense.db-journal` file during a write. A backup taken with the backend stopped has no pending journal, so it needs only the main file.

## Status

- Schema v1 exists and is tested (`backend/__tests__/db.test.js`).
- **Used by:** `video_assets` and `analysis_jobs` are written by T3.4 (`backend/repositories/analysisRepository.js`, through `POST /api/analyses`). `weather_records` (T4.1), `risk_assessments` (T5.2) and `alerts` (T5.3, read through `GET /api/alerts`) are written by the job worker. The other tables are not used by the running app yet.
- The JSON stores remain the live source for users and incidents until T2.3. Assessments (T5.2) and alerts (T5.3) are written; alert status changes (T5.4) and notifications (T5.5) are not implemented yet.
