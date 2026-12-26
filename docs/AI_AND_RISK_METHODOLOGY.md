# AI & Risk Methodology — RoadSense AI

> **Authoritative** methodology document. If any weight, threshold or normalisation changes, this file, `backend/utils/riskCalculator.js` and `ai-service/risk_calculator.py` (and `backend/utils/riskIndex.js` with `backend/config/riskConfig.js`, T5.1) must change in the same task.
> Sections marked **CURRENT** describe the code; each section names the task and date of its last change. §4 became CURRENT in T5.1 (2026-12-09) as a module; its per-job use is T5.2.
> Nothing here is validated science. **No accuracy or predictive validity is claimed** for any score in this project.

---

## 1. Video pipeline (CURRENT — `ai-service/detector.py`)

| Step | Implementation |
|---|---|
| Open | `pathlib.Path.exists()`, then `cv2.VideoCapture` and `cap.isOpened()`. FPS falls back to 25 if the header has none. The frame count is read but **not yet validated**. |
| Sample | Process every `FRAME_INTERVAL` = 5th frame, up to `MAX_FRAMES` = 30 sampled frames (`ai-service/config.py`). |
| Detect | YOLOv8n (`ai-service/yolov8n.pt`, cached once per process in the module-level `_model`). Confidence ≥ 0.40. Kept classes are COCO 2 car, 3 motorcycle, 5 bus, 7 truck; everything else is dropped. |
| Record | Per frame: `frame_index`, `timestamp_sec = frame_index / fps`. Per detection: `class`, `confidence`, integer `bbox` (xyxy). |
| Track (optional) | `tracker.py`: greedy IoU matching (threshold 0.25). Tracks expire after 4 missed sampled frames. **Not validated.** At interval 5, low IoU between samples can split one vehicle into several IDs. |

**Failure handling (T3.1, 2026-12-08; supersedes the FPS-25 fallback and the "not yet validated" frame-count note in the table above).**
- An unopenable video, a video reporting zero frames, a non-finite or non-positive fps, or an unreadable first frame raises `ValueError`, and the API returns **422**. No empty result is labelled as measured, and no fps default is substituted.
- If the YOLO weights cannot be loaded, `get_model()` raises `ModelUnavailableError`, the failed load is not cached, and the API returns **503**.
- The OpenCV capture is always released (`try/finally`), including when inference raises.
- `run_detection` writes `detection_output.json` only when `save_output=True` (the `python detector.py` CLI).

### 1.1 Measurement semantics (binding)
| Term | Meaning | Allowed label |
|---|---|---|
| Per-frame detections | Boxes visible in one sampled frame | "vehicles detected in frame" |
| Detection sum | Σ per-frame detections across sampled frames. The same vehicle is counted repeatedly. | "detections (sum over N sampled frames)". **Never "vehicles"** |
| Peak / mean per frame | Max or mean of per-frame detections | "peak/mean vehicles per sampled frame" |
| Tracked estimate | Count of IoU-tracker IDs | "tracker estimate — not validated" |
| Speed, queue length, throughput | **Not computed.** They require camera calibration and validated tracking. | Must not be shown |

**Indicators object (T3.2, 2026-12-08; `method_version` `t3.2-indicators-1`).** `POST /detect` returns an `indicators` object next to `summary`. Each entry has `value`, `unit`, `method_version` and `description`. A value is `null` when its input is missing; no default is substituted.

| Indicator | Value and unit | Semantics |
|---|---|---|
| `mean_vehicles_per_sampled_frame` | mean per-frame detections (vehicle detections per sampled frame) | Per-frame detections |
| `peak_vehicles_in_frame` | largest per-frame detection count (vehicle detections in one sampled frame) | Per-frame detections |
| `latest_vehicles_in_frame` | detections in the last sampled frame | Per-frame detections |
| `detection_sum_over_sampled_frames` | Σ per-frame detections (detections summed over sampled frames) | Detection sum, **not a vehicle count** |
| `detection_sum_by_class` | per-class detection sums for car, motorcycle, bus, truck (0 if absent) | Detection sum |
| `class_mix` | class sum ÷ total detections, 4 dp (share, 0–1); `null` when there are no detections | Share of detections |
| `density_pct` | percent of K_sat, `basis: latest_sampled_frame`, `saturation_capacity_k_sat: 25`: latest-frame count ÷ 25 × 100, capped at 100 | Derived |
| `density_band` | band label of the latest sampled frame; thresholds 40 / 70 / 85 %; `validated: false` | Unvalidated legacy band |
| `tracked_vehicle_estimate` | IoU tracks created; `validated: false`; label "IoU tracker estimate — not validated" | Tracker estimate |
| `method` | `method_version`, `frame_interval`, `frames_processed`, COCO class map, K_sat | Metadata |

- `density_band` uses the existing `classify_congestion` bands. They are not validated for Hyderabad and differ from the Rt tiers (35 / 67 / 85, §2).
- The tracker estimate is **not a count of unique vehicles**. One vehicle can be split into several tracks, and occluded vehicles can merge. Tracking runs on the sampled frames only.
- `indicators` contains no speed, queue length, throughput, line crossings or Level of Service.
- **`traffic_subindex_T` is not produced by the AI service.** It belongs to the backend and is implemented in T5.1 (`backend/utils/riskIndex.js`), per AGENTS §3.
- **Deprecated, kept for compatibility:** `summary.total_vehicle_detections` and `summary.by_class` (detection sums, not vehicle counts); `summary.total_unique_vehicles_tracked` and `frames[].unique_vehicles_so_far` (tracker estimate, not validated); `frames[].level_of_service` (a legacy band label, not a municipal Level of Service).

**Violations and their status after T3.2 (2026-12-08):**
- `by_class` and `total_vehicle_detections` are detection sums shown as counts. **Resolved in the AI response by T3.2:** `indicators` labels them as detection sums and the legacy fields are kept as deprecated. The frontend display is still open under T6.7.
- `run_inference_cli.py` labels a sum of maxima "unique". **Still open;** not changed by T3.2.
- `cameraManager.js` derives speed from count. **Still open;** not changed by T3.2.

---

## 2. Traffic sub-index T = Rt (CURRENT, verified — `backend/utils/riskCalculator.js`)

$$R_t = \min\left(100,\; 0.55\,D_t + 0.20\,V_{\text{trend}} + 0.15\,M_t + 0.10\,P_t\right)$$

| Input | Definition (code) |
|---|---|
| $D_t$ | Latest-frame vehicle count ÷ $K_{\text{sat}}$ (25) × 100, capped at 100 |
| $V_{\text{trend}}$ | min(mean count × 4, 100) |
| $M_t$ | (2·trucks + 1.5·buses + 1.2·motorcycles) ÷ count, scaled to 0–100 |
| $P_t$ | (D − 70)/30 × 100 when D ≥ 70, else 0 |

- **Tiers (current Rt):** Low 0–34 · Medium 35–66 · High 67–84 · Critical 85–100.
- **Empty input:** score 0 from `calculateRisk` itself (unchanged).
- **Legacy broadcast missing-data rule (T5.8, D61):** the `live_traffic_update` broadcast does not show that 0 as a measured Low. With no detection file it sends `risk.score` and `risk.category` as null with `missing_reason: 'no_detection_file'`. With zero frames and no usable pushed frame risk it sends null with `missing_reason: 'no_frames'`. With frames, Rt is computed as above and unchanged.
- **Legacy analytics summary (T6.10, D64):** `/api/analytics/summary` (and the broadcast `analytics_summary`) computes Rt only when the detection data has at least one frame. A missing file gives null risk with `detection_data`; a file with zero frames gives null risk with `detection_frames` and `risk_score` in `missing_inputs`. `calculateRisk` is unchanged. When no frames were measured (empty `frames` and no positive `frames_processed`), the detection KPIs (sum, average, peak, density, tracker counts, class composition) are null too, because the file's zeros are not measurements (owner decision, T6.10 review). Zeros from sampled frames stay 0.
- **Analytics page (T6.10, D63):** assessment analytics count observed assessments only (`demo=false`); demo assessments are excluded and the page says so. The Dashboard counts demo separately (D59).
- **Python mirror:** `ai-service/risk_calculator.py`, tested by `tests/test_risk_calculator.py`.
- **Tier source (T5.1):** the JS tiers are read from `backend/config/riskConfig.js` (`TIERS`). The Python mirror holds the same bounds as constants (35 / 67 / 85) and both are tested at 34/35, 66/67 and 84/85.
- **JS/Python parity (T5.1, 2026-12-09).** `ai-service/risk_calculator.py` now reproduces `riskCalculator.js` exactly. Intermediate values (V, M, P) are not rounded. All rounding is half-up (JS `Math.round`), not Python's banker's `round`. A falsy `avg_vehicles_per_frame` falls back to the current count, then to 0. **Weights and formula are unchanged.** Three edge cases changed Python output:

  | Case (fixture in both test suites) | Pre-T5.1 Python | Canonical JS (now also Python) |
  |---|---|---|
  | Zero average, 2 cars in latest frame (`avg = 0`) | 4 | **6** |
  | Zero average, 1 truck in latest frame (`avg = 0`) | 17 | **18** |
  | Intermediate rounding, 1 truck, `avg = 1.625` (V = 6.5 was rounded to 6) | 18 | **19** |

  The AI service's per-frame risk values (`calculate_frame_risk`, used by `detector.py` and `socket_client.py`) can therefore change. A one-off scratch sweep run by Opus on 2026-12-09 (50,959 synthetic inputs, real JS vs Python; a scratch verification, not a repository test, not committed) found that: pre-T5.1 Python differed from JS on 3,071 inputs; after T5.1, 0. Intermediate-rounding differences were 1–4 points; the zero-average differences were larger (up to 20 points, e.g. 24 vehicles with `avg = 0`). `detector.py` passes a running average that includes the current frame, so it cannot produce `avg = 0` with vehicles present; for detector output the expected change is a few points at most. The other parity fixtures are unchanged: heavy congestion 69, empty 0, mixed fleet 47. Python now raises `ValueError` when the latest frame has no numeric `vehicle_count` (previously it silently used the summary average); the detector always supplies an integer count, so only `socket_client.py` reading a malformed JSON frame can hit this. The repository's parity tests are the five shared fixtures in `backend/__tests__/riskIndex.test.js` and `ai-service/tests/test_risk_calculator.py`; the 50,959-case sweep is not part of the test suite.
- **Limits:** $K_{\text{sat}}$ = 25 is an assumption that has not been calibrated for any Hyderabad camera view. The weights are expert judgement and are not fitted.

---

## 3. Location context index (HISTORICAL — the route no longer computes it; conflict resolved in T5.2)

`R = (Σ wᵢ·xᵢ) / (Σ wᵢ over available inputs)`, with `wT = 0.45`, `wW = 0.25`, `wH = 0.30`.

| Input | Current source / normalisation | Issue |
|---|---|---|
| T | TomTom `congestion_pct` (external, optional key) | Not the video. Unavailable without a key |
| W | Additive: precip > 0 → min(50, 15 + 6·mm); visibility < 3 km → +35, < 6 km → +15; wind ≥ 35 km/h → +15; capped at 100 | Missing precipitation, visibility or wind are silently treated as 0 / 10 km / 0 (`?? 0`, `?? 10000`) |
| H | Hotspot score = min(100, 25·fatal + 15·severe + 5·minor) from `historical_accidents.json` | **Demo fixtures** with no time window or radius |

- **Completeness** = Σ available weights × 100.
- **Tiers:** Low < 30 · Moderate 30–54 · High 55–74 · Critical ≥ 75. **These conflict with the Rt tiers.**
- A score is produced even when **only W** is available.
- **Conflict resolved in T5.2 (D41, 2026-12-09).** `GET /api/risk/location/:locationId` no longer computes this index: no tiers (Low < 30 · Moderate 30–54 · High 55–74 · Critical ≥ 75), no additive W, no TomTom `congestion_pct` as T, and no `?? 0` / `?? 10000` defaults. It returns context only (location, weather, TomTom flow, accident fixtures) with `risk_assessment: null`. The only index that reaches operators is the §4 index (tiers Low 0–34 · Medium 35–66 · High 67–84 · Critical 85–100), served by `GET /api/assessments`. The table above is historical and is not implemented.

### 3.1 Weather sub-index W for analysis jobs (APPROVED 2026-12-09; implemented in T4.1 (IN_REVIEW, 2026-12-09); decisions D34, D36–D39)

This defines W for the Provisional Risk Index (§4). It does **not** describe `/api/risk/location`, which no longer computes a score (T5.2, D41).

**Inputs** (one weather record per job; values are grid model estimates, not road-surface measurements):

| Input | Provider field and unit | Period the value covers |
|---|---|---|
| Precipitation (mm) | Open-Meteo `hourly.precipitation` (mm), forecast API or archive API | Total for the **preceding hour**: the hour ending at the record's `observed_time` (D36) |
| Visibility (km) | Open-Meteo `hourly.visibility` (metres ÷ 1000, an exact conversion) | **Instantaneous** value at `observed_time` |
| Wind speed (km/h) | Open-Meteo `hourly.wind_speed_10m` (km/h) | **Instantaneous** value at `observed_time` |

**Which time is used (D94, 2026-12-19, owner decision).** New analyses use the location's **current** weather: the requested time is the time of the analysis, not `recorded_at`. A score for an older video therefore combines traffic from the recording with the weather at the time of analysis, and the page shows the time of the weather. This replaces D33. Assessments saved before D94 keep the weather of their recording time. The rules below still describe how the hour is chosen for a requested time; the archive branch remains in the code but analysis jobs no longer use it.

**What the score describes (D95).** The analysis page calls a new score a "Current-condition assessment using uploaded video footage". It is not live monitoring: traffic comes from a recording, weather from the time of analysis, and history from past ward counts. It is a decision-support demonstration. Scores made from different inputs (T, W, H) are rescaled over the inputs available, so they are not directly comparable; the pages name the missing inputs beside the score.

**Which hour is used.**
- Open-Meteo documents hourly precipitation as the "sum of the preceding hour", and instantaneous variables as valid at the time stamp. Its documentation does not state in words that the stamp is the **end** of the precipitation hour; this is implied by its own example ("a rain code at 14:00 reflects precipitation accumulated from 13:00 to 14:00"). RoadSense records the stamp exactly as the provider returns it, and states this assumption here.
- For a requested `recorded_at`, RoadSense uses the hourly stamp **H = the first whole UTC hour at or after `recorded_at`**. The precipitation total then covers the hour from H − 1 h to H, which contains `recorded_at` (if `recorded_at` is exactly on the hour, H = `recorded_at` and the hour ends at the recording time).
- `observed_time` = H, and the record also stores `precipitation_interval` = { start: H − 1 h, end: H }.
- Visibility and wind are the instantaneous model values **at H**. They are **not** averages over the precipitation hour, and RoadSense does not claim that the three variables describe the same period: precipitation describes the hour ending at H; visibility and wind describe the moment H, which is up to one hour after `recorded_at`.
- If H is later than the retrieval time, the hour has not finished yet and the value is a model forecast for that hour. The record shows this, since `observed_time` is after `retrieved_at`; it is never described as an observation.

**Sources and their limits.**
- Recordings within the forecast API's `past_days` range (up to 92 days): forecast API `hourly` values at H. The 15-minute `current` block is **not** used for W (D36), because its precipitation is a 15-minute total.
- Older recordings: the archive API `hourly` values at H. The archive does **not** offer visibility, so visibility is missing and W is null (D38). Precipitation and wind are still stored.
- No conversion between 15-minute and hourly totals is ever made (D36).
- OpenWeatherMap (optional key) is **not used for analysis-job weather records**. Job records use Open-Meteo hourly values only (D36). Its `rain['1h']` is **not used for any value** (decision recorded in T4.1, see *OpenWeatherMap evidence* below). In the live route, OpenWeatherMap precipitation is always missing, with `missing_reasons.precipitation = 'provider_semantics_unverified'`, and is never 0 mm (D39).

**Rule** (thresholds unchanged from the table above):
- precipitation > 0 mm → min(50, 15 + 6 · mm);
- visibility < 3 km → +35, otherwise < 6 km → +15;
- wind ≥ 35 km/h → +15;
- W = the sum, capped at 100. No intermediate term is rounded (D37); the §4 index rounds once, at the end.

**Missing inputs (D38).** If precipitation, visibility or wind is missing, not offered by the source, not a finite number, or negative, W is `null` and `missing_inputs` names the variable and the reason (for example `visibility: not_provided_by_source`). No value is substituted, and current visibility is never used for a past recording.

**Implemented in T4.1** (`backend/services/weatherService.js`, `backend/repositories/weatherRepository.js`, the job hook in `backend/services/analysisJobService.js`; tests in `backend/__tests__/weatherService.test.js`). Status: IN_REVIEW, not DONE.
- **Hour and endpoint.** `selectHourStamp(recordedAt)` gives H. If H is on or after the start of today (UTC) minus 92 days, the forecast endpoint is used: `https://api.open-meteo.com/v1/forecast?latitude=…&longitude=…&hourly=precipitation,visibility,wind_speed_10m&timezone=GMT&past_days=N&forecast_days=2`. N is the number of whole UTC days from H's date back to today (0 to 92; a future H uses 0). Otherwise the archive endpoint is used: `https://archive-api.open-meteo.com/v1/archive?latitude=…&longitude=…&start_date=D&end_date=D&hourly=precipitation,wind_speed_10m&timezone=GMT`, where D is H's UTC date. Visibility is not requested from the archive.
- **Stamp.** The response's hourly `time` array is searched for H in the provider's GMT form `YYYY-MM-DDTHH:00`. The provider's string is stored unchanged as `provider_time`. Not found: unavailable (`time_not_found`).
- **Record.** `observed_time` = H. `precipitation_interval` = {start: H − 1 h, end: H}. `time_basis` = `forecast_for_unfinished_hour` when H is after `retrieved_at`, otherwise `completed_hour`. `units` as listed in the table above. `source_endpoint` (in `variables_json`) names the endpoint requested (`open-meteo-forecast` or `open-meteo-archive`) when a provider request is made, and `request_made` is `true`, including when that request fails (the record is then `unavailable` with null values and the failure reason in `missing_inputs`; no provider data is implied). When no request is made, `source_endpoint` is `null`, `request_made` is `false`, and `no_request_reason` says why (currently only `recorded_at_invalid`, for an unreadable `recorded_at`). The `provider` column is never empty, so such a record keeps `open-meteo-forecast` as its provider even though nothing was requested. `kind` = `grid model estimate`. The 15-minute `current` block and the in-memory cache are never used for a recording.
- **Freshness.** With a `recorded_at`, H is the first whole hour at or after it, so |H − `recorded_at`| is always less than one hour and the record is `live` whenever data is found. Without a `recorded_at`, the fetch time is the requested time and the record is `time_mismatch`. A `recorded_at` in the future is refused at upload (D93). The > 3 h rule is implemented as written, but a valid `recorded_at` cannot trigger it under this H rule.
- **Unavailable (interpretation for review).** A record is `unavailable` when: the request fails (`fetch_failed`), times out after 5 s (`timeout`), returns a non-2xx status (`http_status_<n>`), has malformed JSON (`malformed_json`), has no `hourly` block or `time` array (`missing_hourly`), has no stamp for H (`time_not_found`), or has no usable value for any requested variable at H (for example an archive with nulls because its data is not yet available). Then every variable is null, `observed_time` is null, and `missing_inputs` gives each reason. A record that has at least one usable value keeps its time-based freshness, and its other variables are marked missing. A `recorded_at` that cannot be parsed gives an unavailable record with no fetch.
- **Retry (D93).** After no connection, a timeout, HTTP 429 or HTTP 5xx, the same request is made up to two more times, after 1 s and 3 s. Other failures are not retried. If all tries fail the record is `unavailable`.
- **Values.** A value is used only if it is a finite number and not negative. `null` or an absent value gives `missing_from_response`. Any other value gives `invalid_value`. Nothing is coerced to 0.
- **Times.** `requested_time` is the normalised `recorded_at` (or the fetch time). `retrieved_at` is the clock time at the start of the request. `observed_time` is H.
- **Job link.** Only the post-success hook calls the fetch. A job with no registry location makes no fetch and stores no record. The `weather_record_id` is kept in `runJob` for T5.2 (`risk_assessments.sources_json`). Weather errors never change a job from `succeeded`.
- **W.** `weatherSubindexW(record)` applies the rule above exactly, with no rounding. A missing or invalid input gives `value: null` with `missing_inputs`. The reason is the record's own reason where one is recorded (for example `visibility: not_provided_by_source`), otherwise `missing_from_record`, `invalid_value` or `record_unavailable`.
- **Not in T4.1.** The Provisional Risk Index does not read W yet (T5.2). The live route `/api/risk/location` was unchanged in T4.1, including its `?? 0` and `?? 10000` defaults; both are removed in T5.2, where the route is context-only.

**OpenWeatherMap evidence and decision (T4.1, read 2026-12-09).**
- https://openweathermap.org/current: "`1h` (where available) Precipitation, mm/h".
- https://openweathermap.org/weather-data: `rain.1h` is "Rain volume for last hour", in mm; the mm/h unit is listed only for the One Call API.
- Neither page states whether rain includes snow, or what reference time "last hour" means. The period is therefore not established.
- **Decision (D39, T4.1):** OpenWeatherMap precipitation is always missing (`provider_semantics_unverified`). No value is derived from `rain`, and the former `rain ? 0 : null` fallback (0 mm when `rain` is present without `1h`) is removed. OpenWeatherMap is not used for analysis-job records, because it gives current conditions only.

---

**Analytics (F1, 2026-12-09).** `/api/analytics/summary` no longer estimates speed from vehicle count: `avg_speed_kmh` and every per-point speed are null, and `missing_inputs` lists `speed_measurement`. The per-frame risk formula in `volume_trends` and the hard-coded diurnal table are removed (`diurnal_pattern` is `[]`). Incident risk tiers count only scored incidents (`unscored_incidents` gives the rest). No formula, weight or threshold changed: Rt and the tiers are as before.

## 4. Provisional Risk Index (CURRENT — `backend/utils/riskIndex.js` with `backend/config/riskConfig.js`, T5.1; per-job persistence T5.2, IN_REVIEW)

Label (mandatory wherever the score appears): **"Provisional Risk Index — not a validated accident probability"**.

**Current method `pri-2` (owner decision D99, 2026-12-21):**

$$R = \min\left(100,\ \frac{0.60\,T + 0.40\,H}{\sum w_{\text{available base}}} + 0.25\,W\right)$$

Traffic and accident history form the base (H missing → base = T). Weather is an add-on of up to 25 points
(W missing → nothing added). Reason: under `pri-1` clear weather (W = 0) still took a 25 % share, so the
highest possible dry-weather score was 66 and no alert could ever appear in the dry season. Saved assessments
keep the method they were computed with.

*Earlier method `pri-1` (until D99):* $R = \frac{w_T T + w_W W + w_H H}{\sum w_{\text{available}}}$ with 0.45 / 0.25 / 0.30.

| Component | Proposed definition | Missing-data policy |
|---|---|---|
| **T** (0–100) | The Rt of the analysed video job (§2). TomTom is shown as separate context only and is **not** part of R (D4, approved). | **T is required.** Without T, R = null with category "Insufficient data". |
| **W** (0–100) | The §3 additive rule, applied only to variables actually returned. Missing variables are listed in `missing_inputs`. | If no weather is available, W is missing and nothing is added (pri-2). |
| **H** (0–100) | The hotspot rule over records within a configurable radius and period. Records with `verification_status = demo_fixture` are never used (D87 removed `DEMO_MODE`). | If there are no eligible records, H is missing. This is **not** treated as zero risk. **Current definition: section 6.1 (D91).** |
| Weights | pri-2: base T 0.60 / H 0.40, weather add-on 0.25·W, cap 100 (`backend/config/riskConfig.js`); the method version is recorded in each assessment. pri-1 was 0.45 / 0.25 / 0.30 | — |
| Tiers | **One table:** Low 0–34 · Medium 35–66 · High 67–84 · Critical 85–100. This keeps the Rt table already documented in AGENTS.md (D3, approved). | — |
| Output | `score`, `category`, `label`, `inputs{T,W,H}`, `factors[]`, `completeness_pct`, `missing_inputs[]`, `method_version`, `sources[]`, `location{id, provenance}`, `created_at` | — |

**Implemented in T5.1 (`backend/utils/riskIndex.js`; pure module, no I/O):**
- **T validity.** `trafficSubindexT(detectionResult)` returns Rt (§2) of the **latest** frame only when the result has at least one frame, the latest `vehicle_count` is a finite number ≥ 0, and the score is finite and within 0–100. Otherwise `value: null` with a `missing_reason` (for example `no_frames`, `latest_frame_vehicle_count_not_numeric`). Absent data is never 0.
- **Invalid inputs are missing.** A component is available only if it is a finite number within 0–100. NaN, strings, negatives, values above 100, booleans, `null` and `undefined` are missing. Each one is listed in `missing_inputs` and is never coerced to 0. A plain number or `{ value, source }` is accepted.
- **T is required.** Without T, `score` is `null`, `category` is "Insufficient data", and `label`, `inputs`, `completeness_pct` and `missing_inputs` (which includes `T`) are still returned.
- **Renormalisation (pri-2).** The base 0.60·T + 0.40·H is renormalised over the available base inputs (H missing → base = T); weather adds 0.25·W when available; the total is capped at 100. `weights_used` holds the base weights used (T, H) and 0.25 for W. `completeness_pct` = available maximum points / 125 (T 60, H 40, W 25) × 100, rounded: 100 (T, W, H), 80 (T, H), 68 (T, W), 48 (T only); W and H without T give 52, but the score is still null. *(pri-1: 100 / 75 / 70 / 45.)*
- **Rounding before tiering (T5.1 follow-up, 2026-12-09).** The configured weights are written as whole hundredths: 45 / 25 / 30 (`Math.round(WEIGHTS[k] * 100)`, derived from `riskConfig.js`). Over the available inputs, R = Σ wᵢxᵢ / Σ wᵢ, with the numerator and denominator summed as integers and then divided. The result is trimmed to 9 decimal places (`Number(R.toFixed(9))`) to remove binary floating-point representation error, and then rounded half-up (`Math.round`) to an integer before tiering. Before this step, inputs that sit exactly on a midpoint could be computed as x.4999… and round down. Regression cases in `backend/__tests__/riskIndex.test.js`: {T:1, W:1, H:36} is exactly 11.5 and gives 12 (Low); {T:0.1, W:18.3, H:99.6} is exactly 34.5 and gives 35 (Medium); {T:64.6, W:32, H:98.1} is exactly 66.5 and gives 67 (High); {T:67.1, W:99.5, H:98.1} is exactly 84.5 and gives 85 (Critical). T-only midpoints (34.5, 66.5, 84.5) and the values just below and above each midpoint are also tested. R = 34.5 gives 35 (Medium). R = 34.49 gives 34 (Low). **Limitation:** inputs carrying more than about 7 decimal places could still be affected by floating-point error; real sub-indices do not. The formula, the weights, the tiers and the label are unchanged.
- **Label.** The exact label above is present on every result, including insufficient-data results.
- **Demo flag.** `demo: true` and `source: 'demo'` when any **available** component has `source: 'demo'`, which no current source sets (D87). Otherwise `source: 'observed_or_derived'` and `demo: false`. A missing component never sets the flag.
- **Method version.** `method_version` = `pri-2` since D99 (2026-12-21); `pri-1` before. Each result records it.
- **Caller-supplied W and H.** `computeRiskIndex({ T, W, H })` takes W and H as precomputed values. W (the §3 additive rule on retrieved weather) belongs to T4.1, and H (the hotspot rule) belongs to T4.2. The per-job assembly and persistence belong to T5.2. Until those tasks land, callers pass W or H as missing.
- **T5.2 (IN_REVIEW, 2026-12-09): output and persistence.** Each successful analysis job gets one `risk_assessments` row (D43, enforced in code, no migration). The pure builder is `backend/services/assessmentService.js` (D44); persistence is `backend/repositories/assessmentRepository.js`; the post-success step is in `runJob` (`backend/services/analysisJobService.js`), with its own try/catch. A failed job gets no assessment, and an assessment error never changes a `succeeded` job.
- **T5.2 inputs and sources (D40, D42).** T = `trafficSubindexT(job.result)` (observed, with `frames_processed` and `missing_reason`). W = `weatherSubindexW` of the weather record of the same run (retrieved context: `weather_record_id`, `provider`, `observed_time`, `freshness`, `time_basis`); with no location W is missing `no_location`, with no record `weather_record_unavailable`, and otherwise its own `missing_inputs`. H is always missing with `historical_context_not_available` until T4.2. `sources_json` also carries `demo` and `source` from the index. `location_provenance` is JSON text (`location_id`, `coordinate_source`, `coordinate_precision`, `verified`). A job with no registry location still gets an assessment, with `location_id` and `location_provenance` null.
- **Stored fields (T5.2).** `score` is NULL whenever T is missing (no score without video Rt, D4). `category` is stored NULL in that case, because the table allows only Low/Medium/High/Critical; the API returns `Insufficient data`. `missing_inputs_json` lists `{input, reasons}` for every missing component. `method_version` is `pri-1`. The index numbers come only from `computeRiskIndex`; weights, tiers and rounding are unchanged.
- **Persistence limits (T5.2).** One assessment per successful job, enforced in `assessmentRepository.insertAssessmentForJob` (no UNIQUE index, so the rule covers writes through that function only). Jobs that succeeded before T5.2 are not backfilled. H stays missing until T4.2 supplies an approved source; no real Hyderabad accident data is available yet. The output is a provisional index, not a validated accident probability.
- **Tests (T5.2).** `backend/__tests__/assessments.test.js` (42 tests): the pure builder, the repository, the job worker through the real queue with AI and weather fetches stubbed, the `/api/assessments` routes, and the context-only `/api/risk/location`.
- **Tests.** `backend/__tests__/riskIndex.test.js` (tier boundaries, rounding, T-missing, all four W/H combinations, invalid values, label, demo flag, `trafficSubindexT`, and the five JS/Python parity fixtures) and `ai-service/tests/test_risk_calculator.py` (tier boundaries, the same five fixtures, and the three regression cases in §2).

**Required tests:**
- category boundaries
- each single missing input and all inputs missing
- the T-missing → null rule
- weight renormalisation
- JS/Python parity on T

---

**T4.3 note (2026-12-09):** the per-zone weight multipliers that derived a per-location score from the global Rt (`HYDERABAD_ZONES`, weights 1.20 / 1.10 / 1.00 / 0.90 / 0.85 / 0.90) have been removed. `GET /api/zones`, the broadcast `zones` and `node_comparison` list the six registry locations with `score`, `category` and `color` (and the node-level derived fields) set to null, with `missing_inputs` where relevant. Per-location scores stay null until T5.2 introduces the Provisional Risk Index. No formula, weight or threshold in this document changed.

## 5. Weather handling (Blueprint §5)

- **Record:** provider, requested coordinates and time, observed time, retrieval time, variables with units, and freshness.
- Open-Meteo values are **gridded model estimates**, not road-surface measurements. The UI must say so.
- If `recorded_at` is older than the forecast API window, use the Open-Meteo historical/archive endpoint or mark the record `time_mismatch` (task T4.1). Before relying on Open-Meteo for anything beyond non-commercial use, verify its current terms of use.

## 6. Historical accident data (Blueprint §5)

- `backend/data/historical_accidents.json`: 13 hand-authored records with **no provenance**. They are **demo fixtures** and must not be described as official or verified.
- UK DfT STATS19 2022 (OGL v3.0, Great Britain only): **removed from the repository in T1.8 (2026-12-08)** and moved out of the repo. It is not used by RoadSense and **must not be presented as Hyderabad data**.
- A **verified record-level Hyderabad dataset is still BLOCKED** (no public source found, 2026-12-19). The ward statistics of 6.1 were removed (D96) and rebuilt from the public source (D97).
- An empty dataset is never evidence of zero accidents or low risk.

### 6.1 Area history level H: rebuilt (D97, 2026-12-21)

Method `ward-fpc-2`. Source: The Footpath Initiative, fatal pedestrian crashes per GHMC ward 2017-2019 (police FIRs), top-15 ward table as published by NewsMeter. Each location uses only the ward that contains its coordinates (OpenStreetMap). H = round(ward_total / 33 x 100, 1), where 33 is the highest ward (Ward 59). A ward outside the published table has H missing (`ward_count_not_published`), never 0. Values since D98 (active locations): HITEC City 69.7 (Ward 104, 23), Miyapur 33.3 (Ward 108, 11), KPHB Colony 30.3 (Ward 114, 10), Khairatabad 33.3 (Ward 91, 11), Secunderabad 30.3 (Ward 150, 10). Gachibowli, Kukatpally and Punjagutta (wards with no published count) were retired by D98. Weights and tiers are unchanged. Details: `docs/ACCIDENT_HISTORY_NOTES.md`.

#### Earlier: removed (D96, 2026-12-21)

The ward-level method `ward-fpc-1` (D91, corrected by D92) and its data were removed. Removed on owner request (D96, 2026-12-21), to be rebuilt as the owner describes. Until then H is missing for every new analysis, so new scores use traffic and weather only. The weights, tiers and missing-input rule are unchanged; `method_version` stays `pri-1`. Assessments saved earlier keep the H value and wards stored in their `sources_json.H`.

## 7. XGBoost status (removed in T1.8, 2026-12-08)

- The UK STATS19 conditional-severity classifier (`ai-service/ml/`, `ai-service/models/`), its routes and its metadata endpoint were **removed in T1.8** (2026-12-08). This superseded decision D5 (research artifact) under the owner's approval of T1.8 (D11 option a). The UK data was moved out of the repository.
- Its validity for Hyderabad was **none**: it was trained on a different country, road coding, speed units (mph) and reporting regime. It predicted P(serious or fatal | a collision occurred), not whether a crash occurs, and it was **not calibrated**. Earlier audit wording that described it as a served model is historical.
- **No supervised model influences R or operator screens.** The Hyderabad predictive model remains **BLOCKED**: there are no Hyderabad-relevant labels, and aligning video and crash records in space and time would require fabricating data.

Prerequisites for any future model (Blueprint §5):
- a defined target and horizon
- Hyderabad-relevant labels
- a temporal and spatial split
- comparison with R using precision, recall, F1, PR-AUC and Brier score
- false-positive and false-negative analysis
- documented generalisation limits

## 8. Privacy

- Uploaded videos may show people and licence plates. RoadSense does **not** do face recognition or plate reading, and must not.
- Retention and deletion of uploads must be configurable (task T7.3).
- Production deployments need edge blurring and must comply with applicable Indian data-protection law.
## 9. Event features (M1)

Status: **research feature extraction for System A** (D68, D70). Implemented in `ai-service/events/` (M1). These features feed no risk score: R, its weights, thresholds and missing-data rules are unchanged, and no model is trained or served. Labels are never generated; a segments CSV carries labels from the source annotations, copied unchanged.

**Segments and sampling (provisional).**
- Segment length `SEGMENT_SECONDS` = **3.0 s**. This value is **provisional** (D68): it is fixed only after a dataset's annotations have been inspected. A segment covers the half-open window `[start_s, end_s)`.
- Frames sampled at `SAMPLE_FPS` = 2 per second (the effective rate is fps ÷ round(fps ÷ 2), recorded in the run manifest).
- Each sampled frame goes through the existing YOLO vehicle classes (COCO 2 car, 3 motorcycle, 5 bus, 7 truck) at the detector confidence threshold (0.40), then through the existing IoU tracker with the same settings as `detector.py`.
- A segment with fewer than `MIN_FRAMES_PER_SEGMENT` = 4 sampled frames is `unable_to_assess`. Its feature values are empty, never 0.

**Definitions.** "Detection" means one box in one sampled frame. A vehicle that stays in view across several sampled frames is counted in each of them.

| Feature | Plain-language meaning | Limits |
|---|---|---|
| `n_sampled_frames` | Sampled frames in the window. | Depends on the frame rate and the window. |
| `has_detections` | 1 if at least one vehicle detection occurs in the window, else 0. | Presence only. |
| `frames_with_detections_ratio` | Share of sampled frames with at least one detection. Empty if there are no frames. | Detector-dependent. |
| `count_mean`, `count_std`, `count_min`, `count_max` | Statistics of the per-frame detection count. | Detections, not unique vehicles. |
| `count_first_to_last_change` | Count in the last sampled frame minus count in the first. | Two frames only; noisy. |
| `count_max_frame_change` | Largest absolute change in the count between consecutive sampled frames. Empty for a single frame. | Affected by detector flicker. |
| `share_car`, `share_motorcycle`, `share_bus`, `share_truck` | Each class's detections divided by all vehicle detections in the window. Empty if there are none. | Detector class errors. |
| `mean_confidence` | Mean detector confidence over the window's detections. Empty if there are none. | Not a probability of correctness. |
| `box_overlap_iou_mean`, `box_overlap_iou_max` | Intersection over union (IoU) of every pair of boxes in the same sampled frame, averaged and maximised over the window. Empty if no frame has two detections. | **Box overlap is not a collision.** Overlap can come from occlusion, close vehicles or duplicate boxes. |
| `pixel_motion_mean`, `pixel_motion_max` | For each tracked vehicle, the distance its box centre moves between consecutive sampled frames, divided by the frame diagonal and by the time gap. Units: fraction of the diagonal per second. | **Pixel motion is not speed.** There is no camera calibration, no metres or km/h, no perspective correction; camera motion and tracker jumps are included. Empty if no track has two observations. |
| `pixel_motion_max_drop` | Largest decrease between two consecutive motion steps of the same track. Empty if no track has three observations. | Tracker-dependent. |
| `track_count` | Number of tracker ids seen in the window. | **Tracker estimate, not validated.** One vehicle can be split into several tracks. |
| `track_continuity_mean` | For each track, sampled frames where it was seen divided by the span from its first to its last sighting; averaged over tracks. Empty if there are no tracks. | Depends on the sampling rate and the tracker. |

**Missing and failed inputs.** A zero-detection segment gets defined values (counts 0, `has_detections` = 0), and its share, confidence, overlap and motion values are empty. A video that cannot be opened, has no usable frame rate or frame count, has a wrong extension or fails the magic-byte check gets `status = unable_to_assess` with a reason and no features. Nothing is filled in with a default.

**Limits.** These are descriptive features of video. They are not speed or throughput, not a measure of collision or near-miss, and not evidence about the cause of any accident. They were checked only on synthetic clips and on one project sample video as a pipeline check; no dataset has been used. Changing the segment length, sampling rate, tracker settings or feature list requires a new decision and a new `FEATURE_SCHEMA_VERSION`.

