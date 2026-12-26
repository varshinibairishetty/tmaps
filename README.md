# RoadSense AI

**Multimodal AI-Based Smart Traffic Management and Accident Risk Prediction System** for Hyderabad, Telangana, India.

RoadSense AI is a decision-support web application for a traffic control room. It analyses recorded traffic videos with YOLOv8, adds current weather and ward-level accident history, gives each monitoring location a risk score, raises alerts for high risk, and runs a virtual traffic signal whose green times follow Webster's method (IRC:93-1985).

> **What RoadSense is not:** it does not control real traffic signals, does not show live CCTV and does not dispatch anyone. Its score is a **Provisional Risk Index**, not the probability of an accident. See [Known limitations](docs/KNOWN_LIMITATIONS.md).

A one-page overview of the final system is in [`docs/PROJECT_SUMMARY.md`](docs/PROJECT_SUMMARY.md).

---

## Features

| Page | What it does |
|---|---|
| Login | Email and password (JWT). Roles: admin and operator. |
| Command Center | Key numbers, a risk map of the locations, current weather and road speed per location, and a risk trend chart. |
| Analyses | Upload a traffic video (`.mp4`, `.avi`, `.mov`) with its location and recording time (IST); follow the AI job; open the result. |
| Assessment detail | Risk score and level, traffic level, weather readings, accident history, vehicle mix and score breakdown. |
| Signals | A virtual 4-lane signal (North, East, South, West) per location; each lane plays its own analysed video. |
| Alerts | High and Critical scores raise alerts; operators move them through New → Under Review → Escalated → Resolved / Dismissed and add notes. |
| Traffic Map | Every location coloured by its latest risk level. |

The full feature list with acceptance criteria is in [`FEATS.md`](FEATS.md).

## Architecture

```
frontend/    React 18 + Vite 7 + React-Leaflet + Recharts      (built into frontend/dist, served by the backend)
   │ REST + Socket.IO
backend/     Node.js 22 + Express + SQLite (better-sqlite3)    :5000   login, data, risk score, alerts, signal
   │ HTTP POST /detect
ai-service/  Python + FastAPI + Ultralytics YOLOv8 + OpenCV    :8000   video decoding and vehicle detection only
```

Details, the database schema, the configuration and every API route are in [`PLATFORM.md`](PLATFORM.md).

## How the risk score works

`R = min(100, (0.60·T + 0.40·H) ÷ (weights of the inputs present) + 0.25·W)`

- **T (traffic, 0–100)** from the video: density, average vehicles, heavy-vehicle share and congestion.
- **H (accident history, 0–100)** = the ward's fatal pedestrian crashes 2017–2019 ÷ 33 × 100 (police FIR study, The Footpath Initiative).
- **W (weather, 0–100)** from Open-Meteo: rain, low visibility and strong wind; added on top.
- Levels: Low below 35, Medium 35–66, High 67–84, Critical 85 and above.
- A missing input is shown as missing; nothing is guessed.

The full method is in [`docs/AI_AND_RISK_METHODOLOGY.md`](docs/AI_AND_RISK_METHODOLOGY.md); the signal formula is in [`docs/SIGNAL_TIMING_NOTES.md`](docs/SIGNAL_TIMING_NOTES.md).

## Repository layout

| Path | Contents |
|---|---|
| `frontend/` | React app: pages in `src/pages`, API client in `src/services`, Vitest tests in `src/__tests__` |
| `backend/` | Express server (`server.js`), services, repositories, SQLite migrations (`db/`), reference data (`reference/`), Jest tests (`__tests__/`) |
| `ai-service/` | FastAPI app (`main.py`), YOLO detector, trackers, traffic sub-index mirror, pytest tests (`tests/`) |
| `scripts/` | End-to-end smoke test |
| `videos/` | Traffic videos offered on the Signals page (not in Git) |
| `docs/` | Methodology, signal notes, accident-history notes, database, testing, limitations, task log |

## Setup

Requirements: Node.js 20.19+ or 22.12+ (tested on 22.15.1) and Python 3.10+ (tested on 3.12.10).

```powershell
cd backend
npm install
copy .env.example .env
```

Edit `backend/.env`: set a strong `JWT_SECRET` (at least 32 characters) and the `SEED_ADMIN_*` / `SEED_OPERATOR_*` values to create the first accounts. `TOMTOM_API_KEY` is optional.

```powershell
cd frontend
npm install
npm run build
```

```powershell
cd ai-service
python -m venv .venv
.\.venv\Scripts\pip install -r requirements.txt
```

YOLO weights: `ai-service/yolov8n.pt` is downloaded by Ultralytics on first use. The Signals page counts with `ai-service/yolov8m.pt` (download it from the Ultralytics assets releases); without it, the page uses `yolov8n.pt`.

## Run

```powershell
cd ai-service; .\.venv\Scripts\python.exe -m uvicorn main:app --port 8000
```

```powershell
cd backend; npm start
```

Open http://localhost:5000 and sign in. For frontend development with hot reload, run `cd frontend; npm run dev` (port 5173).

## Tests

| Suite | Command |
|---|---|
| Backend | `cd backend; npm test` |
| AI service | `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/ -q` |
| Frontend | `npm --prefix frontend test` |
| Frontend build | `npm --prefix frontend run build` |
| End-to-end smoke | `node scripts/e2e-smoke.mjs` |

The latest results are in [`docs/TESTING_REPORT.md`](docs/TESTING_REPORT.md).

## Documentation

| Document | Purpose |
|---|---|
| [`docs/PROJECT_SUMMARY.md`](docs/PROJECT_SUMMARY.md) | One-page overview of the final system |
| [`docs/DATA_SOURCES.md`](docs/DATA_SOURCES.md) | Every data source used, where it came from and when |
| [`docs/report/RoadSense_AI_Project_Report.pdf`](docs/report/RoadSense_AI_Project_Report.pdf) | Full project report (PDF, 20 pages); source in the same folder (`.html`) |
| [`PLATFORM.md`](PLATFORM.md) | Architecture, database, configuration, API routes |
| [`FEATS.md`](FEATS.md) | Features and acceptance criteria |
| [`docs/AI_AND_RISK_METHODOLOGY.md`](docs/AI_AND_RISK_METHODOLOGY.md) | Detection and risk score method |
| [`docs/SIGNAL_TIMING_NOTES.md`](docs/SIGNAL_TIMING_NOTES.md) | Webster / IRC:93-1985 signal timing |
| [`docs/ACCIDENT_HISTORY_NOTES.md`](docs/ACCIDENT_HISTORY_NOTES.md) | Accident history source and calculation |
| [`docs/DATABASE_DOCUMENTATION.md`](docs/DATABASE_DOCUMENTATION.md) | SQLite tables |
| [`docs/TESTING_REPORT.md`](docs/TESTING_REPORT.md) | Test runs and results |
| [`docs/KNOWN_LIMITATIONS.md`](docs/KNOWN_LIMITATIONS.md) | Limits of the data, model and system |
| [`docs/tasks.md`](docs/tasks.md) | Task and decision log |
| [`AGENTS.md`](AGENTS.md) | Rules for AI coding assistants working on this repository |

## Licences and data sources

This is a summary, not legal advice; the linked texts are binding.

- **Ultralytics YOLOv8:** [AGPL-3.0](https://github.com/ultralytics/ultralytics/blob/main/LICENSE). Distributing or network-serving RoadSense with YOLO carries AGPL-3.0 obligations.
- **OpenStreetMap** map data and tiles: © OpenStreetMap contributors, [ODbL](https://www.openstreetmap.org/copyright). The credit sits behind the small "i" button on each map. Tiles come from `https://tile.openstreetmap.org/{z}/{x}/{y}.png` under the [OSMF Tile Usage Policy](https://operations.osmfoundation.org/policies/tiles/) (light use only, no SLA).
- **Open-Meteo** weather: free for non-commercial use, data under [CC BY 4.0](https://open-meteo.com/en/licence). The credit is shown under the weather panel and on each assessment's weather card.
- **TomTom Traffic Flow** (optional): governed by the key holder's TomTom developer terms.
- **Accident history:** ward counts from "Pedestrian Safety in Hyderabad 2017-19" by The Footpath Initiative (police FIRs obtained through RTI).
- **Frontend libraries:** React, React Router, Recharts and socket.io-client are MIT; Leaflet is BSD-2-Clause; react-leaflet is Hippocratic-2.1.
- **Demonstration videos** in `videos/` are free stock footage, not recorded in Hyderabad, and are not included in the repository.

## Privacy

RoadSense does no face recognition and no number-plate reading. Uploaded videos are stored under server-generated names. Setting `UPLOAD_RETENTION_DAYS` deletes old video files at startup, and an admin can delete a video or a whole analysis from the Analyses page.
