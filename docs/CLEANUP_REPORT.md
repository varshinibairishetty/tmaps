# Cleanup Report — RoadSense AI

> **Status (2026-12-08):** candidates **identified only. Nothing has been deleted, renamed or moved.** Each item needs owner approval, and is carried out only by the task named next to it. Reference checks used `grep` over `backend/`, `ai-service/`, `frontend/src/` and `package.json` (excluding `node_modules`).
> Decision key:
> - **KEEP**: retain the item.
> - **RETIRE-AFTER**: delete once the named task removes its last reference.
> - **REMOVE?**: no references; delete only if the owner agrees.
> - **OWNER**: only the owner can decide.

---

## 1. Already removed in the owner's uncommitted work (verified safe)

| Path | Evidence |
|---|---|
| `frontend/src/App.jsx`, `frontend/src/data/sampleData.js`, 10 components (`ComputerVisionLabPanel`, `CongestionStatus`, `DetectionLog`, `HyderabadLocationsGrid`, `LocationSelector`, `ProviderIncidentsPanel`, `RiskAssessmentPanel`, `RiskGauge`, `ScenarioBar`, `SimulationPanel`) | A grep found no remaining imports. The frontend build passes (725 modules) |
| `backend/utils/enrichDetectionOutput.js` | Zero references. The backend tests pass |
| Root `package.json` `dependencies` (leaflet, react-leaflet, react-router-dom) | Nothing at the root imports them. The frontend has its own copies |

## 2. Code candidates

| Path | References found | Decision |
|---|---|---|
| `ai-service/run_inference_cli.py` | `backend/utils/cameraManager.js:20`, `localVideoProcessor.js:20` (spawn fallback); `ai-service/batch_infer_all.py:6` | **RETIRE-AFTER T3.5.** Nominal tracking (a per-detection counter used as the track ID) |
| `ai-service/live_yolo_processor.py` | `cameraManager.js:19`, `localVideoProcessor.js:19`, `videoUploadProcessor.js:16` | **RETIRE-AFTER T3.5.** Duplicates `detector.py` and reloads the model on every call |
| `ai-service/batch_infer_all.py` | Docs only | **RETIRE-AFTER T3.5**, together with `precomputed/` |
| `ai-service/precomputed/*.json` (7, tracked) | `cameraManager.js:18`, `localVideoProcessor.js:18` | **RETIRE-AFTER T3.5.** Produced with nominal tracking |
| `ai-service/scenario_runner.py` | Docs only. Posts to `/api/demo/scenario` | **KEEP** as a labelled demo tool (FEATS F14) |
| `ai-service/download_sample_video.py` | Docs only | **REMOVE?** It downloads from third-party URLs and the sample's licence is unrecorded. Keep only if the owner wants it, and document the licence of what it fetches |
| `ai-service/test_detection.py` | Manual runner; imports `socket_client` | **KEEP** until `tests/test_detector.py` (T3.1) covers it, then **REMOVE?** |
| `ai-service/detection_output.json` (tracked) | Read by backend `/api/detections*`; overwritten by tests (currently a mock payload) | **RETIRE-AFTER T3.4** (jobs replace the single global file) |
| `backend/utils/videoUploadProcessor.js`, `localVideoProcessor.js`, `cameraManager.js` | After T3.5b (2026-12-16): `videoUploadProcessor.js` is used by no route (only its own test); `localVideoProcessor.js` serves GET `/api/videos` and `/api/videos/select`; `cameraManager.js` serves the legacy broadcast and `/health` counts | **KEPT in T3.5b (owner decision: no whole-file deletions; all three carry uncommitted T3.5a edits).** Removal of `videoUploadProcessor.js` (and later the others) needs a separate approval by name |
| `backend/services/telemetryAggregator.js` | Only `backend/__tests__/liveDataFoundation.test.js` | **REMOVE?** Not used at runtime |
| `backend/utils/analyticsAggregator.js` (hardcoded baselines) | `server.js` analytics routes | **Rewrite in T6.7**, do not delete |
| `server.js` `GET /api/cameras/:id/stream` (synthetic SVG MJPEG), `POST /api/video/analyze` (runs nothing) | Frontend `CameraFeedCanvas` / none | **RETIRE-AFTER T3.5** (they return 410 first) |
| `frontend/src/components/CameraFeedCanvas.jsx`, `frontend/src/pages/Cameras.jsx`, `frontend/src/components/ActiveCamerasGrid.jsx` | None (the `/cameras` route redirects to the Video Library) | **REMOVED in T6.7 (owner approved 2026-12-16).** Tracked; recoverable from git. Other unused legacy components (`ActiveIncidentsPanel`, `HighRiskZonesPanel`, `StatCard`, `VehicleBreakdown`, `VideoSelector`, `Header`, `NavBar` — NavBar has uncommitted edits) are **kept** until approved by name |
| `frontend/src/services/api.js` `triggerScenario`, `fetchScenarios` | No callers | **KEEP** if a demo panel returns; otherwise **REMOVE?** |
| `optionalAuth` import in `backend/server.js` | Imported, never used | **REMOVE?** (trivial; fold into T7.1) |
| `ai-service/ml/` (`__init__.py`, `preprocess_stats19.py`, `severity_predictor.py`, `train_xgboost.py`, `__pycache__/`), `ai-service/tests/test_severity_api.py` (7 tests) | Used only by the UK STATS19 severity model, its routes (`/predict/severity`, `/ml/severity/metadata`) and `backend/server.js` (`fetchXgboostSeverityPrediction`) | **REMOVED in T1.8 (2026-12-08)** under the owner's approval of T1.8 (D11 option a; supersedes D1 and D5). AI suite 19 → 12 tests. Backup (MD5-verified): scratchpad `t18_backup/` (MD5s in `t18_backup_md5.txt`, `t18_orig_md5.txt`) |

## 3. Runtime data (test residue)

These counts are from `node` over the JSON files on 2026-12-08. **Owner APPROVED on 2026-12-08** (plan approval). Carried out by T1.7 after T1.1 is DONE. The counts will be re-checked at that point, since more test runs may add residue.

| File | Total | Residue to remove | Keep |
|---|---|---|---|
| `backend/data/users.json` | 19 | 17 (`newuser_*`, `esc_*` from `auth.test.js`) | 2 seed accounts (admin, operator) |
| `backend/data/notifications.json` | 48 | 46 (`INC-TEST-*`, `INC-DEDUPE-*`, `INC-HIGH-*`) | 2 (`INC-20261027-*`) |
| `backend/data/incidents.json` | 3 | 0 (seed records; `INC-20261027-001` was mutated by tests to "Under Review") | 3. The owner may want to reset `-001` to its seed state |
| `ai-service/detection_output.json` | — | Currently a Jest mock payload (`junction_cam_hitec.mp4`, 0 frames, "MEASURED"). It was overwritten by the 2026-12-08 audit test run. Its earlier uncommitted contents cannot be recovered from git | Regenerate with a real run, or retire in T3.4 |

**Carried out by T1.7 on 2026-12-08** (owner approved the exact records and files):

| File | Before | After | Result |
|---|---|---|---|
| `backend/data/users.json` | 19 | 2 | Removed USR-003…USR-019 (`newuser_*`, `esc_*`); kept USR-001 (admin) and USR-002 (operator) |
| `backend/data/notifications.json` | 48 | 2 | Removed `INC-TEST-*` 12, `INC-DEDUPE-1` 17, `INC-HIGH-*` 17; kept NOTIF-20261027-001 and -002 |
| `backend/data/incidents.json` | 3 | 3 | Not changed (not authorised). INC-20261027-001 deliberately left as is, including its test-written "Under Review" state |
| `ai-service/detection_output.json` | — | — | Not changed |

- Only `users.json` and `notifications.json` changed. `incidents.json`, `ai-service/detection_output.json` and `data/historical/processed/dataset_summary.json` kept their original SHA-256.
- Backups and the original checksums were made outside the repo before writing.
- The remaining records are demo seed data, not validated real Hyderabad traffic events.
- Verification: BE "Tests: 116 passed, 116 total" (14 suites); 51-file data guard passed. Details: `docs/TESTING_REPORT.md` (T1.7).

## 4. Media and model files

| Path | Facts | Decision |
|---|---|---|
| `videos/gachibowli.mp4`, `hitec_city.mp4`, `jubilee_hills.mp4`, `traffic-sample v2.mp4` | **Byte-identical** (MD5 `1ea0fe4a1646c7ae51eca9efe9b11532`, 5.96 MB each); presented as 4 different locations | **APPROVED (D10, 2026-12-08).** Keep one copy as `videos/sample_clip_a.mp4`. The other three and their `precomputed/` JSONs are removed in T3.5. Deferred (owner, 2026-12-09): a separate verified backup proposal must be approved before any delete or rename; `ai-service/sample_video/` is untouched. **Carried out 2026-12-16 (owner approved option B):** all four MD5s verified; `gachibowli.mp4` renamed to `videos/sample_clip_a.mp4`; the other three **moved (not deleted)** to `<Desktop>/roadsense-D10-video-backup-2026-12-16/` (MD5 re-verified there; the owner deletes the backup when ready); the four matching `ai-service/precomputed/*.json` removed (tracked; recoverable from git); `ai-service/config.py` default now `videos/sample_clip_a.mp4`. |
| `videos/madhapur.mp4`, `video 4.mp4`, `xyx.mp4` | Distinct files. Recording location, time and licence unknown | **KEEP.** Record the provenance if known. **Superseded by C1 (2026-12-17): moved to the backup folder, see below.** |
| `ai-service/sample_video/*.mp4` (7) | Only 3 distinct contents among the 7 files (MD5 `1ea0fe4a…` ×4, `f48b4ed9…` ×2, `1c82f720…` ×1), and every one is byte-identical to a file in `videos/` | **REMOVE?** after the owner confirms. Gitignored (`*.mp4`), so local disk only |
| `../ai-service/uploads/` (the folder next to the repo, **outside it**; 4 files, 12 MB) | Created by the upload path bug (`server.js:867`) | **OWNER.** RoadSense will stop writing there after T1.3. Delete manually if they are not needed |
| `ai-service/yolov8n.pt` | 6,549,796 B, loaded by `config.py` | **KEEP** (gitignored by `*.pt`) |
| `ai-service/models/xgb_severity_pipeline.joblib`, `xgb_severity_metadata.json` (untracked) | UK STATS19 2022 severity model artifacts (joblib 359 KB, metadata JSON). Used only by the removed `ml/` code and the removed test | **REMOVED in T1.8 (2026-12-08)** under the owner's approval (T1.8; supersedes D1 and D5). `ai-service/models/` deleted. Backup (MD5-verified): scratchpad `t18_backup/` (MD5s in `t18_backup_md5.txt`, `t18_orig_md5.txt`) |
| `data/historical/` (`raw/…collision-2022.csv` 20 MB; `processed/` 3 CSVs and `dataset_summary.json`) | Real UK DfT STATS19 2022 (Great Britain only, OGL v3.0) | **MOVED in T1.8 (2026-12-08), not deleted.** Destination: `../roadsense-external-data/stats19-2022/` (outside the repo, with `README.txt`). Copy MD5-verified against the originals (5 files) before the originals were removed. **Correction 2026-12-08 (Opus):** `data/historical/processed/dataset_summary.json` is on the owner's protected list and must stay at its original path. The T1.8 move took it out of the repo without the owner's explicit approval, so it was restored by copying it back from the external folder. Its contents are identical to the original (SHA-256 `6c5608d75ec2a6ba03e5edcb01c6be449977e126893ef237cd5c466547c6dbd1`, MD5 `6258e830…`). The external copy was kept. The 4 CSVs remain outside the repo only. Not used by RoadSense. Backup (MD5-verified): scratchpad `t18_backup/` (MD5s in `t18_backup_md5.txt`, `t18_orig_md5.txt`)/data_historical_copy/ |

**C1 (owner approval, 2026-12-17) supersedes the decisions above for the four unknown-origin clips.** `videos/madhapur.mp4`, `videos/xyx.mp4`, `videos/video 4.mp4` and `videos/sample_clip_a.mp4` (the D10 kept copy) were **moved, not deleted,** to `<Desktop>/roadsense-C1-video-backup-2026-12-17/`. Their saved results `ai-service/precomputed/madhapur.mp4.json`, `xyx.mp4.json` and `video 4.mp4.json` were moved there too. SHA-256, verified before and after the move:

- `madhapur.mp4` 7d679d273ac8a621565270903fc0a18bc66098ad2da92f1c45dfa5bd4bc19b71
- `sample_clip_a.mp4` 0b66d571da9ed20481d2db2ad32c1be8db65b3836ad45ffe3ba3804255ac8d80
- `video 4.mp4` 395bd03a07cc8125f1c50687ea173180a7a846cf2d3fbd2c08a63504688bdca5
- `xyx.mp4` e8c15ccf01f34fd6f5b52da4062eb780c022f5ac7bdfefb332a5286a23b9e96e
- `madhapur.mp4.json` ab5987783b43e92bb6d58290b3414873c11336752526bfb7b3611a5ce94acd0a
- `xyx.mp4.json` 74bbb56e91bd9d516b36c81230be415d3a64ffb70a29dd1fc846d0ff20a95a21
- `video 4.mp4.json` be5264c99ef3b7ada5af018dfaa9f4996ee84ea09e55444e743eddac629f5fba

`ai-service/detection_output.json` (protected) still names `video 4.mp4`. It was not edited (the owner decides any change). Evidence: `docs/TESTING_REPORT.md`, section "C1 — 2026-12-17".
**Removed again (owner approval, 2026-12-18).** Nine files already removed in T1.8 and T6.7 came back with the OneDrive copy: `ai-service/ml/` (4 files), `ai-service/models/` (2 files), `frontend/src/pages/Cameras.jsx`, `frontend/src/components/CameraFeedCanvas.jsx`, `frontend/src/components/ActiveCamerasGrid.jsx`. No importers. Each was identical to commit `0157ad7` and to the verified backup of 2026-12-18 before removal. The UK CSV files and `dataset_summary.json` were kept.

## 5. Dependencies and build output

| Item | Facts | Decision |
|---|---|---|
| Root `node_modules/` (18 MB: react 19, react-leaflet 5, react-router 7…) | Left over from the removed root dependencies; nothing at the root imports them | **REMOVE?** Safe to delete locally (gitignored); recreated only if the root ever declares dependencies again |
| Root `package-lock.json` | Locks the removed root dependencies | **REMOVE?** or regenerate with `npm install` at the root. The owner decides; it is harmless |
| `frontend/dist/` | Build output, gitignored (`dist/`); served by the backend in production | **KEEP** (regenerated by `npm run build`) |
| `ai-service/requirements.txt` | Lower bounds only; `numpy` not declared | Add `numpy` and upper bounds in a later quality task; no removals |

## 6. Documentation

| Path | Decision |
|---|---|
| `docs/platform/architecture.md`, `docs/feats/vehicle-detection.md`, `docs/feats/dataset-review-and-limitations.md` | **KEEP, with a "superseded" banner** (added 2026-12-08). Current content lives in `PLATFORM.md`, `FEATS.md` and `docs/AI_AND_RISK_METHODOLOGY.md`. Consolidate or delete only with owner approval |
| `docs/archive/README.legacy-2026-10.md`, `tasks.legacy-2026-10.md`, `PROJECT_AUDIT.2026-12-05.md` | **KEEP** as historical record (created 2026-12-08 as copies; the originals were then rewritten) |

## 7. Verification after cleanup

Each cleanup task must re-run BE, AI and FE (see `docs/tasks.md`) and record the results here.

## 8. Duplicate cleanup (owner request, 2026-12-18)

Deleted from `C:\Projects\smart-traffic-ai-project` after SHA-256 checks: 6 uploads identical to `1bb825e9-….mp4` and not used by any database record (8.7 MB; copies remain in the backup), `signal_feature/.venv` (955.5 MB, can be installed again), `frontend/node_modules/.vite` (12.9 MB cache). Total 977.1 MB.

Kept: `2191c08e-….mp4` and `c3a1ff9c-….mp4` are identical (22.7 MB each) but belong to two different analysis records. The split folders (`ai-service(1)`, `backend(1)`, `data(1)`, `videos(1)`) existed only in the OneDrive copy, which was already in the Recycle Bin.

## 9. Accident history removal (owner request, D96, 2026-12-21)

The owner asked to empty the accident history feature and chose "remove with no backup". Deleted: `backend/db/migrations/007_area_accident_history.sql`, `backend/db/migrations/008_ward_count_corrections.sql`, `backend/services/areaHistoryService.js`, `backend/repositories/areaHistoryRepository.js`, `backend/__tests__/areaHistory.test.js` and `backend/reference/hyderabad_ward_pedestrian_crashes_2017_2019.json`. New migration 009 drops the two ward tables (14 and 13 rows). None of these files had been committed, so Git has no copy. Older full database backups in `C:\Users\varsh\RoadSense-Backups` were not touched. Kept: `backend/reference/telangana_transport_accident_totals.json`, which belongs to the state statistics feature.

## 10. Pre-GitHub cleanup (owner approval, D112, 2026-12-21)

The owner approved deleting files the running system never used, before pushing to GitHub. Deleted:

- `backend/data/historical_accidents.json`: 13 hand-written prototype accident records (`demo_fixture`), never served or imported.
- `backend/utils/demoScenarios.js` and `ai-service/scenario_runner.py`: old demo traffic simulators, not loaded.
- `signal_feature/` (9 files, no videos): the old separate Flask signal demo, replaced by the Signals page.
- Frontend files no route opened: `components/ActiveIncidentsPanel.jsx`, `AlertBanner.jsx`, `Header.jsx`, `HighRiskZonesPanel.jsx`, `NavBar.jsx`, `NotificationSettingsModal.jsx`, `StatCard.jsx`, `VehicleBreakdown.jsx`, `VideoSelector.jsx`, `dashboard/CategoryPanel.jsx`, `dashboard/StatusPanel.jsx`; `hooks/useRiskAlert.js`, `hooks/useTrafficSocket.js`; `pages/AccidentRiskAnalysis.jsx`, `Analytics.jsx`, `Incidents.jsx`, `VideoLibrary.jsx`; `styles/pages/analytics.css`, `incidents.css`, `library.css`, `location-risk.css`, `notifications.css`; `utils/alertSound.js`, `utils/displayValue.js` with `displayValue.test.js`; tests `accidentLinks.spec.jsx`, `accidentStatistics.spec.jsx`, `analytics.spec.jsx`.

`components/OpenMeteoCredit.jsx` was removed in the same batch by mistake and recreated the same day, because the Open-Meteo CC BY 4.0 licence requires the credit; it is now shown under the dashboard weather panel and in the assessment weather card.

Not touched: videos, uploads, the database, `.env` files and backups. Also added to `.gitignore`: `*.db.bak*` and `.claude/launch.json`.

Evidence after the cleanup: backend 47 suites, 1184 passed; AI 119 passed, 1 skipped; frontend 19 files, 150 passed; build exit 0.

## 11. Unused old features removed (owner approval "A + B", D113, 2026-12-21)

Deleted, because no page or service uses them any more (still in Git history):

- **Old AI scripts:** `ai-service/socket_client.py`, `live_yolo_processor.py`, `run_inference_cli.py`, `batch_infer_all.py`, `download_sample_video.py`, `test_detection.py`; the `ai-service/precomputed/` detection caches.
- **AI service endpoints:** `GET /videos`, `GET /cameras`, `GET /detect/sample`, `POST /detect/upload`, `POST /detect/select`. The backend uses only `POST /detect` and `GET /health`.
- **Historical doc folders:** `docs/archive/`, `docs/feats/`, `docs/platform/`.
- **Backend routes:**
  - `POST /api/auth/register`;
  - `/api/detections`, `/api/detections/latest`, `/api/traffic/density`;
  - `POST /api/video/analyze`, `GET /api/videos`, the retired upload routes;
  - `/api/risk`, `/api/zones`, `/api/incidents*`, `/api/analytics/summary`, `/api/notifications*`, `/api/cameras*`;
  - all retired 410 demo routes.
- **Backend sockets:** the `live_traffic_update` broadcast and its timer, and the `push_detection_frame`, `resolve_incident` and `update_incident_status` handlers. Only `analysis_job_updated` remains.
- **Backend modules:**
  - `repositories/incidentRepository.js`, `repositories/notificationRepository.js`;
  - `services/telemetryAggregator.js`;
  - `utils/analyticsAggregator.js`, `cameraManager.js`, `incidentStore.js`, `localVideoProcessor.js`, `notificationService.js`, `trafficDensityEngine.js`, `videoUploadProcessor.js`, `webhookTransport.js`, `webhookUrl.js`.
- **Their tests:**
  - `analyticsSummary`, `cameraManager`, `detectionsRoute`, `legacyBroadcast`, `legacyRetirement`, `localVideoProcessor`, `notificationService`, `socketDbFailure`, `trafficDensityEngine`, `videoUploadProcessor`, `webhookRedaction`, `webhookTransport`, `webhookUrl`;
  - the `legacy-saved-result*.synthetic.json` fixtures and `setup/httpsSendChild.js`;
  - the AI tests for the removed endpoints.

  Other test files were trimmed to the routes that remain.
- **Frontend:** 22 unused functions in `src/services/api.js` that called the removed routes.
- **Settings:** `WEBHOOK_ALLOW_PRIVATE` was removed from both `.env.example` files.

The map's OpenStreetMap credit was folded into a small "i" button (click or hover shows it). It was not removed, because the ODbL licence requires it.

Not touched: videos, uploads, the database, `users.json`, `.env` files, backups and the old JSON data files in `backend/data/` (no longer read).

Evidence after D113 (2026-12-21): backend 34 suites, 856 passed; AI 111 passed, 1 skipped; frontend 19 files, 150 passed; build exit 0; `node scripts/e2e-smoke.mjs` → `SMOKE: 11 passed, 0 failed, 1 not exercised` (the smoke health check was updated to the new `/api/health` body). The test count is lower than before because the tests of the deleted code were deleted with it.
