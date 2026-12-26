# Accident history feature: notes (D97, 2026-12-21)

The owner asked for the history feature to be rebuilt without questions, with every step noted here.
It was rebuilt from the public source only. The old database backup was **not** used (owner instruction).

## 1. What the feature does

It gives each location an **accident history level H (0 to 100)**. H is one of the three inputs of the
Provisional Risk Index. Since D99 (method pri-2): base = 60% traffic + 40% history, and bad weather adds up to 25 points on top (max 100). Before D99 (pri-1) it was traffic 45%, weather 25%, history 30%.

## 2. Where the data comes from

| Item | Value |
|---|---|
| Study | "Pedestrian Safety in Hyderabad 2017-19", The Footpath Initiative |
| What it counts | Fatal road crashes that killed a pedestrian, per GHMC ward, 2017 to 2019 |
| Where they got it | Police FIRs, obtained through RTI. Five GHMC zones; LB Nagar zone not covered |
| Table used | "GHMC wards with the highest number of pedestrian crashes (2017-2019)", top 15 wards |
| Link (table) | https://newsmeter.in/crossing-a-road-most-fatal-at-miyapur-nh65-charminar-irr-in-ghmc-pedestrian-crashes-report |
| Link (study summary) | https://citizenmatters.in/accident-and-pedestrian-death-analysis-in-hyderabad-by-footpath-initiative |
| Original study PDF | footpathinitiative.org: the site no longer opens (checked 2026-12-21), so the table image in NewsMeter was used |
| Stored in | `backend/reference/hyderabad_ward_pedestrian_fatal_crashes_2017_2019.json` |

All 15 rows were copied from the table image with their 2017, 2018 and 2019 counts. The program checks
that the three years add up to each total.

## 3. How each location got its ward

Each location's saved map point was looked up in OpenStreetMap, which has the GHMC ward borders.
Only the ward that contains the point is used. Neighbouring wards are not used.

| Location | Map point (OpenStreetMap) | Ward | Checked with |
|---|---|---|---|
| HITEC City | Cyber Towers Junction (way/435248359) | Ward 104 Kondapur | Overpass is_in |
| Miyapur (new) | Miyapur X Road Bus Stop, NH 65 (node/7836396286) | Ward 108 Miyapur | Overpass is_in + Nominatim |
| KPHB Colony (new) | Jntu Bus Station, NH 65 (node/11736385868) | Ward 114 KPHB Colony | Overpass area query + Nominatim |
| Khairatabad (new) | Khairatabad metro station (node/289582025) | Ward 91 Khairatabad | Overpass is_in + Nominatim |
| Secunderabad | Clock Tower (node/321710524) | Ward 150 Monda Market | Overpass is_in |

## 4. How H is worked out

H = ward crashes / 33 x 100, rounded to 1 decimal. 33 is the highest ward in the study (Ward 59 Mailardevpally).

| Location | Ward crashes 2017 / 2018 / 2019 | Total | H |
|---|---|---|---|
| HITEC City | 8 / 3 / 12 | 23 | **69.7** |
| Miyapur | 1 / 6 / 4 | 11 | **33.3** |
| KPHB Colony | 1 / 4 / 5 | 10 | **30.3** |
| Khairatabad | 4 / 6 / 1 | 11 | **33.3** |
| Secunderabad | 1 / 5 / 4 | 10 | **30.3** |

All five active locations now have real history. Nothing is guessed.

## 4a. Why three locations were replaced (D98, 2026-12-21)

Gachibowli (Ward 105), Kukatpally (Ward 122 Vivekananda Nagar Colony) and Punjagutta (Ward 97 Somajiguda) are not in
the published top-15 table. Another report on the same study (The News Minute) says only those 15 wards had 10 or more
crashes, so these three had "fewer than 10", but no exact number is published. The original study PDF, which has every
ward, is offline. Rather than guess, the owner chose to replace them with nearby places that have exact counts:

| Retired | Replaced by | Why this one |
|---|---|---|
| Gachibowli | Miyapur (X Roads, NH 65) | Same zone (Serilingampally); the study names NH 65 at Miyapur the deadliest road for pedestrians |
| Kukatpally Y-Junction | KPHB Colony (JNTU junction, NH 65) | Inside Kukatpally, about 1.5 km away |
| Punjagutta | Khairatabad (metro station) | Next to Punjagutta, central Hyderabad |

The old locations are **retired, not deleted**: their saved videos, analyses and alerts are kept and still open.
A backup of the database was made first: `C:\Users\varsh\RoadSense-Backups\roadsense-before-migration-010-20261221-105006.db`.

## 5. What changed in the code

| File | Change |
|---|---|
| `backend/reference/hyderabad_ward_pedestrian_fatal_crashes_2017_2019.json` | New: the 15 wards, the 5 location links, the sources |
| `backend/services/areaHistoryService.js` | New: reads and checks the file, gives H for a location |
| `backend/services/analysisJobService.js` | New analyses now ask areaHistoryService for H |
| `frontend/src/pages/AnalysisDetail.jsx` | Plain text for the "ward count not published" reason |
| `backend/__tests__/areaHistory.test.js` | New: history tests (15 cases) |
| `backend/db/migrations/010_replace_three_locations.sql` | New (D98): adds Miyapur, KPHB Colony, Khairatabad; retires the three old ones |
| `backend/scripts/verifyLocations.js` | Lists the three new map points; skips retired locations |
| `frontend/src/components/VideoSelector.jsx` | Location options updated (this component is not used by any page) |
| `scripts/e2e-smoke.mjs` | Uses Miyapur instead of Gachibowli |
| Tests (backend and frontend) | Moved to the new five locations; shared list in `backend/__tests__/setup/activeLocations.js` |

No database tables, routes, settings or weights were added or changed (D98 only adds and retires location rows). The history card on the analysis page
already shows the ward name, its crash count and the source link.

## 6. What it means for scores

- Only **new** analyses use H. The 4 saved analyses were not changed.
- With pri-2 (D99), clear weather: HITEC City reaches 60 + 27.9 = **88 (Critical)** at traffic 100, and **78 (High)** at traffic 83 (the owner's real video, which scored 58 Medium under pri-1).
- The other four reach 72 to 73 (High) at traffic 100, and about 63 to 64 (Medium) at traffic 85.

## 7. Limits (say these in a review)

- Only pedestrian deaths, not all accidents.
- Only 2017 to 2019.
- One ward per location; a junction near a ward border may be affected by the next ward too.
- The three new locations have no uploaded videos yet; new footage must be filmed or chosen honestly for them.
- Their speed limits are unknown and left empty.
- Read from a news site's copy of the study table, because the original study site is offline.

## 8. How to improve it later

- Find the original study PDF (it has every ward's count); then Gachibowli, Kukatpally or Punjagutta could come back.
- Add newer data, for example Hyderabad Traffic Police records used in the 2021-2024 GIS study (would need the authors' permission).
