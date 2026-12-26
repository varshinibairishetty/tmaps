# RoadSense AI — Final Project Summary

**Multimodal AI-Based Smart Traffic Management and Accident Risk Prediction System (Hyderabad)**

This file lists only what the finished project uses. Ideas that were tried and dropped are not listed here; their history is in `docs/tasks.md` and `docs/CLEANUP_REPORT.md`.

RoadSense AI is decision support for a traffic control room. It analyses recorded traffic videos, combines them with weather and accident history, gives each location a risk score, raises alerts for high risk, and runs a virtual traffic signal. It does not control real signals, does not show live CCTV, and does not dispatch anyone.

---

## 1. Technology

| Part | Technology | Job |
|---|---|---|
| Frontend | React 18, Vite 7, React Router, React-Leaflet (OpenStreetMap), Recharts, Socket.IO client | The website |
| Backend | Node.js 22, Express, SQLite (better-sqlite3), JWT login, bcryptjs, Socket.IO | Login, data, risk score, alerts, signal |
| AI service | Python, FastAPI, Ultralytics YOLOv8, OpenCV | Vehicle detection in videos |
| Weather | Open-Meteo (free, no key) | Rain, visibility, wind |
| Road speed | TomTom Traffic Flow (optional, free key) | Current and free-flow speed |
| Tests | Jest + Supertest, pytest, Vitest | Automatic checks |

Everything runs on one laptop. No paid service, cloud or Docker is needed.

---

## 2. Pages

| Page | What it does |
|---|---|
| Login | Email and password. Roles: admin and operator. |
| Command Center | Key numbers, risk map of the locations, current weather and road speed, risk trend chart. |
| Analyses | Upload a traffic video with its location and recording time (IST); follow the AI job; open the result. |
| Assessment detail | Risk score with its level, traffic, weather, accident history, vehicle mix and score breakdown. |
| Signals | Virtual 4-lane signal (North, East, South, West) for a location, each lane playing its own video. |
| Alerts | Alerts for High and Critical scores, with the statuses New, Under Review, Escalated, Resolved, Dismissed and a note history. |
| Traffic Map | All locations coloured by their latest risk level. |

Each Refresh button spins and then says "Updated" or "Refresh failed".

---

## 3. Monitoring locations (Hyderabad)

Five active locations: HITEC City (Cyber Towers Junction), Secunderabad (Clock Tower / Station Corridor), Miyapur (X Roads / NH 65), KPHB Colony (JNTU Junction / NH 65) and Khairatabad (Metro Station / Flyover). They are stored in SQLite with their coordinates.

---

## 4. AI vehicle detection

- **Model:** YOLOv8n (confidence 0.40) for the risk analysis, and YOLOv8m (confidence 0.25) for the signal lane counts.
- **Classes:** only COCO car, motorcycle, bus and truck.
- **Sampling:** every 5th frame, at most 200 sampled frames per uploaded video (set by the backend job; the AI service default is 30).
- **Output:** vehicles per sampled frame, the vehicle mix, and boxes drawn on the video. The model is loaded once.
- **Upload safety:** only `.mp4`, `.avi` and `.mov`, with a size limit, a file-content check and a server-made file name.

---

## 5. Risk score (Provisional Risk Index, method `pri-2`)

The score is a 0–100 index that compares locations. It is **not** the probability of an accident.

**Traffic T (0–100), from the video:**

`T = min(100, 0.55·D + 0.20·V + 0.15·M + 0.10·P)`

- D = vehicles per frame ÷ 25 × 100
- V = average vehicles × 4
- M = heavy-vehicle share: (trucks × 2 + buses × 1.5 + motorcycles × 1.2) ÷ vehicles × 100
- P = congestion penalty above 70 %

**Weather W (added on top, 0–25 after weighting), from Open-Meteo:**

- rain: min(50, 15 + 6 × mm)
- visibility: below 3 km adds 35, below 6 km adds 15
- wind: 35 km/h or more adds 15

**Accident history H (0–100), from police FIR data:**

H = the ward's fatal pedestrian crashes in 2017–2019 ÷ 33 × 100. The source is the Footpath Initiative study "Pedestrian Safety in Hyderabad 2017-19", made from police FIRs obtained through RTI. Examples: HITEC City (Ward 104 Kondapur, 23 crashes) gives 69.7; Miyapur and Khairatabad give 33.3; KPHB and Secunderabad give 30.3.

**Final score:**

`R = min(100, (0.60·T + 0.40·H) ÷ (weights of the inputs present) + 0.25·W)`

| Score | Level |
|---|---|
| below 35 | Low |
| 35–66 | Medium |
| 67–84 | High |
| 85 and above | Critical |

If an input is missing, the score uses the inputs it has and says which one is missing. No value is ever guessed. Example: a HITEC City video with heavy traffic (T 83), no rain (W 0) and H 69.7 scores **78, High**.

---

## 6. Alerts

- A **High** or **Critical** score raises an alert automatically.
- An operator can move the alert through the five statuses and add notes. Each change is saved with the user and the time.
- Alerts are decision support only.

---

## 7. Virtual traffic signal (Webster's method, IRC:93-1985)

The green times follow the Indian Roads Congress guideline IRC:93-1985, Appendix 3 (Webster's method):

- Lost time L = 4 phases × (3 s amber + 2 s all-red + 4 s reaction) = 36 s (44 s when the location's risk is High, because the all-red becomes 4 s)
- Cycle C = 1.5 L + 5 + 2 × total vehicles, rounded up to a multiple of 5 s, at most 120 s
- Each lane's green = max(16 s, its share of (C − L) by its vehicle count + 4 s)

The vehicle count of each lane is read from its video when its green starts. An operator can give a lane the next green. Each lane can use any video from the project's `videos/` folder (Video 1–7) or an uploaded video. The signal is virtual and controls no real traffic light.

---

## 8. Security

- Passwords are hashed with bcryptjs; logins use JWT. Every change needs a login; settings and deletions need an admin.
- Secrets live only in `.env` files, which Git ignores. `.env.example` lists the names with placeholders.
- No face recognition and no number-plate reading.

---

## 9. Data stored

SQLite database `backend/data/roadsense.db` (not pushed to GitHub): locations, uploaded videos, analysis jobs, weather records, risk assessments, alerts, alert actions and signal lane choices. Accounts are in `backend/data/users.json`. Videos, uploads, the database, model weights and `.env` files are ignored by Git.

Where every piece of data came from (videos, weather, accident history, coordinates, signal method): [`DATA_SOURCES.md`](DATA_SOURCES.md).

---

## 10. Test evidence (2026-12-21, after the final cleanup)

| Check | Result |
|---|---|
| Backend `cd backend; npm test` | 34 suites, 856 tests passed |
| AI service `pytest tests/ -q` | 111 passed, 1 skipped |
| Frontend `npm --prefix frontend test` | 19 files, 150 tests passed |
| Frontend build | exit 0 |
| End-to-end smoke `node scripts/e2e-smoke.mjs` | 11 passed, 0 failed, 1 not exercised (a Low score raises no alert) |
| Dependency audit (frontend and backend) | 0 vulnerabilities |

---

## 11. How to run

```powershell
cd ai-service; .\.venv\Scripts\python.exe -m uvicorn main:app --port 8000
```

```powershell
npm --prefix frontend run build; node backend/server.js
```

Then open http://localhost:5000 and sign in.

---

## 12. Honest limits

- The demonstration videos (Video 1–7) are free stock footage, not recorded in Hyderabad. Their scores show how the system works; they are not evidence about the chosen location.
- The weights in the risk formula (0.60, 0.40, 0.25 and the traffic sub-weights) are our design choices, not values learned from Hyderabad accident data, because no such labelled data was available.
- Accident history is per ward (2017–2019), not per junction, and does not cover LB Nagar zone.
- The signal is a simulation of Webster's method on recorded video; it does not use PCU (vehicle-type) weighting.
