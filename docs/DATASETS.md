# RoadSense AI — Dataset register (M2)

> Status: **no dataset is approved, downloaded or used for training.** This file records what was checked, what is only claimed elsewhere, and what we must ask for. Last checked: 2026-12-16, updated 2026-12-17 (read-only web checks; no logins, no downloads).
>
> **Verified** = seen on the official page named in the row on 2026-12-16. **Not verified** = only seen in search results, or the page did not load. Nothing marked "not verified" may be relied on.

Two separate kinds of data (see `docs/tasks.md` Phase 10):

- **A. Video-event data** trains and tests the research event classifier (`accident` vs `normal` segments). It says nothing about how often accidents happen at a place.
- **B. Historical accident records** describe reported crashes at places and times. They are never used as video labels.

---

## 1. Selection rule for the first training dataset (A)

A dataset may be used for M3 only when **all** of these hold and are written down here:

1. Lawful access and written permission or a licence that allows research use, modification, feature extraction and model training.
2. Fixed-camera (CCTV) footage, or a written reason for accepting another camera type.
3. Both `accident` and `normal` examples with labels we can map to segments.
4. Original annotations of known quality, or a documented annotation process (§5).
5. Source video / camera IDs so that train and test can be split by recording (no leakage).
6. Files we can actually obtain and process on the project laptop (CPU only).
7. Known geography, camera and class limits, recorded in the manifest (§4).

Popularity, size or ease of download are not reasons on their own. If nothing passes, M3 stays BLOCKED.

## 2. Video datasets (A)

| Dataset | Access route | Licence / terms | Normal clips? | Labels | Grouping IDs | Fit and limits |
|---|---|---|---|---|---|---|
| **IITH Accident Dataset** (Singh & Mohan, IEEE T-ITS 2018, DOI 10.1109/TITS.2018.2835308) | Verified: author's page `sites.google.com/site/dineshsinghindian/iith_accident-dataset`; its link to `iith.ac.in/vigil/resources.html` returned 404. Verified institutional contact: Prof. C. Krishna Mohan, `people.iith.ac.in/ckm/` (VIGIL lab, IIT Hyderabad CSE). | **None stated.** Ask for written permission. | Only the minutes before each accident (no separate normal videos stated). | Not stated on the page; not verified (paper not read). | Not stated. | **Only Hyderabad CCTV accident video found.** Candidate for local evaluation *if* permission and label quality are confirmed. Not automatically the test set. |
| **ACCIDENT** (accidentbench; CVPR workshop — year not verified: the site's citation shows both 2025 and 2026) | Verified: GitHub `accidentbench/ACCIDENT`, site `accidentbench.github.io`, Kaggle `picekl/accident` (needs a Kaggle login). | Verified via Kaggle metadata: **CC BY-NC-SA 4.0** (non-commercial, share-alike). GitHub repo: no licence file. | **Not stated** (probably accident-only). | Accident time, location in frame, 5 collision types (real clips); synthetic CARLA clips also have boxes/masks/tracks. | Not stated (mixed online CCTV sources). | Best-labelled fixed-CCTV accident set. Accident-only data cannot train a binary classifier alone. Synthetic clips must be kept separate and reported separately. |
| **TU-DAT** (publication venue not verified) | Verified: GitHub `pavana27/TU-DAT`, `kkant.net/TUDAT_description.html`; Google Drive folder. | **None stated.** Ask the authors. | Frame-level "regular frames"; 25 simulated negative videos. | Accident types and conditions; annotations made with YOLOv8 + CVAT (partly automatic). | Not stated. | CCTV with both classes at frame level, but labels are partly auto-generated and no licence is given. |
| **TAD / TADBench** | Verified: `UnicomAI/UnicomBenchmark/TADBench`; Baidu Yun or Google Drive. | **None stated** for the data (arXiv CC BY 4.0 covers the paper only). | Yes (README). | Binary per video (accident / no accident). | Not stated. | Mainly freeway CCTV. **README counts do not add up** (344 total vs 277 + 127 = 404); unresolved. |
| **CADP** | Verified: project page `ankitshah009.github.io/accident-forecasting-traffic-camera/`; repo `ankitshah009/CarCrash_forecasting_and_detection` (GPL-3.0 is for code). | Verified: non-commercial research only; other uses need the authors' permission. | **Not stated** (accident-only). | Spatio-temporal boxes (VATIC JSON) for 205 of 1,416 YouTube segments. | Not stated. | Accident positives only; YouTube sources (duplicates/overlays possible). |
| UCF-Crime (Road Accident class) | `crcv.ucf.edu/projects/real-world/` | Not stated | Yes (normal surveillance) | Video-level only for training | — | Weak labels; many scenes are not roads. |
| DoTA, CCD, DAD, A3D | GitHub / project pages | Various / not stated | Some | Temporal | — | **Dashcam (moving camera): not suitable** for a fixed-CCTV classifier. |
| UVH-26 (IISc, Bengaluru) | `huggingface.co/datasets/iisc-aim/UVH-26` | CC BY 4.0 (stated on the page) | — | Vehicle boxes on **still images** | — | For vehicle-detection work only. **Never** accident/normal segments. |
| **RAD – Road Anomaly Dataset** (Natha; Zenodo 13832363, also Mendeley `8chk8vdn2z`) | Verified 2026-12-17 via the Zenodo API: open access, no login; one file `Road_Anomaly_Dataset.zip`, 1,834,460,355 bytes, md5 `f8feea5c9829d62d7f4a67222fee97c2`. **Not downloaded.** | **CC BY 4.0** stated by the uploader. **Rights doubtful:** the authors' earlier paper says footage came from surveillance cameras *and internet sources (YouTube, Netflix)*, which the uploader may not be able to license (not verified per clip). | **No** normal class described | Class-level only (accident, vehicle fire, fighting, snatching, potholes); per-class counts not stated | Not stated | Pakistan; about 70 sequences, mixed mobile/CCTV. Accident-only and unknown accident count: **fails §1.** |
| **Car crash dataset RUSSIA 2022-2023** (Zenodo 7920737) | Verified 2026-12-17 via the Zenodo API: open access, no login; `Crash dataset.zip`, 2,672,747,353 bytes, md5 `8f5521cb50a8e87c6b62b8fd96696464`. **Not downloaded.** | **CC BY 4.0** | Not verified | Per-video JSON with object boxes; CSV of accident frames (description) | Not stated | Description says "driving video dataset" of about 545 ten-second clips: **probably dashcam** (not verified). Moving camera: **fails §1.** |
| SB-SIF (Zenodo 15267252) and G-TTAD (Zenodo 23496154) | Open (per research agent, 2026-12-17; not re-checked) | CC BY 4.0 / CC BY-NC 4.0 (per agent) | Yes | Video-level | — | **Simulated (BeamNG) / generative-AI** footage. Never to be treated as real accidents; **fails §1.** |
| Adewopo TADD (IEEE DataPort) | Needs an IEEE DataPort subscription (per agent) | CC BY (per agent) | Yes (8 classes incl. normal) | Video-level | — | Mixed CCTV/dashcam, about 5,700 clips. Subscription is a login route: **not obtained.** |
| Hugging Face accident-video uploads (e.g. `amalaugustinem/accident_video_datset`, `pavitemple/Accident-Videos`); AV-TAU | Un-gated uploads; AV-TAU gated by an academic agreement (per agent) | **No licence** on the un-gated uploads | Unknown | Unknown | — | Unknown origin: **not usable.** |
| Project sample videos (`videos/`, `ai-service/sample_video/`) | Local | **Unknown origin and licence** | — | None | — | Pipeline checks only (M1). Not training or evaluation data. No guessed labels. |

**Current result (re-checked 2026-12-17):** no dataset passes all seven rules, and **nothing has been downloaded**. ACCIDENT: Kaggle metadata confirms CC BY-NC-SA 4.0, about 20.2 GB, 2,027 real + 2,211 synthetic clips; real clip file names looked like YouTube ids in one earlier listing (not re-verified); no normal clips are described (not verified by opening `metadata-real.csv`); download needs the owner's own Kaggle login. IITH: no official download found; the first author, Dr. Dinesh Singh, now has an official page at IIT Mandi (`faculty.iitmandi.ac.in/~dineshsingh/`), which does not link the dataset. CADP: videos come from YouTube; the download route is in a Google Doc (not opened). Openly licensed, no-login normal footage found: one Wikimedia Commons public-domain file, but it is a **time-lapse** (sped-up), so its motion features would be misleading — not used. Combining accident clips from one source with normal clips from another would let a model learn the source instead of the event; any such mix needs a written plan first.

**Open-repository search (2026-12-17):** Zenodo, Mendeley Data and Hugging Face were searched for video that is downloadable without a login *and* carries an explicit licence. Two real-footage sets qualify on access and licence (RAD, the Russia crash set), but neither passes §1: RAD has no normal footage and doubtful rights; the Russia set appears to be dashcam. The open sets that do have normal footage are simulated or synthetic. **No source found has real accident and real normal fixed-camera video under a verified open licence.** Figshare, Harvard Dataverse and OSF were not searched directly. Nothing was downloaded.

## 3. Historical accident records (B)

| Source | What is really there (verified 2026-12-16) | Use in RoadSense |
|---|---|---|
| Hyderabad Traffic Police statistics, `echallan.tspolice.gov.in/htp/statistics.html` | City accident analysis published as **images** (up to Feb 2026). | Aggregate background only, with period stated. Never per-location records. |
| HTP Road Traffic Accident Monitoring Cell, `.../htp/rtamc.html` | No data; case records are confidential, need-to-know. | Contact point for a formal request (letter 2). |
| Telangana Transport Dept, `transport.telangana.gov.in/html/statistics_accident.html` | **State totals** per year, 2014–2024 (accidents, deaths, injuries). | Now used (S1, 2026-12-17) as a separate Analytics panel, `GET /api/accidents/statistics`, with source, coverage, period and disclaimer. State background only. Never split into Hyderabad or junction counts; not in `accident_records` and not used in any risk score. |
| NCRB ADSI via AIKosh (GODL licence) | City × month counts, 2023. | City background only. |
| MoRTH "Road Accidents in India" | Annual reports with city/state tables (page list not verified). | Background only, after confirming the exact report and year. |
| **eDAR / iRAD** (`coers.iitm.ac.in/irad/`) | National **record-level** crash database; role-based logins for police and agencies. | The right source for per-crash records — **only with written authorisation** (letter 3). |
| RTI request | Legal route to de-identified FIR-level fields (others have used it in Hyderabad). | Possible route (letter 4). Another group's RTI response does not give us reuse rights. |
| News blackspot lists | Place names, no coordinates. | Not imported. At most a separately labelled `unverified_media_report` list after an owner decision. |

| IJRASET, Sep 2025, DOI 10.22214/ijraset.2025.74084 | Verified 2026-12-19: area tables and charts for Hyderabad district, 2021-2024. Of our locations only Secunderabad is named. Its KDE table values are map class limits, and it gives two different totals (7,785 and 8,576). | Supporting evidence only. Not used in the score. |
| Cyberabad Police figures in news reports, 2025-2026 | Two large traffic zones, not locations. | Background only. |
| `data.telangana.gov.in` | Verified 2026-12-19: 0 datasets for "accident". | None. |
| GitHub `SATHVIK0707/Telangana-Road-Accident-Analysis` | Verified 2026-12-19: state totals only. | None. |
| `hyderabad_sample_accidents.csv` (owner's other project) | Computer-generated. | **Never.** |

Aggregate statistics may be shown as separately labelled context. Since D97 the only aggregate used in the score is the Footpath Initiative ward table (2017-19), stored in `backend/reference/hyderabad_ward_pedestrian_fatal_crashes_2017_2019.json`; see `docs/ACCIDENT_HISTORY_NOTES.md`. They must **never** populate `accident_records`.

## 4. Manifest fields (required before any data is used)

**Dataset manifest** (one per source; stored with the data, outside Git): `dataset_id`, `name`, `version`, `source_url`, `access_route`, `licence_or_permission` (text and document reference), `permitted_uses`, `obtained_on`, `obtained_by`, `file_list_sha256`, `camera_type`, `geography`, `time_coverage`, `label_definitions`, `annotation_source` (original / manual per §5), `grouping_keys` (video, camera, source), `known_issues`.

**Accident-record import manifest** (T4.2): `source_id`, `source_name`, `source_reference`, `licence_or_permission`, `period.from`, `period.to`, `verification_status` (`verified_official` or `pending_verification`).

## 5. Labelling guide (only if manual labels are ever needed)

- Label segments, never whole recordings, unless the event spans the whole recording.
- `accident`: a collision involving at least one road user is visible in the segment. `normal`: no collision and no visible after-effects in the segment.
- `uncertain`: anything ambiguous (occlusion, too far, glare, only aftermath). Never forced into a class; excluded from training and listed.
- Record per label: annotator, source video ID, start and end time, label, confidence (high / low), note.
- A second person reviews a sample and all `uncertain` items; disagreements are logged and resolved by discussion, not by majority guessing.
- Never create labels to balance classes.

## 6. Draft access requests (for the owner to send; not sent)

Fill in the bracketed parts. Do not attach project data.

**Letter 1 — IITH Accident Dataset.** Send to the first author, Dr. Dinesh Singh (now at IIT Mandi; contact listed on his official page `faculty.iitmandi.ac.in/~dineshsingh/`), with a copy to Prof. C. Krishna Mohan (IIT Hyderabad; contact listed on `people.iith.ac.in/ckm/`). Use only the addresses printed on those official pages.

> Subject: Request for access to the IITH Accident Dataset for a final-year project
>
> Dear Dr. Singh and Prof. Krishna Mohan, I am [name], a final-year [programme] student at [college]. My project, RoadSense AI, studies recorded Hyderabad CCTV video as decision support for traffic-control rooms. I would like to request access to the IITH Accident Dataset (Singh & Mohan, IEEE T-ITS 2018) for non-commercial academic evaluation only. Could you tell me: whether access is possible; the terms of use (including whether extracted numeric features may be stored and reported); whether the dataset includes normal-traffic clips; how the accident start/end times are annotated; and whether camera identifiers are available? The data would be stored on a single private machine, not redistributed, and cited as you require. Thank you. [name, college, supervisor's name and email]

**Letter 2 — Hyderabad Traffic Police, RTAM Cell**

> Subject: Request for guidance on access to de-identified road-accident records for academic research
>
> I am [name], a final-year student at [college], supervised by [name]. For a non-commercial project on traffic decision support, I request guidance on whether de-identified accident records for [period] in Hyderabad City can be shared for research, with only these fields: date (and hour if possible), location (junction/road name or coordinates), severity category, and police-station area. No names, vehicle numbers or case details are needed. Please advise the correct procedure and conditions of use. [name, college, supervisor]

**Letter 3 — eDAR/iRAD (MoRTH / IIT Madras CoERS, contact page `coers.iitm.ac.in/contact-us/`)**

> Subject: Research access to aggregated or de-identified iRAD/eDAR data for Hyderabad
>
> [Same purpose and field list as Letter 2.] Please let me know whether a research data-sharing route exists for students, which authority approves it, and the conditions of use.

**Letter 4 — RTI (Right to Information) application** — check the current Telangana RTI procedure, Public Information Officer and fee before filing.

> Information requested: For Hyderabad City Police Commissionerate, for [period]: the number of road accidents by police-station area and month, and, if available in existing records, a list of accidents with date, junction or road name, and severity category only. Personal information is **not** requested.

## 7. What unblocks what

| Blocked task | Needs |
|---|---|
| M3 training | One dataset that passes §1, with its manifest; a decision to add scikit-learn |
| Local (Hyderabad) evaluation | IITH permission + confirmed labels |
| Real historical lookup (T4.2/L4 with data) | Records from Letter 2, 3 or 4 with written terms |
| T9.2 future-risk model | Location- and time-linked Hyderabad outcomes over time; a separate design |

## 8. Using the video register (M2b)

The register is a read-only inventory of a downloaded dataset folder. It does not approve a dataset and does not replace the §1 selection rule. Raw footage stays in the gitignored `external-data/` folder and is never committed.

1. Put the dataset manifest (§4 fields) in `external-data/<dataset_id>/`. The register refuses a manifest that lacks `dataset_id`, `licence_or_permission`, `permitted_uses`, `source_url` or `access_route` (exit code 2).
2. Put the downloaded videos in `external-data/<dataset_id>/raw/`.
3. From `ai-service/` run:

   `.\.venv\Scripts\python.exe -m events.register_videos --manifest ..\external-data\<dataset_id>\manifest.json --videos ..\external-data\<dataset_id>\raw --out ..\external-data\<dataset_id>\register`

   This writes `register.json` (the manifest's dataset block, run info, code file sha256 and counts) and `register.csv` (one row per file found, recursive, sorted by relative path). Add `--overwrite` to replace existing outputs. `--out` must not be inside the videos folder.

**What each row holds:** relative path, size, sha256, extension, `magic_ok`, `opens`, `reason` (when not `true`), fps, frame count, duration, width and height. Non-video files are listed with the reason `not an allowed video type`. A file that fails any check is listed, never dropped. OpenCV reads one frame per video to confirm it decodes; no full decode is done. Frame count and duration come from container metadata and are not verified frame by frame.

**Labels:** only when the manifest has `annotation_file`, `annotation_key_column` and `annotation_label_column` (the annotation file is resolved relative to the manifest's folder). A key matches a file's relative path first (with `/` separators), then its file name. The label text is copied unchanged and `label_source` names the column it came from. A file with no matching key gets an empty label and `label_source = none`. A file whose key has two different labels gets an empty label and `label_source = ambiguous`. Labels are never inferred from folder or file names.

**Read-only:** the register never moves, renames, edits or deletes anything in the videos folder. Symlinked folders are not followed; each one is listed in `register.json` under `skipped_entries`.

The register of the project's own `videos/` folder (`licence` "unknown — pipeline check only") is a pipeline check only. It is not training or evaluation data.
