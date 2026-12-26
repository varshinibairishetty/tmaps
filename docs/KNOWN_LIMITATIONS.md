# Known Limitations — RoadSense AI

> Kept current with the code. Last reviewed: 2026-12-08 (baseline audit). Evidence: `docs/PROJECT_AUDIT.md`.

## Data
- **No individual Hyderabad accident records.** No public source was found. The 13 hand-written prototype records were deleted (D112); accident history uses only the ward-level police FIR study counts.
- **UK STATS19 2022** was **removed from the repository in T1.8 (2026-12-08)** and its CSVs moved to `../roadsense-external-data/stats19-2022/`. `data/historical/processed/dataset_summary.json` stays in place, unchanged (owner-protected). It is real public data (OGL v3.0) but covers Great Britain only, and RoadSense does not use it.
- **Sample videos** have an unknown recording location, time and licence. Four files in `videos/` are the same clip.
- **Location coordinates** in `backend/config/locations.js` are approximate area centroids and are not surveyed junction positions.

## Computer vision
- YOLOv8n (COCO) is not fine-tuned on Indian traffic. Auto-rickshaws, two-wheeler clusters, occlusion, night and rain will reduce accuracy. **No accuracy has been measured on project videos.**
- Detection sums count the same vehicle repeatedly across frames. The IoU tracker is basic and has not been validated.
- **Speed, queue length and throughput are not measured.** Any such value in the current UI is fabricated and is scheduled for removal (T6.7).
- Default sampling (every 5th frame, at most 30 samples) analyses only a few seconds of video.

## Risk
- The Provisional Risk Index uses expert-chosen weights and thresholds. It is **not a validated accident probability**, and nothing has been measured about its predictive value.
- K_sat = 25 is not calibrated for any specific camera view.
- Weather values are gridded model estimates, not road-surface observations, and are currently retrieved for "now" rather than for the video's recording time (fixed by T4.1).
- The UK-trained XGBoost severity model was **removed in T1.8 (2026-12-08)**. It was trained on UK data, predicted severity *given* a crash rather than whether a crash occurs, and was not calibrated. No supervised model is in use, and none is used for Hyderabad assessments.

## Operational
- There is no live CCTV ingestion. Only recorded video files are supported.
- There are no Email or SMS notifications (the mock ones were removed, D87). The webhook is the only channel and has no address until an administrator saves one.
- Old mock notification records and three example incidents stay in their owner-protected files, but the system never returns them (D87).
- SQLite alerts (T5.3) send no notifications. Only legacy incidents (`incident_id` = the legacy identifier) trigger dispatch. Sending for SQLite alerts is a separate, not-yet-approved task.
- Storage is local JSON files; there is no multi-user concurrency control (see D2).
- Without `JWT_SECRET` in `.env`, sessions are invalidated on every backend restart.

## Privacy
- Videos may contain identifiable people and licence plates. There is no blurring, no retention policy yet (T7.3), and no face recognition or plate reading, by design.

## Virtual signal and vehicle counts (SG3)

- The signal is virtual and the videos are recorded: pausing a video on red is a demonstration, and waiting time saved has not been measured.
- The counts miss vehicles that are small, blurred or hidden, above all motorcycles: 71 % were found in two busy, tall videos (130 vehicles) and 85 % in four simpler ones (103). Sometimes a wrong box is included.
- Density and risk still use the earlier detection (confidence 0.40, size 640), which found only 13 % of the vehicles in those two busy videos. Their vehicle numbers are therefore too low for such videos. YOLO has no auto-rickshaw class.
- The number of different vehicles is an estimate. It is not shown when vehicles move too far between sampled frames, for example in sped-up videos.
- A video is analysed for at most 200 sampled frames (about 33–40 s); only that part is played on the Signals page.
- Signal timing follows Webster's method from IRC:93-1985 (D100), but a video gives vehicles in view, not an hourly flow, so the vehicles in view are taken as the vehicles to clear per cycle. Vehicles are not converted to PCUs, each approach is treated as one lane, and the pedestrian minimum green is not used (crossing widths unknown). See `docs/SIGNAL_TIMING_NOTES.md`.
- The green time uses a 2-second average read once per turn. A turn that starts half a second later can still get a different green: up to about 2 s on average and 6 s at most in six test videos. It does not react to traffic that arrives during the turn. From 28 vehicles upwards the green is always 60 s.
- The Signals videos of the five locations are stock clips that do not appear to be filmed in Hyderabad (D77). The page does not say this (D78), so say it when presenting. Their directions are not verified, and their counts say nothing about the real junctions.
- Madhapur is retired (D76). It still appears in the old demo scenarios and demo accident fixtures, and old records show its id instead of its full name.
- The signal is a project prototype. It must not control real traffic lights without professional safety validation.
- The signal model looks at about two frames a second. Vehicles seen for less than about 1.5 s are left out of the estimate of different vehicles.
- The signal counts are kept out of the accident-risk calculation (guarded by a test in `signalApi.test.js`) until that calculation is validated.

## Real data only (D87, 2026-12-19): what is still not measured

- The risk weights (pri-2 since D99: traffic 0.60, history 0.40, weather add-on up to 25 points), the tier limits and the road capacity of 25 vehicles are design choices of the formula, not measurements.
- The green-light times follow a design rule (D73). The signal is virtual.
- The place and recording time of an uploaded video are what the user entered. The system cannot check them. A stock clip saved under a location gives that location a score that does not describe it.
- A vehicle count typed by hand on the Signals page is an operator's entry. It is labelled "typed by hand".
- Accident history is missing: no verified local accident records have been imported.

## Alerts (D89, 2026-12-19)

- Since D99 (pri-2) clear weather no longer blocks alerts: with W = 0 the highest score is 88 at HITEC City and about 72-73 at the other locations (traffic 100). A busy video (traffic about 83) is High at HITEC City but Medium at the other four, whose history is lower. Under pri-1 the dry-weather maximum was 66, so no alert could appear.
- When weather is missing, the score is the traffic level alone. This happens for a video with no location, when the weather service fails, and for every video recorded more than 92 days ago (the weather archive has no visibility). Such a video can become High or Critical on traffic alone, in any weather.
- If saving an alert fails, or the server stops between saving the assessment and the alert, the alert is not created later.

## Accident history (D97, 2026-12-21)

- Rebuilt from one study: pedestrian deaths only, 2017-2019 only, one ward per location, read from a news site's copy of the study table (original site offline). Since D98 all five active locations are in wards with a published count; Gachibowli, Kukatpally and Punjagutta, whose ward counts are not published, were retired and replaced by Miyapur, KPHB Colony and Khairatabad. The new locations have no uploaded footage yet, and their speed limits are unknown (left empty). See `docs/ACCIDENT_HISTORY_NOTES.md`.

## Earlier: accident history removed (D96, 2026-12-21)

- The accident history feature was removed and will be rebuilt. Removed on owner request (D96, 2026-12-21), to be rebuilt as the owner describes. Until then H is missing for every new analysis, so new scores use traffic and weather only.
- Scores made before and after this change are not comparable. The four analyses saved with history keep their stored H.

## Recording date and weather (D93, 2026-12-19)

- A future recording date is refused. A wrong past date cannot be detected. It does not change the score.
- If the weather service stays down for all three tries, the analysis is scored without weather. Weather is not added later; the video has to be analysed again.
- The score uses the weather at the time of analysis (D94), not at the recording time. Analysing the same video on another day can give another score.
- A score without weather or accident history is not comparable with a score that uses all three inputs (D95). All eight analyses saved before D91 have no accident history and use the weather of their recording time.
