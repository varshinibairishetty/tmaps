# RoadSense AI — Data Sources

This file lists **every piece of data the final system uses**, where it came from, when it was collected, where it is stored, and what it is used for. Data we looked at but did **not** use is listed at the end.

Last updated: 2026-12-21.

---

## Summary

| # | Data | Source | Used for |
|---|---|---|---|
| 1 | Traffic videos | 7 free stock clips: 6 very likely from Pexels, 1 from YouTube (Riley Kearl) | Vehicle detection, traffic level T, signal lane counts |
| 2 | Vehicle detection model | Ultralytics YOLOv8 (pre-trained on COCO) | Finding cars, motorcycles, buses and trucks in the videos |
| 3 | Weather | Open-Meteo API | Weather level W in the risk score; live weather panel |
| 4 | Road speed | TomTom Traffic Flow API (optional) | Live road-speed panel only; not in the risk score |
| 5 | Accident history (ward level) | The Footpath Initiative study, "Pedestrian Safety in Hyderabad 2017-19" | Accident history level H in the risk score |
| 6 | State accident totals | Telangana Transport Department | Background numbers only; not in any score |
| 7 | Location coordinates and wards | OpenStreetMap | Map points and finding each location's ward |
| 8 | Map | OpenStreetMap tiles | The maps on the Command Center and Traffic Map pages |
| 9 | Signal timing method | IRC:93-1985 (Indian Roads Congress), Webster's formula | Green times on the Signals page |
| 10 | Risk score weights and levels | Our own design choices | Combining T, H and W into R |

---

## 1. Traffic videos

| Item | Value |
|---|---|
| What | 7 recorded road-traffic video clips |
| Where they came from | Free stock footage downloaded by the project owner (Pexels and YouTube, see the table below) and supplied on 2026-12-21. They were **copied** into the project; the originals were not changed |
| Stored in | `videos/Video 1.mp4` … `videos/Video 7.mp4` (not in Git) |
| Filmed in Hyderabad? | **No.** They are general traffic scenes, used only to demonstrate and test the system |
| Licence | Free stock footage; the site's own licence applies. Do not redistribute the files with the code |

Source of each video. The evidence comes from the file names and the information stored inside each file (read with ffprobe on 2026-12-21):

| Project name | Original download name | Source | Evidence |
|---|---|---|---|
| Video 1.mp4 | `14359967-uhd_3840_2160_30fps.mp4` | Very likely **Pexels**: https://www.pexels.com/video/14359967/ | Pexels download name pattern; file packaged by Vimeo, which hosts Pexels videos; created 2022-11-08 |
| Video 2.mp4 | `5681670-hd_1920_1080_30fps.mp4` | Very likely **Pexels**: https://www.pexels.com/video/5681670/ | Pexels download name pattern; created 2020-10-24 |
| Video 3.mp4 | `3800731-hd_1920_1080_25fps.mp4` | Very likely **Pexels**: https://www.pexels.com/video/3800731/ | Pexels download name pattern; created 2020-02-24 |
| Video 4.mp4 | `16320458_2160_3840_30fps.mp4` | Very likely **Pexels**: https://www.pexels.com/video/16320458/ | Pexels download name pattern (vertical video) |
| Video 5.mp4 | `19946592-hd_1920_1080_30fps.mp4` | Very likely **Pexels**: https://www.pexels.com/video/19946592/ | Pexels download name pattern; file packaged by Vimeo, which hosts Pexels videos; created 2024-01-21 |
| Video 6.mp4 | `17678510_360_640_25fps.mp4` | Very likely **Pexels**: https://www.pexels.com/video/17678510/ | Pexels download name pattern (vertical video) |
| Video 7.mp4 | "Cars Moving On Road" (360p) | **YouTube**, free stock-footage upload by **Riley Kearl** | Stored title "Cars Moving On Road Stock Footage - Free Download", stored artist "Riley Kearl", file packaged by Google (YouTube) |

The Pexels pages could not be opened to confirm (the site blocks automated checks), so videos 1–6 are marked "very likely". Open each link in a browser to confirm and to see the creator's name. The Pexels licence allows free use; credit to the creator is appreciated but not required.

Uploaded copies of these videos are kept in `ai-service/uploads/` under server-generated names (not in Git).

## 2. Vehicle detection model (YOLOv8)

| Item | Value |
|---|---|
| Source | Ultralytics YOLOv8, https://github.com/ultralytics/ultralytics |
| Weights | `yolov8n.pt` (risk analysis) and `yolov8m.pt` (signal counts), downloaded from the Ultralytics releases |
| Training data | Pre-trained by Ultralytics on the COCO dataset. **We did not train or fine-tune any model** |
| Classes used | car (2), motorcycle (3), bus (5), truck (7) |
| Licence | AGPL-3.0 |

## 3. Weather (Open-Meteo)

| Item | Value |
|---|---|
| Source | Open-Meteo, https://open-meteo.com (no API key needed) |
| For an analysed video | The hourly reading at the video's recording time and the location's coordinates: `precipitation`, `visibility`, `wind_speed_10m`. Forecast API `api.open-meteo.com/v1/forecast`; for older dates, the archive API `archive-api.open-meteo.com/v1/archive` (no visibility there) |
| For the live panel | Current temperature, humidity, rain, weather code, wind and visibility |
| Stored in | `weather_records` table, with provider and time |
| Licence | CC BY 4.0; free for non-commercial use. The credit is shown in the app |

## 4. Road speed (TomTom, optional)

| Item | Value |
|---|---|
| Source | TomTom Traffic Flow API, `api.tomtom.com/traffic/services/4/flowSegmentData` |
| When | Only if `TOMTOM_API_KEY` is set in `backend/.env` |
| Used for | The live road-speed panel. **Not** used in the risk score |
| Licence | TomTom developer terms of the key holder |

## 5. Accident history — ward level (used in the score)

| Item | Value |
|---|---|
| Study | "Pedestrian Safety in Hyderabad 2017-19", The Footpath Initiative |
| What it counts | Fatal road crashes that killed a pedestrian, per GHMC ward, 2017–2019 |
| Original data | Police FIRs, obtained by the study team through RTI |
| Where we read it | Table "GHMC wards with the highest number of pedestrian crashes (2017-2019)", in https://newsmeter.in/crossing-a-road-most-fatal-at-miyapur-nh65-charminar-irr-in-ghmc-pedestrian-crashes-report |
| Study summary | https://citizenmatters.in/accident-and-pedestrian-death-analysis-in-hyderabad-by-footpath-initiative |
| Collected on | 2026-12-21 (the study's own website no longer opens) |
| Stored in | `backend/reference/hyderabad_ward_pedestrian_fatal_crashes_2017_2019.json` (all 15 rows) |

How it is used:
- H = ward crashes ÷ 33 × 100. 33 is the highest ward in the study, Ward 59 Mailardevpally.

| Location | Ward | Crashes 2017 / 2018 / 2019 | Total | H |
|---|---|---|---|---|
| HITEC City | Ward 104 Kondapur | 8 / 3 / 12 | 23 | 69.7 |
| Miyapur | Ward 108 Miyapur | 1 / 6 / 4 | 11 | 33.3 |
| KPHB Colony | Ward 114 KPHB Colony | 1 / 4 / 5 | 10 | 30.3 |
| Khairatabad | Ward 91 Khairatabad | 4 / 6 / 1 | 11 | 33.3 |
| Secunderabad | Ward 150 Monda Market | 1 / 5 / 4 | 10 | 30.3 |

More detail: [`ACCIDENT_HISTORY_NOTES.md`](ACCIDENT_HISTORY_NOTES.md).

## 6. Telangana state accident totals (background only)

| Item | Value |
|---|---|
| Source | Transport Department, Government of Telangana, "Details of Road Accidents in Telangana" |
| Link | https://www.transport.telangana.gov.in/html/statistics_accident.html |
| Collected on | 2026-12-17 |
| What | Yearly accidents, deaths and injuries for the whole state, 2014–2024 |
| Stored in | `backend/reference/telangana_transport_accident_totals.json` |
| Used for | Background only (`GET /api/accidents/statistics`). **Not** in any risk score and not split into locations |

## 7. Locations, coordinates and wards (OpenStreetMap)

Each location's map point is an OpenStreetMap feature. Its ward was found with OpenStreetMap's GHMC ward borders (Overpass and Nominatim queries).

| Location | OpenStreetMap feature | Latitude, longitude |
|---|---|---|
| HITEC City (Cyber Towers Junction) | way/435248359 | 17.4516131, 78.3811018 |
| Secunderabad (Clock Tower) | node/321710524 | 17.4409014, 78.4985547 |
| Miyapur (X Roads, NH 65) | node/7836396286 | 17.4967452, 78.3632758 |
| KPHB Colony (JNTU bus station, NH 65) | node/11736385868 | 17.4957767, 78.3948668 |
| Khairatabad (metro station) | node/289582025 | 17.4129744, 78.4610582 |

Licence: © OpenStreetMap contributors, ODbL.

Speed limits are not part of the score. HITEC City (50 km/h) and Secunderabad (40 km/h) carry unverified nominal values; the other three have none.

## 8. Map tiles

| Item | Value |
|---|---|
| Source | OpenStreetMap standard tiles, `https://tile.openstreetmap.org/{z}/{x}/{y}.png` |
| Licence | ODbL, OSMF Tile Usage Policy; the credit is behind the "i" button on each map |

## 9. Signal timing method

| Item | Value |
|---|---|
| Source | IRC:93-1985, "Guidelines on Design and Installation of Road Traffic Signals", Indian Roads Congress (Webster's method, Appendix 3) |
| Used values | Cycle `C = 1.5L + 5 + 2·(total vehicles)`, rounded up to 5 s, at most 120 s; green at least 16 s; yellow 3 s; all-red 2 s (4 s at High risk) |
| Detail | [`SIGNAL_TIMING_NOTES.md`](SIGNAL_TIMING_NOTES.md) |

## 10. Risk score weights and levels (our choice)

- `R = min(100, (0.60·T + 0.40·H) ÷ (weights present) + 0.25·W)`
- Levels: Low < 35, Medium < 67, High < 85, Critical ≥ 85.

These weights and levels are **our design choices**, approved by the project owner (D99). They do not come from a dataset and have not been tested against real accident outcomes. Detail: [`AI_AND_RISK_METHODOLOGY.md`](AI_AND_RISK_METHODOLOGY.md).

---

## Data looked at but NOT used

| Data | Why not used |
|---|---|
| UK STATS19 2022 road accident data (UK Department for Transport) and the XGBoost model trained on it | UK data does not describe Hyderabad roads. Removed in T1.8 |
| Accident video datasets (IITH, ACCIDENT, TU-DAT, TAD, CADP, RAD and others) | None had a clear licence plus both accident and normal fixed-camera video. Nothing was downloaded. See [`DATASETS.md`](DATASETS.md) |
| Hyderabad Traffic Police statistics, NCRB, MoRTH reports | City or national totals only; no location detail usable in the score |
| iRAD / eDAR individual crash records | Need official authorisation, which we do not have |
| `hyderabad_sample_accidents.csv` (from another project) | Computer-generated; never used |
| 13 old demo accident records and demo scenarios | Made-up examples; deleted (D112) |
| Gachibowli, Kukatpally, Punjagutta as locations | No exact ward count published for them; replaced by Miyapur, KPHB Colony and Khairatabad (D98) |
| Madhapur as a location | Retired by owner decision (D76) |
