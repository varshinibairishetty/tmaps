# Project Audit — RoadSense AI (current-state inventory)

> **Audit date:** 2026-12-08 · **Branch:** `main` · **HEAD:** `b194f79`, plus a large uncommitted working tree (see §2)
> **Requirements source:** *RoadSense AI Implementation Blueprint* (PDF supplied by the project owner). It is treated as **intended requirements**, not as evidence that features exist.
> **Method:** every claim below comes from reading files on disk, or from commands run on 2026-12-08 (§3). Line numbers refer to the working tree as it was on that date.
> **Supersedes:** the 2026-12-05 audit, which was removed in D113 (still in Git history). Several of its security findings were already fixed by the uncommitted work.

Status labels: `IMPLEMENTED_AND_VERIFIED` (a passing automated test exercises it) · `IMPLEMENTED_NOT_TESTED` · `PARTIALLY_IMPLEMENTED` · `DEMO_OR_MOCK_ONLY` · `NOT_IMPLEMENTED` · `BLOCKED`.

---

> **Update 2026-12-08 (T1.8):** the UK STATS19 XGBoost severity model (`ai-service/ml/`, `ai-service/models/`), its routes (`POST /predict/severity`, `GET /ml/severity/metadata`, `GET /api/ml/severity/metadata`), its tests, the `ml_training_dataset` field and the `xgboost_severity` risk-response key were removed. The UK dataset was moved out of the repo to `../roadsense-external-data/stats19-2022/`. The rows and sections below that describe the model are the 2026-12-08 baseline, kept as the historical record. Current state: the AI suite has 12 tests (19 before T1.8) and the backend suite 96 tests (T1.8 section in `docs/TESTING_REPORT.md`).

---

## 1. Summary

The repository is a working three-service prototype:
- **Frontend:** React 18 + Vite, port 5173.
- **Backend:** Node 22 + Express + Socket.io, port 5000.
- **AI service:** Python 3.12 + FastAPI + YOLOv8n, port 8000.

It builds, and all automated tests pass. The test count, however, overstates readiness against the RoadSense requirements:

| Requirement area (Blueprint) | Current state |
|---|---|
| Safe video upload → analysis job → status | `PARTIALLY_IMPLEMENTED`. Uploads are validated and size-capped, but there is no job model. Processing is synchronous with 2–2.5 s timeouts, and failed inference is still labelled `MEASURED`. Uploaded files are written **outside the repository**. |
| YOLOv8 + OpenCV detections | `IMPLEMENTED_NOT_TESTED` (`ai-service/detector.py`). There are three parallel inference implementations. "Unique vehicles" come partly from a basic IoU tracker and partly from a per-detection counter. |
| Traffic indicators | `PARTIALLY_IMPLEMENTED`. Density and Rt are real. Speed, camera specs and some counts are fabricated (§5). |
| Weather (Open-Meteo) | `IMPLEMENTED_NOT_TESTED` as a unit. It has source, timestamp and freshness. Its test makes a live network call. Weather is **not persisted**. |
| Historical accidents with provenance | `DEMO_OR_MOCK_ONLY` for Hyderabad: 13 hand-authored records with no source fields, labelled as fixtures in the backend. A real **UK** STATS19 2022 dataset is present but untracked. |
| Provisional risk index R = wT·T + wW·W + wH·H | `PARTIALLY_IMPLEMENTED`. It exists for *locations* (`/api/risk/location/:id`) with renormalisation and completeness. It is not linked to video jobs, not persisted, and its tiers differ from the video Rt tiers. |
| XGBoost | `IMPLEMENTED_AND_VERIFIED` as **API plumbing only**. A STATS19 (Great Britain) conditional-severity model is loaded and served. It has **no validity for Hyderabad** and is not crash-occurrence prediction. |
| Alerts + operator actions | `PARTIALLY_IMPLEMENTED`. The backend supports the New/Under Review/Escalated/Resolved/Dismissed statuses, notes and action history, but with no transition rules. The frontend only knows Active/Dispatched/Resolved. Alerts are not linked to persisted assessments. |
| Dashboard / map from real data | `PARTIALLY_IMPLEMENTED`. Many fabricated fallbacks remain, and zone scores are synthetic (§5). |
| Persistence (jobs, assessments, actions…) | `NOT_IMPLEMENTED`. Only JSON files exist (incidents, users, notifications, config). Tests write into them. |
| Security | `PARTIALLY_IMPLEMENTED`. The uncommitted work fixed the JWT fallback, CORS and RBAC escalation. Still open: unauthenticated upload and mutation routes, plaintext demo passwords in frontend source, and an unauthenticated detection socket. |

---

## 2. Git state (preserved, not modified by this audit)

- **Tracked, modified or deleted (uncommitted):** 43 files, +1,422 / −5,844 lines. This is the owner's in-progress refactor and is **preserved as-is**. It covers:
  - **Backend:** removes the `*1.4`/`*0.7` tracking multipliers and the weather defaults; adds the per-process JWT secret, the CORS allowlist, the upload cap, the incident workflow statuses and `POST /api/incidents/:id/action`, the renormalised location index and the STATS19 proxy.
  - **AI service:** adds safe path resolution, the chunked 100 MB upload, the `/predict/severity` route, and the IoU tracker in `live_yolo_processor.py`.
  - **Frontend:** deletes `App.jsx`, `sampleData.js` and 10 orphaned components. A grep found no remaining imports of any of them.
  - **Root:** `package.json` drops its duplicate dependencies.
- **Untracked:**
  - `ai-service/ml/` (STATS19 preprocessing, training, predictor)
  - `ai-service/models/` (joblib model, 359 KB, plus metadata JSON)
  - `ai-service/tests/test_severity_api.py`
  - `data/historical/processed/dataset_summary.json`. The 33 MB of STATS19 raw and processed CSVs beside it are **already ignored** by the global `*.csv` rule (`.gitignore:61`), so git status does not list them.
  - `docs/PROJECT_AUDIT.md`
  - `.claude/`
- **`.gitignore` coverage** (corrected 2026-12-08; an earlier version of this audit wrongly said the CSVs were not ignored):
  - The STATS19 CSVs are ignored by `*.csv` (`.gitignore:61`), even though the directory rules `data/raw/` and `data/processed/` do not match `data/historical/…`. Verified with `git check-ignore -v`.
  - `backend/.env`, `*.pt`, the video extensions (`*.mp4/*.avi/*.mov/*.mkv`), `__pycache__/`, `dist/` and `node_modules/` are also ignored.
  - `ai-service/uploads/` has no directory rule. Today it relies on the video-extension rules alone.
  - `data/historical/processed/dataset_summary.json` is **not** ignored, and it contains absolute local paths (its `outputs` field). It must not be committed until `ai-service/ml/preprocess_stats19.py` writes repo-relative paths and the summary is regenerated (T1.4).
- **Recommendation:** the owner should commit the current working tree as a baseline **before** implementation starts, so each Haiku task produces a reviewable diff (task `T0.1`).

---

## 3. Verification run on 2026-12-08

| Check | Command | Result |
|---|---|---|
| Frontend build | `npm --prefix frontend run build` | **PASS**: 725 modules, built in 10.9 s, 0 errors |
| Backend tests | `cd backend && npx jest --ci` | **PASS**: 11 suites, 86 tests (no `EACCES` this run) |
| AI service tests | `cd ai-service && .venv/Scripts/python.exe -m pytest tests/ -q` | **PASS**: 19 passed, 1 deprecation warning (starlette `httpx`), 73.6 s |

**Caveats on what "pass" means:**
- Backend tests **write to real runtime files**: `backend/data/users.json` (17 of 19 users are test residue `newuser_*` / `esc_*`), `backend/data/notifications.json` (48 records, mostly `INC-TEST-*` / `INC-DEDUPE-*`), and `ai-service/detection_output.json`. That last file was overwritten at 16:11 on 2026-12-08 by this audit's own test run. It now holds a mock `junction_cam_hitec.mp4` payload with 0 frames and `vehicle_detections: "MEASURED"`. Because the file was already modified and uncommitted beforehand, its previous contents cannot be restored from git.
- `liveDataFoundation.test.js` and `apiEndpoints.test.js` make **live** Open-Meteo and TomTom calls, so results depend on the network.
- Nothing tests `detector.py`, `tracker.py`, `traffic_density.py`, `/detect/upload` or `/detect/select`, and nothing runs inference on a real video. There are **no frontend tests**.
- `test_severity_api.py` depends on the **untracked** `ai-service/models/xgb_severity_pipeline.joblib`.

---

## 4. Component inventory

### 4.1 AI service (`ai-service/`)
| Component | Evidence | Status / notes |
|---|---|---|
| FastAPI routes | `main.py`: `/`, `/health`, `/videos`, `/cameras`, `/detect/sample`, `POST /detect`, `/detect/upload`, `/detect/select`, `/predict/severity`, `/ml/severity/metadata` | `/`, `/health`, the `/detect` 403 path, and the severity routes are tested |
| Path safety | `_resolve_safe_video_path` (main.py:63-85) | The allowed roots include the **whole project root** (:81), so any project file passes the check. `/detect/select` silently substitutes a default video and has no try/except (:342-352) |
| Upload | main.py:280-334 | 1 MB chunks, 100 MB cap (413), empty file gives 400. Saved as `upload_{basename}`, so same-name uploads overwrite each other. Extension-only check that includes `.mkv`. Files are never deleted |
| Detector | `detector.py` | Module-level `_model` cache (:33-46). `exists()` and `isOpened()` checks are present. Frame count is read but not validated. `cap.release()` is not in `finally` (:240). Records class, confidence, int bbox, `frame_index`, `timestamp_sec`. `by_class` and `total_vehicle_detections` are **per-frame detection sums** (repeat-counting). Always overwrites `detection_output.json` |
| Tracker | `tracker.py` | Greedy IoU ≥ 0.25; centroid used only for direction and the tripwire. No Kalman filter or Hungarian matching, despite the "SORT baseline" comment. `total_unique_vehicles` is likely inflated at interval=5. Untested |
| Duplicate pipelines | `live_yolo_processor.py` (reloads the model on every call, conf 0.25, own class map); `run_inference_cli.py` (`track_id` is just a per-detection counter, sum of maxima labelled "unique") | Both are spawned by the backend (`cameraManager.js:19-20`, `localVideoProcessor.js:19-20`, `videoUploadProcessor.js:16`) |
| Precomputed caches | `ai-service/precomputed/*.json` (7, tracked) | Produced by the nominal-tracking path. Consumed by `cameraManager.js` and `localVideoProcessor.js` |
| Rt mirror | `risk_calculator.py` | Tested (`test_risk_calculator.py`) |
| STATS19 severity model | `ml/preprocess_stats19.py`, `ml/train_xgboost.py`, `ml/severity_predictor.py`, `models/*` | **Temporal** split (Jan–Sep train, Oct–Dec test). Leakage columns excluded. The metrics in the metadata JSON were **written by `train_xgboost.py`** (the timestamp matches the file mtime) and have not been re-run in this audit. The bundle's "calibrated_pipeline" has **no calibration step**. The UK speed and road codes are hardcoded in the backend call. The model's own notes say "not Hyderabad" |
| Weights | `ai-service/yolov8n.pt` (6,549,796 B) | The root copy mentioned in the earlier audit no longer exists. **Ultralytics AGPL-3.0 licence is not mentioned anywhere** |
| Dependencies | `requirements.txt` | All imports are declared except `numpy` (transitive). Lower bounds only |

### 4.2 Backend (`backend/`)
| Component | Evidence | Status / notes |
|---|---|---|
| Auth | `utils/auth.js`, `utils/userStore.js` | bcrypt with 10 rounds; JWT. Uses a random per-process secret if `JWT_SECRET` is unset, and throws in production. `backend/.env` has no `JWT_SECRET`, so tokens are invalidated on every restart. **Default accounts and passwords are seeded in code** (`userStore.js:20-35`), and tests depend on them. IDs are `length+1`, so they can collide. Verified by `auth.test.js` |
| Routes | `server.js` (no routers) | There are ~45 routes. Endpoint catalogue: [`PLATFORM.md`](../PLATFORM.md) §5 |
| Unauthenticated mutations | `POST /api/upload-video`, `/api/videos/upload`, `/api/videos/select`, `/api/video/analyze`, `/api/video/stream-sample`, `/api/notifications/mock-webhook`; socket `push_detection_frame` | Open |
| `/api/video/analyze` | server.js:778-806 | **Runs nothing** but replies "pipeline executed". `DEMO_OR_MOCK_ONLY` |
| Upload storage | server.js:867 `path.resolve(__dirname,'../../ai-service/uploads')` | **Resolves outside the repo** (`Desktop/ai-service/uploads`, which exists and contains 3 uploaded videos). FastAPI's path guard would therefore reject these files |
| Upload processing | `utils/videoUploadProcessor.js` | HTTP `/detect` with a **2 s** abort, then `spawnSync` with a **2.5 s** timeout, which blocks the event loop. On failure it returns zeros labelled `MEASURED` and the route says "processed successfully". No job ID. Overwrites the global `detection_output.json` |
| Cameras | `utils/cameraManager.js` | Auto-maps every file in `videos/` to a "camera" with `status:'LIVE'`, a hardcoded resolution and lens, and **speed = max(15, 55 − 1.5·count)** (:102, :136). Runs `spawnSync` (30 s) inside a scan called on every broadcast and health request |
| Camera stream | `GET /api/cameras/:id/stream` (server.js:1596-1640) | **SVG frames with fixed "car: 0.94" boxes**, sent as MJPEG. `DEMO_OR_MOCK_ONLY`, not labelled |
| Rt | `utils/riskCalculator.js:42-101` | `min(100, 0.55D + 0.20V + 0.15M + 0.10P)`, tiers 35/67/85. Verified by `riskCalculator.test.js` |
| Location index | server.js:1051-1260 | `R = 0.45T + 0.25W + 0.30H`, renormalised over available inputs, with `data_completeness_pct` and `missing_inputs`. T comes from **TomTom** (external, key-gated). W is an ad-hoc additive weather score. H is a hotspot score from fixtures. **Tiers 30/55/75 conflict with Rt's 35/67/85.** Shape verified by `apiEndpoints.test.js` (live calls) |
| Hardcoded fallbacks | `/api/risk` score 42 (:1270); `/api/zones` 42 (:1305); socket frame risk 72 and **zone = `frame_index % 6`** (:332-334); `incidentStore.save` defaults of count 15, risk 70 and HITEC coordinates (:166-205); `analyticsAggregator.js` speed estimate, baseline timeline and ad-hoc risk (:24-89) | Fabricated values |
| Zones | `HYDERABAD_ZONES` (server.js:96-103) and `config/locations.js` | Two coordinate lists. Coordinates are approximate area centroids with **no provenance field**. Zone score = global score × a hardcoded weight |
| Weather | `services/weatherService.js` | Open-Meteo (no key), or OpenWeatherMap if a key is set. 5 s timeout, 15 min cache, stale-cache fallback. Returns provider, `retrieved_at`, freshness and missing attributes. No fabricated defaults. Not persisted. No historical-time lookup (the current conditions it returns can differ from the video's `recorded_at`) |
| Historical accidents | `services/accidentHistoryService.js`, `data/historical_accidents.json` | 13 hand-authored records, **no source or URL fields**, labelled `UNVERIFIED_PROTOTYPE_FIXTURE`. Empty results correctly say "no records ≠ zero risk" |
| TomTom | `services/trafficService.js` | Optional key, reports "unconfigured" honestly. The free-flow speed fallback `currentSpeed || 50` is fabricated. A real key exists in the gitignored `backend/.env` |
| Incidents / alerts | `utils/incidentStore.js` | Fields include `operator_notes`, `assigned_to` and `action_history[]`. **Any status → any status.** Writes use `writeFileSync`, not atomic writes, despite the comment. Deduplication over 15 s. Risk ≥ 70 triggers auto-notification |
| Notifications | `utils/notificationService.js` | Email and SMS are mocks ("Delivered (Mock)"). The webhook is a real `fetch`, but **failures are logged as "Delivered (Simulated/Fallback)"**. `GET /api/notifications/config` is unauthenticated and exposes recipients |
| Demo scenarios | `utils/demoScenarios.js`, `POST /api/demo/scenario` (admin) | Labelled synthetic, but persisted into the real incident store |

### 4.3 Frontend (`frontend/`)
| Component | Evidence | Status / notes |
|---|---|---|
| Routing | `src/main.jsx:32-38`: `/`, `/cameras`, `/accident-risk`, `/live-map`, `/incidents`, `/analytics`, `/login` | **No route guards** |
| Credentials | `src/context/AuthContext.jsx:12-27`, `Login.jsx:82-125` | **Plaintext demo passwords in frontend source**, plus one-click "demo login" cards |
| Upload | `components/VideoSelector.jsx:81` calls `onUploadVideo(file, metadata, reload)`, but `pages/Dashboard.jsx:266` declares `(file, reload)` | **Bug**: a successful upload reports an error and the list never refreshes |
| Dashboard | `pages/Dashboard.jsx` | Fetch errors are swallowed. Fabricated values: `avgConf 0.91`, tracking via `×1.5/×0.8/×1.8`, class split `0.65/0.15/0.10`, "N/N feeds online". The text claims "verified police crash history" |
| Cameras | `pages/Cameras.jsx`, `components/CameraFeedCanvas.jsx` | Reads `current_risk` / `current_vehicle_count`, which the backend does not send (it sends `risk` / `vehicle_count`). `count = (n‖12)×1.4`. The canvas draws **5 hardcoded animated boxes with fake track IDs** under a "LIVE" badge. The banner claims the boxes are "measured directly from video pixels" |
| Map | `pages/LiveMap.jsx` | OSM tiles with no tile-error handling (the table still works). No historical-accident layer. Synthetic zone scores are described as "dynamically evaluated" |
| Accident risk | `pages/AccidentRiskAnalysis.jsx` | Always shows "API_RETRIEVED (Open-Meteo)". Missing precipitation is shown as "0 mm / Dry". A null score renders as 0. Fixtures are tagged "verified". Completeness and missing-input fields are not shown |
| Incidents | `pages/Incidents.jsx` | Only knows Active/Dispatched/Resolved. Sends every change twice (socket + REST). "Units Dispatched / police en route" implies real dispatch |
| Analytics | `pages/Analytics.jsx` | Fallbacks of 38 and 48. A static diurnal table shown as "Accident Risk (Rt)" |
| Labelling | grep | "Provisional Risk Index" appears nowhere. Branding says "Smart Traffic AI" (NavBar, Login, `index.html`, Dashboard) |
| Socket | `hooks/useTrafficSocket.js:68` | Disconnects the shared singleton when the Dashboard unmounts |

---

## 5. Data-integrity findings (Blueprint §5–§6, AGENTS.md §7)

1. **One clip presented as four Hyderabad locations.** `videos/gachibowli.mp4`, `hitec_city.mp4`, `jubilee_hills.mp4` and `traffic-sample v2.mp4` are byte-identical (MD5 `1ea0fe4a…`), and each gets its own "camera" and location.
2. **Fabricated speeds, camera specs and "LIVE" status** (cameraManager, analyticsAggregator, the SVG stream, CameraFeedCanvas).
3. **Fabricated fallback risk scores** (42, 45, 70, 72) and **fabricated incident locations** (`frame_index % 6`, default HITEC coordinates).
4. **Failed processing reported as measured success** (videoUploadProcessor, `/api/video/analyze`).
5. **Repeat-counted detections labelled unique vehicles** (`run_inference_cli.py`, precomputed caches).
6. **A UK severity model sits next to a Hyderabad risk index** with no UI label stating its scope.
7. **Hand-authored accident fixtures are shown as "verified"** in the UI.
8. **Mock notifications and failed webhooks are recorded as "Delivered".**

None of these were caused by the uncommitted refactor. Several were partly fixed by it.

---

## 6. Data and blockers

| Data | Location | Provenance | Usable for |
|---|---|---|---|
| Traffic videos | `videos/` (7 files, 4 identical), `ai-service/sample_video/` (copies) | Unknown recording location and time; no licence recorded | Detection demos only. **No verified location or time** |
| Hyderabad accident records | `backend/data/historical_accidents.json` | Hand-authored, no source | Demo fixture only |
| UK STATS19 2022 collisions | `data/historical/raw/…collision-2022.csv` (106,004 rows) | DfT, OGL v3.0 (URL recorded in `dataset_summary.json`) | Methodology demonstration. **Not Hyderabad** |
| Location coordinates | `backend/config/locations.js`, `server.js:96-103` | Approximate area centroids, unverified | Map display labelled "approximate" |

**BLOCKED:** a Hyderabad historical accident dataset with provenance, and any Hyderabad-valid predictive model, until the owner supplies a source. The plan does **not** invent one.

---

## 7. Architecture recommendation

Keep the existing three-service architecture: React/Vite → Express gateway → FastAPI inference.
- All three build and pass tests.
- The FastAPI + Jinja2/HTMX + SQLite alternative mentioned in the Blueprint would discard a working React UI and 86 backend tests without solving any audited defect.

Defects are fixed in place, as described in [`PLATFORM.md`](../PLATFORM.md) §8 and [`docs/tasks.md`](tasks.md).
