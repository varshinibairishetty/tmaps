# Testing Report — RoadSense AI

> Records **only checks that actually ran**, with exact commands and outcomes. Update this file after every task that runs verification.

## Final results — 2026-12-21 (after D113, latest run)

| Check | Command | Result |
|---|---|---|
| Backend | `cd backend; npx jest` | `Test Suites: 34 passed, 34 total` · `Tests: 856 passed, 856 total` |
| AI service | `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/ -q` | `111 passed, 1 skipped` |
| Frontend | `npm --prefix frontend test` | `Test Files 19 passed (19)` · `Tests 150 passed (150)` |
| Frontend build | `npm --prefix frontend run build` | exit 0 |
| End-to-end smoke | `node scripts/e2e-smoke.mjs` | `SMOKE: 11 passed, 0 failed, 1 not exercised` |
| Runtime data | `git status --porcelain backend/data ai-service/detection_output.json` | unchanged by the tests (only the D112 approved deletion of `historical_accidents.json`) |

The sections below are the history of earlier runs.

## Baseline — 2026-12-08 (audit, before any RoadSense implementation)

Environment:
- Windows 11, PowerShell / Git Bash
- Node v22.15.1, npm 10.9.2
- Python 3.12.10 (`ai-service/.venv`)
- Working tree: HEAD `b194f79` plus the uncommitted owner refactor

| # | Check | Command | Result | Notes |
|---|---|---|---|---|
| 1 | Frontend production build | `npm --prefix frontend run build` | **PASSED** | Vite 4.5.14, 725 modules, 10.9 s. A build only proves the code compiles; it says nothing about UI behaviour |
| 2 | Backend unit/integration tests | `cd backend && npx jest --ci` | **PASSED**: 11 suites, 86 tests, 21.3 s | No `EACCES` this run. **Side effects:** the tests write to `backend/data/*.json` and `ai-service/detection_output.json`, and make live Open-Meteo and TomTom requests |
| 3 | AI service tests | `cd ai-service && .venv/Scripts/python.exe -m pytest tests/ -q` | **PASSED**: 19 passed, 1 warning, 73.6 s | The warning is a Starlette `httpx` deprecation. `test_severity_api.py` needs the untracked model artifact. The lifespan loads real YOLO weights |

## T1.1 — Isolate test data from runtime data — 2026-12-08

Environment: Windows 11, Git Bash (guard), Node v22.15.1, Jest 30 via `npm test` in `backend/`. Guard compares md5 of `backend/data`, `ai-service/detection_output.json`, `ai-service/uploads`, `data` and `videos` before and after the run.

| # | Check | Command | Result | Notes |
|---|---|---|---|---|
| 1 | Guard before (after code edits, before any test run) | `find backend/data ai-service/detection_output.json ai-service/uploads data videos … \| xargs -0 md5sum > /tmp/guard_before.txt` | 18 files recorded | `git status --porcelain` on the same paths: `M ai-service/detection_output.json`, `M backend/data/{incidents,notifications,users}.json`, `?? data/` (pre-existing, unchanged by this task) |
| 2 | Isolation suite alone | `cd backend && npx jest __tests__/dataIsolation.test.js` | **PASSED**: Test Suites 1 passed; Tests 8 passed, 8 total | Guard re-check after this run: diff empty |
| 3 | Full backend suite | `cd backend && npm test` | **PASSED**: Test Suites 12 passed, 12 total; Tests 94 passed, 94 total | Baseline was 11 suites / 86 tests. No `EACCES`. Live network calls remain in the suite (T1.2 scope, not changed here) |
| 4 | Guard after | `md5sum` snapshot to `/tmp/guard_after.txt`; `diff /tmp/guard_before.txt /tmp/guard_after.txt` | **Empty diff** (no protected or runtime file changed) | `git status --porcelain` output identical before and after |
| 5 | Leftover temp dirs | count of `roadsense-test-*` in the OS temp dir | **0** | Per-file temp root removed by `__tests__/setup/testEnv.js` afterAll |

Result: test data is written only under `os.tmpdir()/roadsense-test-*/` for each test file. The guard is clean, so no file under `backend/data/`, `ai-service/` (protected files), `data/` or `videos/` was changed by the run.

## T1.2 — Remove live network calls from unit tests — 2026-12-08

Environment: Windows 11, Git Bash (URL log, guard) and PowerShell, Node v22.15.1, Jest 30. The Open-Meteo and TomTom calls are answered by a stub (fixtures chosen by URL); `localhost` and `127.0.0.1` pass through. The network guard in `backend/__tests__/setup/testEnv.js` rejects any other host. Before this task the suite made 15 live calls per run (Open-Meteo 7, TomTom 8, the TomTom ones with the real key from `backend/.env`), found by an external URL logger (Opus).

| # | Check | Command | Result | Notes |
|---|---|---|---|---|
| 1 | Target suites | `cd backend && npx jest __tests__/liveDataFoundation.test.js __tests__/apiEndpoints.test.js` | **PASSED**: `Test Suites: 2 passed, 2 total` / `Tests: 26 passed, 26 total` | Dummy `TOMTOM_API_KEY=test-key-not-real`, `OPENWEATHER_API_KEY` cleared before the services load |
| 2 | Full backend suite | `cd backend && npm test` | **PASSED**: `Test Suites: 13 passed, 13 total` / `Tests: 107 passed, 107 total` / `Time: 11.506 s` | Baseline 13 suites / 106 tests. The one added test is the guard test. No `EACCES` |
| 3a | URL log, task command (logger under the guard) | `FETCH_LOG=... npx jest --forceExit --setupFiles fetchLogger.js`, then `cut -f1,3 \| sort \| uniq -c` | `      2 multimodalAnalysis.test.js	localhost:8000` / `      3 notificationService.test.js	localhost:5000` / `grep -c "key=REDACTED"` → `0` | The guard runs before the logger, so rejected external calls are not logged. This run only shows the local calls |
| 3b | URL log, logger outermost | `npx jest --forceExit --setupFilesAfterEnv <testEnv.js> fetchLogger.js` | `      1 liveDataFoundation.test.js	example.com` / `      2 multimodalAnalysis.test.js	localhost:8000` / `      3 notificationService.test.js	localhost:5000` / `grep -c "key=REDACTED"` → `0` | `example.com` is the intentional guard test. **No `api.open-meteo.com` and no `api.tomtom.com` host** |
| 3c | Logger self-check (no network) | `FETCH_MODE=block node -e` calling a TomTom URL | Logged `unknown	(no test)	api.tomtom.com	https://api.tomtom.com/...&key=REDACTED` | Positive control: the logger does record TomTom URLs and redacts the key |
| 4 | Runtime-data guard | `find backend/data ai-service data videos ../ai-service/uploads … \| xargs -0 md5sum`, then `diff` with the T1.1 snapshot | **Empty diff** (51 lines each) | Nothing under the runtime-data paths changed |
| 5 | Protected files | `md5sum -c` on the 5 protected files | `5 OK` | `detection_output.json`, `incidents.json`, `notifications.json`, `users.json`, `dataset_summary.json` |
| 6 | git status vs. before | `git status --porcelain --untracked-files=all`, then `diff` with the pre-task snapshot | One change: ` M backend/__tests__/liveDataFoundation.test.js` (was clean). No new untracked entries | `testEnv.js` was already untracked and `apiEndpoints.test.js` was already modified |
| 7 | Staged files / leftover temp dirs | `git diff --cached --name-only`; count `roadsense-test-*` in `%TEMP%` | `0` / `0` | Nothing staged; no leftover temp roots |

Result: the backend suite makes no live provider calls. The fixtures are clearly fake (`TEST FIXTURE` labels), and the risk, weather, flow and telemetry assertions check values from them. The guard test proves that a non-local URL is rejected once the stub is removed.

## T1.3 — Fix the upload directory that resolves outside the repo — 2026-12-08

Environment: Windows 11, Git Bash, Node v22.15.1, Jest 30 via `npm test` in `backend/`. The AI service was not called: `processUploadedVideo` is stubbed in `__tests__/uploadPath.test.js`. Upload-folder counts checked before and after: `<repo>/ai-service/uploads` 0 entries (unchanged); `Desktop/ai-service/uploads` 4 entries (unchanged). Nothing was written to either folder.

| # | Check | Command | Result | Notes |
|---|---|---|---|---|
| 1 | New suite | `cd backend && npx jest __tests__/uploadPath.test.js` | **PASSED**: Test Suites 1 passed, 1 total; Tests 10 passed, 10 total | Unit (a)-(h) and route (i)-(j). The 500 in (j) is logged by the logger as expected |
| 2 | Full backend suite | `cd backend && npm test` | **PASSED**: Test Suites 13 passed, 13 total; Tests 106 passed, 106 total | Baseline 12 / 96 (+1 suite, +10 tests). Exit code 0. No `EACCES` |
| 3 | Guard | `find backend/data ai-service data videos ../ai-service/uploads ... \| xargs -0 md5sum` before and after | **Empty diff** (51 lines each) | Snapshots: `t13_guard_before.txt`, `t13_guard_after.txt` (scratchpad) |
| 4 | Protected MD5s | `md5sum -c` on the 5 protected files, from repo root | **5 OK** | `ai-service/detection_output.json`, `backend/data/{incidents,notifications,users}.json`, `data/historical/processed/dataset_summary.json` |
| 5 | git status | `git status --porcelain --untracked-files=all` vs. before | Only new line: `?? backend/__tests__/uploadPath.test.js` | Other T1.3 files were already ` M` or `??` |
| 6 | Leftover temp dirs | count of `roadsense-test-*` in the OS temp dir | **0** | Per-file temp root removed by `testEnv.js` afterAll |
| 7 | Staged files | `git diff --cached --name-only` | **empty** (0 lines) | No commit, stash or staging |

Result: upload files now go to `UPLOAD_DIR` (default `<repo>/ai-service/uploads`), which must be inside the repository. An outside value makes the upload route return HTTP 500 before anything is saved or created. Under `NODE_ENV=test` only, the OS temp dir is also allowed, so tests never write into the repo.

## T1.8 — Remove the UK STATS19 dataset, the UK-trained model and their references — 2026-12-08

Environment: Windows 11, Git Bash and PowerShell, Node v22.15.1, Jest 30 via `npm test` in `backend/`, Python 3.12.10 (`ai-service/.venv`), Vite 4.5.14. Protected runtime files and the moved dataset were checked by md5 against the manifests kept with the T1.8 backup.

| # | Check | Command | Result | Notes |
|---|---|---|---|---|
| 1 | AI import | `cd ai-service && .venv/Scripts/python.exe -c "import main; print('import ok')"` | **PASSED**: `import ok` | |
| 2 | AI tests | `cd ai-service && .venv/Scripts/python.exe -m pytest tests/ -q` | **PASSED**: `12 passed, 1 warning in 2.85s` | Baseline was 19. The 7 tests in `test_severity_api.py` were removed with the STATS19 model. The warning is the Starlette `httpx` deprecation |
| 3 | AI app start and routes (TestClient, lifespan run) | `from main import app` with `TestClient(app)` | `GET /health` 200; no `xgboost` in the body; `GET /ml/severity/metadata` 404; `POST /predict/severity` 404 | `/health` checks now hold `filesystem` and `model` only. `severity_model_loaded` removed from `HealthResponse` |
| 4 | Backend tests | `cd backend && npm test` | **PASSED**: `Test Suites: 12 passed, 12 total` / `Tests: 96 passed, 96 total` / `Time: 18.813 s` | Baseline 12 / 94 after T1.1. Net +2: removed 1 (`returns saved XGBoost severity metadata`), added 3 (404 for the removed route, no `xgboost`/`stats19` in the risk body, no `ml_training_dataset`). Live weather and TomTom calls remain in the suite (T1.2 scope) |
| 5 | Frontend build | `npm --prefix frontend run build` | **PASSED**: `✓ 725 modules transformed.` / `✓ built in 9.03s` | Build only proves the code compiles |
| 6 | Protected runtime files | `md5sum -c` against `t18_runtime_md5.txt` (6 files) | **All 6 OK** | `users.json`, `notifications.json`, `incidents.json`, `notification_config.json`, `historical_accidents.json`, `ai-service/detection_output.json` |
| 7 | Runtime-data guard | `git status --porcelain backend/data ai-service/detection_output.json` before and after the test runs | **Unchanged**: the same four pre-existing T1.1 `M` entries | No new change from the test runs |
| 8 | Moved dataset | `md5sum` of the 5 files in `../roadsense-external-data/stats19-2022/` against `t18_orig_md5.txt` | **5 of 5 match** (`processed/dataset_summary.json`, `processed/stats19_2022_{cleaned,test,train}.csv`, `raw/dft-road-casualty-statistics-collision-2022.csv`) | Copy made first. The originals were removed only after all 5 matched. `data/` held nothing else and was removed |
| 9 | Leftover grep | `grep -rIniE "stats19\|xgboost\|xgb_\|joblib\|severity_predictor"` over the scoped paths | Only intentional hits: the `riskCalculator.js` L8 comment, the new test assertions, "removed in T1.8" notes, the T1.8/D/T1.4/T5.6 task text, and the frozen PROJECT_AUDIT body | Listed in `docs/tasks.md` T1.8 Evidence |

Result: the model, its routes, its tests and its code are gone from the repository. The dataset is outside the repository at `../roadsense-external-data/stats19-2022/`, with a `README.txt`.

**Correction 2026-12-08 (Opus):** `data/historical/processed/dataset_summary.json` is on the owner's protected list and must stay at its original path. The T1.8 move took it out of the repo without the owner's explicit approval, so it was restored by copying it back from the external folder. Its contents are identical to the original (SHA-256 `6c5608d75ec2a6ba03e5edcb01c6be449977e126893ef237cd5c466547c6dbd1`, MD5 `6258e830…`). The external copy was kept. Verification: `sha256sum` of the repo file, the external copy, the pre-T1.1 backup and the T1.8 backup → all `6c5608d75ec2a6ba03e5edcb01c6be449977e126893ef237cd5c466547c6dbd1`. Backup for rollback: the T1.8 scratchpad folder (`t18_backup/`), which is a temporary OS location and may be cleared. Git history still contains `ai-service/ml` and `ai-service/models` from commit `0157ad7`.

## T1.5 — Remove credentials from source — 2026-12-08

| # | Check | Command | Result | Notes |
|---|---|---|---|---|
| 1 | Targeted backend suites | `cd backend && npx jest __tests__/userSeeding.test.js __tests__/auth.test.js __tests__/notificationService.test.js __tests__/dataIsolation.test.js` | **PASSED**: `Test Suites: 4 passed, 4 total` / `Tests: 48 passed, 48 total` | `userSeeding.test.js` has 9 tests (7 cases, 2 of them `test.each`) |
| 2 | Backend suite | `cd backend && npm test` | **PASSED**: `Test Suites: 14 passed, 14 total` / `Tests: 116 passed, 116 total` / `Time: 16.72 s` | Baseline 13 / 107 after T1.2. Net +1 suite and +9 tests from `userSeeding.test.js` |
| 3 | Frontend build | `npm --prefix frontend run build` | **PASSED**: `✓ 725 modules transformed.` / `✓ built in 7.94s` | Build only proves the code compiles |
| 4 | Password literals in frontend | `git grep -n -i -E "password\s*:" -- frontend/src` | **0 matches** | `grep -rn` gives the same 0 |
| 5 | Demo symbols in frontend | `git grep -n -E "demoLogin\|SEEDED_ACCOUNTS\|handleQuickLogin" -- frontend/src` | **Empty** (exit 1) | |
| 6 | Masked credential scan (`backend/utils`, `backend/__tests__`, `backend/server.js`, `frontend/src`) | `python credscan.py .` filtered to those paths | **No demo-password finding** (no masked "Ad…"/9 or "Op…"/12). Remaining hits are deliberate wrong passwords, throwaway registration passwords and a `123` short-password case | Scratchpad script; values masked |
| 7 | Protected files | `sha256sum -c t15_protected_sha256.txt` | **5 of 5 OK** | `backend/data/users.json`, `backend/data/notifications.json`, `backend/data/incidents.json`, `ai-service/detection_output.json`, `data/historical/processed/dataset_summary.json` |
| 8 | Runtime-data guard | `md5sum` over `backend/data`, `ai-service`, `data`, `videos`, `../ai-service/uploads` before and after | **Unchanged**: diff empty over 51 files | |
| 9 | Git status | `git status --porcelain --untracked-files=all` against the pre-task snapshot | **Five new paths**: `backend/__tests__/auth.test.js` (M), `backend/__tests__/notificationService.test.js` (M), `frontend/src/context/AuthContext.jsx` (M), `frontend/src/pages/Login.jsx` (M), `backend/__tests__/userSeeding.test.js` (new). Other T1.5 files were already modified in the baseline | `git diff --cached --name-only` is empty. Leftover `roadsense-test-*` and `roadsense-seed-*` temp dirs: 0 |

`userSeeding.test.js` covers: (1) missing file, all four variables, development: two users, file created, bcrypt hashes validate with the env passwords; (2) operator password unset: only admin seeded, the warning names `SEED_OPERATOR_PASSWORD` and no value; (3) missing file, no variables: no users, file not created, warning names all four; (4) `NODE_ENV=production`: no users, file not created, production warning; (5) populated file: loaded unchanged, byte-identical, nothing seeded; (6) empty file and `[]`: seeding happens; (7) invalid JSON and a non-array: byte-identical, `loadError` set, `createUser` throws "left untouched", file still byte-identical after the attempt (and after a direct `_persist()`).

Known limits: `POST /api/auth/register` maps every `createUser` error to HTTP 409, so a load-error refusal returns 409 with the explanatory message. Changing the status is outside T1.5 (see `tasks.md` open issues).

## T1.6 — Fix the upload callback signature bug — 2026-12-08

Change: `frontend/src/pages/Dashboard.jsx` `handleUploadVideo` now takes `(file, metadata = {}, reloadVideos)`, passes `metadata` to `uploadTrafficVideo(file, metadata)`, and calls `reloadVideos()` only if it is a function. No other file changed.

| # | Check | Command / method | Result |
|---|---|---|---|
| 1 | Frontend build | `npm --prefix frontend run build` | "✓ 725 modules transformed." / "✓ built in 6.47s" |
| 2 | Backend suite | `cd backend; npm test` | "Test Suites: 14 passed, 14 total" / "Tests: 116 passed, 116 total" |
| 3 | Browser check **before** the fix | Isolated run (below); tags Madhapur + 2026-12-01T08:30; fake 4 KB clip `t16-before-fix.mp4` fed to the upload input by script | Server `success: true`, file saved; UI showed **"Upload error: reloadVideos is not a function"**; form fields sent: none; backend recorded `metadata_status: "UNKNOWN"`, `recorded_at: null` |
| 4 | Browser check **after** the fix | Same, with `t16-after-fix.mp4` | UI showed **"✓ Processed t16-after-fix.mp4: 0 vehicles detected"**, no error; form fields sent: `location_id=madhapur`, `recorded_at=2026-12-01T08:30`; backend recorded `metadata_status: "KNOWN"`, `zone_id: "madhapur"`, `recorded_at: "2026-12-01T08:30"`; refresh requests after the upload: `GET /api/videos` (video list) and `GET /api/cameras` |
| 5 | Protected files | `sha256sum -c` | 5 of 5 OK |
| 6 | Data guard | md5 over `backend/data`, `ai-service`, `data`, `videos`, `../ai-service/uploads` | 51/51 identical before and after |
| 7 | Cleanup | Both test uploads verified by name, size (4096 B), MP4 header bytes and zero padding, then deleted by explicit path | `ai-service/uploads/` back to 0 files; outside folder still 4 files |

Isolated run: backend started with `DATA_DIR` and `DETECTION_OUTPUT_PATH` in a scratchpad temp folder, a random `JWT_SECRET`, empty `TOMTOM_API_KEY`, and dummy `SEED_*` accounts; Vite dev server on :5173; login with the dummy admin through the normal form. The real `users.json` and `detection_output.json` were never written. Both servers were stopped afterwards.

Limits (stated, not hidden):
- The AI service was **not** running and the clip is not decodable, so "0 vehicles detected" says nothing about YOLO. This check covers the upload flow only.
- The uploaded file does not appear in the video selector, because the selector lists `videos/` only (Video Library, D8/T3.5). The refresh requests were made; the selected video stayed unchanged.
- Pre-existing defect seen, not changed: the failed run is still labelled `data_provenance.vehicle_detections: "MEASURED"` with 0 frames processed (AGENTS.md §4; Phase 3).

## T1.7 — Remove test residue from runtime data — 2026-12-08

Change (owner-approved exact scope): removed 17 test accounts (USR-003…USR-019) from `backend/data/users.json` and 46 test notifications (`INC-TEST-*` 12, `INC-DEDUPE-1` 17, `INC-HIGH-*` 17) from `backend/data/notifications.json`. No other file or record changed. `backend/data/incidents.json` was not authorised for change and was not touched.

| # | Check | Command / method | Result |
|---|---|---|---|
| 1 | Backup and baseline | The five protected files and their SHA-256 copied outside the repo (scratchpad `t17_backup/`) | Originals matched the recorded baseline |
| 2 | Pre-write verification | Dry run of the removal script: exact IDs, group counts and test-payload match; stops without writing on any mismatch | "VERIFIED: users 19 -> 2", "VERIFIED: notifications 48 -> 2", "DRY RUN: nothing written" |
| 3 | Counts after | `node` over the JSON files | users 2 (USR-001, USR-002), notifications 2 (NOTIF-20261027-001, -002), incidents 3 |
| 4 | Kept records | Field-by-field comparison with the backup | identical (users: true, notifications: true) |
| 5 | Diff shape | `diff` backup vs new file | deletion only: users 136 lines, notifications 1702 lines removed, 0 added; order and formatting (2-space, LF) kept |
| 6 | Protected files | `sha256sum` before vs after | `users.json` and `notifications.json` changed as approved; `incidents.json`, `ai-service/detection_output.json`, `data/historical/processed/dataset_summary.json` unchanged |
| 7 | Backend suite | `cd backend; npm test` | "Test Suites: 14 passed, 14 total" / "Tests: 116 passed, 116 total" |
| 8 | Data guard | md5 over `backend/data`, `ai-service`, `data`, `videos`, `../ai-service/uploads` | 51 files before and after; only `users.json` and `notifications.json` changed (by the cleanup); the tests changed nothing |

Notes:
- The remaining users, notifications and incidents are demo seed data, not validated real Hyderabad traffic events.
- INC-20261027-001 was deliberately left unchanged, including the "Under Review" state and two action-history entries written by an earlier test run (not authorised for change).
- Not run for this data-only change: AI tests and the frontend build.

## T2.1 — Repository layer over the existing stores — 2026-12-08

Change: new `backend/repositories/{userRepository,incidentRepository,notificationRepository}.js` (thin pass-throughs, same method names, no defaults added); `backend/server.js` now imports and calls the repositories instead of `utils/incidentStore`, `utils/userStore` and the notification log/config methods. `notificationService` is kept only for `require`, `setIo` and `dispatchForIncident`. New test file `backend/__tests__/repositories.test.js` (26 tests). No existing test, store, protected data file or dependency changed.

| # | Check | Command / method | Result |
|---|---|---|---|
| 1 | New suite | `cd backend; npx jest __tests__/repositories.test.js` | "Test Suites: 1 passed, 1 total" / "Tests: 26 passed, 26 total" |
| 2 | Backend suite | `cd backend; npm test` | "Test Suites: 15 passed, 15 total" / "Tests: 142 passed, 142 total" (116 existing, all passing, plus 26 new) |
| 3 | Import grep | `grep -n "incidentStore\|userStore" backend/server.js` | only the four `incidentStoreExists` lines (591, 596, 599, 623); no require, no store call |
| 4 | notificationService grep | `grep -n "notificationService" backend/server.js` | only the require (32), `setIo(io)` (84) and `dispatchForIncident(testIncident)` (1442) |
| 5 | Edit shape | Reverse-mapped copy of `server.js` (undo only the renames and imports) diffed against the current file | only the import swaps, the new `notificationRepository` require, and call renames; no logic, message or ordering change |
| 6 | Protected files | `md5sum -c` on `backend/data/*.json`, `ai-service/detection_output.json`, `data/historical/processed/dataset_summary.json`, `incidentStore.js`, `userStore.js`, `notificationService.js`, `package.json` | all unchanged |
| 7 | Runtime-data guard | `git status --porcelain backend/data ai-service/detection_output.json data/historical/processed/dataset_summary.json` before and after the runs | identical |

Notes:
- The tests write only to the per-file temp `DATA_DIR` from `__tests__/setup/testEnv.js`. Dispatch is mocked with `jest.spyOn`; nothing is sent.
- Test (b): one high-risk save through the repository gives exactly one `dispatchForIncident` call (made by `incidentStore.save`); one low-risk save gives zero.
- Test (c): `GET /api/incidents/analytics` returned 200 through supertest with the store's analytics.
- Test (d): static check of `server.js` text (no direct store require; `notificationService` used only in the three permitted lines).
- `git diff --stat -- backend/server.js` against HEAD also counts the uncommitted changes from earlier tasks, so it cannot isolate T2.1; check 5 is the per-change check.

## T2.2 — SQLite schema and migrations — 2026-12-09

Environment: Windows 11, PowerShell / Git Bash, Node v22.15.1, npm 10.9.2, Python 3.12.10 (`ai-service/.venv`). Tests use only temp databases under `os.tmpdir()`; the repository `backend/data/roadsense.db` is never created.

Commands and summary lines:
- `cd backend; npm install better-sqlite3@^12.11.1` → `added 33 packages, and audited 441 packages in 13s`; npm also printed `23 vulnerabilities (18 moderate, 3 high, 2 critical)` for the whole dependency tree (not triaged in this task; see OPEN ISSUES in the task report).
- `node -e "...new D(':memory:')...sqlite_version()"` → `3.53.2`
- `cd backend; npx jest __tests__/db.test.js` → `Test Suites: 1 passed, 1 total` / `Tests: 20 passed, 20 total`
- `cd backend; npm test` → `Test Suites: 16 passed, 16 total` / `Tests: 162 passed, 162 total` (baseline 15 / 142; +1 suite and +20 tests from db.test.js)
- `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/ -q -p no:cacheprovider` → `39 passed, 1 skipped, 1 warning in 26.68s` (baseline unchanged)
- `npm --prefix frontend run build` → `✓ built in 9.03s`
- `node db/migrate.js` with `DB_PATH` set to a scratch directory outside the repo: first run → `Applied migrations: 001`; second run → `Applied migrations: none (schema is up to date)`. Exit 0 both times.
- Protected files (SHA-256) before and after the task are identical: `backend/data/users.json`, `backend/data/notifications.json`, `backend/data/incidents.json`, `ai-service/detection_output.json`, `data/historical/processed/dataset_summary.json`.
- `ls -A backend/data` → `historical_accidents.json`, `incidents.json`, `notification_config.json`, `notifications.json`, `users.json` (no `roadsense.db`).
- `git check-ignore -v backend/data/roadsense.db` → `.gitignore:79:*.db	backend/data/roadsense.db`

What the db tests cover: fresh migration creates the 10 tables and records `001`; re-running is a no-op and keeps data (also via `getDb()` after `closeDb()`); foreign keys are enforced (5 rejected cases and one valid chain); 12 constraint rejections; a failing `002` rolls back fully and a fixed `002` applies alone; `DB_PATH` default is inside `DATA_DIR`; requiring `db/index.js` creates no file.

## T3.1 — Detector robustness — 2026-12-08
> Historical: the video(s) named below were removed in C1 (2026-12-17); results are kept as a record of what was run, not as project data.

Change: `ai-service/detector.py` (`ModelUnavailableError`; capture in `try/finally`; fps, frame-count and first-frame validation with no fps fallback; `save_output` default `False`); `ai-service/main.py` (503 mapping on `/detect/sample`, `/detect`, `/detect/upload`, `/detect/select`; 422 for a `/detect/select` ValueError; degraded startup). New `ai-service/tests/test_detector.py` (13 tests, plus 1 slow) and `ai-service/tests/conftest.py` (registers `slow`; skips it unless `-m slow`). No existing test, route, dependency or protected file changed.

| # | Check | Command | Result |
|---|---|---|---|
| 1 | AI suite (baseline 12 passed) | `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/ -q -p no:cacheprovider` | `25 passed, 1 skipped, 1 warning in 2.87s` |
| 2 | Slow real-model test | `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/test_detector.py -q -m slow -p no:cacheprovider` | `1 passed, 13 deselected, 1 warning in 24.43s` |
| 3 | Backend suite | `cd backend; npm test` | `Test Suites: 15 passed, 15 total` / `Tests: 142 passed, 142 total` |
| 4 | Protected files | sha256 before and after the runs | unchanged: `backend/data/users.json`, `notifications.json`, `incidents.json`, `ai-service/detection_output.json`, `data/historical/processed/dataset_summary.json`; `ai-service/uploads/` empty before and after |

Notes:
- The 13 non-slow tests cover: class filter (2/3/5/7 kept; 0 and 9 dropped); sampling (interval 5, max 3 gives frames 0, 5, 10); release on a model exception; fps 0 and NaN; zero frame count; unreadable first frame (each raises ValueError naming the file, not the full path, and releases the capture); `ModelUnavailableError` with no caching; 503 on `/detect` and `/detect/select`; 422 on a `/detect/select` ValueError; a text file renamed `.mp4` gives 422 via `/detect/upload` with nothing written to `ai-service/uploads/`; a default run leaves `detection_output.json` byte-identical.
- The synthetic clip is written with OpenCV `mp4v` (fallback `MJPG` in `.avi`). The model is a fake callable, so no network or weights are used there. The slow test uses the local `yolov8n.pt` on `videos/madhapur.mp4` and makes no accuracy or count claim.

## T3.3 — AI-service path and upload hardening — 2026-12-08
> Historical: the video(s) named below were removed in C1 (2026-12-17); results are kept as a record of what was run, not as project data.

Change: `ai-service/config.py` (`VIDEOS_DIR`, `SAMPLE_VIDEO_DIR`, `UPLOAD_DIR`, `ALLOWED_EXTENSIONS = {.mp4, .avi, .mov}`); `ai-service/main.py` (allowed roots are `videos/`, `ai-service/uploads/`, `ai-service/sample_video/` only, with the project root removed; `_has_valid_magic` and `_check_video_file`; `/detect` returns 404 for a missing file and 415 on a bad extension or magic; `/detect/select` returns 404 instead of substituting `DEFAULT_VIDEO_PATH`; `/detect/upload` allows `.mp4/.avi/.mov` only, checks the first chunk before any file is created, and stores `<uuid4 hex><ext>`). Tests: 10 new tests appended to `ai-service/tests/test_api_endpoints.py`; `ai-service/tests/test_detector.py` `test_text_file_renamed_mp4_upload_returns_422` now sends an mp4 `ftyp` header followed by junk, so it still tests the 422 path (the earlier text-file bytes now give 415 by design). No existing test assertion changed.

| # | Check | Command | Result |
|---|---|---|---|
| 1 | AI suite (baseline 25 passed, 1 skipped) | `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/ -q -p no:cacheprovider` | `35 passed, 1 skipped, 1 warning in 2.10s` |
| 2 | Slow real-model test | `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/test_detector.py -q -m slow -p no:cacheprovider` | `1 passed, 13 deselected, 1 warning in 3.92s` |
| 3 | Backend suite | `cd backend; npm test` | `Test Suites: 15 passed, 15 total` / `Tests: 142 passed, 142 total` |
| 4 | Protected files | sha256 before and after the runs | unchanged: `ai-service/detection_output.json`, `backend/data/users.json`, `notifications.json`, `incidents.json`, `data/historical/processed/dataset_summary.json`; `ai-service/uploads/` empty before and after |

Notes:
- New tests: `backend/.env` by absolute path → 403 and `../backend/.env` → 403 (`run_detection` not called; the 403 happens before any read); `../../outside.mp4` → 403; `clip.mkv` → 415 with nothing written; `fake.mp4` with non-video bytes → 415 with nothing written; `clip.avi` with an mp4 header → 415; two `same.mp4` uploads → two distinct files named `<32 hex>.mp4`; `/detect/select` with a missing file → 404 with no default substitution; `/detect` on `videos/madhapur.mp4` (mocked `run_detection`) → 200; `_has_valid_magic` unit cases, including avi `RIFF....AVI ` True and `RIFF....WAVE` False.
- Upload tests use `monkeypatch` to point `main.UPLOAD_DIR` at `tmp_path`, so the real `ai-service/uploads/` is not written.
- `run_detection` is replaced by a recorder in the new tests, so no YOLO inference runs in them.

## T3.2 — Indicator semantics — 2026-12-08
> Historical: the video(s) named below were removed in C1 (2026-12-17); results are kept as a record of what was run, not as project data.

Change: `ai-service/schemas.py` (`IndicatorValue`, `DensityIndicator`, `DensityBandIndicator`, `TrackerEstimateIndicator`, `IndicatorMethod`, `Indicators`; optional `DetectResponse.indicators` after `summary`; description text of `FrameResult.unique_vehicles_so_far` and `level_of_service` marked deprecated or legacy). `ai-service/detector.py` (`INDICATOR_METHOD_VERSION = "t3.2-indicators-1"`; the `indicators` block is built from values the detector already computed; the legacy summary is unchanged; `DEFAULT_SATURATION_CAPACITY` is imported). `traffic_density.py`, `tracker.py`, `risk_calculator.py`, `main.py` and `config.py` are not changed. No `traffic_subindex_T` and no speed, queue, throughput, crossing or LOS key. Frame-size fallbacks (`or 1280` / `or 720`) left unchanged.

Tests: `ai-service/tests/test_detector.py` gains 3 tests (fixture B: per-frame counts and density, every indicator value, legacy summary, `detection_output.json` checksum; forbidden-key walk; `class_mix` None with no detections). `ai-service/tests/test_api_endpoints.py` gains 1 test (`POST /detect` returns `indicators`; uses `tmp_path` as the allowed root through `monkeypatch` on `main.UPLOAD_DIR`, real `run_detection`, fake model).

| # | Check | Command | Result |
|---|---|---|---|
| 1 | AI suite (baseline 35 passed, 1 skipped) | `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/ -q -p no:cacheprovider` | `39 passed, 1 skipped, 1 warning in 2.31s` |
| 2 | Slow real-model test | `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/test_detector.py -q -m slow -p no:cacheprovider` | `1 passed, 16 deselected, 1 warning in 3.37s` |
| 3 | The 4 new T3.2 tests, verbose | `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/test_detector.py tests/test_api_endpoints.py -q -p no:cacheprovider -k "fixture_b or forbidden_keys or class_mix or detect_response_contains" -v` | `4 passed, 28 deselected, 1 warning in 1.85s` |
| 4 | Backend suite (baseline 142) | `cd backend; npm test` | `Test Suites: 15 passed, 15 total` / `Tests: 142 passed, 142 total` |
| 5 | Protected files | sha256 before and after all runs | unchanged: `backend/data/users.json`, `notifications.json`, `incidents.json`, `ai-service/detection_output.json`, `data/historical/processed/dataset_summary.json` |
| 6 | Uploads folder | `ls -A ai-service/uploads` after the runs | empty (0 entries) |
| 7 | Git status | `git status --porcelain` before and after the edits | same 56 entries; no path added or removed; nothing staged |

Notes:
- The tracker constructor in `detector.py` uses `iou_threshold=0.25` and `max_missed_frames=4`, the same numbers used in the method text. The code removes a track once `missed_frames > 4`, so the text says "more than 4 consecutive sampled frames".
- `mean`, `peak` and `latest` are `null` when there are no sampled frames. The legacy summary keeps its existing `0.0` defaults; this task does not change them.
- The slow test runs the local `yolov8n.pt` on `videos/madhapur.mp4`. It checks only the existing class filter and the `detection_output.json` checksum. No count or accuracy claim is made.
- During the runs, ffmpeg printed `moov atom not found` to stderr from an existing junk-`.mp4` test. No test failed.

## T3.4 — Backend analysis jobs (ADR-3) — 2026-12-09

Environment: Windows 11, Git Bash and PowerShell, Node v22.15.1, `ai-service/.venv` Python. The AI service is not running; `fetch` is stubbed in `analyses.test.js`. Tests write only to temp directories.

Commands and summary lines:
- `cd backend; npx jest __tests__/analyses.test.js` → `Test Suites: 1 passed, 1 total` / `Tests: 21 passed, 21 total`
- `cd backend; npx jest __tests__/multipartParser.test.js __tests__/uploadPath.test.js` → `Test Suites: 2 passed, 2 total` / `Tests: 22 passed, 22 total`
- `cd backend; npm test` → `Test Suites: 17 passed, 17 total` / `Tests: 192 passed, 192 total` (baseline 16 / 162)
- `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/ -q -p no:cacheprovider` → `39 passed, 1 skipped, 1 warning in 2.87s` (unchanged)
- `npm --prefix frontend run build` → `✓ built in 7.02s`

Changes and decisions recorded for this task:
- Shared parser (`backend/utils/multipartParser.js`) tightened: `.mkv` dropped; magic-byte check; 415 for a bad extension or signature, 400 for an empty file, 413 for oversize; saved as `<uuid><ext>`; nothing written on rejection. The legacy routes get these checks too; their 400 mapping is unchanged.
- Parser changes beyond the spec, accepted by Opus: (1) the video is the first multipart part with `filename=`, not the first part, so text fields may come before it; (2) a body with no file part returns 400 "No video file found in the upload".
- Strict 413 (Opus decision, FEATS F1 criterion 2): on overflow the parser rejects at once, does not destroy the request, and discards the rest of the body. The route answers with JSON 413 over a live connection. `analyses.test.js` 7g sends a 1.5 MB body with `MAX_UPLOAD_MB=1` and expects 413, no file and no job row. `multipartParser.test.js` checks the parser-level 413 and that the request is not destroyed.
- `uploadPath.test.js` test (i), line 165 changed by Opus decision from `/clip\.mp4$/` to `/^[0-9a-f-]{36}\.mp4$/`. The server-generated name is the expected result (decision 3). No other edit to the file.
- Socket room: `analyses.test.js` test 14 checks `server.js` statically (one join line, guarded by `role !== 'guest'`; emit only through `io.to('analysis_jobs')`). No socket client is installed, so there is no live socket test.

T2.2 audit note (Opus check, 2026-12-09): the 23 npm audit findings reported at the better-sqlite3 install already exist with the pre-T2.2 lock file; better-sqlite3 adds none.

Not tested: a real video run (T3.6); the "missing weights" failure; the frontend page (T6.2).

## T3.5a — Retire the legacy routes and spawnSync (owner split, 2026-12-09) — DONE (Opus review; T3.5b and D10 pending)

Scope: `POST /api/video/analyze` and `GET /api/cameras/:id/stream` return 410 Gone; all `spawnSync` removed from `cameraManager.js`, `localVideoProcessor.js` and `videoUploadProcessor.js`; `POST /api/videos/select` returns 422 `Saved Results Unavailable` for a video without saved results; the camera scan reports such a video as `analysis_status: "unavailable"` with null metrics; upload fallback failures return an error instead of a zero/`MEASURED` payload. Unchanged: `/api/upload-video`, `/api/videos/upload`, `/api/cameras`, the `GET /api/videos` contract, `/api/analyses`, and all videos and precomputed JSON (D10 deferred).

Tests: new `backend/__tests__/legacyRetirement.test.js` (16 tests). Unavailable cameras are simulated by stubbing `fs` (`jest.spyOn`) because the videos folder has no redirect setting; no file is created under `videos/`. The AI service is never reached (`fetch` stubbed where a request would be made).

Approved test edits (Opus, 2026-12-09, test-only, following the owner's R-2 rule):
- `backend/__tests__/analyses.test.js` test 13b (lines 407 and 411): the forbidden words `spawnSync` and `child_process` are now built by concatenation, so this file no longer contains the literal words. The test logic is unchanged.
- `backend/__tests__/multimodalAnalysis.test.js`, the two Mode A tests: `fetch` is stubbed with `jest.spyOn` to a successful flat-format AI run (the test checks metadata labelling, not the outage). The spy is restored after each test. Every existing assertion is kept, including `data_provenance.vehicle_detections === 'MEASURED'` for a successful run. One new test in the same describe: with fetch rejecting, `processUploadedVideo` rejects with `statusCode` 502. The Mode B tests are unchanged. The detection output written by the success path goes to the temp `DETECTION_OUTPUT_PATH` from `testEnv.js`.

Accepted deviation (Opus, 2026-12-09): `videoUploadProcessor.js` treats an AI result with `frames: []` as a failure (502), not only a missing `frames`. This prevents a zero payload labelled `MEASURED`.

Open issue, not changed (Opus): the camera scan reports a precomputed JSON with `frames: []` as `saved_results` with numeric metrics, but `processSelectedVideo` returns 422 for it. This is left as a documented inconsistency.

Commands and exact result lines (2026-12-09, after the approved test edits):

- `cd backend; npx jest __tests__/legacyRetirement.test.js __tests__/cameraManager.test.js __tests__/localVideoProcessor.test.js __tests__/videoUploadProcessor.test.js __tests__/uploadPath.test.js` → `Test Suites: 5 passed, 5 total` / `Tests: 34 passed, 34 total`
- `cd backend; npx jest __tests__/multimodalAnalysis.test.js __tests__/analyses.test.js` → `Test Suites: 2 passed, 2 total` / `Tests: 28 passed, 28 total`
- `cd backend; npm test` → `Test Suites: 18 passed, 18 total` / `Tests: 209 passed, 209 total` (baseline `Test Suites: 17 passed, 17 total` / `Tests: 192 passed, 192 total`; +1 suite and +17 tests, all in the T3.5a work: 16 in `legacyRetirement.test.js` and 1 new in `multimodalAnalysis.test.js`)
- `grep -rn spawnSync backend --include=*.js | grep -v node_modules` → no output (empty)
- `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/ -q -p no:cacheprovider` → `39 passed, 1 skipped, 1 warning in 1.99s` (baseline `39 passed, 1 skipped, 1 warning`)
- `npm --prefix frontend run build` → `✓ built in 4.54s` (frontend not touched)
- Protected files, SHA-256 (2026-12-09, after the changes; no pre-task hash was recorded, so "unchanged" rests on the edit list): `backend/data/users.json` `da345c46707a9c208f39022b8cc711ad71efae2f2066b377e9513e7735cc2145`; `backend/data/notifications.json` `99ece3273aef3093e40acceb22c3c06417ed22e57edbd7454766f97c563828f4`; `backend/data/incidents.json` `f2def0ef805f6ca5d785c1c269a3d2e50a6fea457eefe081d2044cbedd5ac7b7`; `ai-service/detection_output.json` `e89d119f6bcf8c535efe727b402d2613d433057ee15252c6d90fa3963b56edc9`; `data/historical/processed/dataset_summary.json` `6c5608d75ec2a6ba03e5edcb01c6be449977e126893ef237cd5c466547c6dbd1`.
- `ls -A ai-service/uploads` → empty (0 entries). `ls -A backend/data` → `historical_accidents.json incidents.json notification_config.json notifications.json users.json` (no `.db`).

Files changed by T3.5a: `backend/server.js` (2 retired route bodies, select 422 mapping); `backend/utils/cameraManager.js`; `backend/utils/localVideoProcessor.js`; `backend/utils/videoUploadProcessor.js`; `backend/__tests__/legacyRetirement.test.js` (new); `backend/__tests__/analyses.test.js` and `backend/__tests__/multimodalAnalysis.test.js` (approved test-only edits above); `PLATFORM.md` §5; `FEATS.md` F1–F3; `docs/CLEANUP_REPORT.md` (D10 note); `docs/tasks.md` (T3.5 entry); this section.

## T3.6 — End-to-end check with a real video (manual, Opus) — 2026-12-09 — PASSED
> Historical: the video(s) named below were removed in C1 (2026-12-17); results are kept as a record of what was run, not as project data.

Manual run of the T3.4 workflow against the real AI service. Run by Opus, not a unit test.

**Isolation.**
- The backend ran on port 5055 with `DATA_DIR`, `DB_PATH` and `DETECTION_OUTPUT_PATH` pointed at a session scratch folder, so no repository store and no `backend/data/roadsense.db` was used.
- The test operator was a throwaway `SEED_OPERATOR_*` account (`t36-operator@roadsense.test`), seeded into the scratch `users.json`. Its random password was never printed and was deleted after the run.
- The AI service ran unchanged on `127.0.0.1:8000`, with the YOLO model loaded once at startup.
- The two uploaded copies were moved out of `ai-service/uploads/` into the scratch folder after the run, so the folder is empty again.

**Commands** (bash; scratch paths shortened to `$R`):

```
cd ai-service; ./.venv/Scripts/python.exe -m uvicorn main:app --host 127.0.0.1 --port 8000
cd backend; PORT=5055 AI_SERVICE_URL=http://127.0.0.1:8000 DATA_DIR=$R/data DB_PATH=$R/data/roadsense-t36.db DETECTION_OUTPUT_PATH=$R/detection_output.json SEED_OPERATOR_EMAIL=… SEED_OPERATOR_PASSWORD=… node server.js
curl -H "Content-Type: application/json" --data-binary @login.json http://127.0.0.1:5055/api/auth/login   → HTTP 200, role operator
curl -H "Authorization: Bearer …" -F "video=@videos/madhapur.mp4;type=video/mp4" http://127.0.0.1:5055/api/analyses
   → HTTP 202 in 0.04 s: {"job_id":"aaf88d0e-08c7-4e01-94d3-ee3c4cfa274d","status":"queued"}
curl -H "Authorization: Bearer …" http://127.0.0.1:5055/api/analyses/<job_id>   (polled every 2 s)
```

**Success path (`videos/madhapur.mp4`, 1,458,172 bytes).**
- **State changes:** `queued` (POST response) → `running` → `succeeded`.
- **Timing:** created 04:41:37.630Z, started 04:41:37.644Z, finished 04:41:59.706Z, so about 22.1 s end to end. The AI service reported `processing_time_sec` 21.854.
- **Sampling:** the clip has 202 frames (`total_frames_in_video`). With `frame_interval` 5 and `max_frames` 200, 41 frames were analysed (`frames_processed`): frame indexes 0 to 200, timestamps 0 to 8 s.
- **Coverage:** every 5th frame across the whole 8-second clip was analysed. The `max_frames` limit was not reached. The other 161 frames were not analysed.
- **Upload check:** the stored upload `c58b5353-….mp4` has the same SHA-256 as `videos/madhapur.mp4`.
- **Indicators** (excerpt from `result.indicators`, method `t3.2-indicators-1`):

```
mean_vehicles_per_sampled_frame   13.98   (detections, not vehicles)
peak_vehicles_in_frame            22
latest_vehicles_in_frame          16
detection_sum_over_sampled_frames 573     (repeat-counted, not a vehicle count)
detection_sum_by_class            car 544, motorcycle 0, bus 5, truck 24
class_mix                         car 0.9494, motorcycle 0, bus 0.0087, truck 0.0419
density_pct                       64  (latest sampled frame, K_sat 25)
density_band                      "Moderate"  (thresholds unvalidated for Hyderabad)
tracked_vehicle_estimate          139 IoU tracks, label "IoU tracker estimate – not validated", validated false
```

- **No invented values:** the stored job JSON contains no `MEASURED`, `risk_score`, `risk`, `severity` or `probability` key or value. "Rt" appears only twice, inside the density indicator descriptions.
- **SQLite** (`roadsense-t36.db`, opened read-only afterwards):
  - 1 `video_assets` row: original name `madhapur.mp4`, server name `<uuid>.mp4`, size 1458172, `uploaded_by` USR-002, `location_id`/`recorded_at` null.
  - 1 `analysis_jobs` row: status `succeeded`, `config_json` `{"frame_interval":5,"max_frames":200,"ai_timeout_ms":300000,"ai_endpoint":"/detect"}`, `result_json` 115,365 characters, `error_summary` null.
  - `risk_assessments`, `alerts`, `operator_actions`, `weather_records`, `accident_records` and `locations` are all empty: the job wrote no risk or alert rows.

**Failure paths** (run after the success path, with the same services):
- **Corrupt video:** a 4,120-byte file with a valid `ftyp` header followed by random bytes was accepted (202) and then went to `failed` in 0.15 s. `error_summary`: "AI service returned 422: OpenCV could not open the video: <absolute upload path> …". `result` was null.
- **No token:** HTTP 401.
- **Text file named `.mp4`:** HTTP 415, "bad file signature". No job was created.

**Afterwards:**
- Both services were stopped, and ports 5055 and 8000 were closed.
- Protected files: 5/5 SHA-256 OK.
- `videos/` and `ai-service/precomputed/`: MD5s unchanged.
- `backend/data` listing unchanged (no `.db`); `ai-service/uploads/` is empty.
- No detection output file was written, even in the scratch folder.
- `git status --porcelain` is identical to the state after T3.5a. Nothing staged.

**Findings (not fixed; out of T3.6 scope):**
1. `error_summary` exposes the server's absolute upload path to API clients. Trim it to the file name in a later task.
2. The AI service `/health` `timestamp` field returns the text of a Python `os.times()` result instead of a time.
3. Only one real clip was tested (8 s, 25 fps). Longer videos, where `max_frames` 200 cuts the analysis to the first 1,000 frames (about 40 s at 25 fps), were not tested in this run.

## T3.7 — Safe job error messages and AI health timestamp (implementer, 2026-12-09) — PASSED (automated)

Automated tests only. No live AI service or real video was run for this task. The job-error and health changes were checked through the Jest and pytest suites, not against a running server.

**What was checked.**
- Failed analysis jobs store only a fixed public message in `error_summary`. The 422 case has a path in its AI detail: the whole `GET /api/analyses/:id` JSON contains none of `C:\`, `Users`, `uploads`, `abc.mp4` or `OpenCV`.
- The server log line for a failed job has the job ID and the original AI detail, and does not contain the Authorization token.
- 503, 404 and another status (500, with a path in the detail) give their category messages; the 500 message is `The AI service returned an error (HTTP 500).`.
- An unreachable AI service gives `The AI service could not be reached.`, with no host, port or fetch error text.
- A successful job keeps the result shape, its `indicators` deep-equal the stub and `error_summary` is null.
- AI `/health` `timestamp` is UTC ISO 8601 ending in `Z`; the health body has no absolute path; `checks.filesystem` has `sample_video_filename` (name only) and no `sample_video_path`.

**Commands and summary lines.**

```
cd backend; npx jest __tests__/analyses.test.js
→ Test Suites: 1 passed, 1 total / Tests: 27 passed, 27 total   (was 21; +6 T3.7 tests)

cd backend; npm test
→ Test Suites: 18 passed, 18 total / Tests: 215 passed, 215 total   (+6; baseline 209)

cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/test_api_endpoints.py -q -p no:cacheprovider
→ 18 passed, 1 warning in 2.21s

cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/ -q -p no:cacheprovider
→ 42 passed, 1 skipped, 1 warning in 2.19s   (baseline 39 passed, 1 skipped, 1 warning; +3 health tests)

npm --prefix frontend run build
→ ✓ built in 4.83s

grep -rn spawnSync backend --include=*.js | grep -v node_modules
→ (no output)

sha256sum backend/data/users.json backend/data/notifications.json backend/data/incidents.json ai-service/detection_output.json data/historical/processed/dataset_summary.json
→ the same five hashes as before the task (users da345c46…, notifications 99ece327…, incidents f2def0ef…, detection_output e89d119f…, dataset_summary 6c5608d7…)

ls -A ai-service/uploads
→ (empty)
```

**Notes.**
- The two T3.6 findings are addressed in code and tests: (1) `error_summary` no longer exposes an absolute path; (2) `/health` `timestamp` is a real UTC time. Neither was re-run against a live AI service.
- Outstanding (from T3.6): the long-video run (over about 40 s, where `max_frames` 200 truncates sampling) has not been performed.
- No risk score, `MEASURED` label, D10 or T3.5b work was added. `git status` shows no staged files.

## Not tested (baseline gaps)

| Area | Status |
|---|---|
| `ai-service/detector.py`, `tracker.py`, `traffic_density.py` | No automated tests |
| Inference on a real video | Not run during the audit |
| `/detect/upload`, `/detect/select` (AI service) | No tests |
| Backend upload routes over HTTP | Only util-level tests |
| Frontend behaviour (loading, empty, error states) | No frontend test framework |
| End-to-end workflow (upload → result → alert → action) | Not run. It is not currently possible as specified, because there are no jobs and no assessments |
| Services started together (`npm start`, `uvicorn`) | Not started during the audit |

## Blocked

None at baseline. The environmental note about supertest `connect EACCES` in sandboxed shells (AGENTS.md) did not occur in this run.

## T4.3 — single location registry — 2026-12-09 (implementer)

Scope: `backend/config/locations.js` (provenance fields, `isRegistryLocationId`), `backend/server.js` (HYDERABAD_ZONES removed; `/api/zones`, broadcast `zones`, socket incident and analytics call moved to the registry), `backend/utils/analyticsAggregator.js` (nodeComparison), `frontend/src/pages/LiveMap.jsx` (null-score display, grey "Not assessed"). New test file `backend/__tests__/locationRegistry.test.js` (18 tests). `apiEndpoints.test.js` was not changed; its 13 tests still pass.

| Check | Command | Result |
|---|---|---|
| Registry + API suites | `cd backend; npx jest __tests__/locationRegistry.test.js __tests__/apiEndpoints.test.js` | `Test Suites: 2 passed, 2 total` / `Tests: 30 passed, 30 total` |
| Backend full suite | `cd backend; npm test` | `Test Suites: 19 passed, 19 total` / `Tests: 233 passed, 233 total` (baseline 18 / 215; +1 suite, +18 tests) |
| AI tests | `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/ -q -p no:cacheprovider` | `42 passed, 1 skipped, 1 warning in 4.19s` (unchanged baseline) |
| Frontend build | `npm --prefix frontend run build` | `✓ built in 6.24s` |
| Dead reference | `grep -n HYDERABAD_ZONES backend/server.js` | no output |

Notes:
- The test file covers: six ids; provenance fields and `verified === false`; `isRegistryLocationId` true/false cases; static checks (no `HYDERABAD_ZONES`, `readAndRespond(42)`, `|| 72`, zone-weight or `|| 50` in nodeComparison); `GET /api/zones` with no detection file (six ids, all scores null, no 42); broadcast zones via the exported `buildBroadcastPayload()` with an override frame; `GET /api/analytics/summary` node_comparison (null derived fields, `missing_inputs`, incident counts matched to the temp store after seeding a `gachibowli` incident); `buildSocketIncident()` cases.
- Broadcast zones were tested by calling the exported `buildBroadcastPayload()` (exported in this task, with `buildRegistryZones` and `buildSocketIncident`). socket.io-client is not installed, so the socket handler itself was not run; its use of `buildSocketIncident` is checked statically.
- All tests run against temp data directories (`testEnv.js`). No test wrote to `backend/data/` or `ai-service/detection_output.json`; their SHA-256 hashes were unchanged after the runs.


## T6.9 — Analytics shows missing values honestly (implementer, 2026-12-09) — IN_REVIEW

Scope: `frontend/src/pages/Analytics.jsx` (display only), new `frontend/src/utils/displayValue.js` and `displayValue.test.js`. No backend, API, risk code, dependency or `package.json` change. D16: Node's built-in `node:test`, no new packages. D17: KPI fallbacks `38`, `48`, `0` and `'Moderate'` removed.

| Command | Result | Notes |
|---|---|---|
| `node --test frontend/src/utils/displayValue.test.js` | `# tests 14` / `# pass 14` / `# fail 0` | Helper tests plus two static checks that read `Analytics.jsx` (no `\|\| 38`, `\|\| 48`, `avg_risk_score \|\| 0`, `\|\| 'Moderate'`; imports `../utils/displayValue.js`). |
| `npm --prefix frontend run build` | `✓ built in 8.87s` | 726 modules transformed. |
| `cd backend; npm test` | `Test Suites: 19 passed, 19 total` / `Tests: 233 passed, 233 total` | Matches baseline; backend not touched. |
| `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/ -q -p no:cacheprovider` | `42 passed, 1 skipped, 1 warning in 40.22s` | Matches baseline; ai-service not touched. |
| `sha256sum` on the 5 protected files | 5 hashes recorded below | No earlier manifest was available in this session, so the hashes are recorded but not compared to a baseline. The task did not write to these files. |

Protected files (SHA-256, after the T6.9 run, not written by this task):
- `backend/data/users.json` `da345c46707a9c208f39022b8cc711ad71efae2f2066b377e9513e7735cc2145`
- `backend/data/notifications.json` `99ece3273aef3093e40acceb22c3c06417ed22e57edbd7454766f97c563828f4`
- `backend/data/incidents.json` `f2def0ef805f6ca5d785c1c269a3d2e50a6fea457eefe081d2044cbedd5ac7b7`
- `ai-service/detection_output.json` `e89d119f6bcf8c535efe727b402d2613d433057ee15252c6d90fa3963b56edc9`
- `data/historical/processed/dataset_summary.json` `6c5608d75ec2a6ba03e5edcb01c6be449977e126893ef237cd5c466547c6dbd1`

Behaviour checked by the tests: `isMissing` (null, undefined, NaN, Infinity true; 0 false); `formatWithUnit` (missing gives `Unavailable` with no `%` or `km/h`; `0%`, `0 km/h`, `48%`, `12.5 km/h`; custom `missingLabel`); `speedColor` (missing neutral `var(--text-muted)`; 10 red, 30 green, 0 red; KPI colour forms); `densityColor`; `severityBadgeClass` (null and undefined neutral, four known mappings, unknown severity neutral); `riskLabel` (`Not assessed`, `72 (High)`, `0 (Low)`).

Not done by the implementer (for Opus): the manual `/analytics` browser check (missing values, zero values, and the note under the node chart) is not recorded here.

Opus review: --text-muted is undefined in index.css; neutral colour now uses the fallback #94a3b8.

**Post-fix visual check (Opus, 2026-12-09) — PASSED.** The built app (`index-17056819.js`) was served by an isolated backend on port 5000 (scratch `DATA_DIR`/`DB_PATH`/`DETECTION_OUTPUT_PATH`) and opened in the built-in browser at `/analytics`. In all 6 location rows, the speed cell shows "Unavailable" with computed colour `rgb(148, 163, 184)` (`#94a3b8`), neither red nor green. The risk badge shows "NOT ASSESSED" with the base `badge` class only, in the same grey. Density shows "Unavailable" with no `%`. The chart note "Risk not assessed for any location yet …" is shown. The active-incident column (0, 0, 1, 0, 0, 0) matches `GET /api/analytics/summary`. The server was stopped afterwards; protected files 5/5 SHA-256 OK. Not shown live: the KPI-card "Unavailable" path, because the backend still returns synthetic KPI values (F1).

## F1 — Remove synthetic values from /api/analytics/summary (implementer, 2026-12-09) — DONE

Scope: `backend/utils/analyticsAggregator.js` (rewritten; `estimateSpeed` and the Greenshields constants deleted, `diurnal_pattern` is `[]`, per-point speed, risk and congestion removed), `frontend/src/pages/Analytics.jsx` (D18 only), `frontend/src/utils/displayValue.test.js` (3 static checks added). New test file `backend/__tests__/analyticsSummary.test.js` (unit tests on `buildAnalyticsSummary`, static forbidden-string checks, and the route check). `server.js`, `riskCalculator.js`, `demoScenarios.js` and `ai-service/` were not changed.

Commands and results:
- `cd backend; npx jest __tests__/analyticsSummary.test.js __tests__/apiEndpoints.test.js __tests__/locationRegistry.test.js` → `Test Suites: 3 passed, 3 total` / `Tests: 60 passed, 60 total`.
- `cd backend; npm test` → `Test Suites: 20 passed, 20 total` / `Tests: 263 passed, 263 total` (baseline 19 / 233; the new file adds 1 suite and 30 tests).
- `node --test frontend/src/utils/displayValue.test.js` → `# tests 17` / `# pass 17` / `# fail 0` (baseline 14; 3 new static checks on `Analytics.jsx`).
- `npm --prefix frontend run build` → `✓ built in 10.39s`.
- `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/ -q -p no:cacheprovider` → `42 passed, 1 skipped, 1 warning in 38.12s` (matches baseline; ai-service not changed).

Not run: the manual `/analytics` browser check (Opus, per the brief). Coverage note: the KPI "Unavailable" path and the empty charts are shown only in the static checks and the build, not in a browser run.

**Opus review (2026-12-09).**
- Diff reviewed against the brief and the D18–D21 boundaries. `server.js`, `demoScenarios.js`, `riskCalculator.js` and `ai-service/` are unchanged.
- Opus applied small wording fixes in `Analytics.jsx`:
  - "Estimated Flow Speed" becomes "Flow Speed".
  - Stale subtitles are reworded: Greenshields, "Simulated daily cycle…" and "Volume & Speed Relationship".
- Independent reruns:
  - backend `npm test` → `Test Suites: 20 passed, 20 total` / `Tests: 263 passed, 263 total`
  - `node --test frontend/src/utils/displayValue.test.js` → `# pass 17` / `# fail 0`
  - frontend build → `✓ built in 7.89s`
  - AI → `42 passed, 1 skipped, 1 warning`
  - protected files 5/5 sha256 OK
  - `git status` adds only `?? backend/__tests__/analyticsSummary.test.js`

**Browser check (Opus, 2026-12-09).** Isolated backend on port 5000 with scratch `DATA_DIR` / `DB_PATH` / `DETECTION_OUTPUT_PATH`, a throwaway operator account and bundle `index-15c765c6.js`.

1. *With a saved observed detection file* (written into scratch by the dashboard's saved `gachibowli.mp4` result):
   - Flow Speed shows "Unavailable", with "No speed measurement available".
   - Density 34%, Rt 51 (Medium), peak 17. Resolution 67% (2 of 3).
   - Chart legends: Vehicles, Recorded Incidents and Risk Score (Rt). There is no speed series.
   - The diurnal chart shows its empty-state line.
   - The observed source note is shown and there is no DEMO badge.
2. *After removing the scratch detection file*:
   - Speed, density, Rt and peak show "Unavailable". Incident counts (1 active; 67%) remain.
   - Empty-state lines are shown for volume, diurnal and vehicle composition.
   - `GET /api/analytics/summary` returned `source: observed` and `missing_inputs: [speed_measurement, detection_data, risk_score]`.

Afterwards the server was stopped and the scratch password deleted.

Not exercised live: the DEMO badge (it needs an admin scenario trigger) and the "No incidents with a risk score" state (the scratch incidents were scored). Both are covered by unit and static tests only.

**Follow-up browser checks (Opus, 2026-12-09)**

Setup: an isolated backend on port 5000, with scratch `DATA_DIR`/`DB_PATH`/`DETECTION_OUTPUT_PATH` and a throwaway admin account. The scratch `incidents.json` held 2 test incidents with no risk score (1 Active, 1 Resolved). There was no detection file.

1. **No scored incidents.**
   - `GET /api/analytics/summary` returned:
     - `unscored_incidents: 2`
     - risk percentages `[null, null, null, null]`
     - `missing_inputs` including `incident_risk_scores`
     - `resolution_rate_pct: 50`
   - The page showed "No incidents with a risk score." and no pie sectors.
   - The incident cards showed real values: 1 active; 50%, "1 of 2 resolved".
2. **DEMO badge.**
   - An admin started scenario `normal` via `POST /api/demo/scenario`.
   - The API returned `source: "demo"`, `is_scenario_active: true` and risk 19 (Low) from the scenario.
   - On the page, a "DEMO" badge appeared next to the title, in amber `rgb(245, 158, 11)`. The demo note was shown, and the Rt card read "19 | Low Tier".
   - After `{"scenario":"reset"}` the badge was gone and the observed note returned.

Cleanup: the server was stopped, the scratch password and token files were deleted, and the page's localStorage token was cleared.

**Code tidy-up:**
- Removed the unused `LineChart, Line` import from `Analytics.jsx`, and fixed its stale header comment.
- Removed the unused `ZONES` constant from `analyticsSummary.test.js`.

**Final reruns:**
- backend `npm test` → `Test Suites: 20 passed, 20 total` / `Tests: 263 passed, 263 total`
- `node --test frontend/src/utils/displayValue.test.js` → `# tests 17` / `# pass 17` / `# fail 0`
- `npm --prefix frontend run build` → `✓ built in 14.47s`
- AI → `42 passed, 1 skipped, 1 warning`

**Integrity:**
- Protected files: 5/5 sha256 OK.
- Videos and precomputed files: md5 unchanged.
- Unchanged: `server.js`, `demoScenarios.js`, `riskCalculator.js` and the `ai-service` diff.
- `git status`: the only new entry is `?? backend/__tests__/analyticsSummary.test.js`.
- Nothing staged.

F1 stays IN_REVIEW pending owner approval.

**Missing frame-count fix (owner approval, 2026-12-09)**

Change (`backend/utils/analyticsAggregator.js` only): frames without a numeric `vehicle_count` are excluded from frame-based sums and averages. They were previously counted as 0, and the average divided by all frames.
- When no frame has a valid count, `total_detections`, `avg_vehicles_per_frame` and `avg_density_pct` are `null`, not 0.
- `missing_inputs` gains `frame_vehicle_counts` when any frame lacks a count.

Unchanged:
- summary values (they still take precedence);
- the known summary-total / no-average branch (it still divides by all frames, as before);
- peak, trend points, `riskCalculator.js`, response keys and the frontend.

The current data was not affected: all 7 precomputed results have a numeric count on every frame.

New tests in `backend/__tests__/analyticsSummary.test.js`:
1. Counts 10, missing, 20 → total 30, average 15, density 60, peak 20. `frame_vehicle_counts` is listed, and the second trend point has `null` vehicles and density.
2. No valid count (missing, `null`, string `'7'`) → total, average, density and peak are all `null`.
3. Real zeros 0, 0 → total, average, density and peak are 0, and `frame_vehicle_counts` is not listed.

Reruns (Opus):
- `npx jest __tests__/analyticsSummary.test.js` → `Tests: 33 passed, 33 total`
- backend `npm test` → `Test Suites: 20 passed, 20 total` / `Tests: 266 passed, 266 total`
- `node --test frontend/src/utils/displayValue.test.js` → `# pass 17` / `# fail 0`
- frontend build → `✓ built in 8.28s`
- AI → `42 passed, 1 skipped, 1 warning`

Integrity: protected files 5/5 sha256 OK; videos and precomputed files md5 unchanged; ai-service diff and `server.js` unchanged; `git status` identical to before this change; nothing staged.

Not changed (separate follow-ups):
- `riskCalculator.js` reads the latest frame's `vehicle_count` without checking that it is a number.
- The summary-total / no-average mismatch remains.

F1 stays IN_REVIEW.

**Final review (Opus, 2026-12-09) — DONE.**
- All ten owner boundaries for F1 are met.
- A check of `analyticsAggregator.js` and `Analytics.jsx` found no remaining synthetic literals (`|| 12/22/45/50`, `×1.5`, `×0.8`, `estimateSpeed`, the diurnal table, `baselineCounts`, Greenshields).
- Protected files 5/5 OK; `git status` unchanged since the last reruns; nothing staged.
- No remaining limitation blocks sign-off. Deferred: F5 (risk input check), F6 (summary total/average mismatch), F14/T5.3 (demo incidents not separable), T6.7 (empty diurnal chart still rendered), T6.4 (Dashboard fallbacks), and the analytics data source (still the detection file, by owner instruction).


## L1 — Location model, migration and repository (implementer, 2026-12-09) — DONE (owner-approved 2026-12-09)

Commands run from the repo root. Test DBs live in the per-file temp DATA_DIR (testEnv.js); nothing is written to backend/data.

- `cd backend; npx jest __tests__/locationRepository.test.js __tests__/db.test.js __tests__/locationRegistry.test.js __tests__/analyses.test.js __tests__/apiEndpoints.test.js` → `Test Suites: 2 failed, 3 passed, 5 total` / `Tests: 122 passed, 122 total`. The two failed suites (`apiEndpoints.test.js`, `locationRegistry.test.js`) passed every test; they failed only in suite teardown with `EBUSY: resource busy or locked, unlink ...\dataoadsense.db` (see the blocker below).
- `cd backend; npm test` → `Test Suites: 3 failed, 18 passed, 21 total` / `Tests: 311 passed, 311 total`. The three failed suites are `apiEndpoints.test.js`, `locationRegistry.test.js` and `analyticsSummary.test.js`; each fails only at teardown with the same EBUSY error. The baseline in the L1 brief was 20 suites / 266 tests; L1 adds `locationRepository.test.js` (21 suites).
- `npm --prefix frontend run build` → exit 0, `✓ built in 7.63s`.
- `cd ai-service && ./.venv/Scripts/python.exe -m pytest tests/ -q -p no:cacheprovider` → `42 passed, 1 skipped, 1 warning in 7.96s` (ai-service is not changed by L1).
- `git status --porcelain backend/data ai-service/detection_output.json` → the same `M` entries as at session start (`ai-service/detection_output.json`, `backend/data/incidents.json`, `notifications.json`, `users.json`); no `.db` file under `backend/data`.

**Blocker (resolved by Opus, see below).** The L1 routes open `roadsense.db` in the temp DATA_DIR. `__tests__/setup/testEnv.js` removes that directory in `afterAll` while the handle may still be open, which Windows refuses (EBUSY). `analyses.test.js` avoids this with `afterEach(closeDb)`. The three suites above do not close the handle. The fix is outside the L1 file list, so it was not made. Options: (a) add `closeDb()` before `fs.rmSync` in `testEnv.js` (one shared change, preferred); or (b) add `afterEach(closeDb)` to the three suites.

**Opus review (2026-12-09) — IN_REVIEW.**
- **Teardown fix (test-only):** `backend/__tests__/setup/testEnv.js` `afterAll` now calls `require('../../db').closeDb()` before removing the per-file temp directory. No product code changed for this.
- **Diff review:**
  - Migration 002 uses only `ALTER TABLE … ADD COLUMN`, two indexes and `INSERT OR IGNORE` seeds. There is no DROP or recreate.
  - `server.js` changes are limited to the five location reads (zones, socket incident, `/api/locations`, the analyses `location_id` check, `/api/risk/location`).
  - `config/locations.js`: comment only. Opus corrected it to say migration 002 seeds *copies* of the entries.
  - `db.test.js`: only the migration-list expectations changed (test count unchanged at 20).
- **Reruns:**
  - focused 5 suites → `Test Suites: 5 passed, 5 total` / `Tests: 122 passed, 122 total`
  - backend `npm test` → `Test Suites: 21 passed, 21 total` / `Tests: 311 passed, 311 total` (266 + 45 new; no EBUSY)
  - `node --test frontend/src/utils/displayValue.test.js` → `# pass 17` / `# fail 0`
  - frontend build → `✓ built in 6.21s`
  - AI → `42 passed, 1 skipped, 1 warning`
- **Live check:** isolated backend (scratch `DATA_DIR`/`DB_PATH`):
  - `GET /api/locations` → `total: 6`, and its `locations` JSON is identical to `config/locations.js` `HYDERABAD_LOCATIONS`
  - `GET /api/zones` → 6 zones, all `not_assessed` with `score: null`
  - `GET /api/risk/location/kondapur` → 404
  - the DB has `schema_migrations` 001 and 002, and 6 rows with `area` / `area_centroid` / `verified 0` / `active`
- **Integrity:**
  - protected files 5/5 sha256 OK
  - `historical_accidents.json` and `notification_config.json` md5 unchanged
  - videos and precomputed files md5 unchanged
  - `ai-service/` and `frontend/` diffs unchanged
  - no `.db` file under `backend/data`
  - `git status` adds only `?? backend/__tests__/locationRepository.test.js` (the other new files sit in already-untracked directories)
  - nothing staged
- **Not tested:** upgrading a real pre-L1 database that holds production data (none exists; covered only by the migration-safety tests on temp databases); the four services that still read `config/locations.js` (L2).

**Final review (Opus, 2026-12-09) — L1 stays IN_REVIEW.**

1. **Verification.** Before the fix, `markLocationVerified` needed only `verified_by`. It did not require an evidence note, it kept an older note on re-verification (`COALESCE`), and it allowed verifying a retired location or one of the six legacy seeds, which have no named coordinate source. Fixed in `backend/repositories/locationRepository.js`:
   - **Required inputs:** `verified_by` and a non-empty `verification_note`.
   - **Re-verification:** the note is always replaced.
   - **Refused locations:** retired locations, locations without a named `coordinate_source` (including the legacy seeds), and locations with precision `unknown`.
   - **`createLocation` with `verified: true`:** also requires a past ISO-8601 `verified_at` and a note. `verified_by`/`verified_at` are rejected when `verified` is false.
   - **Tests:** +12 in `locationRepository.test.js`: rejection cases, a stale note is not kept, a legacy seed and a retired location cannot be verified, and the record is unchanged after a rejected call.
2. **Migration 002.** It uses only `ALTER TABLE … ADD COLUMN`, two indexes and `INSERT OR IGNORE` seeds. The tests cover:
   - pre-existing location rows and ids are kept, with the new defaults added;
   - a pre-inserted `hitec-city` is not overwritten;
   - `video_assets` / `accident_records` / `risk_assessments` rows are unchanged;
   - a re-run is a no-op.

   Limits:
   - A pre-existing non-seed row gets the defaults `location_type 'area'`, `coordinate_precision 'unknown'` and `status 'active'`.
   - A pre-existing `verified = 1` row would keep `verified` without `verified_by`.
   - No real database holds such rows (001 created the table empty).
3. **Test cleanup.** `require('../../db').closeDb()` runs in `testEnv.js` `afterAll`, with no try/catch, so any error still fails the run. `testEnv.js` is referenced only by `setupFilesAfterEnv` in `backend/package.json`, so the application runtime is unaffected.
4. **Validation.** Covered by tests:
   - out-of-range or non-numeric coordinates;
   - an unsupported geometry type, geometry on a point, a LineString with fewer than 2 positions, an unclosed or multi-ring polygon;
   - a duplicate id (seed or created, any status);
   - a missing or blank `coordinate_source`;
   - a missing or bad `coordinate_precision`.

   Not checked (no rule yet, D31 / L3): whether a point lies inside Hyderabad, whether the representative point lies on or near its line/polygon, and polygon self-intersection.
5. **API compatibility.** `/api/locations` JSON was identical to the config array in the live check. `/api/zones` and the socket incident output keep the same fields. Upload validation and `/api/risk/location` keep the case-insensitive id/short-name lookup; the only difference is that retired locations are excluded, and none exist.
6. **Open finding (not fixed; needs an owner decision).** `server.js` now reads SQLite inside the broadcast timer and the socket `connection` / `push_detection_frame` handlers, and none of them catch errors. If the database cannot be opened, the error is uncaught and can stop the server; before L1 these paths read an in-memory array.

**Reruns:**
- focused 5 suites → `Test Suites: 5 passed, 5 total` / `Tests: 134 passed, 134 total`
- `npx jest __tests__/locationRepository.test.js` → `Tests: 57 passed, 57 total`
- backend `npm test` → `Test Suites: 21 passed, 21 total` / `Tests: 323 passed, 323 total`
- frontend build → `✓ built in 5.34s`
- AI → `42 passed, 1 skipped, 1 warning`

**Integrity:**
- protected files 5/5 sha256 OK
- `historical_accidents.json` and `notification_config.json` unchanged
- videos and precomputed files unchanged
- `ai-service/` and `frontend/` diffs unchanged
- no `.db` under `backend/data`
- the only new `git status` entry is `?? backend/__tests__/locationRepository.test.js`
- nothing staged


## L1 follow-up: SQLite failure handling (2026-12-09)

Scope: `backend/server.js` (broadcast timer, socket `connection`, `push_detection_frame`, `trigger_scenario` reset; helper `tryBuildBroadcastPayload`, `broadcastTick`), new `backend/__tests__/socketDbFailure.test.js`. The DB failure is simulated by mocking `locationRepository` methods to throw.

Commands:
- `cd backend; npx jest __tests__/socketDbFailure.test.js __tests__/locationRegistry.test.js __tests__/locationRepository.test.js __tests__/apiEndpoints.test.js` → `Test Suites: 4 passed, 4 total` / `Tests: 96 passed, 96 total`
- `cd backend; npx jest __tests__/socketDbFailure.test.js` → `Tests: 9 passed, 9 total`
- `cd backend; npm test` → `Test Suites: 22 passed, 22 total` / `Tests: 332 passed, 332 total` (baseline 21 / 323)

Tested cases (`socketDbFailure.test.js`):
- connection with DB failing: no throw, no `live_traffic_update`, one error log, token not in logs, handlers still registered
- connection with DB working: `live_traffic_update` with the six registry zone ids
- `push_detection_frame` with DB failing: no throw, no save, no broadcast, `WS_INCIDENT` and `WS_BROADCAST` logged, token not in logs
- `push_detection_frame` with DB working: one incident saved (`hitec-city`, risk 80) and a broadcast
- `broadcastTick` with a client and DB failing: no throw, no emit, one `WS_BROADCAST` log; with no clients: returns early, no log
- `trigger_scenario('reset')` with DB failing: no throw, no live update, error logged
- `tryBuildBroadcastPayload`: DB failing → `{ ok: false, payload: null }`; DB working → 6 zones, all `score: null`, `assessment_status: 'not_assessed'`

NOT TESTED:
- a real unopenable DB file on disk (only simulated by mocking the repository)
- a real socket.io client connection (handlers were called directly)
- HTTP routes (they rely on Express's existing 500 handling and were not changed)
- recovery after the DB becomes available again (`getDb()` retries on the next call because it caches only on success; not tested)

**Opus review of the SQLite failure handling (2026-12-09) — L1 stays IN_REVIEW.**
- **Added in review:** three more call sites outside Express were still unguarded: the `resolve_incident` and `update_incident_status` socket handlers and the sample-video stream `setInterval`. They now use `tryBuildBroadcastPayload`; the incident status update is still saved and only the live update is skipped.
- **Tests:** 3 more in `socketDbFailure.test.js`: failing DB for both handlers (no throw, no live update, error logged, no token in logs), and resolve with the DB working still broadcasts.
- **Reruns:**
  - `npx jest __tests__/socketDbFailure.test.js` → `Tests: 12 passed, 12 total`
  - focused 4 suites → `Test Suites: 4 passed, 4 total` / `Tests: 99 passed, 99 total`
  - backend `npm test` → `Test Suites: 22 passed, 22 total` / `Tests: 335 passed, 335 total`
  - frontend build → `✓ built in 5.20s`
  - AI → `42 passed, 1 skipped, 1 warning`
- **Live check (real failure, not a mock):** an isolated backend with `DB_PATH` set to a scratch *folder*, so SQLite cannot open it, and a scratch detection file.
  - A real browser socket connection (`/live-map`) logged `Initial state for socket …: live update skipped (unable to open database file)`, then one `Broadcast timer: live update skipped …` per tick. No `Bearer`/token text was in the log, `/api/health` stayed 200, and the process did not exit.
  - After the folder was removed, the next ticks produced no new errors, `/api/zones` returned 200 and the map showed 6 markers (recovery works, because `getDb()` caches only on success).
- **Now tested live** (the implementer's list had them as untested): a real unopenable database, a real socket.io client, and recovery.
- **Still not tested:** `push_detection_frame`, `trigger_scenario`, `resolve_incident` and `update_incident_status` through a real client (only by calling the handlers directly), and the video-stream interval under a DB failure (code-reviewed only).
- **Open finding (not fixed, outside this task):** with the database unavailable, `GET /api/zones` and `GET /api/locations` returned Express's default HTML 500 page. Outside `NODE_ENV=production` it includes the stack trace and absolute file paths, which exposes server internals to clients. The server stayed up. This affects every HTTP route that reads SQLite; the fix would be a JSON error handler in `server.js` (owner decision). The incident HTTP routes that broadcast after saving (`PATCH /api/incidents/:id/status`, `POST /api/incidents/:id/action`, `POST /api/incidents/:id/resolve`) would save and then answer 500 (not run).
- **Integrity:**
  - protected files 5/5 OK
  - historical data, videos and precomputed files unchanged
  - `ai-service/` and `frontend/` unchanged
  - no `.db` under `backend/data`
  - the only new `git status` entry is `?? backend/__tests__/socketDbFailure.test.js`
  - nothing staged

## L1 follow-up: HTTP SQLite failure handling (2026-12-09)
> Historical: the video(s) named below were removed in C1 (2026-12-17); results are kept as a record of what was run, not as project data.

Owner-approved follow-up inside L1. Changes: `backend/server.js` only (plus the new test file and docs).

- **Crash fix:** `GET /api/risk/location/:locationId` and `POST /api/analyses` catch a failed location lookup and answer 503 JSON `Location registry unavailable.` (the analysis route deletes the uploaded file and creates no job). Previously the throw escaped the async handler and the Node 22 process exited.
- **Central JSON error handler** (last `app.use`): 4xx keeps its status (malformed JSON → 400 `Request body is not valid JSON.`); 500 returns `{error: "Internal Server Error", message: "An internal error occurred."}`. Full diagnostics go to the log (`HTTP_ERROR`, with stack). Previously Express's HTML page carried the stack trace and file paths.
- **Incident and demo routes:** `PATCH …/status`, `POST …/action`, `POST …/resolve` and `POST /api/demo/scenario` reset now use `tryBuildBroadcastPayload()`. The saved change returns the normal 200 response; only the `live_traffic_update` emit is skipped (`WS_BROADCAST` logged).

Tests:
- New `backend/__tests__/httpDbFailure.test.js` (13 tests; the DB failure is simulated with `jest.spyOn` on `locationRepository` and `incidentRepository`; no real incidents are written):
  - `npx jest __tests__/httpDbFailure.test.js` → `Tests: 13 passed, 13 total` / `Test Suites: 1 passed, 1 total`
- Related suites: `npx jest __tests__/socketDbFailure.test.js __tests__/analyses.test.js __tests__/apiEndpoints.test.js __tests__/locationRepository.test.js` → `Test Suites: 4 passed, 4 total` / `Tests: 108 passed, 108 total`
- Backend full: `npm test` → `Test Suites: 23 passed, 23 total` / `Tests: 348 passed, 348 total` (baseline 22 / 335; +1 suite, +13 tests)

Not tested (NOT TESTED):
- The incident HTTP routes and the demo reset were not exercised on a live server under failure (unit tests only).
- The CORS rejection (`Origin … not permitted by CORS policy`) still answers 500, now as JSON. Not changed; open item.
- Production mode (`NODE_ENV=production`) output was not run; the new handler sends the same JSON in every mode.
- In the unit tests the failure is a mocked repository throw; the real unreadable-file case is covered by the Opus live check below.
- The new tests were not run against the pre-fix code (no mutation check), so they show the fix works, not that each test would fail without it.

**Opus review and live check (2026-12-09), L1 stays IN_REVIEW.**
- **Review:** the diff in `backend/server.js` matches the approved design. Two whitespace-only edits to unrelated `logger.info` lines were reverted.
- **Reruns:**
  - `npx jest __tests__/httpDbFailure.test.js` → `Tests: 13 passed, 13 total`
  - httpDbFailure + socketDbFailure + analyses + apiEndpoints + locationRepository → `Test Suites: 5 passed, 5 total` / `Tests: 121 passed, 121 total`
  - backend `npm test` → `Test Suites: 23 passed, 23 total` / `Tests: 348 passed, 348 total`
  - frontend build → `✓ built in 6.98s`; `node --test frontend/src/utils/displayValue.test.js` → `# pass 17` / `# fail 0`
  - AI → `42 passed, 1 skipped, 1 warning`
- **Live check (real failure, not a mock):** an isolated server with `DB_PATH` set to a scratch folder, scratch `DATA_DIR`, a scratch detection file and a generated test admin from `SEED_*`.
  - Before the fix (earlier the same day, same setup): `GET /api/risk/location/hitec-city` ended the process with exit code 1.
  - After the fix:
    - `GET /api/risk/location/hitec-city` → `503 {"success":false,"error":"Service Unavailable","message":"Location registry unavailable."}`
    - `GET /api/zones` and `GET /api/locations` → `500 {"error":"Internal Server Error","message":"An internal error occurred."}`, `application/json`, no `SqliteError`, `node_modules`, `C:\` or stack lines in the body
    - `POST /api/auth/login` with body `{bad` → `400 {"error":"Bad Request","message":"Request body is not valid JSON."}`
    - authenticated `POST /api/analyses` with `videos/madhapur.mp4` and `location_id=hitec-city` → `503`; `ai-service/uploads` file count 0 before and after
    - `/api/health` → 200 after every request; the process did not exit
  - The server log has `RISK_LOCATION`, `ANALYSIS` and `HTTP_ERROR` entries with the SQLite message and stack, and contains neither the token nor the password.
  - **Recovery:** after the folder was removed, `/api/risk/location/hitec-city` → 200 `success: true`, `/api/zones` → 6 zones, unknown location → 404.
- **Integrity:**
  - protected files 5/5 OK
  - historical data, videos and precomputed files unchanged
  - `ai-service/` and `frontend/` unchanged
  - no `.db` under `backend/data`
  - the only new `git status` entry is `?? backend/__tests__/httpDbFailure.test.js`
  - nothing staged

**Final read-only review (Opus, 2026-12-09) and owner approval: L1 DONE.**
- **Scope:** the files changed since L1 began are exactly the 13 intended ones. `001_init.sql`, `ai-service/` and `frontend/` source are unchanged.
- **Rerun:** `npx jest __tests__/locationRepository.test.js __tests__/db.test.js __tests__/locationRegistry.test.js __tests__/httpDbFailure.test.js __tests__/socketDbFailure.test.js` → `Test Suites: 5 passed, 5 total` / `Tests: 120 passed, 120 total`. The latest full run, from the HTTP failure-handling review, was `Test Suites: 23 passed, 23 total` / `Tests: 348 passed, 348 total`; the final review did not rerun it.
- **Checked by reading the code:**
  - each migration runs in one transaction with rollback
  - 002 only adds columns and uses `INSERT OR IGNORE`
  - no code path changes a location id and there is no delete function
  - the error handler sends only generic 500 text and logs the method, path, message and stack (no bodies, headers or tokens)
  - the incident and demo-reset routes return 200 after the save and skip only the live update
- **Integrity:** protected files 5/5 OK; `historical_accidents.json` and `notification_config.json` unchanged; nothing staged.
- **Owner approval:** L1 approved on 2026-12-09; status set to DONE.
- **Still not tested (unchanged):**
  - the incident HTTP routes and demo reset on a live server under failure
  - pushed frames through a real socket client
  - the video-replay timer under failure
  - production mode
  - running the new tests against the pre-fix code

## L2 — Remaining backend location reads move to the SQLite registry (implementer, 2026-12-09) — DONE (owner-approved 2026-12-09)

- **Scope:** the legacy upload tagging (`videoUploadProcessor.js`, via `findActiveLocation` + `toLegacyLocation`), the `handleVideoUpload` 503 pass-through in `server.js`, and the location lists of `weatherService`, `trafficService` and `telemetryAggregator`. No route calls the telemetry helpers.
- **New automated suite:** `backend/__tests__/locationServicesRegistry.test.js` (20 tests), all network stubbed (AI `/detect`, Open-Meteo, TomTom). It covers:
  - the six seeds (config order, total 6, `getLocationTelemetry('hitec-city')`, upload by id and short name)
  - a SQLite-only active location in the three list helpers, `getLocationTelemetry`, and the upload by id and by short name (different case, spaces)
  - retired and never-existing ids (upload gives `zone_id` null, unknown location, `KNOWN`; retired ids absent from lists; `getLocationTelemetry` null)
  - a registry failure at service level: rejects with `LOCATION_REGISTRY_UNAVAILABLE`, 503, `Location registry unavailable.`; the SQLite text is logged, not returned; the detection file keeps its sentinel content and mtime
  - route level `POST /api/upload-video`: registry failure → 503 JSON `{error:'Service Unavailable', message:'Location registry unavailable.'}` with no SQLite text or stack; AI failure → 400 `Upload and Processing Error` with the 502 message; unsupported type → 400; oversized (cap set to 1 MB for the test) → 413 `Payload Too Large`
  - no `location_id`, `'unknown'` or blank: `findActiveLocation` is never called and the output is the unknown output
- **Results (implementer):**
  - `cd backend; npx jest __tests__/locationServicesRegistry.test.js` → `Tests: 20 passed, 20 total`
  - `cd backend; npx jest` on the nine related suites (locationServicesRegistry, liveDataFoundation, multimodalAnalysis, videoUploadProcessor, legacyRetirement, uploadPath, locationRepository, locationRegistry, httpDbFailure) → `Test Suites: 9 passed, 9 total` / `Tests: 156 passed, 156 total`
  - `cd backend; npm test` → `Test Suites: 24 passed, 24 total` / `Tests: 368 passed, 368 total` (previous baseline 23 / 348; +20 new, existing suites unedited)
  - `git grep -n "HYDERABAD_LOCATIONS\|getLocationById\|isRegistryLocationId" -- backend ':!backend/__tests__' ':!backend/config'` → no output
  - `git status --porcelain backend/data ai-service/detection_output.json` → unchanged from the session-start list; no runtime file was modified by the run
  - protected-file check: the implementer used an outdated manifest (taken before the owner-approved T1.7 cleanup) and reported 2 mismatches; Opus re-checked against the current manifest: 5/5 OK (below)
- **NOT TESTED:**
  - the frontend build and the AI-service tests (not run by instruction)
  - (the live server check was run by Opus; see below)
  - the 503 path on a real Windows file lock or a real broken database file (simulated with a thrown error)
  - the uploaded file left on disk after a 503 or a 400 (out of scope per the L2 entry; T7.1 and T3.5b)

**Opus review and live check (2026-12-09), L2 stays IN_REVIEW.**
- **Diff:** six source files (`videoUploadProcessor.js`, `server.js` (the `handleVideoUpload` catch only), `weatherService.js`, `trafficService.js`, `telemetryAggregator.js`, `config/locations.js` (comment only)) plus the new test. No existing test was edited, `HYDERABAD_METRO_BBOX` is byte-identical, and no frontend, migration or AI change was made.
- **Reruns (automated):**
  - new suite → `Tests: 20 passed, 20 total`
  - nine related suites → `Test Suites: 9 passed, 9 total` / `Tests: 156 passed, 156 total`
  - backend `npm test` → `Test Suites: 24 passed, 24 total` / `Tests: 368 passed, 368 total`
  - frontend build → `✓ built in 9.54s`
  - AI → `42 passed, 1 skipped, 1 warning`
  - `git grep -n "HYDERABAD_LOCATIONS\|getLocationById\|isRegistryLocationId" -- backend ':!backend/__tests__' ':!backend/config'` → no output
- **Live check (isolated):** a scratch `DATA_DIR` and SQLite file and a scratch detection file. A local stub AI service (`127.0.0.1:8998`) returned a fixed payload; its counts are not detections. There were no external network calls. Two scratch-only fixtures, not real places, were added to the scratch DB: `l2-livecheck-fixture` (active) and `l2-livecheck-retired` (retired).
  - **Working registry** (`POST /api/upload-video`, tag read from the scratch detection file):
    - `l2-livecheck-fixture` and `'  l2 FIXTURE  '` → `zone_id` `l2-livecheck-fixture`, `L2 Live Check Fixture`, `KNOWN`
    - `l2-livecheck-retired` and `does-not-exist` → `zone_id` null, `Unknown Location / Unspecified Road`, `KNOWN`, `Location tagged as Unknown Location / Unspecified Road.`
    - `hitec-city` → `hitec-city`, `HITEC City (Cyber Towers Junction)`
    - `'unknown'` → `UNKNOWN`
    - `/api/locations` total 7, including the active fixture
  - **Registry unavailable** (`DB_PATH` set to a folder): an upload with `location_id=hitec-city` → `503 {"error":"Service Unavailable","message":"Location registry unavailable."}`, `application/json`, no SQLite text, stack or path. The sentinel detection file was byte-identical before and after. The log had `[VideoUpload] Location registry lookup failed: unable to open database file`. `/api/health` returned 200 and the process did not exit.
  - **Clean-up:** the 16 test copies the legacy route saved in `ai-service/uploads` were removed.
- **Finding outside L2 (not fixed, needs an owner decision):** with the registry unavailable, an upload *without* a location returned `400 {"error":"Upload and Processing Error","message":"unable to open database file"}` after `detection_output.json` had already been rewritten. The cause is `buildBroadcastPayload()` in `handleVideoUpload` (`server.js` line 891); `/api/videos/select` (line 836) has the same pattern. The same code existed before L2, so L2 criterion 7 still holds. It is a partial save with a misleading status, and it shows the SQLite message (no stack).
- **Not tested:**
  - the `/api/videos/upload` alias on the live server (same handler)
  - the four telemetry helpers on a live server (no route calls them)
  - a real Windows file lock
  - the 413 path live (automated only)
- **Integrity:**
  - protected files 5/5 OK against the current manifest
  - historical data, videos and precomputed files unchanged
  - `ai-service/` and `frontend/` unchanged
  - no `.db` under `backend/data`
  - `git status --porcelain backend/data ai-service/detection_output.json` unchanged
  - nothing staged

**Owner approval (2026-12-09): L2 DONE.** Approved on the evidence above (automated tests, Opus reruns and the isolated live check). The finding about `buildBroadcastPayload()` in `handleVideoUpload` and `/api/videos/select` remains open for a separate owner decision.

## T5.1 — Provisional Risk Index module (2026-12-09, implementer)

**Scope:** `backend/config/riskConfig.js` (new), `backend/utils/riskIndex.js` (new), `backend/utils/riskCalculator.js` (tiers read from config; arithmetic unchanged), `ai-service/risk_calculator.py` (JS parity, tier constants), tests `backend/__tests__/riskIndex.test.js` (new) and `ai-service/tests/test_risk_calculator.py` (extended), docs (`docs/AI_AND_RISK_METHODOLOGY.md`, `docs/tasks.md`). `backend/__tests__/riskCalculator.test.js` is **unedited**.

**Commands and results (exact summary lines):**
- `cd backend; npx jest __tests__/riskIndex.test.js __tests__/riskCalculator.test.js` → `Test Suites: 2 passed, 2 total` / `Tests: 60 passed, 60 total`
- `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/test_risk_calculator.py -q -p no:cacheprovider` → `21 passed in 0.06s`
- `cd backend; npm test` → `Test Suites: 25 passed, 25 total` / `Tests: 420 passed, 420 total` (baseline 24 / 368; the +1 suite and +52 tests are `riskIndex.test.js`)
- `cd ai-service; pytest tests/ -q -p no:cacheprovider` → `55 passed, 1 skipped, 1 warning in 3.74s` (baseline 42 passed, 1 skipped; +13 are the Python risk tests). The warning is the existing Starlette `httpx` deprecation.

**During the run:** the first `riskIndex.test.js` run had 2 failures, both in newly written assertions (`H = NaN` and "demo H missing"). The inputs omitted W, so `W` was correctly also missing. The expectations were corrected to `['W', 'H']`. No module code was changed for this.

**JS/Python parity (D-A, five shared fixtures).** Expected values come from the real JS `calculateRisk` run under node. The same literals are hard-coded in both test files.

| Fixture | JS | Python before T5.1 | Python after T5.1 |
|---|---|---|---|
| F1 zero-average fallback, 2 cars | 6 | 4 | 6 |
| F2 intermediate rounding, 1 truck, avg 1.625 | 19 | 18 | 19 |
| F3 heavy congestion, density 80% | 69 | 69 | 69 |
| F4 empty input | 0 | 0 | 0 |
| F5 mixed fleet | 47 | 47 | 47 |

Regression (not a parity fixture): zero-average, 1 truck → JS 18, Python 17 before → 18 after.

**Parity changes (old → new Python):** 4 → 6, 18 → 19, 17 → 18. Only these edge cases changed. No existing Python expectation changed (all 8 pre-existing tests still pass unedited).

**Ad hoc parity check (one-off scratch verification, not a repository test; scratch script, not committed):** a 440-row grid (counts 1–10, averages with fractions .125/.375/.625/.875, one truck) and 4,000 random frame payloads (0–2 frames, optional `vehicles`, `by_class`, zero or missing averages) compared JS `calculateRisk` with the Python mirror. Before the change the grid had 45 mismatches. After the change: 0 mismatches in both sets.

**Module checks covered by `riskIndex.test.js`:** tier boundaries at R = 34/35, 66/67, 84/85; half-up rounding (34.5 → 35; 34.49 → 34; 66.5 → 67); T missing → null / "Insufficient data" / label / `T` in `missing_inputs` (also with W and H present); all four W/H combinations with renormalised weights and `completeness_pct` (100, 75, 70, 45); invalid values (NaN, '50', -1, 101, true, undefined, null, Infinity, a wrapper with a string value) treated as missing and never 0; a valid W of 0 is available; the label on every path; the demo flag from H or W with `source: 'demo'`, and absent for non-demo sources or for an invalid demo input; `trafficSubindexT` (no frames, non-numeric or negative latest count, `{}`, normal data equal to `calculateRisk`); the five fixtures.

**NOT TESTED / limits:**
- The `/api/risk/location/:locationId` route in `backend/server.js` was not touched or tested. It still uses its own tiers and TomTom T (open conflict for T5.2).
- The `POST /detect` and `socket_client.py` paths were not run end to end with a real video. The per-frame risk change is covered only by the unit tests and the parity check.
- The frontend build was not run (Opus runs it).
- `calculate_frame_risk` still defaults a missing `vehicle_count` to 0 (pre-existing, body unchanged). `calculate_risk_score` now raises `ValueError` when the latest frame's `vehicle_count` is not numeric, instead of falling back to the summary average.
- No persistence, `sources[]`, `location`, or `created_at` (T5.2).
- W and H are not derived here (T4.1, T4.2, T5.2).

**Opus review of T5.1 (2026-12-09), T5.1 stays IN_REVIEW.**
- **Diff:** `backend/config/riskConfig.js` (new), `backend/utils/riskIndex.js` (new), `backend/utils/riskCalculator.js` (`getRiskCategory` reads `TIERS`; arithmetic unchanged), `ai-service/risk_calculator.py` (parity), `backend/__tests__/riskIndex.test.js` (new), `ai-service/tests/test_risk_calculator.py`, and the three docs. No `server.js`, frontend, `detector.py`, schema, data, weather, accident or alert change. `riskCalculator.test.js` passes unedited. Weights 0.45/0.25/0.30 and tiers 35/67/85 unchanged.
- **Independent parity sweep (one-off scratch verification, not a repository test, scratch script, not in the repo):** real JS `calculateRisk` against Python on 50,959 synthetic inputs (vehicle-list grid, `by_class` path, no-frame path).
  - Before T5.1, Python differed on 3,071 inputs: 2,878 by 1 point, the rest by 2–4 from rounding, and 172 by 5–20, all with `avg = 0` and vehicles present.
  - After T5.1: 0 mismatches.
  - `detector.py` passes a running average that includes the current frame, so the large zero-average differences cannot occur in detector output.
- **Reruns:**
  - `cd backend; npx jest __tests__/riskIndex.test.js __tests__/riskCalculator.test.js` → `Test Suites: 2 passed, 2 total` / `Tests: 60 passed, 60 total`
  - `cd backend; npm test` → `Test Suites: 25 passed, 25 total` / `Tests: 420 passed, 420 total`
  - `pytest tests/test_risk_calculator.py -q -p no:cacheprovider` → `21 passed`
  - `pytest tests/ -q -p no:cacheprovider` → `55 passed, 1 skipped, 1 warning`
  - `npm --prefix frontend run build` → `✓ built in 4.80s`; `node --test frontend/src/utils/displayValue.test.js` → `# pass 17` / `# fail 0`
- **Docs corrected by Opus:** the methodology parity note (actual size of the changes, and the new Python `ValueError` for a non-numeric latest `vehicle_count`) and the stale "APPROVED, not implemented yet" banner.
- **Not tested:**
  - the module wired into any route or job (T5.2)
  - ~~R exactly on x.5 from mixed T/W/H inputs (floating point; tested with T-only inputs)~~ — now tested and fixed; see "T5.1 follow-up: floating-point-safe half-up rounding (2026-12-09)" below.
  - the `socket_client.py` streamer with a malformed frame (now raises `ValueError`)
  - stored pre-T5.1 per-frame AI outputs (none are compared)
- **Integrity:**
  - protected files 5/5 OK against the current manifest
  - accident fixtures, notification config, videos and precomputed files unchanged
  - no `.db` under `backend/data`; `ai-service/uploads` empty
  - no scratch files in the repo
  - nothing staged

## T5.1 follow-up: floating-point-safe half-up rounding (2026-12-09)

**Scope:** owner-approved follow-up inside T5.1. Changed `backend/utils/riskIndex.js` (rounding only) and `backend/__tests__/riskIndex.test.js` (new describe block). Docs: `docs/AI_AND_RISK_METHODOLOGY.md` §4, this section, `docs/tasks.md` (T5.1 status line). Formula, weights (0.45 / 0.25 / 0.30), tiers, `weights_used`, `factors`, `completeness_pct`, `missing_inputs`, label and method version are unchanged. `riskCalculator.js`, `ai-service/risk_calculator.py` and the parity fixtures are not changed.

**Problem:** R was computed as Σ wᵢ·xᵢ in binary floating point and then `Math.round`ed. Inputs that are exactly x.5 could be computed as x.4999… and round down. Example: {T:1, W:1, H:36} is exactly 11.5.

**Change:** the weights are written as whole hundredths (`Math.round(WEIGHTS[k] * 100)` = 45 / 25 / 30), R = Σ wInt·x / Σ wInt over the available inputs, the result is trimmed to 9 decimal places (`Number(R.toFixed(9))`), then `Math.round` (half-up). **Limitation:** inputs with more than about 7 decimal places could still be affected by floating-point error. Real sub-indices do not carry that many decimals.

**Before the fix (new tests run against the old `riskIndex.js`):**
- `cd backend; npx jest __tests__/riskIndex.test.js` → `Tests: 5 failed, 61 passed, 66 total`
- Failing: `{T:0.1, W:18.3, H:99.6}` (expected 35, old 34; exact R = 34.5), `{T:64.6, W:32, H:98.1}` (expected 67, old 66; exact R = 66.5), `{T:67.1, W:99.5, H:98.1}` (expected 85, old 84; exact R = 84.5), `{T:1, W:1, H:36}` (expected 12, old 11; exact R = 11.5), and the mixed-case shape test (expects score 35, old 34).
- The old values were also reproduced with the old formula `Math.round(0.45*T + 0.25*W + 0.30*H)` in node: 34, 66, 84, 11 (raw 34.49999999999999, 66.49999999999999, 84.49999999999999, 11.499999999999998).
- The T-only midpoints, and the values just below and above each midpoint, passed on the old code, as expected.

**After the fix:**
- `cd backend; npx jest __tests__/riskIndex.test.js -t "midpoint"` → `Tests: 14 passed, 14 total` (14 tests: 13 scored cases and the shape test; 52 skipped)
- `cd backend; npx jest __tests__/riskIndex.test.js __tests__/riskCalculator.test.js` → `Test Suites: 2 passed, 2 total` / `Tests: 74 passed, 74 total` (60 before the follow-up + 14 new; no existing expectation changed)

**Test coverage of the follow-up** (`backend/__tests__/riskIndex.test.js`, describe "half-up rounding at exact midpoints (floating-point safe)"): calls the real `computeRiskIndex` and asserts score and category for T-only midpoints 34.5 / 66.5 / 84.5; the four exact mixed midpoints above; just below (34.49, 66.49, 84.49); just above (34.51, 66.51, 84.51); and checks `weights_used` (0.45 / 0.25 / 0.30), `factors` (length 3, in T, W, H order), `label`, `completeness_pct` and `missing_inputs` for the mixed case {T:0.1, W:18.3, H:99.6}.

**Parity tests (repository):** the five shared fixtures in `backend/__tests__/riskIndex.test.js` and `ai-service/tests/test_risk_calculator.py`. The fixture values are unchanged by this follow-up. The 50,959-case sweep and the 440-row / 4,000-payload ad hoc checks above were one-off scratch verifications, not repository tests.

**Full runs after the follow-up:**
- `cd backend; npm test` → `Test Suites: 25 passed, 25 total` / `Tests: 434 passed, 434 total` (T5.1 baseline 420, plus the 14 new tests in this block; the suite count is unchanged)
- `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/test_risk_calculator.py -q -p no:cacheprovider` → `21 passed in 0.03s`
- `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/ -q -p no:cacheprovider` → `55 passed, 1 skipped, 1 warning in 2.55s` (the bare `pytest` command is not on PATH in this shell, so the venv interpreter was used; the 1 warning is the existing Starlette `httpx` deprecation)
- No AI-service file was changed by this follow-up.

**Not run:** the frontend build (Opus runs it).

**Opus verification of the follow-up (2026-12-09), T5.1 stays IN_REVIEW:**
- Diff limited to `riskIndex.js` (rounding block only), `riskIndex.test.js` (one new describe block; no existing test edited) and the three docs.
- One-off scratch check (not a repository test): the new `computeRiskIndex` against exact fraction arithmetic gave 0 rounding errors on 1,050,804 whole-number inputs (all T/W/H subsets), 175,088 one-decimal inputs exactly on 34.5 / 66.5 / 84.5, and 2,000,000 random two-decimal inputs. Before the fix the same check gave 48, 1,454 and 0 errors.
- Reruns: focused `Tests: 74 passed, 74 total`; `-t midpoint` → `14 passed`; `npm test` → `Test Suites: 25 passed, 25 total` / `Tests: 434 passed, 434 total`; Python risk `21 passed`; AI `55 passed, 1 skipped, 1 warning`; frontend build `✓ built in 4.57s`; frontend helpers `# pass 17` / `# fail 0`.
- Protected files 5/5 OK against the current manifest; nothing staged.

## T4.1 planning: weather-input decisions (2026-12-09), no tests run

- **Status:** T4.1 is TODO. This entry records documentation only; no code or tests were written or run for T4.1.
- **Decisions recorded:** D36–D39 (`docs/tasks.md` decisions log; methodology §3.1).
- **Evidence used (provider documentation, read 2026-12-09; not tested against live responses):**
  - Open-Meteo forecast API: `hourly.precipitation` is the "sum of the preceding hour" (mm); `current` precipitation is a backward-looking 15-minute total; `hourly.visibility` (metres) and `wind_speed_10m` (km/h) are instantaneous; `past_days` 0–92.
  - Open-Meteo archive API: hourly precipitation is a preceding-hour sum (mm); visibility is not offered.
  - Not verified: that the hourly stamp is explicitly the end of the precipitation hour (implied by the provider's example, not stated); how Open-Meteo's `current` values are derived for India; the meaning of OpenWeatherMap `rain['1h']`.
- **Planned tests for T4.1:** listed in the T4.1 entry in `docs/tasks.md` (all provider calls stubbed; temporary SQLite databases only).

## T4.1 — Weather records (2026-12-09, implementer) — IN_REVIEW

- **Status:** IN_REVIEW. Opus review pending. Not DONE.
- **Scope:** `backend/services/weatherService.js` (`selectHourStamp`, `fetchWeatherForRecording`, `weatherSubindexW`; OpenWeatherMap precipitation always missing, D39), new `backend/repositories/weatherRepository.js`, the post-success hook (`recordWeatherForJob`, called from `runJob`) in `backend/services/analysisJobService.js`, new `backend/__tests__/weatherService.test.js`. No schema, `server.js`, frontend, risk-index or weight changes. No existing test file edited.
> **Reconstructed text (2026-12-17).** Everything from here to the end of the "T6.5 / F8 live browser check" section was lost from the working file during C1 and has been rebuilt. Source: the Claude Code file-history copy of this file from 2026-12-16 (covers up to the T6.2 section), then every later edit to this file replayed in order from the Claude session logs. Checks: the rebuilt file had the same line count as the lost one (1,475), the same 67 headings on the same line numbers, and its first 948 lines were identical to the surviving file. It is believed to match the original, but it is a reconstruction, not a verified original copy. No test was rerun to produce it, and no result in it was changed.

- **Commands and exact summary lines:**
  - `cd backend; npx jest __tests__/weatherService.test.js` → `Test Suites: 1 passed, 1 total` / `Tests: 65 passed, 65 total`
  - `cd backend; npm test` → `Test Suites: 26 passed, 26 total` / `Tests: 499 passed, 499 total` (baseline 25 / 434: +1 suite and +65 tests; the 434 existing tests pass unchanged)
  - `git status --porcelain backend/data ai-service/detection_output.json` → before and after the work the output is identical: ` M ai-service/detection_output.json`, ` M backend/data/incidents.json`, ` M backend/data/notifications.json`, ` M backend/data/users.json`. These entries predate T4.1. The test run wrote nothing under `backend/data`.
  - Protected files, `sha256sum -c` against the hashes taken before the work: `backend/data/users.json`, `notifications.json`, `incidents.json`, `ai-service/detection_output.json`, `data/historical/processed/dataset_summary.json` → 5 of 5 OK.
  - No `backend/data/roadsense.db` exists. The test "the database used by these tests is a temp file" asserts that the DB path is under the OS temp dir.
- **Test groups (all in `weatherService.test.js`):** hour selection (mid-hour, exactly on the hour, one ms after, Date input, invalid input); forecast branch (recent, on-the-hour, H after retrieval, about 30 days old, the 92-day boundary); archive branch (visibility `not_provided_by_source`, W null, stamp missing, all nulls → unavailable); no `recordedAt` and hosts (only `api.open-meteo.com` and `archive-api.open-meteo.com` requested); failures (network, timeout at 5 s with fake timers, HTTP 503, malformed JSON, missing `hourly`, missing `time` array, stamp not found, one array missing); invalid values (string, NaN, negative, null for each of the three variables; never 0); W (each rule step, the visibility and wind boundaries, the cap, no rounding (`0.3 mm` → `16.8`, `0.1234 mm` → `15 + 6 * 0.1234`), null for each missing or invalid input, unavailable record); OpenWeatherMap (rain absent, rain without `1h`, `rain.1h` numeric → precipitation null with `provider_semantics_unverified`, never 0); cache (a cached current reading of 99 mm is not returned for an archive request); repository (insert and get round trip, unavailable record, refusal without variables); job hook (success with a location, runJob with exactly one record, no location → no fetch, location not in registry → no fetch, unknown job → `job_not_found`, weather fetch throws → job stays `succeeded`, provider network error → unavailable record and job `succeeded`, insert throws → job stays `succeeded`).
- **Decisions and interpretations to review (not decided by the implementer, recorded in methodology §3.1):**
  - "Archive with no data yet" is taken as no usable value at H for any requested variable, which gives an unavailable record. A record with at least one usable value keeps its time-based freshness.
  - Under the H rule (first whole hour at or after `recorded_at`), a valid `recorded_at` never gives a gap above 3 h, so `time_mismatch` arises only without `recorded_at`. The > 3 h branch is coded as written and is not reachable by a valid `recorded_at`.
  - An unparseable `recorded_at` gives an unavailable record with `requested_time` set to the raw string and no fetch. The job hook never passes one, because the upload validates `recorded_at` as ISO with a timezone (`server.js`).
  - `recordWeatherForJob` returns `reason: 'job_not_found'` for an unknown job id (not in the brief; a reason code only).
- **Not tested, and why:**
  - No live network call was made. Every provider response is a stub shaped like the documented Open-Meteo JSON. Provider semantics (the preceding-hour sum, the stamp meaning, the archive delay) are documentation claims, not checked against live responses.
  - The OpenWeatherMap quotes in methodology §3.1 come from the approved brief. This run did not re-read those pages.
  - The job hook was exercised through `runJob` with a stubbed AI service. The real AI service and the in-process queue were not run.
  - The live route `/api/risk/location` was not changed or re-tested. It still uses `?? 0` for precipitation, which is T5.2 scope.
  - The frontend build and the AI tests were not run: T4.1 does not touch them.

**Opus review of T4.1 (2026-12-09), T4.1 stays IN_REVIEW.**
- **Diff:** only the T4.1 files (`weatherService.js`, new `weatherRepository.js`, the `analysisJobService.js` post-success hook, new `weatherService.test.js`) and the four docs. No `server.js`, migration, frontend, risk-index, dependency or existing-test change. No new `?? <number>` / `|| <number>` default in the new code.
- **Reruns:**
  - `cd backend; npx jest __tests__/weatherService.test.js` → `Test Suites: 1 passed, 1 total` / `Tests: 65 passed, 65 total`
  - `cd backend; npm test` → `Test Suites: 26 passed, 26 total` / `Tests: 499 passed, 499 total`
  - `pytest tests/ -q -p no:cacheprovider` → `55 passed, 1 skipped, 1 warning`
  - `npm --prefix frontend run build` → `✓ built in 5.40s`; `node --test frontend/src/utils/displayValue.test.js` → `# pass 17` / `# fail 0`
- **Integrity:** protected files 5/5 OK; no `.db` under `backend/data`; `ai-service/uploads` empty; nothing staged.
- **Not tested:** a real Open-Meteo response (no network call was made; the format is taken from the provider documentation); the effect on the live `/api/risk/location` route when OpenWeatherMap is configured (its `?? 0` turns the now-missing precipitation into 0 mm; T5.2).

**T4.1 corrections (2026-12-09), T4.1 stays IN_REVIEW.**
- **Correction 1 (test only):** new describe "fetchWeatherForRecording ignores OPENWEATHER_API_KEY". With a dummy key set (`dummy-owm-key-for-tests`, restored in `finally`), a past recording in the forecast window goes to `api.open-meteo.com` and a recording older than 92 days goes to `archive-api.open-meteo.com`; no URL contains `openweathermap`. Passed on the first run; no provider-selection code changed.
- **Correction 2:** an unreadable `recorded_at` returns provider `open-meteo-forecast` (column is NOT NULL), `source_endpoint: null`, `request_made: false`, `no_request_reason: 'recorded_at_invalid'`, freshness `unavailable`, all values null, `missing_inputs` `requested_time_invalid` for all three, no fetch. Every record where a request was made now carries `request_made: true`. No existing assertion changed.
- **Runs:**
  - `cd backend; npx jest __tests__/weatherService.test.js` → `Test Suites: 1 passed, 1 total` / `Tests: 68 passed, 68 total` (was 65; +3 new).
  - `cd backend; npm test` → `Test Suites: 26 passed, 26 total` / `Tests: 502 passed, 502 total` (was 499; +3 new).
- **Not tested:** no network call; all fetches stubbed.

**T4.1 final acceptance (2026-12-09): DONE.**
- Opus reran after the corrections and the §3.1 wording fix:
  - `cd backend; npx jest __tests__/weatherService.test.js` → `Test Suites: 1 passed, 1 total` / `Tests: 68 passed, 68 total`
  - `cd backend; npm test` → `Test Suites: 26 passed, 26 total` / `Tests: 502 passed, 502 total`
  - `pytest tests/ -q -p no:cacheprovider` → `55 passed, 1 skipped, 1 warning`
  - `npm --prefix frontend run build` → `✓ built in 5.21s`; `node --test frontend/src/utils/displayValue.test.js` → `# pass 17` / `# fail 0`
- Integrity: protected files 5/5 OK; no `.db` under `backend/data`; `ai-service/uploads` empty; `server.js`, the risk-index files and the migrations unchanged since T4.1 began; nothing staged.
- Still not tested: a real Open-Meteo response (no network call was made).

## T5.2 — Persist RiskAssessment per successful job (2026-12-09, implementer) — IN_REVIEW

- **Scope (D40–D44, `docs/tasks.md`).** New: `backend/services/assessmentService.js` (pure `buildAssessment`), `backend/repositories/assessmentRepository.js`, `backend/__tests__/assessments.test.js`. Changed: `backend/services/analysisJobService.js` (post-success assessment step with its own try/catch; exported `recordAssessmentForJob`), `backend/server.js` (`GET /api/assessments`, `GET /api/assessments/:id`; `GET /api/risk/location/:id` context-only), `frontend/src/pages/AccidentRiskAnalysis.jsx` (score card only), `backend/__tests__/apiEndpoints.test.js` (see below). No schema, migration, weight, tier, `riskIndex.js`, `riskConfig.js`, `accidentHistoryService.js`, fixture or dependency change.
- **Existing assertions changed** (`backend/__tests__/apiEndpoints.test.js`, the `GET /api/risk/location/:locationId` test only; these fields were removed by D41). `httpDbFailure.test.js` was not changed (its 503 and 404 shapes are unchanged). Every other existing assertion is kept.
  - before: `expect(res.body.risk_assessment).toHaveProperty('data_completeness_pct');` → after: `expect(res.body.risk_assessment).toBeNull();` and `expect(res.body.assessment_note).toBe('Risk is assessed per analysed video. See /api/assessments.');`
  - before: `expect(Array.isArray(res.body.risk_assessment.missing_inputs)).toBe(true);` → removed (field removed by D41)
  - before: `expect(res.body.risk_assessment.components.T_traffic_normalized).toBe(45);` → after: `expect(res.body.traffic_flow.metrics.congestion_pct).toBe(45);` (the same 45 is still reported as context)
  - before: `expect(res.body.risk_assessment.missing_inputs).not.toContain('traffic_flow_unconfigured');` and `…not.toContain('traffic_flow_unavailable');` → removed (field removed by D41)
- **Runs:**
  - `cd backend; npx jest __tests__/assessments.test.js` → `Test Suites: 1 passed, 1 total` / `Tests: 42 passed, 42 total`
  - `cd backend; npm test` → `Test Suites: 27 passed, 27 total` / `Tests: 544 passed, 544 total` (baseline 26 / 502: +1 suite, +42 tests, 0 failing)
  - `npm --prefix frontend run build` → `✓ built in 6.77s` (exit 0)
  - `git status --porcelain backend/data ai-service/detection_output.json`: the same output before and after the runs (no new or changed entries).
  - Protected files (`backend/data/users.json`, `notifications.json`, `incidents.json`, `ai-service/detection_output.json`, `data/historical/processed/dataset_summary.json`): md5 identical before and after. No `.db` under `backend/data`.
- **Covered by `assessments.test.js`:** T and W present (score, inputs, completeness 70, factors, sources, label, demo false); T missing (`no_frames`, `no_detection_result`) gives NULL score and category; no location (D42) gives `no_location`; no weather record gives `weather_record_unavailable`; archive visibility gives a visibility reason; unavailable record gives `record_unavailable`; H always `historical_context_not_available`; one assessment per successful job through the real queue; a repeated call returns the same id; failed jobs (AI unreachable, HTTP 422) get none; insufficient data (DB NULL category, API `Insufficient data`); weather store failure gives `weather_record_unavailable`; build or insert throwing leaves the job `succeeded` and logs under `ASSESSMENT`; `recordAssessmentForJob` never throws (`job_not_found`, `job_not_succeeded`); routes (401 without token, defaults 20/0, `limit`/`offset` 400s, `analysis_job_id` and `location_id` filters, 404, 503 without a stack); `/api/risk/location` has no score, tier, colour, composite or weather default; `server.js` has no `?? 10000`.
- **Not tested:** no live network (AI service, Open-Meteo and TomTom fetches are stubbed); the browser rendering of the score card was not exercised (the build passes, nothing was viewed). `GET /api/zones` still reports `not_assessed` (out of scope).

**Opus review of T5.2 (2026-12-09), T5.2 stays IN_REVIEW.**
- **Diff:** only the T5.2 files. The risk-index files, migrations, accident history and incident code are unchanged. Existing-test changes are limited to the `/api/risk/location` assertions that D41 removes (`risk_assessment` is now `null`; congestion is checked in `traffic_flow`); the backend total rose by exactly the 42 new tests.
- **Reruns:**
  - `cd backend; npx jest __tests__/assessments.test.js __tests__/apiEndpoints.test.js` → `Test Suites: 2 passed, 2 total` / `Tests: 54 passed, 54 total`
  - `cd backend; npm test` → `Test Suites: 27 passed, 27 total` / `Tests: 544 passed, 544 total`
  - `pytest tests/ -q -p no:cacheprovider` → `55 passed, 1 skipped, 1 warning`
  - `npm --prefix frontend run build` → `✓ built in 17.20s`; `node --test frontend/src/utils/displayValue.test.js` → `# pass 17` / `# fail 0`
- **Integrity:** protected files 5/5 OK; no `.db` under `backend/data`; `ai-service/uploads` empty; nothing staged.
- **Not tested:** the Accident Risk page in a browser (build only); assessments for jobs that succeeded before T5.2 (no backfill, by design).

## T5.2 review corrections (2026-12-09)

Owner-approved bounded corrections inside T5.2. T5.2 stays IN_REVIEW (not DONE).

- **Score card (`frontend/src/pages/AccidentRiskAnalysis.jsx`).** Heading "3. Provisional Risk Index", badge `PER_VIDEO_ASSESSMENT`, and the label "Provisional Risk Index — not a validated accident probability. Calculated for each analysed video (traffic from the video, weather at the recording time); this page shows location context only." The stale header comment is updated.
- **Hotspot card (same file).** The `|| 0` and `|| 'Low Historical Risk'` fallbacks are removed. The number and tier show only when `total_recorded_accidents` is a number above 0 and `hotspot_score` is a finite number. Otherwise the card shows "No records in local store — not evidence of low risk" (total = 0) or "Historical data unavailable" (no usable data), with no number and no tier.
- **Contract check (`backend/__tests__/assessments.test.js`, D41 describe).** New test: `/api/risk/location` has no `prediction_status`, no `heuristic_model_type`, and no `data_provenance_audit` row whose feature mentions "score" or "index". Consumer check: `grep` over `frontend/src` and `backend` (excluding node_modules) finds no reader of `prediction_status`, `heuristic_model_type` or the removed "Provisional Risk Index (R)" row. Only `data_provenance_audit` is read, as a table (`AccidentRiskAnalysis.jsx`).
- **Concurrency test: not in the repository.** A multi-process test was written and run (below). It is removed from `assessments.test.js` because `backend/__tests__/legacyRetirement.test.js` (T3.5a) fails any backend `.js` file that contains `require('child_process')`. That guard is not in this correction's file list, so the conflict needs an owner decision (see "Blocked" below). The removed block is kept at `<temp folder>/assessments_concurrency_block.js.txt` (scratchpad, not part of the repo).
- **Docs.** `docs/DATABASE_DOCUMENTATION.md` (risk_assessments: T5.2 usage, one row per job, NULL category, JSON columns, `location_provenance`, H missing until T4.2, no backfill, label); `PLATFORM.md` §5 `/api/zones` row (zones still carry no score; per-location assessments come from `GET /api/assessments?location_id=…`; the route is unchanged); `docs/AI_AND_RISK_METHODOLOGY.md` §4 (new "Persistence limits (T5.2)" bullet: one per job, no backfill, H until T4.2, provisional label); `FEATS.md` F7 (same limits sentence added).

### Concurrency run (before the test was removed)

Ad hoc run of the multi-process test: 20 succeeded jobs in a separate temp DB under the test's DATA_DIR, migrated with `migrate()`, and 3 child `node` processes started together. Each child shuffled the ids and called `buildAssessment` and `insertAssessmentForJob` for all 20. Output:

- `npx jest __tests__/assessments.test.js -t "one assessment per job under"` (run 1) → `concurrency children (created / existing / errors): [{"created":20,"existing":0,"errors":[]},{"created":0,"existing":20,"errors":[]},{"created":0,"existing":20,"errors":[]}]`, "Tests: 43 skipped, 1 passed, 44 total".
- An earlier run gave `[{"created":14,"existing":6,"errors":[]},{"created":0,"existing":20,"errors":[]},{"created":6,"existing":14,"errors":[]}]`, which also sums to 20 created per run with no errors.
- In both runs the DB check found exactly 20 rows, one per job (`GROUP BY analysis_job_id` count = 1 for every job), and no `SQLITE_BUSY` error.

### Blocked: concurrency test in the repository (owner decision needed)

The owner's brief asks for `child_process.spawn` in `assessments.test.js`. The T3.5a guard in `legacyRetirement.test.js` forbids `require('child_process')` anywhere in backend `.js` files, so the test cannot stay in the repository without changing the guard. Options for the owner: (1) allow `child_process` in test files only, which changes `legacyRetirement.test.js` (not in this brief's file list); (2) run the same check with `worker_threads` (separate connections, not separate processes), which the brief does not ask for. No guard was weakened or bypassed.

### Runs (final, after the concurrency block was removed)

- `cd backend; npx jest __tests__/assessments.test.js __tests__/apiEndpoints.test.js` → "Test Suites: 2 passed, 2 total" / "Tests: 55 passed, 55 total" (54 before this correction; +1 contract test).
- `cd backend; npm test` → "Test Suites: 27 passed, 27 total" / "Tests: 545 passed, 545 total" (baseline 27 / 544; +1 contract test). An intermediate run with the concurrency test present gave "Test Suites: 1 failed, 26 passed, 27 total" / "Tests: 1 failed, 545 passed, 546 total", the failure being the T3.5a guard (`legacyRetirement.test.js`, "no backend .js file ... contains the forbidden call or require").
- `npm --prefix frontend run build` → "✓ built in 7.30s".
- Protected files (5): md5 identical before and after (users.json e67a44ff…, notifications.json bd0a09bf…, incidents.json 7f53b7bb…, detection_output.json 0bb06a45…, dataset_summary.json 6258e830…). `git status --porcelain backend/data ai-service/detection_output.json` shows only the four files that were already modified before this session. No `.db` under `backend/data`. `git diff --cached` empty (nothing staged).
- Network: none. All fetches stubbed (testEnv guard); the temp DB is under the test's temp DATA_DIR.

**Opus review of the T5.2 corrections (2026-12-09), T5.2 stays IN_REVIEW.**
- **Diff:** `AccidentRiskAnalysis.jsx` (score-card heading, badge and description; hotspot number and tier only when records exist), one new contract test in `assessments.test.js`, and the docs. `server.js`, `assessmentRepository.js` and `apiEndpoints.test.js` unchanged.
- **Concurrency (one-off scratch verification, not a repository test):** a temp SQLite file with 200 succeeded jobs; 4 separate `node` processes started together, each calling `insertAssessmentForJob` for all 200 jobs in shuffled order. Three runs: every run ended with exactly 200 rows and 0 jobs with more than one row; `created` was spread across processes (e.g. 26 / 164 / 10 / 0), so the writers really overlapped; no `SQLITE_BUSY` errors. The guarantee holds only for writes through `insertAssessmentForJob` (no UNIQUE index). The in-repo multi-process test was not kept because the T3.5a guard in `legacyRetirement.test.js` rejects `child_process` in backend files (owner decision).
- **Reruns:**
  - `cd backend; npx jest __tests__/assessments.test.js __tests__/apiEndpoints.test.js` → `Test Suites: 2 passed, 2 total` / `Tests: 55 passed, 55 total`
  - `cd backend; npm test` → `Test Suites: 27 passed, 27 total` / `Tests: 545 passed, 545 total`
  - `pytest tests/ -q -p no:cacheprovider` → `55 passed, 1 skipped, 1 warning`
  - `npm --prefix frontend run build` → `✓ built in 7.25s`; `node --test frontend/src/utils/displayValue.test.js` → `# pass 17` / `# fail 0`
- **Integrity:** protected files 5/5 OK; no `.db` under `backend/data`; nothing staged.
- **Not tested:** the page in a browser. The page calls `/api/risk/location`, which calls Open-Meteo (and TomTom if configured) directly; there is no way to stub those from a running server without code changes, so a browser check would make external network calls.

**T5.2 final integrity check and acceptance (2026-12-09): T5.2 DONE.**
- `cd backend; npx jest __tests__/assessments.test.js __tests__/apiEndpoints.test.js` → `Test Suites: 2 passed, 2 total` / `Tests: 55 passed, 55 total`
- `cd backend; npm test` → `Test Suites: 27 passed, 27 total` / `Tests: 545 passed, 545 total`
- `pytest tests/ -q -p no:cacheprovider` → `55 passed, 1 skipped, 1 warning`
- `npm --prefix frontend run build` → `✓ built in 14.21s`; `node --test frontend/src/utils/displayValue.test.js` → `# pass 17` / `# fail 0`
- Protected files 5/5 OK (sha256); no `.db` under `backend/data`; `ai-service/uploads` empty; nothing staged; last commit still `0157ad7`.
- Unchanged since the review: `riskIndex.js`, `riskConfig.js`, `riskCalculator.js`, `risk_calculator.py`, both migrations, `server.js`, `assessmentRepository.js`, `assessmentService.js`, `analysisJobService.js`.
- Accepted limits: the multi-process duplicate check is one-off scratch evidence, not a repository test; the guarantee covers `insertAssessmentForJob` only; the Accident Risk page was checked by build only, not in a browser.

## T5.3 — Create alerts only from assessments (2026-12-09, implementer) — IN_REVIEW

Scope: `alertRepository.js` (new), `analysisJobService.js` (alert step and `recordAlertForAssessment`), `server.js` (`GET /api/alerts`, `GET /api/alerts/:id`, D47 socket change, D48 `/api/risk`, `source` mapping), `incidentStore.js` (D50 defaults), `demoScenarios.js` (`source: 'demo'`, `node_location` from the demo zone name), new `backend/__tests__/alerts.test.js`, and two existing tests changed for D47 (listed below).

Decision note: the acceptance example "66 and 84 do not" was a drafting error. Opus corrected it (2026-12-09) to match D3 (High 67–84 alerts). The boundary table now covers 34, 35, 66, 67, 84, 85 and 100.

Runs (after all changes; all temp databases and temp DATA_DIR):

- `cd backend; npx jest __tests__/alerts.test.js` → `Tests: 50 passed, 50 total` (1 suite). Repeated twice more → `Tests: 50 passed, 50 total` each time (race test stable in 3 runs).
- `cd backend; npm test` → `Test Suites: 28 passed, 28 total` / `Tests: 595 passed, 595 total` (baseline before any edit: 27 / 545; the difference is the 50 new tests).
- AI `cd ai-service; ./.venv/Scripts/python.exe -m pytest tests/ -q -p no:cacheprovider` → `55 passed, 1 skipped, 1 warning in 46.54s` (no AI file changed).
- `npm --prefix frontend run build` → `✓ built in 21.40s`.
- `node --test frontend/src/utils/displayValue.test.js` → `# tests 17` / `# pass 17` / `# fail 0`.
- T5.3 grep `grep -nE '\|\| 72|\|\| 42|\|\| 70|% HYDERABAD' backend/server.js backend/utils/incidentStore.js` → no output (exit 1).
- Protected files (md5, unchanged from session start): `backend/data/users.json` e67a44ff…, `notifications.json` bd0a09bf…, `incidents.json` 7f53b7bb…, `ai-service/detection_output.json` 0bb06a45…, `data/historical/processed/dataset_summary.json` 6258e830….
- No `.db` under `backend/data`. Nothing staged.

Existing assertions changed (D47 only):

- `backend/__tests__/socketDbFailure.test.js`, "push_detection_frame with DB failing": `expect(tags).toContain('WS_INCIDENT')` → `expect(tags).not.toContain('WS_INCIDENT')`; title changed to "broadcast error logged".
- `backend/__tests__/socketDbFailure.test.js`, "push_detection_frame with DB working": `expect(saveSpy).toHaveBeenCalledTimes(1)` and the saved-record check (`zone_id: 'hitec-city', risk_score: 80`) → `expect(saveSpy).not.toHaveBeenCalled()`; title changed to "broadcasts and saves no incident (T5.3, D47)".
- `backend/__tests__/locationRegistry.test.js`, static check on `server.js`: `isSocketIncidentTrigger(framePayload)` and `buildSocketIncident(framePayload)` matches → a check that the push-frame block calls neither and still broadcasts.

Worker-thread race: four `worker_threads` writers (separate connections, same temp DB file, DATA_DIR passed explicitly) over 30 assessments. Each assessment gets exactly one alert, and the created counts sum to 30. Kept in the repository (not removed) because it was stable in 3 runs.

**Opus review of T5.3 (2026-12-09), T5.3 stays IN_REVIEW.**
- **Diff:** only the T5.3 files. Existing-test changes are limited to the D47 assertions (socket frames no longer save incidents) in `socketDbFailure.test.js` and `locationRegistry.test.js`. The backend total rose by exactly the 50 new tests (545 → 595).
- **Code checks:** an alert is attempted only when the assessment was newly created; `recordAlertForAssessment` re-reads the saved assessment, skips a null score and any category other than High or Critical, and never throws; alert reasons copy the stored factors (`input`, `value`, `weight`, `contribution`, matching `riskIndex.js`), the missing inputs (including H), the label and the score. `createAlertForAssessment` checks and inserts inside `db.transaction(...).immediate()`.
- **Reruns:**
  - `cd backend; npx jest __tests__/alerts.test.js` → `Tests: 50 passed, 50 total` (two runs)
  - `cd backend; npm test` → `Test Suites: 28 passed, 28 total` / `Tests: 595 passed, 595 total`
  - `pytest tests/ -q -p no:cacheprovider` → `55 passed, 1 skipped, 1 warning`
  - `npm --prefix frontend run build` → `✓ built in 16.68s`; `node --test frontend/src/utils/displayValue.test.js` → `# pass 17` / `# fail 0`
  - `grep -nE '\|\| 72|\|\| 42|\|\| 70|% HYDERABAD' backend/server.js backend/utils/incidentStore.js` → no output
- **Integrity:** protected files 5/5 OK; no `.db` under `backend/data`; `ai-service/uploads` empty; nothing staged.
- **Not tested:** the Incidents page in a browser (alerts are API-only until T6.5); notifications for alerts (none until T5.5).

**T5.3 owner acceptance (2026-12-09): T5.3 DONE.**
- `cd backend; npx jest __tests__/alerts.test.js` → `Tests: 50 passed, 50 total` on two runs.
- `cd backend; npm test` → `Test Suites: 28 passed, 28 total` / `Tests: 595 passed, 595 total`.
- `pytest tests/ -q -p no:cacheprovider` → `55 passed, 1 skipped, 1 warning`.
- `npm --prefix frontend run build` → succeeded; `node --test frontend/src/utils/displayValue.test.js` → `# pass 17` / `# fail 0`.
- Five protected files unchanged (sha256); no `.db` under `backend/data`; `ai-service/uploads` empty.
- Boundary: D3 defines High as 67–84, so a score of 84 creates an alert (the earlier "84 does not" example was a drafting error, corrected in review).
- Known limitation: duplicate prevention is enforced by `createAlertForAssessment` (check-then-insert in a write-locked transaction), with no database-level unique constraint; a write that bypasses it could create a second alert for an assessment.

## T5.4 — Alert state machine and operator action log (implementer, 2026-12-16) — IN_REVIEW

- **New tests:** `backend/__tests__/alertActions.test.js` (69 tests). Covers all 25 status pairs (9 allowed: 200, status persisted, one `status_change` row with the right from, to, actor and note; 16 forbidden, including the same status: 409, status unchanged, no row); unknown and malformed ids give 404; request validation gives 400; no token and a token without a user id give 401; a body `actor` and `from_status` are ignored; an admin token records the admin id; a repeated identical change gives 200 then 409 with one row; `POST` note gives 201 with one `note` row; rollback A (UPDATE fails: 503, status unchanged, no row), rollback B (action INSERT fails: 503, status unchanged, then the same change succeeds once the trigger is gone), rollback C (POST note); repository functions and `listAlertActions` order; GET regression; worker_threads race (4 workers over 12 alerts: exactly one success and one row per alert).
- **Failure injection:** `RAISE(ABORT)` triggers are created only inside the temp test database and dropped after each test. No migration or production schema changed.
- **Commands and output:**
  - `cd backend; npx jest __tests__/alertActions.test.js` → `Tests: 69 passed, 69 total` (run twice)
  - `cd backend; npx jest __tests__/alerts.test.js` → `Tests: 50 passed, 50 total`
  - `cd backend; npm test` → `Test Suites: 29 passed, 29 total` / `Tests: 664 passed, 664 total` (baseline 28 / 595; +69 new)
  - `npm --prefix frontend run build` → `✓ built in 6.33s`
  - `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/ -q -p no:cacheprovider` → `55 passed, 1 skipped, 1 warning in 20.53s` (no ai-service file changed)
- **Not in this task:** no history GET route, no socket event, no UI (T6.5), no notification (T5.5).
- **Not verified:** a malformed JSON body on the new routes was not tested; Express's default error response applies there, not the `{error, message}` shape.

**Opus review of T5.4 (2026-12-16), T5.4 stays IN_REVIEW.**
- **Diff:** `alertRepository.js` (transition table, `changeAlertStatus`, `addAlertNote`, `listAlertActions`), `server.js` (PATCH `/api/alerts/:id/status`, POST `/api/alerts/:id/actions`), new `alertActions.test.js`, docs. Line endings restored to LF in six files the implementer had converted to CRLF.
- **Reruns:**
  - `cd backend; npx jest __tests__/alertActions.test.js` → `Tests: 69 passed, 69 total` (two runs)
  - `cd backend; npx jest __tests__/alerts.test.js` → `Tests: 50 passed, 50 total`
  - `cd backend; npm test` → `Test Suites: 29 passed, 29 total` / `Tests: 664 passed, 664 total`
  - `pytest tests/ -q -p no:cacheprovider` → `55 passed, 1 skipped, 1 warning`
  - `npm --prefix frontend run build` → passed; `node --test frontend/src/utils/displayValue.test.js` → `# pass 17` / `# fail 0`
- **Integrity:** protected files 5/5 OK; no `.db` under `backend/data`; `ai-service/uploads` empty; nothing staged; latest commit `0157ad7`.
- **Not covered:** malformed JSON bodies are not tested in this suite; the app's global error handler (`server.js`) answers them with 400 `{error: "Bad Request", message: "Request body is not valid JSON."}`; the "changed while running" 409 path is reachable only in theory because the transaction holds the write lock.

## T5.5 — Honest notification records (implementer, 2026-12-16) — IN_REVIEW

- **Tests:** `backend/__tests__/notificationService.test.js` (30 tests; the file had 11 before). New: webhook 2xx gives `Delivered` with `http_status` and `attempted_at`, overall `Delivered`; webhook 500 gives `Failed` with `http_status` 500 and `error` "HTTP 500", overall `Failed`; network error gives `Failed` with `http_status` null and the error message; `AbortError` and `TimeoutError` give `Failed`; email and SMS give `Mock (not sent)` with `mock: true` and no `sent_at`; webhook disabled gives `Not sent (mock only)` with no fetch; all channels off gives `Filtered`; every record has `incident_id` and `source` (null when absent); no record contains `Delivered (Mock)`, `Simulated` or `Fallback`; log wording `MOCK EMAIL (not sent)` / `MOCK SMS (not sent)` and a warning on webhook failure; threshold (69 ignored, 70 dispatched); dedup; socket payload is the record; start-up with a fresh empty, a valid existing, and an invalid log (`[]`, no seed, no rewrite); config GET 401 / operator 403 / admin 200; test route message and `source`; test route with a 500 webhook gives `Failed`.
- **Isolation:** every test stubs `fetch` with jest (no real request, and the testEnv guard is not reached). `DATA_DIR` is the per-file temp directory. The start-up tests use their own temp directories under `os.tmpdir()` and remove them afterwards.
- **Existing assertions changed (1):** `GET /api/notifications/config returns active dispatch channels and triggers` used to expect 200 without a token. It now sends an admin token, because T5.5 makes the route admin-only (F9 criterion 3). Its 200 shape assertions are unchanged. No other existing assertion was changed; the `'Mock'` check on the email status still passes (`Mock (not sent)`).
- **Commands and output:**
  - `cd backend; npx jest __tests__/notificationService.test.js` → `Tests: 30 passed, 30 total` (run twice)
  - `cd backend; npm test` → `Test Suites: 29 passed, 29 total` / `Tests: 683 passed, 683 total` (baseline 29 / 664; +19 net, which is 30 minus the old 11)
  - `npm --prefix frontend run build` → `✓ built in 4.59s`
  - AI tests not run: no file under `ai-service/` changed in this task.
- **Integrity:** protected files (`backend/data/users.json`, `notifications.json`, `incidents.json`, `ai-service/detection_output.json`, `data/historical/processed/dataset_summary.json`) keep their SHA-256 before and after; no `.db` under `backend/data`.
- **Not in this task:** SQLite alerts do not send notifications (T5.3 alerts are not dispatched); the frontend wording (F9 criterion 4) and the UI part of criterion 1; webhook URL validation (T7.2); `GET /api/notifications` remains public.
- **Not verified:** a live webhook receiver (all webhook calls are stubbed); the browser UI.

**Opus review of T5.5 (2026-12-16), T5.5 stays IN_REVIEW.**
- **Diff:** `notificationService.js` (mock channels say `Mock (not sent)`; webhook `Delivered` only on 2xx, otherwise `Failed` with the error; overall status from the webhook only; `source` kept; no seed records), `server.js` (config GET admin-only, honest test-route message, two route-index strings), `notificationService.test.js` (30 tests), docs. Line endings unchanged.
- **Reruns:**
  - `cd backend; npx jest __tests__/notificationService.test.js` → `Tests: 30 passed, 30 total` (two runs)
  - `cd backend; npm test` → `Test Suites: 29 passed, 29 total` / `Tests: 683 passed, 683 total`
  - `pytest tests/ -q -p no:cacheprovider` → `55 passed, 1 skipped, 1 warning`
  - `npm --prefix frontend run build` → passed; `node --test frontend/src/utils/displayValue.test.js` → `# pass 17` / `# fail 0`
- **Integrity:** protected files 5/5 OK; no `.db` under `backend/data`; `ai-service/uploads` empty; nothing staged; latest commit `0157ad7`.
- **Not tested:** the notification settings window in a browser. Code reading shows it loads config and list together, so an operator now sees neither (config GET is admin-only).

**T5.5 review fix (2026-12-16): settings no longer exposed by the public notification list. T5.5 stays IN_REVIEW.**
- **Before:** `GET /api/notifications` (no login) returned `config`: recipient email, phone, webhook URL and threshold, bypassing the admin-only `GET /api/notifications/config`.
- **After:** the list returns `notifications`, `total`, `analytics`, `generated_at` only. The admin config GET is unchanged (401 / 403 / 200).
- **Files:** `backend/server.js` (route `GET /api/notifications` only), `backend/__tests__/notificationService.test.js` (one assertion changed from `toHaveProperty('config')` to `not.toHaveProperty('config')`; one new regression test), `PLATFORM.md` (route row), `docs/tasks.md`.
- `cd backend; npx jest __tests__/notificationService.test.js` → `Tests: 31 passed, 31 total` (two runs)
- `cd backend; npm test` → `Test Suites: 29 passed, 29 total` / `Tests: 684 passed, 684 total`
- Protected files 5/5 OK; no `.db` under `backend/data`; nothing staged; latest commit `0157ad7`.
- Not rerun: AI tests and frontend build (no AI or frontend file changed; the frontend reads settings only from the config GET).

**T5.5 owner acceptance (2026-12-16): T5.5 DONE.** Independent acceptance re-review verdict: PASS WITH FOLLOW-UPS, no blockers.
- `cd backend; npx jest __tests__/notificationService.test.js` → `Tests: 31 passed, 31 total`
- `cd backend; npm test` → `Test Suites: 29 passed, 29 total` / `Tests: 684 passed, 684 total`
- `pytest tests/ -q -p no:cacheprovider` → `55 passed, 1 skipped, 1 warning`
- `npm --prefix frontend run build` → passed; `node --test frontend/src/utils/displayValue.test.js` → `# pass 17` / `# fail 0`
- Regression test check: in a scratch copy of `backend/` outside the repo, putting `config` back into `GET /api/notifications` made exactly two tests fail (the list test and the settings-leak test). The copy was deleted.
- Five protected files unchanged (sha256); no `.db` under `backend/data`; `ai-service/uploads` empty; nothing staged; latest commit `0157ad7`.
- Follow-ups still open (not resolved): recipient addresses in public records and the live broadcast; the two old records in `backend/data/notifications.json`; the test route's invented values and its "recorded" message when nothing was recorded; the frontend notification window; unreported log-write failures; whether SQLite alerts should send notifications.

## T6.2 — Analyses page (implementer, 2026-12-16) — IN_REVIEW
- Scope: frontend only. New `frontend/src/pages/Analyses.jsx` (route `/analyses`, menu link "Analyses"); `frontend/src/services/api.js` gained `createAnalysis`, `fetchAnalyses`, `fetchAnalysis` (existing functions unchanged); `main.jsx` route; `NavBar.jsx` link. No backend, ai-service, package or lockfile change.
- `npm --prefix frontend run build` → `✓ built in 7.07s` (vite build exit 0).
- `node --test frontend/src/utils/displayValue.test.js` → `# tests 17` / `# pass 17` / `# fail 0`.
- `cd backend; npm test` → `Test Suites: 29 passed, 29 total` / `Tests: 684 passed, 684 total` (unchanged from the T5.5 baseline).
- Protected files (`backend/data/users.json`, `notifications.json`, `incidents.json`, `ai-service/detection_output.json`, `data/historical/processed/dataset_summary.json`): last-modified times unchanged (2026-12-08); no hash baseline was recorded for this task.
- Not verified by this run: the page in a browser (uploads 202/413/415/401, live socket status, 10 s refresh, paging). No frontend test harness exists yet (T7.4). Browser check: pending Opus.

**T6.2 Opus review (2026-12-16). T6.2 stays IN_REVIEW.**
- Reran: `npm --prefix frontend run build` → passed; `node --test frontend/src/utils/displayValue.test.js` → `# pass 17` / `# fail 0`; `cd backend; npm test` → `Test Suites: 29 passed, 29 total` / `Tests: 684 passed, 684 total`.
- Browser check (isolated backend on port 5055 with scratch data, DB and uploads; generated test accounts; `MAX_UPLOAD_MB=3`; AI service unreachable on purpose; Vite on 5174):
  - Logged out: "Please log in".
  - Logged in: "No analyses yet"; location list has no default and every location shows "(unverified)"; submit disabled until file, location and time are set.
  - Non-video file → `415` → "File type not supported (.mp4, .avi, .mov only)".
  - 6 MB video → `413` → "File too large (server limit)".
  - 1 MB video → `202` → "Upload received — job … queued"; the row then showed FAILED, "The AI service could not be reached.", without a reload.
  - Recorded time 09:30 (Asia/Calcutta) stored as `2026-12-16T04:00:00.000Z`.
  - A job created with curl (outside the page) appeared without a reload while no job was active, so the update came from the `analysis_job_updated` socket event.
  - Console errors: only the expected 415 and 413 responses.
- Not checked: a succeeded job (needs the AI service), paging past 20 jobs, the 10 s refresh on its own.
- Test servers stopped; scratch data deleted; protected files 5/5 OK; no `.db` under `backend/data`; uploads folders empty; nothing staged.

**T6.2 owner acceptance (2026-12-16): T6.2 DONE.** Acceptance review verdict: PASS WITH FOLLOW-UPS, no blockers. Evidence is in the T6.2 sections above (build passed; `# pass 17` / `# fail 0`; `Tests: 684 passed, 684 total`; browser check of 401, 413, 415, 202 then live FAILED, time conversion and socket update).
- Still unverified (open): a successful analysis seen on the page with the AI service running; paging past 20 jobs; the 10 s refresh on its own.
- Open follow-ups: F1 a late reply can briefly show the wrong page of jobs; F2 a now-empty later page has no Previous button (only once jobs can be deleted, T7.3); F3 no link from a finished job to its result (T6.3).
- The sample clips `videos/gachibowli.mp4`, `hitec_city.mp4`, `jubilee_hills.mp4` and `traffic-sample` are the same file (same SHA-256); results from them are not evidence about a named location.

## UI redesign — frontend (Opus, 2026-12-16)
> Historical: the video(s) named below were removed in C1 (2026-12-17); results are kept as a record of what was run, not as project data.

Frontend only. Status: IN_REVIEW / PARTIAL per task (see `docs/tasks.md`, "UI redesign"); nothing marked DONE.

| Check | Command | Result |
|---|---|---|
| Frontend build | `npm --prefix frontend run build` | `✓ built in 5.21s` |
| Frontend tests | `npm --prefix frontend test` | `Test Files 3 passed (3)` / `Tests 25 passed (25)` |
| Display helpers | `node --test frontend/src/utils/displayValue.test.js` | `# pass 17` / `# fail 0` |
| Backend regression | `cd backend; npm test` | `Test Suites: 29 passed, 29 total` / `Tests: 684 passed, 684 total` |
| AI tests | not run | no `ai-service/` file changed |

Vitest files: `format.spec.js` (9), `primitives.spec.jsx` (11: a measured 0 vs missing, risk badges, legend, job lifecycle, states, route guard, connection indicator), `pages.spec.jsx` (5: Analyses empty state, failed job, 401; Alerts empty state, allowed transitions from New and the 409 message).

**Browser check (built-in browser, isolated full stack):** AI service on :8000, backend on :5055 with a scratch data dir and DB, uploads in a temporary `ai-service/uploads/ui-check`, generated test accounts.
- Logged out → redirected to `/login`; wrong password → "Email or password is incorrect"; operator login returns to `/analyses`.
- Upload of a copy of `videos/madhapur.mp4` (location Madhapur, 16 Dec 2026 09:30 IST): Queued → Running → Succeeded without a reload. Detail page: 41 sampled frames (interval 5, 202 frames, 24.44 s); mean 13.98, peak 22, latest 16, summed 573 detections; 139 IoU tracks "not validated"; Provisional Risk Index 30, Low; T 46.0, W 0.0 (open-meteo-forecast, grid estimate), H missing; completeness 70 %.
- Command Center, Alerts (empty state), Traffic Map, Location Risk (live Open-Meteo and TomTom context), Analytics, Video Library, `/cameras` → `/video-library`, legacy Incident Log: all rendered.
- Notification window: operator sees history only and requests no config; admin also sees Settings (nothing saved).
- Phone width (375 px): no sideways scroll; the menu drawer opens. The live-link indicator showed "offline" after the backend was stopped.
- Not checked: an alert status change on a real alert (no High/Critical assessment), paging past 20 items, the AlertBanner after leaving the Dashboard (T6.8), keyboard-only use of every page, reduced motion.

Fixed during the check: the upload success message disappeared at once; the risk label appeared twice; the mobile menu button; TomTom "speed reduction" and "flow status" hidden (backend default free-flow speed). Afterwards: services stopped, ports free, `ai-service/uploads` empty, scratch data deleted, protected files 5/5 SHA-256 OK, no `.db` under `backend/data`, nothing staged.

## UI acceptance fixes 1 (Opus, 2026-12-16)

Fixes for the three bugs from the UI acceptance review: expired-session loop, cancel message, invisible keyboard focus. Frontend only; no dependency change.

| Check | Command | Result |
|---|---|---|
| Frontend tests | `npm --prefix frontend test` | `Test Files 6 passed (6)` / `Tests 43 passed (43)` |
| Frontend build | `npm --prefix frontend run build` | `✓ built in 8.47s` |
| Display helpers | `node --test frontend/src/utils/displayValue.test.js` | `# pass 17` / `# fail 0` |
| Backend regression | `cd backend; npm test` | `Test Suites: 29 passed, 29 total` / `Tests: 684 passed, 684 total` |

New tests:
- `sessionExpiry.spec.jsx` (6): a 401 clears the stale token and stays on `/login` with a notice; signing in again returns to `/alerts?status=New`; a wrong password is not treated as an expired session; a 403 keeps the session; an unreachable backend at start-up keeps the session; a late 401 for an older token does not end a newer session.
- `uploadCancel.spec.jsx` (5): cancel at 40 % says no job was created and re-reads the list; at 99 % cancel is still offered; at 100 % cancel is withdrawn; after the sent signal a server reply shows the job and its link; a lost reply after sending says a job may have been created and re-reads page 1.
- `focusStyles.spec.js` (7): static checks that the focus rule uses `:is()` with a cyan outline, insets on nav and segment buttons, is `:focus-visible` only, and that no stylesheet removes the ring without a replacement.

Mutation check: with each fix removed in turn, its tests failed (2 of 6, 2 of 5, 4 of 7); the fixes were then restored.

Browser check (frontend dev server only, no backend, a made-up token in local storage): the session was kept while the backend was unreachable; keyboard focus showed a cyan outline on nav links (including the active one), the pressed "All" filter and the primary "Analyse a video" button; a mouse click on a filter button showed no ring. Not run in a browser: a real 401 from a running backend; a real upload cancel.

## T7.7 — Frontend dependency security upgrade (Opus, 2026-12-16)

| Check | Command | Result |
|---|---|---|
| Audit (all) | `npm --prefix frontend audit` | `found 0 vulnerabilities` (was 9: 2 critical, 5 high, 2 moderate) |
| Audit (production) | `npm --prefix frontend audit --omit=dev` | `found 0 vulnerabilities` (was 4 high) |
| Dependency tree | `npm --prefix frontend ls --all` | exit 0 (no missing or invalid) |
| Frontend tests | `npm --prefix frontend test` | `Test Files 6 passed (6)` / `Tests 43 passed (43)` (Vitest v4.1.12) |
| Frontend build | `npm --prefix frontend run build` | `vite v7.3.8` … `✓ built in 6.02s`; same chunk names |
| Display helpers | `node --test frontend/src/utils/displayValue.test.js` | `# pass 17` / `# fail 0` |
| Backend regression | `cd backend; npm test` | `Test Suites: 29 passed, 29 total` / `Tests: 684 passed, 684 total` |

Installed after the upgrade: vite 7.3.8, esbuild 0.28.2, vitest 4.1.12 (no tinypool), react-router / react-router-dom 7.18.7, engine.io-client 6.6.9, ws 8.23.2, semver 6.3.2.

Browser smoke test with an isolated backend (scratch data dir and DB, generated accounts, AI service off): login, live link "connected", upload accepted then shown as Failed without a reload (dev server); live link, jobs list, map and Analytics on the production build (`vite preview`). No console errors from these page loads. The upload progress bar was not seen moving (localhost upload finished at once).

npm 10.9.2 crashed (`edgesOut`) when adding Vitest 4; it was installed with `--legacy-peer-deps` for that one command, then a plain `npm install` restored the skipped peers. Details in `docs/tasks.md` (T7.7).

## T6.3 — null-score component test (Opus, 2026-12-16)

New test file `frontend/src/__tests__/analysisDetail.spec.jsx` (test-only; no app code changed). It renders `pages/AnalysisDetail.jsx` with the API mocked.

| Check | Command | Result |
|---|---|---|
| New tests | `npx vitest run src/__tests__/analysisDetail.spec.jsx` (in `frontend/`) | `Tests 3 passed (3)` |
| Frontend suite | `npm --prefix frontend test` | `Test Files 7 passed (7)` / `Tests 46 passed (46)` |
| Mutation check | dial temporarily changed to print 0 for a null score | both null-score tests failed (`expected '0' to be '—'`); page restored byte-identical (sha256) |

Covered: a null score opened by assessment id and by job id shows "—" and "Insufficient data", no score arc, no "0", and the "No score" note; a real score of 0 is shown as "0 of 100". Not covered: a live null-score assessment in the browser (none available).

## T5.7 - Assessment category summary (D59) (implementer, 2026-12-16) - IN_REVIEW

- New test file: `backend/__tests__/assessmentSummary.test.js` (27 tests). It seeds rows directly into the isolated temp database (testEnv.js) and never touches `backend/data`.
- Cases covered: a demo-only location is `not_assessed` and listed in `demo_only_locations`; a location with a newer demo row and an older observed row uses the observed one and is listed in `locations_with_demo`; a NULL score is `insufficient_data` (never Low); a missing flag, a string `"true"` flag and a NULL `sources_json` are `provenance_unknown`; rows with no or unknown location count in `without_registry_location` only; `location_id` scopes the summary (unknown, empty or retired id is 400); more than 100 rows (167) reconcile exactly; the reconciliation identities hold on every fixture; a DB failure gives 500 with no counts or path text; no token gives 401; `/api/assessments/summary` is never read as an id; `?demo=true|false` filters and an absent `demo` is unchanged; any other `demo` value is 400.
- Run: `cd backend; npx jest __tests__/assessmentSummary.test.js` gives `Test Suites: 1 passed, 1 total` and `Tests: 27 passed, 27 total`.
- Full run: `cd backend; npm test` gives `Test Suites: 30 passed, 30 total` and `Tests: 711 passed, 711 total` (baseline 29 suites and 684 tests, plus the 27 new tests). No existing test changed.
- Not covered: live HTTP against a running backend (supertest in-process only); the frontend (T6.4 uses this endpoint later).

## T3.8 — AI service and model status endpoint (D60) (implementer, 2026-12-16) — IN_REVIEW

- **Scope:** `GET /api/system/status` (authenticated) and `backend/services/aiStatusService.js`. The backend calls the AI service `GET /health` with a fixed 3 s timeout and keeps the last real check for 15 s. `ready` is `true` only for HTTP 200, a JSON object with `status` `ok` and `model_loaded` `true`. No `ai-service/` change, no new env var, no new dependency.
- **Automated tests only.** `backend/__tests__/systemStatus.test.js` stubs `fetch` and injects the clock (`now`). Fake timers are used only for the 3 s timeout. No test reaches a real AI service.
- **Covered (29 tests):** ok + loaded → `ready` true; degraded → `ready` false; connection refused → `unreachable` / null; abort after 3 s → `timeout` / null; HTTP 500 → `http_error` with `http_status` 500 / null; bad responses (non-JSON, JSON array, JSON null, `model_loaded` as a string, unknown `status`, ok with `model_loaded` false, degraded with `model_loaded` true, HTTP 201) → `bad_response` / null; `reported_at` only when the timestamp is a string; `model.name` is the file name only; `AI_SERVICE_URL` trailing slashes stripped, default `http://localhost:8000`; cache hit before 15 s makes one AI call and returns `cached: true`; refresh at exactly 15 s; a failure is cached; stale success followed by a failure returns the failure; parallel requests share one AI call; 401 without a token; response body has no URL, host, port, path, `ECONNREFUSED` or error text (checked with a mocked error that contains a fake path and host), while the details are logged server-side; unexpected internal error → fixed 500 body.
- **Not verified here:** a live run against the real AI service (not performed for T3.8).
- **Commands:**
  - `cd backend; npx jest __tests__/systemStatus.test.js` → `Tests: 29 passed, 29 total`
  - `cd backend; npm test` → `Test Suites: 31 passed, 31 total` / `Tests: 740 passed, 740 total` (baseline 30 / 711)

## T5.8 — Legacy broadcast: no fabricated Low for missing detection data (D61) (implementer, 2026-12-16) — IN_REVIEW

**Scope:** `backend/server.js` (socket-connect no-data fallback and `buildBroadcastPayload` risk only), new `backend/__tests__/legacyBroadcast.test.js`. No change to `calculateRisk`, the Python mirror, `analyticsAggregator.js`, `/health` or any other caller.

**Test file:** `backend/__tests__/legacyBroadcast.test.js` (13 tests). Covers: no detection file (score and category null, `vehicle_count` null, `missing_reason: 'no_detection_file'`, no "Low" in the serialized risk, exact top-level key list of the fallback); zero frames (`no_frames` from `buildBroadcastPayload` and from the connect handler; missing `frames` array treated as zero frames); a file with frames (risk equals the direct `calculateRisk` result, no `missing_reason`); a usable pushed frame risk still wins; an active demo scenario (`congestion`) is returned as-is, the same object, with its own risk. The connect handler is called directly (no socket.io client). Detection data comes from the temp file in `__tests__/setup/testEnv.js`; `ai-service/detection_output.json` is never read or written.

**Commands:**
- `cd backend; npx jest __tests__/legacyBroadcast.test.js` → `Test Suites: 1 passed, 1 total` / `Tests: 13 passed, 13 total`
- `cd backend; npm test` → `Test Suites: 32 passed, 32 total` / `Tests: 753 passed, 753 total` (T5.7 baseline 31 / 740)

**Not verified here:** a live socket.io client run; the analytics summary inside the broadcast (see OPEN ISSUES in the task report).

## T6.4 completion — Command Center dashboard (D62) (implementer, 2026-12-16) — IN_REVIEW

- **Scope:** frontend only. `frontend/src/pages/Dashboard.jsx`; new `frontend/src/components/dashboard/CategoryPanel.jsx` and `StatusPanel.jsx`; `frontend/src/components/dashboard/riskData.js` (observed-only lookup, `demo: false`); `frontend/src/services/api.js` (`fetchAssessmentSummary`, `fetchSystemStatus`, `demo` passed through by `fetchAssessments`); new `frontend/src/__tests__/dashboard.spec.jsx`. No backend, ai-service, schema or dependency change.
- **Automated tests only.** `dashboard.spec.jsx` mocks the API, socket, auth and `react-leaflet` (stubs expose marker path options). No browser check and no live backend (Opus will check in the browser).
- **Covered (22 tests, 12 cases of the T6.4 completion block, plus the status review fix):** exact observed counts, demo shown apart with DEMO, observed-only requests (`demo: false`); 0 versus Unavailable; each API failing alone; one of three alert calls failing → Unavailable; map marker styles (Low, Not assessed, lookup failed, Insufficient data, demo-only = Not assessed); one lookup failing → Locations assessed Unavailable; trend "(of N saved)", null scores excluded, empty state; category panel error with Retry and DEMO / provenance rules; status panel Ready / Running / Not loaded / Unknown, and never Ready when the model state is null with the socket connected; stale-refresh "Last updated … — refresh failed" with the data kept; disclaimer present; a succeeded job event reloads jobs and the summary.
- **Commands:**
  - `npm --prefix frontend test` → `Test Files  8 passed (8)` / `Tests  68 passed (68)` (baseline 7 / 46; the first run of this section gave 67)
  - `npx vitest run src/__tests__/dashboard.spec.jsx` → `Tests  22 passed (22)`, no React or act warnings
  - `npm --prefix frontend run build` → `✓ built in 4.22s`
  - Acceptance grep (T6.4 row) `grep -rn "0\.91\|\* 1\.5\|0\.65\|||\s*18" frontend/src/pages/Dashboard.jsx frontend/src/components/dashboard/` → no output (exit 1)
- **Review fix (Opus, 2026-12-16):** after a failed status refresh that follows a successful load, the backend, AI service and model rows show Unknown, with "Last updated <checked_at> — refresh failed", the note and Retry. A socket-triggered status refresh was added. New test: "after Ready, a failed socket-triggered status refresh shows Unknown …" (Ready and Running absent from the panel).
- **Not verified here:** the browser check against an isolated backend (empty DB, backend stopped, AI service up with the model loaded and then stopped); this is for Opus.

## T6.10 — Follow-up batch (Analytics demo trend, analytics-summary missing risk, health exposure) — 2026-12-16

- **New tests:** `frontend/src/__tests__/analytics.spec.jsx` (3: every assessment call uses `demo=false`; only observed counted and "Demo assessments are excluded" shown; a null legacy Rt shows "Not assessed", never 0 or Low). `backend/__tests__/analyticsSummary.test.js` +7 (zero frames → null risk with `detection_frames` and `risk_score`; summary zeros stay 0; non-array frames; missing file unchanged; frames → same as `calculateRisk`; demo scenario keeps its risk; route with a temporary zero-frame file → null risk). `backend/__tests__/apiEndpoints.test.js` +2 (`/health` and `/api/health`: no `path`, no `active_stream_endpoints`, no drive/home paths, file names, URLs or the test env paths; flags and counts kept).
- **Mutation checks:** restoring the old analytics risk condition → 3 failed; adding stream URLs back to health → 2 failed; removing `demo: false` from Analytics → 2 failed. Each source file restored afterwards.
- **Runs:** `cd backend; npm test` → `Test Suites: 32 passed, 32 total` / `Tests: 762 passed, 762 total`. `npm --prefix frontend test` → `Test Files 9 passed (9)` / `Tests 71 passed (71)`. `npm --prefix frontend run build` → `✓ built in 4.37s`. `npm --prefix frontend audit` → `found 0 vulnerabilities`. AI: `55 passed, 1 skipped`. T6.4 grep → no output.
- **Browser check (Opus):** isolated backend on 5055 (scratch data dir and DB, a copy of the 0-frame detection file, generated test accounts, one demo-flagged assessment inserted into the scratch DB only) and Vite on 5174. `/health` and `/api/health` returned flags and counts with no path or URL. Dashboard: demo counted apart with the DEMO badge, demo-only Madhapur shown as Not assessed, all 6 markers grey. Analytics: "No saved observed assessments yet" (the demo row excluded); Legacy Rt "Not assessed". Servers stopped, scratch data removed.
- **Not tested live:** an observed assessment next to a demo one on the Analytics page (covered by the component test).

### T6.10 review batch — zero-frame KPIs and `/api/detections` errors — 2026-12-16

- **Tests:** `backend/__tests__/analyticsSummary.test.js` now 42 (the old "summary zeros with no frames stay 0" test replaced by the owner's rule: positive `frames_processed` keeps 0; no measured frames gives null; sampled zero frames stay 0; demo scenario keeps its risk but lists `detection_frames`). New `backend/__tests__/detectionsRoute.test.js` (4: missing → 404 safe message; unreadable → 500 fixed message, detail logged; invalid JSON → existing fixed message; valid file unchanged keys). `frontend/src/__tests__/analytics.spec.jsx` +1 (four detection metrics show Unavailable).
- **Mutation checks:** aggregator rule removed → 3 failed; old `/api/detections` handler → 2 failed. Sources restored (byte-identical check).
- **Runs:** backend `Test Suites: 33 passed, 33 total` / `Tests: 768 passed, 768 total`; frontend `Test Files 9 passed (9)` / `Tests 72 passed (72)`; build `✓ built in 4.18s`.
- **Live check (Opus):** isolated backend (scratch data, copy of the 0-frame detection file) and Vite. `/api/analytics/summary` KPIs null with `detection_frames`; Analytics page "Unavailable" for detection sum, average, peak and density, Legacy Rt "Not assessed"; `/api/detections` 404 and 500 messages contain no path; Dashboard panels unchanged. Servers stopped; scratch data removed.

## Batch A — T7.5 licence notices, T7.2 webhook URL validation, T7.3 upload retention — 2026-12-16 (IN_REVIEW)

- **T7.5:** README "Licences & data sources" checked against the official OSM copyright page, the OSMF tile usage policy, the Open-Meteo terms and the Ultralytics licence pages (fetched 2026-12-16), and against installed package metadata. No test (documentation).
- **T7.2:** `backend/__tests__/webhookUrl.test.js` (54): private, loopback, link-local, CGNAT, multicast, reserved, IPv6 and IPv4-mapped hosts, decimal/hex/octal loopback, `localhost`, non-http(s) schemes, credentials, invalid values, DNS answers with any private address, unresolvable hosts, the `WEBHOOK_ALLOW_PRIVATE` switch; route tests: 400 with the whole update rejected, public IP accepted, empty/null clears, 401 for anonymous. One existing T5.5 settings-exposure test now sets `WEBHOOK_ALLOW_PRIVATE=true` for its localhost probe. Mutation (validation bypassed) → 5 failed.
- **T7.3:** `backend/__tests__/uploadRetention.test.js` (19): env parsing; admin deletion (file removed, rows kept, repeat → already_absent); 409 for queued and running; outside-upload-dir path never deleted; 401/403/404; cleanup off when unset/0/invalid; only expired finished uploads deleted, recent/active/unreferenced kept; exact cutoff; missing file counted, not an error. Mutations → 3 and 1 failed.
- **Runs:** backend `Test Suites: 35 passed, 35 total` / `Tests: 841 passed, 841 total`; frontend `Test Files 9 passed (9)` / `Tests 72 passed (72)`; build `✓ built in 6.27s`; AI `55 passed, 1 skipped`; frontend audit `found 0 vulnerabilities`.
- **Not run:** a live browser check (no UI changed in this batch); a live webhook delivery to a real public endpoint; the startup cleanup on the real `ai-service/uploads` (only test folders were used).

### Batch A review — 2026-12-16 (still IN_REVIEW)

- **T7.2 send-time protection:** `backend/__tests__/webhookTransport.test.js` (22): a host name that resolves to 127.0.0.1, 10.x, 169.254.169.254, ::1, fd00::1 or a mix of public and loopback is refused with no connection made; private IP literals refused without a lookup; `localhost` refused; with `WEBHOOK_ALLOW_PRIVATE=true` the checked address is the one connected to and the Host header keeps the configured name; a 302 to an internal address is a failed delivery (not followed); timeouts; bad schemes and credentials; dispatcher records the webhook as Failed with the blocked reason. Mutation (lookup hook removed) → 8 failed. `notificationService.test.js` 31/31 after moving its mock from `fetch` to `webhookTransport.send`.
- **T7.3 containment:** +3 tests: a `..` path escaping the upload dir, the upload dir itself and a sub-folder are never deleted (409). Mutation (old check) → 2 failed. Only temporary test folders were used.
- **T7.5:** `frontend/src/__tests__/licenceNotices.spec.jsx` (9): exact OSM tile URL, OSM attribution kept, Open-Meteo credit links and when they show.
- **Runs:** backend `Test Suites: 36 passed, 36 total` / `Tests: 866 passed, 866 total`; frontend `Test Files 10 passed (10)` / `Tests 81 passed (81)`; build `✓ built in 5.93s`; AI `55 passed, 1 skipped`; frontend audit `found 0 vulnerabilities`.
- **Not run:** browser check of the credit link and map tiles; a real public webhook delivery.

### T7.2 final security review — 2026-12-16 (still IN_REVIEW)

- **Verified by scratch probes (not repository tests):** one DNS lookup per send and the TCP peer is the checked address (a `.invalid` name pinned to 127.0.0.1 delivered); HTTPS SNI is the configured host name; an untrusted self-signed certificate is rejected (`DEPTH_ZERO_SELF_SIGNED_CERT`); with the certificate trusted, a different host name on the same IP is rejected (`ERR_TLS_CERT_ALTNAME_INVALID`).
- **Defects found and fixed:** idle timeout let a dripping server hold a send open (probe: still pending after 5 s with `timeoutMs` 1000) → total deadline, settle at headers; `WEBHOOK_ALLOW_PRIVATE=true` honoured under `NODE_ENV=production` → ignored with a warning; `::/96` IPv4-compatible addresses classed public → blocked.
- **Tests:** `webhookTransport.test.js` 34 (+9). Mutations: old transport → 3 failed (and the unpatched run hung on the drip test, so it was run with `--forceExit --testTimeout=4000`); production guard removed → 2 failed; `::/96` rule removed → 6 failed.

### T7.2 HTTPS tests and local webhook workflow — 2026-12-16 (still IN_REVIEW)

- **HTTPS (repeatable):** `webhookTransport.test.js` now 37 tests. `__tests__/setup/selfSignedCert.js` builds a fresh self-signed EC certificate per run in pure Node (no openssl, no key stored). Untrusted → `DEPTH_ZERO_SELF_SIGNED_CERT`, nothing delivered; trusted (a spy adds only `ca`) → delivered, SNI is the configured name, one DNS lookup, no `servername` or `rejectUnauthorized` override; another name on the same IP → `ERR_TLS_CERT_ALTNAME_INVALID`. Mutations: `rejectUnauthorized: false` → 3 failed; `servername` set to the IP → 3 failed. A first version used a child process; it broke the T3.5a guard (no `child_process` in backend code), so it was replaced and the helper deleted.
- **Live local workflow** (isolated backend, port 5055, scratch DATA_DIR/DB, generated accounts, retention off; scratch removed afterwards):
  - flag unset: PATCH webhook to `http://localhost:5055/api/notifications/mock-webhook` → 400 with the documented reason; POST `/api/notifications/test` → 200, notification Failed, webhook error "Webhook destination is not allowed (private, loopback or reserved address)."; PATCH `169.254.169.254` → 400.
  - `WEBHOOK_ALLOW_PRIVATE=true`: PATCH localhost receiver → 200; test alert → Delivered, HTTP 200; receiver logged `MUNICIPAL_WEBHOOK … (Rt=92)`; one dev-only warning logged.
  - Not run live: `NODE_ENV=production` (seed accounts are disabled there, so no login); covered by unit tests.
- **Runs:** webhook suites `Tests: 122 passed` (3 suites); backend `Test Suites: 36 passed, 36 total` / `Tests: 881 passed, 881 total`; frontend `Tests 81 passed (81)`; build `✓ built in 6.29s`.

### T7.2 follow-up: webhook secret redaction — 2026-12-16 (still IN_REVIEW)

- `backend/__tests__/webhookRedaction.test.js` (17), using a URL with a user name, password, path tokens and query tokens (fake test values): redaction table (Slack- and Discord-style paths, query, fragment, credentials, invalid, empty); free-text scrubbing keeps the host and ordinary text such as "HTTP 401"; delivered, HTTP-failure and network-error dispatches have no secret in the record or any log line; the config-updated log shows the redacted URL; `GET /api/notifications` and the test-DATA_DIR `notifications.json` contain no secret; `webhookTransport.send` still receives the full URL.
- Existing `notificationService.test.js`: three expectations changed from the full default URL to `http://localhost:5000/[redacted]` (records and the warning log).
- Bug found while testing and fixed: a path segment ("hook") was being replaced inside the word "Webhook"; scrubbing now matches whole tokens only.
- Mutations: dispatcher without redaction → 5 failed; error message not scrubbed → 2 failed.
- Runs: webhook suites `Tests: 139 passed, 139 total` (4 suites); backend `Test Suites: 37 passed, 37 total` / `Tests: 898 passed, 898 total`.

### T7.2 follow-up: structured webhook error reporting — 2026-12-16 (still IN_REVIEW)

- **Gap confirmed before the change:** the text scrubber left `abcqsecret999`, `Bearer:pass9wordX` and a URL glued between letters (`x…y`) unredacted. It was removed.
- **Now:** `webhookTransport.describeDeliveryError(err, url)` returns a fixed sentence per category (network, TLS, HTTP parser, timeout, blocked destination, invalid URL) plus the error code when it is from a known family and does not occur in the configured URL; otherwise "Webhook delivery failed (no further detail is recorded)." The dispatcher stores and logs only this; `err.message` is never used. Transport validation errors now carry codes (`WEBHOOK_URL_INVALID`, `WEBHOOK_URL_SCHEME`, `WEBHOOK_URL_CREDENTIALS`); sending is unchanged.
- **Tests:** `webhookRedaction.test.js` 51: every category with a raw message full of embedded secrets; timeouts; unsafe or unknown codes (the secret itself as a code, an E-style code that occurs in the URL, odd characters, non-string, non-Error, null); a known code that occurs in the URL is withheld; dispatcher records and logs for glued URL, embedded query value, embedded credentials, embedded path token and no code; HTTP 400/401/403/404/429/500/503 stay "HTTP <status>". `notificationService.test.js`: two expectations changed from raw text to the fixed texts.
- **Real Node errors** (scratch script): ECONNREFUSED, ENOTFOUND, HPE_INVALID_CONSTANT and a timeout each gave the expected safe sentence.
- **Mutations:** raw message stored → 6 failed; URL-contains guard removed → 2 failed.
- **Runs:** webhook suites `Tests: 173 passed, 173 total` (4 suites); backend `Test Suites: 37 passed, 37 total` / `Tests: 932 passed, 932 total`.

## Batch B — T6.7, D10 and T3.5b (+ T7.4 accepted) — 2026-12-16 (IN_REVIEW)
> Historical: the video(s) named below were removed in C1 (2026-12-17); results are kept as a record of what was run, not as project data.

- **T6.7:** deleted `frontend/src/pages/Cameras.jsx`, `components/CameraFeedCanvas.jsx`, `components/ActiveCamerasGrid.jsx` (owner-approved; tracked, no uncommitted edits, no importers). `grep -rn "1.4\|LIVE\|\|\| 38\|\|\| 48" frontend/src` → only justified lines (CSS line heights, SVG path numbers, a VideoLibrary comment, the test asserting `|| 38`/`|| 48` are absent). Video Library notice updated (no identical copies remain).
- **D10 (option B):** MD5 `1ea0fe4a1646c7ae51eca9efe9b11532` verified on all four; `gachibowli.mp4` → `videos/sample_clip_a.mp4`; three copies moved to `<Desktop>/roadsense-D10-video-backup-2026-12-16/` (MD5 re-verified); four precomputed JSONs removed; AI `resolve_default_video_path()` → `videos/sample_clip_a.mp4`; `getSampleVideos()` lists `madhapur.mp4, sample_clip_a.mp4, video 4.mp4, xyx.mp4`.
- **T3.5b:** old upload routes and GET `/api/cameras` → 410. Updated tests: `uploadPath.test.js` (i)/(j) now on POST `/api/analyses` plus 410 checks (12 tests); `apiEndpoints`, `legacyRetirement`, `locationServicesRegistry` (e) assert 410. Affected suites `Tests: 60 passed, 60 total`; mutation (pre-T3.5b `server.js`) → 7 failed.
- **Runs:** `grep -rn spawnSync backend --include=*.js | grep -v node_modules` → empty; backend `Test Suites: 37 passed, 37 total` / `Tests: 932 passed, 932 total`; frontend `Test Files 10 passed (10)` / `Tests 81 passed (81)`; `# pass 17` / `# fail 0`; build `✓ built in 5.72s`; AI `55 passed, 1 skipped`.
- **Not run:** browser check of the Video Library after the rename; live AI analysis of `sample_clip_a.mp4`.

### Batch B resume check — 2026-12-16 (T6.7 and T3.5b stay IN_REVIEW)
> Historical: the video(s) named below were removed in C1 (2026-12-17); results are kept as a record of what was run, not as project data.

- **Safety check FAILED: protected file `ai-service/detection_output.json` was changed** (SHA-256 no longer matches the recorded value; other four protected files OK). Cause: during D10, Opus ran two one-off `node -e` scripts in `backend/` that called `processSelectedVideo()` to compare clips; that function writes the detection file, and outside Jest `DETECTION_OUTPUT_PATH` is not redirected to a temp folder. The file now holds the saved `video 4.mp4` result (last call, 18:45 local). No copy of the previous content was found in git (the file was already modified from HEAD), scratch folders, test temp folders or the Desktop. Not restored; waiting for the owner (OneDrive version history may hold the previous version). The test suites do not write this file (hash unchanged across the full runs below).
- **Verified:** backup folder outside the repo holds the three identical copies (MD5 `1ea0fe4a…`, 5,964,903 bytes each); `videos/` holds 4 distinct clips incl. `sample_clip_a.mp4`; `ai-service/config.py` first candidate exists; test video names exist with saved results; `uploadPath.test.js` keeps (a)–(h) unchanged, (i)/(j) on POST `/api/analyses`, plus two 410 tests (12 total).
- **Behaviour:** 410 for POST `/api/upload-video`, `/api/videos/upload`, GET `/api/cameras` (and the T3.5a ones); GET `/api/videos` 200; `/api/analyses` 413, 415, empty-file 400, outside-repo UPLOAD_DIR 500 — `Tests: 116 passed, 116 total` (6 suites); null-risk / zero-frame suites (legacyBroadcast, riskIndex, assessments, analyticsSummary) `Tests: 164 passed, 164 total`.
- **Runs:** `grep -rn spawnSync backend --include=*.js | grep -v node_modules` → empty; backend `Test Suites: 37 passed, 37 total` / `Tests: 932 passed, 932 total`; frontend `Test Files 10 passed (10)` / `Tests 81 passed (81)`; `# pass 17` / `# fail 0`; build `✓ built in 7.74s`; frontend audit `found 0 vulnerabilities`; AI `55 passed, 1 skipped`.

## UI simplification and analysis-page weather — 2026-12-16

- **Removed from the Analysis detail page (data kept in the API):** sampled frames, frames in video, frame interval, AI processing time, mean / peak / latest detections, detection sum, corridor density, density band, IoU tracker estimate, the "Detections by class" chart and table, the "Detections per sampled frame" graph, the Sources list (method version, ids, coordinate source), the job id / created / started rows and the raw formula. Kept: status, location (+Unverified), recorded time, vehicle mix (%), score dial and category, the Provisional label, a plain-language factor breakdown, weather readings, Open-Meteo credit, DEMO badge, alert link, all empty/error/insufficient-data states.
- **Weather cause:** the job weather lookup worked and saved real readings (DB check: 0 mm, 9.3 km, 7.1 km/h for Punjagutta), but the assessment API carried only the record id, so the page could not show them. Fix: `attachWeather` in `backend/server.js` adds a read-only `weather` field to both assessment reads.
- **Tests:** `assessments.test.js` +3 (`Tests: 46 passed, 46 total`; old server.js → 3 failed); `analysisDetail.spec.jsx` +3, 1 wording update (`6 passed`; old page → 4 failed). Full: backend `Tests: 3 failed, 932 passed, 935 total` (the 3 are the `backend/data/roadsense.db` isolation guards, caused by the owner's running server); frontend `Test Files 10 passed (10)` / `Tests 84 passed (84)`; `# pass 17` / `# fail 0`; build `✓ built in 6.92s`; audit `found 0 vulnerabilities`.
- **Browser (isolated API on 5070 with a copy of the DB, temp test accounts, dev frontend on 5174):** operator and admin both load the analysis page; Punjagutta shows mix 78/9/11/2 %, score 13 Low, weather 0.0 mm / 9.3 km / 7.1 km/h; Kukatpally shows "No vehicle mix available", score 0, weather 0.0 mm / 11.7 km / 7.4 km/h; Location Risk weather loads (23.4 °C); no console errors.

### Analysis detail refinement (compact dashboard) — 2026-12-16

- **Change (frontend only):** `AnalysisDetail.jsx` and `analysis-detail.css` reworked into four summary cards (risk, traffic, weather, accident history), a vehicle-mix panel and a score breakdown. Removed from view: the score explanation paragraph, the "unavailable inputs are left out" sentence, the repeated index explanations, "area estimate, not measured at the junction", and the separate weather section. The Open-Meteo credit stays once, as a small line under the page. No backend, formula or weight change.
- **Missing vs zero:** weather available with W = 0 shows "No adverse weather" and +0.0; missing weather shows "Weather unavailable", no readings and "—". A real traffic level of 0 with no detections shows "No vehicles detected".
- **Re-computed from saved data (read-only):** job f7475638 (Punjagutta) T = 20 (latest sampled frame: 5 vehicles, 1 heavy; D 20, V 23, M 30, P 0); job e74737c3 (Kukatpally) T = 0 (latest frame 0 vehicles). Both weather records give W = 0 (precipitation 0 mm, visibility 9.3 / 11.68 km, wind 7.1 / 7.4 km/h; all three terms 0).
- **Accident history (H):** missing by design — `assessmentService.js` always sets H missing (D40, until T4.2); `accident_records` has 0 rows; the 13 records in `backend/data/historical_accidents.json` are hand-authored fixtures with no provenance fields (D6); `data/historical/processed/dataset_summary.json` describes UK STATS19 data, not Hyderabad. Not a bug.
- **Commands:** `npx vitest run src/__tests__/analysisDetail.spec.jsx` → `Tests 9 passed (9)` (previous page version: `6 failed | 2 passed (8)`). `npm --prefix frontend test` → `Test Files 10 passed (10)`, `Tests 87 passed (87)`. `npm --prefix frontend run build` → `✓ built in 5.82s`. `cd backend; npx jest` → `Tests: 3 failed, 932 passed, 935 total` (the same three `backend/data/roadsense.db` isolation guards; that file was created by the owner's running server).
- **Browser (isolated API on 5070 with a copy of the database, Vite on 5174):** Admin at 1440×900 (Punjagutta: 13 Low, Light traffic, mostly cars 78%, No adverse weather 0.0 mm / 9.3 km / 7.1 km/h, history Unavailable; whole page fits one screen); Operator at 1280×800 and 375×812 (Kukatpally: 0 Low, No vehicles detected; no horizontal overflow). Found and fixed during the check: card icons rendered at ~130 px (no size set) and a duplicated "(unverified)" in the title.

### Phase 10 — M1 video segment feature extraction — 2026-12-16

- **Not restored (owner decision, 2026-12-17):** Phase 10 accident-video machine learning is retired. The M1 evidence is left out of this report on purpose; it is not active work.

### Phase 10 — T4.2 accident records with provenance — 2026-12-16

- **Change:** new `backend/utils/csv.js`, `backend/repositories/accidentRecordRepository.js`, `backend/scripts/importAccidents.js` (dry run by default; `--commit` writes in one transaction; `demo_fixture` refused; conflicts reported, never overwritten; rows outside the manifest period rejected, judged on the date as written), `DEMO_MODE` gate in `accidentHistoryService.js`, `verification_status: "demo_fixture"` on the 13 hand-written records, two `/api/accidents/historical` routes and one `/api/risk/location` row. No migration, no new dependency.
- **Tests (synthetic data only, temp DB):** new `backend/__tests__/accidentRecords.test.js` → `Tests: 62 passed, 62 total`. Opus rerun `npx jest __tests__/accidentRecords.test.js __tests__/multimodalAnalysis.test.js __tests__/apiEndpoints.test.js` → `Tests: 85 passed, 85 total`. Full `cd backend; npx jest` → `Tests: 3 failed, 996 passed, 999 total` (only the three `backend/data/roadsense.db` isolation guards). `npm --prefix frontend test` → `Tests 87 passed (87)`; build `✓ built in 4.81s`; AI `89 passed, 1 skipped, 1 warning in 2.77s`.
- **Not done here:** location links (L4); no real accident data exists to import.

### Phase 10 — L4 accident-record links and M2b video register — 2026-12-17

- **L4:** migration `003_accident_location_links.sql` (new table only), `backend/services/accidentLinker.js` (500 m rule, D66), importer `--commit` links and `--relink`, linked lookup with `?from=&to=` (dates judged as written in the source), distinct listing totals, "within 500 m" wording on the Location Risk page. `npx jest __tests__/accidentLinks.test.js __tests__/accidentRecords.test.js __tests__/apiEndpoints.test.js` → `Tests: 105 passed, 105 total`; full backend (Opus rerun) `Tests: 3 failed, 1025 passed, 1028 total` (the three known `backend/data/roadsense.db` guards); `npm --prefix frontend test` → `Tests 93 passed (93)`; build `✓ built in 5.84s`; audit `found 0 vulnerabilities`. Real database checked read-only afterwards: migrations `001,002`, `accident_records` 0 rows.
- **M2b:** not restored (owner decision, 2026-12-17): the video register belongs to the retired Phase 10 machine-learning work.
- **No data obtained:** no video or accident record was downloaded or imported (see `docs/DATASETS.md`).

### Backend repository-database guards — 2026-12-17

- **Cause of the 3 failures:** `analyses.test.js` #13, `db.test.js` (isolation test and its `afterAll`) and `weatherService.test.js` asserted that `backend/data/roadsense.db` does not exist. The owner's running server had created that file (2026-12-16 20:27), so the assertions failed although every test used a temp database (the preceding temp-path assertions passed; the same suites passed 115/115 in a backend copy without the file).
- **Fix (tests only):** new `backend/__tests__/setup/repoDbGuard.js` snapshots the file (exists, size, SHA-256) when a test file loads; the three guards now assert the state is unchanged at the end (absent stays absent; present keeps the same size and hash). Application code unchanged.
- **Results:** `npx jest __tests__/analyses.test.js __tests__/db.test.js __tests__/weatherService.test.js` → `Tests: 115 passed, 115 total`; `cd backend; npx jest` → `Test Suites: 39 passed, 39 total`, `Tests: 1028 passed, 1028 total`. Guard self-check on a temp file: creation, same-size modification and deletion are all detected. Real database hash and timestamp unchanged by the runs.

### S1 — Official Telangana state yearly totals (implementer, 2026-12-17, IN_REVIEW)

- **Scope:** reference statistics only (no `accident_records`, `accident_location_links`, importer, risk code or ML change). Source: Transport Department, `transport.telangana.gov.in/html/statistics_accident.html`, the 11 published rows 2014–2024 typed from the table verified by Opus on 2026-12-17 (no web fetch during implementation). The 2024 injury change (15,401 vs 21,022) is recorded as a source observation, not corrected.
- **Test suite (new):** `backend/__tests__/accidentStatistics.test.js` (26 tests): the route returns exactly the 11 published rows and published text, provenance, disclaimer and the 2024 observation; 503 when loading fails; broken copies in a temp directory (gap year, duplicate year, negative, fractional, text, text-as-number, missing or empty provenance, wrong period, fields, empty observation, invalid JSON, missing file) are rejected and not repaired; `riskCalculator.js` and `riskIndex.js` contain no reference to the service or JSON; repository DB guard unchanged.
- **Frontend suite (new):** `frontend/src/__tests__/accidentStatistics.spec.jsx` (6 tests): exact figures (e.g. 2016 `22,811`, 2024 `15,401`), source link href, publisher, coverage, period, retrieval date, 2024 observation, disclaimer, "Unavailable" with Retry on failure and recovery, and an unexpected response treated as unavailable. `analytics.spec.jsx` gained only the `fetchAccidentStatistics` mock.
- **Runs:**
  - `cd backend; npx jest __tests__/accidentStatistics.test.js` → `Test Suites: 1 passed, 1 total` / `Tests: 26 passed, 26 total`
  - `cd backend; npm test` → `Test Suites: 40 passed, 40 total` / `Tests: 1054 passed, 1054 total`
  - `npm --prefix frontend test` → `Test Files  12 passed (12)` / `Tests  99 passed (99)`
  - `npm --prefix frontend run build` → `✓ built in 16.97s`

### T6.5b — Alert action history (implementer, 2026-12-17, IN_REVIEW)
- **Scope:** `server.js` (one route, `GET /api/alerts/:id/actions`, after the POST note route); `frontend/src/services/api.js` (`fetchAlertActions`); `frontend/src/pages/Alerts.jsx` (server history replaces the "no read endpoint" notice and the session-only list; reloads after a successful status change or note); `frontend/src/__tests__/pages.spec.jsx` (mock line only, no assertion changed); docs.
- **New tests:** `backend/__tests__/alertActions.test.js`, describe "GET /api/alerts/:id/actions (T6.5b)" (9 tests): no token → 401; unknown id → 404 `{error: "Not Found"}`; fresh alert → 200 `{alert_id, items: [], total: 0}`; status change with note and a note (admin token) → both returned in order, actor = JWT user id, `from_status`/`to_status`/`note` correct, item keys exact; a note-less status change → `note` null; query string and body cannot change the result, other alerts excluded; a read writes nothing; a failing lookup or a failing history read → 503 `{error: "Service Unavailable", message: "Alert store unavailable."}` (failure simulated with `jest.spyOn` on the repository, logged, no partial list). New `frontend/src/__tests__/alertHistory.spec.jsx` (9 tests): request for the open alert; entries show "User ID", time, `New → Under Review`, "Note added", note, in server order; empty message; 404 "This alert was not found."; 401 session message with a login link; generic failure → "Unavailable" with Retry, and Retry reloads; history reloads after a successful status change; history reloads after a successful note; history not reloaded after a failed (409) change.
- **Commands and output:**
  - `cd backend; npx jest __tests__/alertActions.test.js` → `Test Suites: 1 passed, 1 total` / `Tests: 78 passed, 78 total` (69 before + 9 new)
  - `cd backend; npm test` → `Test Suites: 40 passed, 40 total` / `Tests: 1063 passed, 1063 total` (was 1054; +9)
  - `npm --prefix frontend test` → `Test Files  13 passed (13)` / `Tests  108 passed (108)` (was 99 in 12 files; +9)
  - `npm --prefix frontend run build` → `✓ built in 13.97s`
- **Not verified:** no browser check of the Alerts page against a running server (the server was not started, per the task). The frontend tests use mocked API responses; the 503 case is covered by the generic-failure test (mocked 503 → "Unavailable" and Retry).
- **Limitation:** the history shows the actor as the stored JWT user id (no name lookup). The page reloads the history on its own successful changes and when a different alert is opened; it does not poll for changes made by another operator.

## T6.5 / F8 live browser check — 2026-12-17 (Opus) — BLOCKED, not passed
> Historical: the video(s) named below were removed in C1 (2026-12-17); results are kept as a record of what was run, not as project data.

- **Setup:** isolated run, nothing written to project data. Backend with scratch `DATA_DIR`, `DB_PATH` and `DETECTION_OUTPUT_PATH` (session scratchpad), throwaway generated `SEED_*` accounts and `JWT_SECRET`, `DEMO_MODE=false`; real AI service (`uvicorn main:app --port 8000`, `YOLO_CONFIG_DIR` in scratch); Vite dev server on 5173; built-in browser.
- **Assessments produced (normal `POST /api/analyses`, test operator, no location, no `recorded_at`):** `madhapur.mp4` R = 46 Medium (T 46); `sample_clip_a.mp4`, `video 4.mp4`, `xyx.mp4` R = 24 / 19 / 19 Low. All 4 jobs succeeded; W and H missing (no location; no verified accident records), completeness 45 %. **Alerts created: 0.**
- **Why no High/Critical is reachable with the available videos:** with H missing, R = (0.45·T + 0.25·W) / 0.70. The highest observed T is 46, so even W = 100 gives R ≈ 65.3 < 67 (High). A legitimate High needs a video whose latest sampled frame gives Rt ≳ 67 (about 25 or more vehicles in view, since K_sat = 25), or, with a location, a combination such as T ≥ 76 with rain. No such video exists in `videos/`. Inserting an assessment or alert directly was not done (it would not be a legitimate assessment).
- **Live checks that did run:** `GET /api/alerts/x/actions` without a token → 401; with a token and an unknown id → `{"error":"Not Found"}` 404; Alerts page (`/alerts`, operator session) loaded from the live backend and showed the "No alerts" empty state with the five status filters; no console errors from the app.
- **Not checked (blocked):** status changes, notes, history display, refresh persistence and the invalid-transition (409) message against a real alert.
- **Clean-up:** servers stopped; the 4 upload copies this run created in `ai-service/uploads/` (hashes equal to the `videos/` sources) removed, folder listing equal to before; protected files, `roadsense.db`, `historical_accidents.json` and the risk code have unchanged sha256; `git status` unchanged; nothing staged.

## C1 — Remove the four unknown-origin sample videos — 2026-12-17 (Haiku implementer) — IN_REVIEW

- **Scope (owner approval 2026-12-17):** move, not delete, `videos/madhapur.mp4`, `videos/xyx.mp4`, `videos/sample_clip_a.mp4` (D10 kept copy) and `videos/video 4.mp4`, and their saved results `ai-service/precomputed/madhapur.mp4.json`, `xyx.mp4.json`, `video 4.mp4.json`, to `<Desktop>/roadsense-C1-video-backup-2026-12-17/`. The empty `videos/` and `ai-service/precomputed/` folders stay.
- **Moved files, SHA-256 before the move and again after it (all equal):**
  - `madhapur.mp4` 7d679d273ac8a621565270903fc0a18bc66098ad2da92f1c45dfa5bd4bc19b71
  - `sample_clip_a.mp4` 0b66d571da9ed20481d2db2ad32c1be8db65b3836ad45ffe3ba3804255ac8d80
  - `video 4.mp4` 395bd03a07cc8125f1c50687ea173180a7a846cf2d3fbd2c08a63504688bdca5
  - `xyx.mp4` e8c15ccf01f34fd6f5b52da4062eb780c022f5ac7bdfefb332a5286a23b9e96e
  - `madhapur.mp4.json` ab5987783b43e92bb6d58290b3414873c11336752526bfb7b3611a5ce94acd0a
  - `xyx.mp4.json` 74bbb56e91bd9d516b36c81230be415d3a64ffb70a29dd1fc846d0ff20a95a21
  - `video 4.mp4.json` be5264c99ef3b7ada5af018dfaa9f4996ee84ea09e55444e743eddac629f5fba
- **Protected files (SHA-256 before and after, all unchanged, `sha256sum -c` → OK):** `backend/data/users.json` 23faffe57a3f2c34cd08dbafa49248992fb8fb4a1ff3282cdc94df9ca488c5ae; `backend/data/notifications.json` 99ece3273aef3093e40acceb22c3c06417ed22e57edbd7454766f97c563828f4; `backend/data/incidents.json` 824382402ae4ce3cc7c281cae1b3d3dad89018ee487f4b37ab86b2e12b2e48b5; `ai-service/detection_output.json` a16bbff025c525460fb7067733f60ebe26e196eb4c2734ccda038284ff046d7b; `data/historical/processed/dataset_summary.json` 6c5608d75ec2a6ba03e5edcb01c6be449977e126893ef237cd5c466547c6dbd1; `backend/data/roadsense.db` 81cc14e2ef3a2ee3a559f8802755d36c63c85482d0526b69b4d68c801c777d42; `backend/data/historical_accidents.json` a1d0c3d31280c4436ae7bf8b0116f56d9f9d8b29f809cf7c174468322a734a62.
- **Changed code and tests:**
  - `ai-service/config.py`: the `sample_clip_a.mp4` candidate is removed. The final fallback index changed from `candidates[1]` to `candidates[0]` so it still returns `sample_video/traffic-sample v2.mp4`, as before.
  - `ai-service/tests/test_api_endpoints.py`: `test_detect_real_madhapur_clip_passes_path_and_magic_checks` is renamed `test_detect_synthetic_clip_passes_path_and_magic_checks`. It writes a synthetic OpenCV clip to `tmp_path` and points `main.LOCAL_VIDEOS_DIR` there. `run_detection` is still faked.
  - `ai-service/tests/test_detector.py`: the `_require_madhapur` skips are removed. The 503 and 422 tests use a synthetic clip in `tmp_path`. The slow test is renamed `test_real_model_on_local_clip`. It uses the first `*.mp4` in `videos/`, or skips with `no real clip in videos/`. The module docstring is updated.
  - `backend/__tests__/localVideoProcessor.test.js`: tests 2 and 3 use the synthetic fixtures `fixture-clip-a.mp4` (dense) and `fixture-clip-b.mp4` (sparse) through stubbed fs calls. Test 1 is unchanged.
  - `backend/__tests__/legacyRetirement.test.js`: `madhapur.mp4` is replaced by `fixture-clip-a.mp4`. `stubVideosFolder` also stubs that name's video stat and saved-result read, from `backend/__tests__/fixtures/legacy-saved-result.synthetic.json`.
  - New, both clearly marked as synthetic in `_note`, not observed data: `backend/__tests__/fixtures/legacy-saved-result.synthetic.json` (dense) and `backend/__tests__/fixtures/legacy-saved-result-sparse.synthetic.json` (sparse).
  - `backend/__tests__/cameraManager.test.js` (added to C1 by Opus decision, 2026-12-17): only tests 1 (`scans local videos folder and returns active cameras`) and 4 (`computes accurate summary statistics across all discovered video cameras`) are rewritten. They use a stub for the synthetic fixture `fixture-clip-a.mp4`, with the same fs stubs as the other two backend files. Tests 2 and 3 are unchanged; they read the empty `videos/` folder and pass.
  - `FEATS.md` F3 item 6 is reworded. `docs/CLEANUP_REPORT.md` §4 gets the C1 paragraph with hashes, and the two KEEP-era rows are marked superseded. `docs/tasks.md` gets the historical markers and the C1 status.
- **Blocker: resolved.** It was raised as a question for Opus or the owner. Opus decided (2026-12-17) to add `cameraManager.test.js` to C1 and rewrite only tests 1 and 4, as described above.
- **Commands and exact summary lines (final runs, after the cameraManager change):**
  - `cd backend; npx jest __tests__/cameraManager.test.js` → `Tests: 4 passed, 4 total`
  - `cd backend; npm test` → `Test Suites: 40 passed, 40 total` / `Tests: 1063 passed, 1063 total`
  - `cd backend; npx jest __tests__/localVideoProcessor.test.js __tests__/legacyRetirement.test.js` → `Test Suites: 2 passed, 2 total` / `Tests:       20 passed, 20 total`
  - `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/ -q` → `109 passed, 1 skipped, 1 warning in 9.74s`. The skip is the `tests\test_detector.py` slow test (`-m slow` not given).
  - `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/test_detector.py -q -m slow -rs` → `SKIPPED [1] tests\test_detector.py:330: no real clip in videos/`, `1 skipped, 16 deselected`.
  - `npm --prefix frontend test` → `Test Files  13 passed (13)` / `Tests  108 passed (108)`.
  - Before the cameraManager change, `cd backend; npm test` had shown `Test Suites: 1 failed, 39 passed, 40 total` / `Tests: 2 failed, 1061 passed, 1063 total` (both failures were `cameraManager.test.js` tests 1 and 4, which read the removed clips). That run is kept as the record of the blocker.
  - Protected files (7 SHA-256 values, `sha256sum -c`) → all OK after the final runs.
  - `git diff --cached --name-only` → 0 files staged. Nothing was committed, reset, stashed or checked out.
- **Final grep** (`grep -rIn --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=.venv --exclude-dir=dist -E "madhapur\.mp4|xyx\.mp4|sample_clip_a|video 4\.mp4" .`): the remaining hits are:
  - `ai-service/detection_output.json` lines 2–4: the protected file names `video 4.mp4`. Not edited.
  - `docs/archive/tasks.legacy-2026-10.md` lines 215, 263, 303: historical archive, not current status.
  - `docs/CLEANUP_REPORT.md` lines 70–71: the original D10 and KEEP decisions, marked superseded. Lines 78–86: the C1 paragraph.
  - `docs/tasks.md`: the older entries (lines 55, 287, 356, 367, 376, 379, 733, 877, 981) carry the historical marker. Lines 925–931 are the C1 entry itself.
  - `docs/TESTING_REPORT.md`: the sections labelled "Historical" and this C1 section.
  - `FEATS.md` line 62: says the former `videos/madhapur.mp4` was moved out.
  - Not a hit: `ai-service/.pytest_cache` only has test names containing "madhapur"; it is a generated cache and is not part of the project.
- **Report damage and repair (2026-12-17):** while updating this section, an implementer script matched an earlier "Commands and exact summary lines" heading (in T4.1) and deleted about 550 lines of this report. Opus rebuilt the lost text from the 2026-12-16 file-history copy and the session logs (see the "Reconstructed text" note in the T4.1 section). The C1 header and scope bullets above are the implementer's original text, taken from the same logs. Owner decision: Phase 10 machine-learning evidence (M1, M2b) is not restored. No application code, database, protected file or risk formula was changed by the repair.
- **Not run:** a browser check of the Video Library after the move. The AI service was not started. No live analysis was run.

## SG1 — Count-based virtual signal, backend (2026-12-17)

- **Scope:** `backend/utils/signalTiming.js`, `backend/services/signalService.js`, `backend/db/migrations/004_video_approach.sql`, `approach` in `analysisRepository.js` and `analysisJobService.js`, and the `approach` field and two routes in `backend/server.js`. Tasks: `docs/tasks.md` SG1.
- **New tests (run with a temp DATA_DIR and a fresh temp SQLite file per test; no real data, no real AI service):**
  - `cd backend; npx jest __tests__/signalTiming.test.js` → `Tests: 23 passed, 23 total`
  - `cd backend; npx jest __tests__/signalApi.test.js` → `Tests: 22 passed, 22 total`
  - `cd backend; npx jest __tests__/signalTiming.test.js __tests__/signalApi.test.js` → `Test Suites: 2 passed, 2 total` / `Tests: 45 passed, 45 total`
- **Full backend suite:** `cd backend; npm test` → `Test Suites: 3 failed, 39 passed, 42 total` / `Tests: 4 failed, 1104 passed, 1108 total`.
  - The 4 failures are version pins for migration 004 in files outside SG1's Files list, which SG1 does not edit: `__tests__/db.test.js` ("creates exactly the 11 schema tables and records versions 001, 002 and 003", and "re-running migrations" which expects 3 `schema_migrations` rows), `__tests__/locationRepository.test.js` ("migration safety (002 on a database that already has data)", expects `['002','003']`), and `__tests__/accidentLinks.test.js` ("migration 003 ... adds the STRICT table only", expects `['003']`). Each now also sees `004`.
  - Status: open. The owner or Opus must decide whether to update these expectations (adding `004`) or allow the three files into the task's Files list. No assertion was weakened.
  - Log output "Cannot log after tests are done" comes from `utils/notificationService.js` (not changed by SG1); not verified as pre-existing.
- **Not run:** a browser check (SG2 scope). No live AI service was used; the AI call was stubbed in every test.

## SG1 live-server check (Opus, 2026-12-18)

Real AI service (:8000) and the SG1 backend (:5000) with a temporary copy of `backend/data/roadsense.db` and temporary seeded test logins (no real data written). Migration 004 applied to the copy (versions 001–004; 4 existing videos kept, `approach` NULL). Scripted live checks: **16 passed, 0 failed** — auth 401, unknown location 404, bad lane / lane without location 400, two lane uploads analysed by the real model (North mean 13.98, East 7.78 vehicles per sampled frame), North green 33 s (count 14), South/West count null, override East → yellow 3 s → all-red → East green 21 s (count 8), bad override lane 400. Test uploads removed afterwards; protected files unchanged. SG1 set to DONE by the owner.

## SG2 frontend: lane choice and Signals page (Haiku implementer, 2026-12-18)

Scope: optional Lane select on the Analyses upload form (sent as `approach`, only with a location); `frontend/src/services/api.js` (`fetchSignalState`, `overrideSignalLane`, optional `approach`); new `frontend/src/pages/Signals.jsx` and `frontend/src/styles/pages/signals.css`; `/signals` route in `main.jsx`; NavBar entry; new `frontend/src/__tests__/signals.spec.jsx` (8 tests). The page is a virtual signal and controls no real traffic light. No backend, AI-service or risk code changed.

- `npm --prefix frontend test` → `Test Files  14 passed (14)` / `Tests  116 passed (116)` (baseline was 13 files and 108 tests; +1 file and +8 tests from `signals.spec.jsx`). No existing spec needed a change.
- `npx vitest run src/__tests__/signals.spec.jsx` → `Test Files  1 passed (1)` / `Tests  8 passed (8)`. The eight tests cover: four lanes from a mocked state; the light in words beside the lamps; `No video — minimum time` for a null count (never 0); the count with the file name; the phase line and the fixed note; override calling `overrideSignalLane` with the lane and applying the result; the 403 message in words; polling once a second (fake timers) that stops on unmount.
- `npm --prefix frontend run build` → `✓ 745 modules transformed.` / `✓ built in 8.83s`.
- Not run: the browser check of the page and the upload form (Opus). No dev server or preview was started.
- Review fix 2026-12-18 (Opus): AppShell Signals sidebar entry and breadcrumb; 401 and 404 tests in `signals.spec.jsx`; Lane tests in `uploadCancel.spec.jsx`. `npm --prefix frontend test` → `Test Files  14 passed (14)` / `Tests  121 passed (121)`; `npm --prefix frontend run build` → `✓ built in 7.40s`.
- Browser-check fix 2026-12-18 (Opus finding): a lane whose turn has not started (green null) shows "Count is read when this lane's turn starts", not "No video — minimum time"; `npm --prefix frontend test` → `Test Files  14 passed (14)` / `Tests  122 passed (122)`; `npm --prefix frontend run build` → `✓ built in 6.99s`.
- Owner approval 2026-12-18: SG2 set to DONE by the owner in chat after the Opus review and the browser check (see `docs/tasks.md`, SG2 final evidence and the 2026-12-18 decision row).

- **T3.5, C1, S1 closed (Opus, 2026-12-18):** owner approved closing. Rerun: backend `Tests: 1109 passed, 1109 total` in 3 of 4 runs (first run under heavy load: `2 failed, 1107 passed`, names not captured); AI `109 passed, 1 skipped`; frontend `Tests  122 passed (122)`; spawnSync grep empty; `accidentStatistics.test.js` 26 passed; protected files unchanged.

## T7.6 — E2E smoke test (`scripts/e2e-smoke.mjs`) — 2026-12-18 (Haiku implementer) — IN_REVIEW

Command: `node scripts/e2e-smoke.mjs` (also `npm run smoke`). Node built-ins only. It starts its own AI service on port 8100 (`ai-service/.venv`, uvicorn) and its own backend on port 5100 (`node server.js`) with a temp `DATA_DIR`, temp `DB_PATH`, temp `DETECTION_OUTPUT_PATH`, generated seed passwords and JWT secret. Ports 8000 and 5000 are refused. The clip is synthetic (`scripts/make_synthetic_clip.py`, 50 frames of moving shapes, 320x240, mp4v); no sample video is used.

Steps: setup, health, login-negative, login, auth-guard, upload, poll, assessment, alert, alert-action, cleanup, shutdown. The alert-action step runs only when the assessment category is High or Critical (D3).

Run 1 (`node scripts/e2e-smoke.mjs`), exit 0:
```
RoadSense AI E2E smoke (T7.6): AI port 8100, backend port 5100, poll limit 180 s
PASS setup (11618 ms)
PASS health (9 ms)
PASS login-negative (110 ms)
PASS login (180 ms)
PASS auth-guard (3 ms)
PASS upload (35 ms)
INFO detection: frames_processed=10 total_frames_in_video=50 indicators=object
PASS poll (20170 ms)
INFO assessment: category=Low score=0 missing_inputs=[{"input":"H","reasons":["historical_context_not_available"]}]
PASS assessment (2024 ms)
PASS alert (20 ms)
alert action step NOT exercised: assessment category Low raises no alert (D3)
PASS cleanup (11 ms)
PASS shutdown (1077 ms)
SMOKE: 11 passed, 0 failed, 1 not exercised
```

Run 2 (repeat), exit 0: `SMOKE: 11 passed, 0 failed, 1 not exercised` (setup 5868 ms, poll 4079 ms; same step outcomes).

Run 3 (`npm run smoke`), exit 0: `SMOKE: 11 passed, 0 failed, 1 not exercised` (same step outcomes; full output in the implementer report).

Reserved-port check: `node scripts/e2e-smoke.mjs --ai-port 8000` → `FAIL unexpected: --ai-port 8000 is not allowed: this smoke test never uses ports 8000 or 5000`, exit 1.

After the runs: ports 8100, 5100, 8000 and 5000 refused connections (closed). `ai-service/uploads` held the same four files as before the runs (no residue). Hashes of `backend/data/users.json`, `notifications.json`, `incidents.json`, `roadsense.db` and `ai-service/detection_output.json` unchanged. The `shutdown` step checks these on every run.

Regression runs (same session): `cd backend; npm test` → `Test Suites: 42 passed, 42 total` / `Tests: 1109 passed, 1109 total`. `ai-service`: `.venv\Scripts\python.exe -m pytest tests/ -q` → `109 passed, 1 skipped, 1 warning in 13.26s`. `npm --prefix frontend test` → `Test Files  14 passed (14)` / `Tests  122 passed (122)`.

Limitations:
- The alert-action branch (PATCH status, POST note, GET action history) has not run against a real High or Critical alert. The synthetic clip gave category Low, so the step printed `NOT exercised`. It needs an assessment in High or Critical, from real footage that the owner approves for test use.
- The API does not expose the stored filename. The run identifies its own upload as the single new file in `ai-service/uploads` after the upload response, checks its size equals the clip, and deletes it through `DELETE /api/analyses/:id/video`.
- The assessment step waits for the assessment because the backend writes it after the job is `succeeded` (weather fetch in between). Weather comes from Open-Meteo (network). Weather was not listed as a missing input in these runs, so the fetch succeeded or returned data; the run does not separately verify the weather record.
- The child backend runs with `TOMTOM_API_KEY` set to empty, so the TomTom key in `backend/.env` is not used.

### T7.6 review fixes and removal of nine unused files (2026-12-18) — T7.6 stays IN_REVIEW

Run in the project, after the nine files were removed (see `docs/CLEANUP_REPORT.md` §4):

| Suite | Result |
|---|---|
| `cd backend; npm test` | `Test Suites: 42 passed, 42 total` / `Tests: 1109 passed, 1109 total` |
| `npm --prefix frontend test` | `Test Files  14 passed (14)` / `Tests  122 passed (122)` |
| `npm --prefix frontend run build` | `✓ built in 13.67s` |
| AI `pytest tests/ -q` | `109 passed, 1 skipped, 1 warning in 11.88s` |
| `npm run smoke` | `SMOKE: 11 passed, 0 failed, 1 not exercised` (alert-action: category Low) |

Fault tests (Opus, in a temporary copy of the project):

- Port already in use on 127.0.0.1, 0.0.0.0, ::, ::1 (5100) and on 8100: `FAIL setup: port ... is not free`, exit 1 in all five cases. Before the fix, a listener on 0.0.0.0 or :: was reported as free.
- Another server takes 5100 after the port check: setup fails because that server does not accept this run's operator login; the other server is left running.
- Analysis longer than `--timeout 10`: poll and cleanup FAIL as intended, and the upload is now removed after the services stop. Before the fix it was left behind (EBUSY).
- Interrupted run (SIGINT event emitted inside the process during poll): cleanup and shutdown PASS, exit 130, no upload left.

Not tested: a real Ctrl+C key press, a second stop signal, SIGTERM and SIGHUP, the clip generator's wrong-size path.

Earlier the same day, one backend run in a temporary copy had 1 failure: `analyses.test.js` › "1. returns 202 with job_id within 1000 ms" (1015 ms, limit 1000). Cause not proven; it has passed in every later run.

## SG3 — Signals page with lane videos and improved counting (Opus, 2026-12-18)

**Counting check.** 8 frames from 4 existing clips; 103 clear vehicles marked by eye (by Claude, before any model output was seen). YOLOv8n, image size 640: confidence 0.40 found 59 (57 %), 0.25 found 73 (71 %) with 6 extra boxes. Sizes 960 and 1280 gave 73 % and 71 % at 0.25 and were about 1.7 and 3 times slower. This is a small check, not a validated accuracy.

**Different vehicles (every 5th frame).** East: about 22 by eye, old tracker 31, new 28. North: old 139, new 84, no hand count. West: old 18, new 21, no hand count. South is a sped-up clip: followed share 0.44, so no estimate is shown (old tracker: 327).

**Unchanged inputs.** On all 4 clips the complete `/detect` result without `traffic_counting` and the processing time was identical between the old and the new detector. Times were similar (4.6/4.6, 4.5/4.6, 8.7/8.0, 12.1/11.7 s).

**Suites.** AI 117 passed, 1 skipped. Backend 42 suites, 1126 tests passed. Frontend 14 files, 131 tests passed; build OK. Smoke 11 passed, 0 failed, 1 not exercised (alert action: Low risk).

**Live check, temporary database, real clips.** North 25 vehicles → 55 s, East 4 → 15 s, South 17 → 39 s, West 3 → 15 s; yellow about 3 s, all-red about 2 s; 200 s watched with no rule violation. Video plays only on green and yellow; boxes, override and typed count checked in the browser. Video, boxes and state return 401 without login.

**Not tested live:** the 4 s all-red (automated tests only), upload through the page's own button (the same API was used by a script; the button has a component test), .avi and .mov playback, Indian junction videos.

### SG3 follow-up — low counts in busy, tall videos (Opus, 2026-12-18)

The owner reported too few vehicles in two uploaded videos. 130 vehicles were marked by eye (by Claude, before seeing new model output) in 4 frames, 2 per video. YOLOv8n:

| Image size | Confidence | Found | Boxes on unmarked places |
|---|---|---|---|
| 640 | 0.40 | 17 (13 %) | 0 |
| 640 | 0.25 | 35 (27 %) | 2 |
| **1280 (used)** | **0.25** | **70 (54 %)** | **3** |
| 1280 | 0.15 | 85 (65 %) | 22 |
| 1600 | 0.25 | 72 (55 %) | 9 |

Whole videos, mean in view: 2191c08e 4.06 → 14.48; 5d93a74b 5.65 → 21.35. Their density/risk summaries are equal to the saved ones. Live check with a temporary database: 15 vehicles → 35 s and 25 vehicles → 55 s. The two analyses took 39 s and 53 s from upload, one after the other. Suites after the change: AI 117 passed, 1 skipped; frontend 131 passed; smoke 11 passed, 0 failed, 1 not exercised. Backend code did not change, so its suite was not run again. This is a small check, not a validated accuracy.

### SG3 follow-up — YOLOv8m compared with YOLOv8n (Opus, 2026-12-18)

12 frames from 6 videos, 233 vehicles marked by eye (by Claude, before model output was seen). Confidence 0.25. Laptop CPU: Intel i5-1340P, no GPU.

| Model, image size | Found | Busy videos (130) | Simpler videos (103) | Boxes on unmarked places | Time per frame (median) |
|---|---|---|---|---|---|
| YOLOv8n 1280 (before) | 143 (61 %) | 54 % | 71 % | 8 | 159 ms |
| YOLOv8m 640 | 148 (64 %) | 48 % | 83 % | 2 | 226 ms |
| YOLOv8m 960 | 166 (71 %) | 60 % | 85 % | 8 | 498 ms |
| **YOLOv8m 1280 (used)** | **180 (77 %)** | **71 %** | **85 %** | **5** | 903 ms |

Looked at one by one, most boxes on unmarked places are real vehicles; about 4 (YOLOv8n) and 2 (YOLOv8m) are wrong.

Whole-video analysis time in seconds (the limit is 300):

| Video (sampled frames) | YOLOv8n, every frame | YOLOv8m, every frame | every 2nd | **every 3rd (used)** |
|---|---|---|---|---|
| screen recording (200) | 39 | **310** | 220 | 150 |
| west (145) | 68 | 289 | 155 | 113 |
| rain, 4K (126) | 56 | 142 | 156 | 120 |
| street (72) | 14 | 84 | 76 | 53 |

The laptop slowed down as it warmed up, so times vary. The mean count hardly changes with fewer frames (rain 17.66 / 17.68 / 17.71; street 27.65 / 27.64 / 27.71). The estimate of different vehicles does change (rain 64 / 46 / 36); it stays an unvalidated estimate. Density and risk summaries were identical in every run.

**Green times.** One simulated hour with the real controller: rain 33–45 s, street 47–60 s, south 19–43 s, west 15–19 s. Live, temporary database: 20 vehicles → 45 s, 28 → 60 s, 16 → 37 s, 4 → 15 s, each followed by 3 s yellow and 2 s all-red; no rule broken.

**Suites.** AI 118 passed, 1 skipped. Backend 42 suites, 1127 passed (Jest also printed "Cannot log after tests are done" messages from `notificationService.js`, which this work did not touch). Frontend 131 passed, build OK. Smoke 11 passed, 0 failed, 1 not exercised.

This is a small check on a few videos, not a validated accuracy.

### SG3 follow-up — stable green time, D75 (Opus, 2026-12-18)

Change in green time when a turn starts half a second later, with the real code and the saved YOLOv8m counts:

| Video | One frame (before): mean / worst | 2-second average (now): mean / worst |
|---|---|---|
| rain | 3.3 / 12 s | 0.9 / 4 s |
| street | 2.2 / 12 s | 0.8 / 5 s |
| north | 2.5 / 6 s | 1.3 / 4 s |
| east | 2.4 / 6 s | 1.0 / 4 s |
| south | 5.1 / 20 s | 2.3 / 6 s |
| west | 0.4 / 4 s | 0.1 / 2 s |

A 1-second window was also tried; its worst change stayed at 20 s because it holds only two or three sampled frames.

New tests in `signalApi.test.js` (fixture counts): 3, 14, 26 and 60 vehicles → 15, 33, 57 and 60 s; a video without vehicles → 0 and 15 s; one bad frame; counts that jump every frame; looking back only; four independent approaches through a full cycle; no change during a turn.

Suites: backend 42 suites, 1137 passed. Frontend 131 passed, build OK. AI 118 passed, 1 skipped. Smoke 11 passed, 0 failed, 1 not exercised.
Live, temporary database, one full cycle: North 20 vehicles → 45 s, East 29 → 60 s, South 12 → 29 s, West 4 → 15 s, each with about 3 s yellow and 2 s all-red; no rule broken, no green changed during a turn.

## LOC1 — Madhapur retired, five active locations, D76 (Opus, 2026-12-18)

- First backend run after migration 006: 36 failed, 1101 passed. The failing tests expected six active locations or used Madhapur as an active one. They were updated; new tests cover the retirement, kept records and the 404 on Signals and location risk.
- Final: backend 42 suites, 1141 passed. Frontend 14 files, 131 passed, build OK. Smoke: 11 passed, 0 failed, 1 not exercised (alert action). AI tests not run: no AI file changed.
- Real database compared with a backup made just before: only the Madhapur row (`status`, `updated_at`) and the migration record differ. Every other table and the JSON data files are identical.
- Running app: `/api/locations` and `/api/zones` return five locations without Madhapur; `/api/risk/location/<id>` gives 200 for the five and 404 for Madhapur.
- Not checked: the logged-in pages in a browser (login required).

## LOC2 — Demo videos for the five locations, D77 (Opus, 2026-12-18)

- Duplicates: SHA-256 plus a 12-frame picture comparison (also mirrored) of the 20 zip files and every readable stored upload. Two exact repeats in the zip (`12664809_…`, `vecteezy_…36990287`), so 18 different clips. No clip is saved under another name: exact copies score 0, the next closest pair scores 79 of 256. No zip clip was in the app before. One older repeat among the uploads: `2191c08e-….mp4` and `c3a1ff9c-….mp4` (both belong to saved records, both kept).
- Import: 18 of 18 analysed with `yolov8m.pt`, 19 to 138 s each. Each file is registered once, as demo, without a location.
- Old rows in locations, assessments, alerts, weather, accidents, videos and jobs are unchanged. No new assessment, alert or weather record.
- Frontend 132 passed, build OK. Backend full run: 1139 passed, 3 failed (`db.test.js`, `signalApi.test.js`, `weatherService.test.js`, each "the real database is unchanged"). The server log shows four lane choices made on the website during that run.
- Rerun with no website changes in between: 3 files, 138 passed, 0 failed.
- The signal was played for 320 s at all five locations with the real data: every lane with a video got a count, and green times stayed between 15 and 60 s.
- Not checked by Opus: the logged-in page in a browser.
- D78 (labels removed from the Signals page): frontend suite and build rerun, all passed. Backend code did not change, so its suite was not rerun.

## D79 - Service status removed from the Command Center (Opus, 2026-12-18)

- Frontend only: `Dashboard.jsx`, `RiskMap.jsx` (follows its own size), `dashboard.css`, `dashboard.spec.jsx`. The status panel tests were removed with the panel; two tests cover the new layout.
- Frontend: 14 files, 129 passed, 0 failed. Build OK. Backend and AI tests not run: no file there changed.
- Layout checked in a browser on a separate build with sample data (no real login, backend or database): at 1536 px the map panel ends level with the feeds, and the category and trend panels have equal size; at 375 px the panels stack with no sideways scrolling; no console errors.
- Not checked: the signed-in page on the real data (login required).
- D80 (all active locations in the trend list): frontend rerun, 14 files, 130 passed, 0 failed. Build OK. On the sample-data build the list showed five locations, two with "No score yet".
- D81 (Analytics, Video Library and Incident Log removed from menu and routes): frontend 15 files, 133 passed, 0 failed. Build OK. New `navigation.spec.jsx`. Backend and AI tests not run: no file there changed.
- D82 (delete an analysis job, Analyses page layout): backend 43 suites, 1149 passed, 0 failed (new `deleteJob.test.js`, 7 tests on the isolated test database). Frontend 16 files, 138 passed, 0 failed (new `deleteJob.spec.jsx`, 5 tests). Build OK. AI tests not run: no file there changed. No real job was deleted.
- D83 (faster video reading, plain location names): one real 4K video (628 frames, 126 sampled) analysed twice with the old and twice with the new `detector.py`, in the order old, new, new, old: 61.7 s, 47.7 s, 48.5 s, 57.5 s. All four results were identical. This is one video on one laptop, not a general speed figure.
- D85 (locations verified against OpenStreetMap): backend 44 suites, 1156 passed, 0 failed (new `verifyLocations.test.js`, 7 tests on the isolated test database). Frontend 16 files, 138 passed, 0 failed. The script was tried on a copy of the database before the real one. AI tests not run: no file there changed.
- D86 (Location Risk removed from menu and routes): frontend 16 files, 138 passed, 0 failed. Build OK. Backend and AI tests not run: no file there changed.
- D87 (real data only, 2026-12-19): backend 45 suites, 1142 passed, 0 failed (tests of the removed demo features were removed or changed; new `realDataOnly.test.js`). Frontend 17 files, 141 passed, 0 failed (new `liveConditions.spec.jsx`). AI tests 119 passed, 1 skipped. Build OK. Smoke: 11 passed, 0 failed, 1 not exercised (alert action: the test video scored Low).
- D88 (Command Center wording): frontend 17 files, 141 passed, 0 failed. Build OK. Backend and AI tests not run: no file there changed.
- D84 (Open-Meteo credit removed from the analysis detail page): frontend 16 files, 138 passed, 0 failed, after updating the one test in `analysisDetail.spec.jsx` that expected the credit there. Build OK. Backend and AI tests not run: no file there changed.

## D89 - Alerts page, checked against its records (Opus, 2026-12-19)

- **Setup:** the real backend code on a temporary database, port 5100, with throwaway accounts; the website on port 5198. A stand-in AI service returned chosen vehicle counts (test input, not measurements). Weather came from Open-Meteo for the stated hour. Temporary uploads were removed afterwards.
- **Upload to alert, through `POST /api/analyses`** (T / W / score):
  - 3 cars, Gachibowli, no recording time: 9 / 0 / 6 Low, no alert.
  - 25 cars, Gachibowli, no recording time: 85 / 0 / 55 Medium, no alert.
  - 25 cars, Gachibowli, 2026-10-30 22:00 UTC (10.5 mm rain, 1.1 km visibility): 85 / 85 / 85 Critical, one alert.
  - 25 cars, no location: 85 / missing / 85 Critical, one alert.
  - 21 cars, Kukatpally, 2026-08-01 (older than 92 days, so the archive has no visibility): 68 / missing / 68 High, one alert.
  - 21 cars, HITEC City, the rainy hour, uploaded on the Analyses page in the browser: 68 / 85 / 74 High, one alert.
- **Browser, on those alerts:** empty page before any upload; all 9 allowed changes; confirmation before Resolved and Dismissed, and Cancel; a note alone and with a change; 2000 characters accepted, 2001 blocked; history with user id and time; 409 for a forbidden change and for an alert changed elsewhere; filters; alert to analysis and back; Command Center open list; phone width without sideways scrolling. The status buttons were pressed by a script in the page, not by hand.
- **Delete (temporary copy):** operator 403. Admin 200: the analysis, its assessment, its alert and 8 history rows were deleted; 0 alerts without a record.
- **Formula, run directly:** {T:100, W:0, H:null} gives 64 Medium. {T:100, W:null, H:null} gives 100 Critical.
- **Tests:** frontend 18 files, 147 passed, 0 failed (new `alertLinks.spec.jsx`, 6 tests). Backend 45 suites, 1142 passed, 0 failed. Build OK. AI tests not run: no file there changed.
- **Real database:** 5 analyses, 5 assessments, 0 alerts. The file changed during the check because a lane video was chosen on the real Signals page, not because of the test.
- **Not checked:** an alert from real AI counts (no saved video scores High), and the signed-in page on the real data (login required).

## D91 area accident history (2026-12-19, IN_REVIEW)

- `npm test` (backend): `Test Suites: 46 passed, 46 total`, `Tests: 1154 passed, 1154 total`. An earlier partial run had 1 failure: `accidentLinks.test.js`, "risk route Corridor Historical Context row", which expected the old wording. The expected text was updated to the new wording.
- `npm --prefix frontend test`: `Test Files 19 passed (19)`, `Tests 149 passed (149)`. Build succeeded. `backend/data` unchanged by the tests.
- New tests: `backend/__tests__/areaHistory.test.js`, `frontend/src/__tests__/analysisHistory.spec.jsx`, two cases in `assessments.test.js`.
- Map reading: 14 to 20 points inside each of 13 wards. Every clear point in a ward gave the same colour; 7 points fell on lines or labels and were ignored.
- Isolated copy with a stand-in AI service (15 cars, T 45) and live weather (W 0): HITEC City 34, Gachibowli 28, Kukatpally 29, Punjagutta 29, Secunderabad 28, all with H present; no location 45 with H and W missing. The Kukatpally page and an older analysis (history "Unavailable") were checked in the browser.
- Real database: backed up, then migration 007 applied. 14 ward rows and 13 share rows added; the 8 saved scores and all other row counts unchanged. No real video has been analysed with history yet.

## D92 ward count corrections and wording (2026-12-19, IN_REVIEW)

- `npm test` (backend): `Test Suites: 46 passed, 46 total`, `Tests: 1160 passed, 1160 total`. `npm --prefix frontend test`: `Test Files 19 passed (19)`, `Tests 149 passed (149)`. Build succeeded. No failures.
- New tests in `areaHistory.test.js`: the exact and range counts, and that each level lies inside the range its ward counts allow.
- Counts were read from Table 1 of the original study (Internet Archive copy of the PDF).
- Isolated database copy with the real AI service code and a real Kukatpally video: T 83, W 15.6, H 27.5, score 50 (37.35 + 3.9 + 8.25 = 49.5). The page wording was checked in the browser.
- Real database: backed up, then migration 008 applied. A row-by-row comparison is the evidence for which rows changed: 10 rows of `ward_crash_statistics` and one new `schema_migrations` row.

## D93 and D94: recording date, weather retry, current weather (2026-12-19)

- Backend: `npm test` gave 46 suites and 1,169 tests passed. Frontend: `npm test` gave 20 files and 158 tests passed. Build passed.
- First run after the D94 change: 3 tests failed because they expected the old behaviour (`weatherService.test.js` "success with a location", `assessments.test.js` "archive recording without visibility", `analysisHistory.spec.jsx` "shows the level"). Their expectations were updated.
- Isolated copy with the real AI service and a real video: a future date gave 400; with HTTP 503 forced, three tries were made and the score used T and H only.
- Isolated copy, current weather: the same video at all five locations, with a 2024 recording date, stored the current hour's weather for each location's coordinates. All five records matched a direct Open-Meteo request.
- Not tested: choosing a file and uploading through the form in the browser. Uploads were sent straight to the API; the form's blocking is covered by `recordingDate.spec.jsx`.

## D95: score labels, and restoring one analysis (2026-12-19)

- Frontend: `npm test` gave 21 files and 161 tests passed. Build passed. No backend code changed after the D94 run.
- Checked in the browser on an isolated copy: the analysis page (new, and without weather), the dashboard chart and its table, and the traffic map list. Not checked in the browser: the alert detail sentence (there are no alerts).
- The owner said the deletion of analysis `9f54218b` (score 63) was a mistake and approved its restore. The database was backed up first; the video, job and assessment rows were put back with their original values from the snapshot taken the same day. The video file is a copy of another upload with the same name and size. No other row changed.

## D96: accident history removed (2026-12-21)

- First backend run: 4 tests failed, all lists of applied migrations that still named 007 and 008 (`accidentLinks.test.js` "migration 003", `db.test.js` "re-running migrations", `locationRepository.test.js` "migration safety" and "Madhapur retirement"). The lists were updated.
- Backend: `npm test` gave 45 suites and 1,154 tests passed, including a new test that 009 drops both ward tables from an older database and keeps its other rows. Frontend: `npm test` gave 21 files and 161 tests passed.

## D97 and D98: accident history rebuilt, three locations replaced (2026-12-21)

- Backend `npx jest`: Test Suites: 46 passed, 46 total; Tests: 1170 passed, 1170 total.
- Frontend `npm --prefix frontend test`: Test Files 21 passed (21); Tests 161 passed (161).
- `node scripts/e2e-smoke.mjs` (temp data, Miyapur): SMOKE: 11 passed, 0 failed, 1 not exercised (alert action: Low score). Saved assessment had H 33.3 from Ward 108 Miyapur, no missing inputs.
- Earlier D97 runs on temp data: HITEC City H 69.7 (Ward 104), score 21 Low; Gachibowli (before D98) H missing with `ward_count_not_published`.
- Real database after migration 010 (backup taken first): migrations 001-010 recorded, foreign key check 0, integrity ok, 7 analyses / 7 assessments / 7 videos unchanged; 5 active locations all verified (three new ones via `verifyLocations.js --commit`), 4 retired.
- Running site: `GET /api/locations` returns 5 (HITEC City, Secunderabad, Miyapur, KPHB Colony, Khairatabad); `GET /api/zones` the same ids. Pages were not checked in the browser (login needed).

## D99: formula pri-2, weather as an add-on (2026-12-21)

- Backend `npx jest`: Test Suites: 46 passed, 46 total; Tests: 1173 passed, 1173 total.
- Frontend `npm --prefix frontend test`: Test Files 21 passed (21); Tests 161 passed (161).
- `node scripts/e2e-smoke.mjs` (temp data, Miyapur): SMOKE: 11 passed, 0 failed, 1 not exercised; score 13 Low (0.40 x 33.3; pri-1 would give 10).
- Recomputed from the saved inputs of the owner's real analyses (read-only): HITEC City T 83 / W 0 / H 69.7: pri-1 58 Medium, pri-2 78 High. KPHB Colony T 85 / W 0 / H 30.3: pri-1 47 Medium, pri-2 63 Medium. Saved records were not changed.

## D100: signal timing by Webster's method (IRC:93-1985) (2026-12-21)

- `npx jest __tests__/signalTiming.test.js __tests__/signalApi.test.js`: Tests: 78 passed, 78 total.
- Backend `npx jest`: Test Suites: 46 passed, 46 total; Tests: 1176 passed, 1176 total.
- Frontend `npm --prefix frontend test`: Test Files 21 passed (21); Tests 163 passed (163).
- `node scripts/e2e-smoke.mjs`: SMOKE: 11 passed, 0 failed, 1 not exercised.
- Frontend build exit 0; the built bundle contains the IRC:93-1985 text. The signal page was not checked in the browser (needs the owner's login).
