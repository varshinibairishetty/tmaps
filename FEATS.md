# FEATS.md — RoadSense AI Features

Each feature lists what it does, how it works and how it is checked. Architecture and routes are in [`PLATFORM.md`](PLATFORM.md). Test results are in [`docs/TESTING_REPORT.md`](docs/TESTING_REPORT.md).

Status meanings:
- **Done:** built, and covered by automated tests.
- **Not available:** blocked by missing data.

---

## F1 — Video upload and validation — Done

- The operator uploads a recorded traffic video on the Analyses page and can give:
  - its location (one of the five);
  - its lane (North, East, South or West);
  - its recording date and time, in India time (IST).
- Accepted formats are `.mp4`, `.avi` and `.mov`. Both the extension and the file's first bytes (magic bytes) are checked.
- Files above `MAX_UPLOAD_MB` (default 100 MB) are refused.
- Files are saved under server-generated names. The original file name is kept only as a label.
- A location is never guessed from the file name.
- **Tests:** `backend/__tests__/analyses.test.js`, `uploadPath.test.js`, `multipartParser.test.js`.

## F2 — Analysis jobs — Done

- Each upload becomes a job: `queued → running → succeeded / failed`.
- The backend calls the AI service `POST /detect` (every 5th frame, at most 200 sampled frames) and stores the real response.
- A failed job shows its error and never shows a result.
- The Analyses page updates live through the `analysis_job_updated` socket event.
- An admin can delete a video file only, or a whole analysis with everything made from it.
- **Tests:** `analyses.test.js`, `deleteJob.test.js`, frontend `analysisHistory.spec.jsx`, `deleteJob.spec.jsx`.

## F3 — Vehicle detection (YOLOv8 + OpenCV) — Done

- YOLOv8n with confidence 0.40 detects cars, motorcycles, buses and trucks only (COCO classes 2, 3, 5, 7).
- The model is loaded once and reused for every request.
- Video paths are limited to `videos/`, `ai-service/uploads/` and `ai-service/sample_video/`.
- Output per sampled frame: boxes, classes and confidences. Summaries: average vehicles per frame and the vehicle mix.
- No face recognition, no number-plate reading, no speed estimate.
- **Tests:** `ai-service/tests/test_detector.py`, `test_api_endpoints.py`.

## F4 — Traffic sub-index T — Done

- T is computed from the video's detections: density, average vehicles, heavy-vehicle share and congestion.
- `T = min(100, 0.55·D + 0.20·V + 0.15·M + 0.10·P)`.
- The same formula exists in `backend/utils/riskCalculator.js` and `ai-service/risk_calculator.py`.
- **Tests:** `ai-service/tests/test_risk_calculator.py`, backend `riskCalculator.test.js`.

## F5 — Weather context (Open-Meteo) — Done

- Each assessment stores the Open-Meteo reading for the location's coordinates, with its time and provider.
- W (0–100) is built from rain, visibility and wind speed. A missing reading is listed as missing and never filled in.
- The Command Center shows current weather and road speed per location (road speed only if `TOMTOM_API_KEY` is set).
- The Open-Meteo credit is shown under the weather panel and on the assessment weather card.
- **Tests:** `weatherService.test.js`, `liveDataFoundation.test.js`, frontend `liveConditions.spec.jsx`.

## F6 — Accident history — Done (ward level); individual records not available

- H = the ward's fatal pedestrian crashes 2017–2019 ÷ 33 × 100.
  - Source: police FIRs collected by The Footpath Initiative ("Pedestrian Safety in Hyderabad 2017-19").
  - 33 is the highest ward count in the study.
- All five locations have a published ward count.
- Telangana yearly accident totals (2014–2024) are shown as background only. They are not used in any score.
- Individual accident records: **not available**, because no verified Hyderabad record source exists. The table stays empty and nothing is invented.
- **Tests:** `areaHistory.test.js`, `accidentStatistics.test.js`, `accidentRecords.test.js`.

## F7 — Provisional Risk Index — Done

- `R = min(100, (0.60·T + 0.40·H) ÷ (weights of the inputs present) + 0.25·W)`.
- Levels: Low < 35, Medium 35–66, High 67–84, Critical ≥ 85.
- Without T there is no score ("Insufficient data").
- Without H, the base is T alone.
- Without W, nothing is added.
- Each assessment stores R, its level, T, W, H, each input's contribution and the missing inputs.
- The assessment page shows the score breakdown and a warning when inputs are missing.
- R describes risky conditions. It is not the probability of an accident.
- **Tests:** `riskIndex.test.js`, `assessments.test.js`, frontend `analysisDetail.spec.jsx`, `partialScore.spec.jsx`.

## F8 — Alerts and operator actions — Done

- Every High or Critical assessment raises one alert, with its reasons.
- Status flow:
  - New → Under Review or Dismissed
  - Under Review → Escalated, Resolved or Dismissed
  - Escalated → Resolved or Dismissed
  - Resolved or Dismissed → Under Review
- Each change and note is saved with the user id from the login token.
- The Alerts page lists alerts with filters and shows each alert's history.
- Alerts are decision support. Nothing is dispatched.
- **Tests:** `alerts.test.js`, `alertActions.test.js`, frontend `alertHistory.spec.jsx`, `alertLinks.spec.jsx`.

## F9 — Login and roles — Done

- Login with email and password returns a JWT. Passwords are stored as bcrypt hashes (10 rounds).
- Roles:
  - **admin:** everything, including deletions;
  - **operator:** uploads, alerts and signal changes.
- All data routes need a login. Self-registration is not offered.
- The first accounts come from the `SEED_*` values in `backend/.env`.
- **Tests:** `auth.test.js`, `userSeeding.test.js`, frontend `sessionExpiry.spec.jsx`.

## F10 — Command Center (dashboard) — Done

Shows:
- the greeting with the date and time (IST);
- key numbers;
- the risk map of the five locations;
- live weather and road speed;
- the risk trend chart.

**Tests:** frontend `dashboard.spec.jsx`.

## F11 — Traffic Map — Done

- Each location's marker is coloured by its latest risk level. Locations without an assessment are shown as not assessed.
- The OpenStreetMap credit sits behind a small "i" button, as the licence requires.
- **Tests:** frontend `licenceNotices.spec.jsx`, `pages.spec.jsx`.

## F12 — Virtual traffic signal — Done

- Each location has a 4-lane virtual signal: North → East → South → West.
- Each lane gets one video. The choices are:
  - an analysed upload;
  - any file in the `videos/` folder, analysed on choice;
  - a typed count.
- The video plays inside its lane.
- Timing follows Webster's method from IRC:93-1985:
  - lost time L = 4 × (yellow 3 s + all-red + 4 s), with all-red 2 s, or 4 s at High risk;
  - cycle C = 1.5L + 5 + 2·(total vehicles), rounded up to 5 s, at most 120 s;
  - green is shared by each lane's vehicles, at least 16 s.
- An operator can give green to a lane early (override).
- The signal is a simulation and controls no real traffic light.
- **Tests:** `signalTiming.test.js`, `signalApi.test.js`, `videoLibrary.test.js`, `ai-service/tests/test_signal_counting.py`, frontend `signals.spec.jsx`.

## F13 — Refresh and time display — Done

- Each page's refresh button spins, then shows "Updated" or "Refresh failed".
- All times are shown in India time (IST).
- **Tests:** frontend `refreshButton.spec.jsx`, `format.spec.js`, `recordingDate.spec.jsx`.

---

## Removed features

| Feature | Why |
|---|---|
| Demo scenarios and sample data | No made-up data in the running system |
| Old incidents list, notifications and webhook | Replaced by alerts and operator actions |
| Camera grid and live-stream placeholders | RoadSense uses recorded video, not live CCTV |
| Old analytics page and live-traffic broadcast | Replaced by assessments, the dashboard and the trend chart |
| UK STATS19 XGBoost model | UK data does not describe Hyderabad roads |
| Self-registration | Accounts are created by the admin through seed settings |
