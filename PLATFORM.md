# PLATFORM.md — RoadSense AI Architecture

This file describes the system as it is built: its services, storage, configuration and API. Feature details are in [`FEATS.md`](FEATS.md). The risk method is in [`docs/AI_AND_RISK_METHODOLOGY.md`](docs/AI_AND_RISK_METHODOLOGY.md).

---

## 1. Services

```
 Browser (operator)
   │  REST /api/*  +  Socket.IO (analysis_job_updated)
   ▼
 backend/     Node.js 22 + Express 4 + Socket.IO 4 + better-sqlite3      :5000
   │  ├─ SQLite database backend/data/roadsense.db  ·  accounts in backend/data/users.json
   │  ├─ Open-Meteo (weather, no key)  ·  TomTom Traffic Flow (optional key)
   │  └─ HTTP POST /detect
   ▼
 ai-service/  Python + FastAPI + Uvicorn + Ultralytics YOLOv8 + OpenCV    :8000
       ├─ yolov8n.pt  (detection for the risk score)
       └─ yolov8m.pt  (vehicle counts for the virtual signal; falls back to yolov8n.pt)
```

| Service | Entry point | Main packages |
|---|---|---|
| Frontend | `frontend/src/main.jsx` | React 18, Vite 7, React Router 7, Leaflet + React-Leaflet, Recharts, socket.io-client; Vitest for tests |
| Backend | `backend/server.js` | Express, Socket.IO, better-sqlite3, jsonwebtoken, bcryptjs, dotenv, cors; Jest + Supertest for tests |
| AI service | `ai-service/main.py` | FastAPI, Uvicorn, Ultralytics, OpenCV, PyTorch; pytest for tests |

In normal use the backend also serves the built frontend (`frontend/dist`), so the whole app opens at http://localhost:5000.

## 2. Service boundaries

1. The **frontend** talks only to the backend, through `src/services/api.js` and `src/services/socket.js`.
2. The **backend** handles:
   - login and the stored data;
   - weather and road-speed context;
   - the risk score and alerts;
   - the virtual signal and the video library.

   It never loads model weights.
3. The **AI service** only decodes videos and detects vehicles. It holds no users, sessions or alerts.
4. **One inference path:** backend → `POST /detect` → `detector.py`.
5. **One risk formula:** `backend/utils/riskIndex.js` computes R and `backend/utils/riskCalculator.js` computes T. T is mirrored in `ai-service/risk_calculator.py`.

## 3. Storage

### SQLite database

`backend/db/index.js` opens `DB_PATH` (default `backend/data/roadsense.db`), turns on foreign keys and runs each migration in `backend/db/migrations/` once. The database file is not in Git.

| Table | Holds |
|---|---|
| `locations` | Monitoring locations: id, name, coordinates and their source, speed limit, status (`active` or retired) |
| `video_assets` | Uploaded videos: server-generated file name, original name, size, location, approach (lane), recording time |
| `analysis_jobs` | One AI job per video, `queued → running → succeeded / failed`, with the AI result |
| `weather_records` | The Open-Meteo reading used by each assessment, with time and provider |
| `risk_assessments` | One per successful job: R, level, T/W/H, missing inputs, factors |
| `alerts` | One per High or Critical assessment, with reasons and status |
| `operator_actions` | Every alert status change and note, with the user id from the login token |
| `signal_lane_videos` | The video or typed count chosen for each signal lane |
| `users`, `accident_records`, `accident_location_links` | In the schema but empty: accounts are kept in `users.json`, and no verified individual accident records are available |

Full column lists: [`docs/DATABASE_DOCUMENTATION.md`](docs/DATABASE_DOCUMENTATION.md).

### Other stored data

- **Accounts:** `backend/data/users.json`, with bcrypt password hashes and roles `admin` and `operator`. Not in Git.
- **Reference data shipped with the code** (`backend/reference/`):
  - the ward accident counts from the Footpath Initiative study;
  - the Telangana yearly accident totals.
- **Locations:** `backend/config/locations.js` lists the five active locations.

## 4. Locations

| Id | Name |
|---|---|
| `hitec-city` | HITEC City (Cyber Towers Junction) |
| `secunderabad` | Secunderabad (Clock Tower / Station Corridor) |
| `miyapur` | Miyapur (X Roads / NH 65) |
| `kphb-colony` | KPHB Colony (JNTU Junction / NH 65) |
| `khairatabad` | Khairatabad (Metro Station / Flyover) |

## 5. Configuration

Settings go in `backend/.env` (copy `backend/.env.example`). Never commit `.env`.

| Variable | Purpose |
|---|---|
| `PORT` | Backend port (default 5000) |
| `CORS_ORIGIN` | Allowed browser origins, comma-separated |
| `JWT_SECRET` | Login token secret, at least 32 characters |
| `JWT_EXPIRES_IN` | Token lifetime (default `24h`) |
| `MAX_UPLOAD_MB` | Upload size limit (default 100) |
| `UPLOAD_DIR` | Upload folder (default `ai-service/uploads`) |
| `UPLOAD_RETENTION_DAYS` | Delete uploaded video files older than this at startup (off when unset) |
| `TOMTOM_API_KEY` | Optional road-speed data; the app works without it |
| `OPENWEATHER_API_KEY` | Optional; Open-Meteo needs no key |
| `TRAFFIC_CACHE_TTL_MS`, `WEATHER_CACHE_TTL_MS` | Cache times for road speed and weather |
| `AI_SERVICE_URL`, `AI_TIMEOUT_MS` | Where the AI service runs and how long a job may take |
| `DATA_DIR`, `DB_PATH` | Data folder and database file |
| `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, `SEED_OPERATOR_EMAIL`, `SEED_OPERATOR_PASSWORD` | Create the first two accounts when no account exists |
| `DETECTION_OUTPUT_PATH` | Path helper kept for tests; the running app does not write this file |

AI service settings (`ai-service/config.py`):

| Setting | Risk run | Signal counts |
|---|---|---|
| Model | `yolov8n.pt` | `yolov8m.pt` |
| Confidence | 0.40 | 0.25 |
| Image size | default | 1280 |
| Frames used | every 5th | every 3rd |

- Vehicle classes: car, motorcycle, bus, truck (COCO 2, 3, 5, 7).
- Video formats: `.mp4`, `.avi`, `.mov`, with a magic-byte check.
- The backend asks for at most 200 sampled frames per job.

## 6. API

All times are stored in UTC. The UI shows them in India time (IST, UTC+05:30).

### Backend (`backend/server.js`, port 5000)

"Login" means a valid Bearer token. "Admin" and "Operator" are roles.

| Method & path | Access | Purpose |
|---|---|---|
| POST `/api/auth/login` | Public | Email + password → JWT |
| GET `/api/auth/me` | Login | Current user |
| GET `/health`, `/api/health` | Public | `healthy` (200) or `degraded` (503), with database, websocket and system checks |
| GET `/api` | Public | List of routes |
| POST `/api/analyses` | Login | Upload a video (field `video`) and get 202 with a job id. Optional: `location_id`, `approach` (North/East/South/West), `recorded_at` |
| GET `/api/analyses` | Login | Jobs, newest first (`limit`, `offset`) |
| GET `/api/analyses/:id` | Login | One job with its result |
| GET `/api/analyses/:id/video` | Login | The uploaded video |
| GET `/api/analyses/:id/boxes` | Login | Detection boxes per sampled frame |
| DELETE `/api/analyses/:id/video` | Admin | Delete only the video file |
| DELETE `/api/analyses/:id` | Admin | Delete the job with its assessment, alerts, lane choices and video |
| GET `/api/assessments` | Login | Risk assessments (`limit`, `offset`, `analysis_job_id`, `location_id`) |
| GET `/api/assessments/summary` | Login | Count per risk level, using each location's latest assessment |
| GET `/api/assessments/:id` | Login | One assessment |
| GET `/api/alerts` | Login | Alerts (`status`, `category`, `location_id`, `assessment_id`, `limit`, `offset`) |
| GET `/api/alerts/:id` | Login | One alert |
| PATCH `/api/alerts/:id/status` | Login | Change status `{status, note?}`; only allowed transitions; writes an operator action |
| POST `/api/alerts/:id/actions` | Login | Add a note `{note}` |
| GET `/api/alerts/:id/actions` | Login | The alert's action history |
| GET `/api/signals/:locationId` | Login | Virtual signal state: phase, current lane, seconds left, lanes |
| POST `/api/signals/:locationId/override` | Admin, Operator | Give green to a lane `{lane}` |
| POST `/api/signals/:locationId/lanes/:lane/video` | Admin, Operator | Use an analysed video for a lane `{job_id}` |
| POST `/api/signals/:locationId/lanes/:lane/library-video` | Admin, Operator | Analyse a `videos/` folder file for a lane `{name}` (the original is copied, not changed) |
| POST `/api/signals/:locationId/lanes/:lane/count` | Admin, Operator | Type a lane count `{vehicles}` (0–200 or null) |
| GET `/api/video-library` | Login | Video files in the `videos/` folder |
| GET `/api/system/status` | Login | AI service and model readiness (cached 15 s) |
| GET `/api/locations` | Public | The active locations |
| GET `/api/risk/location/:locationId` | Public | Current weather and road speed for a location |
| GET `/api/accidents/statistics` | Public | Telangana yearly accident totals 2014–2024 (background only, not in the score) |
| GET `/api/accidents/historical` | Public | Individual accident records (none at present) |
| GET `/api/accidents/historical/:locationId` | Public | Accident history for a location (`from`, `to` optional) |

Alert status flow:
- New → Under Review or Dismissed
- Under Review → Escalated, Resolved or Dismissed
- Escalated → Resolved or Dismissed
- Resolved → Under Review
- Dismissed → Under Review

### Socket.IO (port 5000)

| Event | Direction | Who | Payload |
|---|---|---|---|
| `analysis_job_updated` | server → client | Logged-in sockets only (room `analysis_jobs`) | Job id, status and times |

### AI service (`ai-service/main.py`, port 8000)

| Method & path | Purpose |
|---|---|
| GET `/` | Service info |
| GET `/health` | Whether the model is loaded (`ok` or `degraded`) |
| POST `/detect` | Detect vehicles in a video inside `videos/`, `ai-service/uploads/` or `ai-service/sample_video/` |

## 7. Ports and commands

| What | Command | Port |
|---|---|---|
| AI service | `cd ai-service; .\.venv\Scripts\python.exe -m uvicorn main:app --port 8000` | 8000 |
| Backend + built frontend | `cd backend; npm start` | 5000 |
| Frontend dev server (optional) | `cd frontend; npm run dev` | 5173 |

## 8. Architecture decisions

| ID | Decision | Reason |
|---|---|---|
| ADR-1 | Keep React/Vite + Express + FastAPI | Each part does one job and has its own tests |
| ADR-2 | One inference path through `POST /detect` | No duplicate detection code and no blocking child processes |
| ADR-3 | Videos are analysed as jobs (`queued → running → succeeded / failed`) | Long videos do not block requests; a failed run is never shown as a result |
| ADR-4 | SQLite through repository modules | Local, free, needs no database server |
| ADR-5 | Provisional Risk Index `R = min(100, (0.60T + 0.40H) ÷ available weight + 0.25W)`. Levels: Low < 35, Medium < 67, High < 85, Critical ≥ 85 | Transparent and explainable; missing inputs are reported, not guessed |
| ADR-7 | One location registry; a video's location comes only from the operator | Locations are never guessed from file names |
| ADR-8 | Accident history from the published ward study; individual records only from a verified source | No invented accident data |
| ADR-10 | Alerts only from saved assessments; every change is logged with the user id | Audit trail |
| ADR-12 | Videos: `.mp4`, `.avi`, `.mov` with a magic-byte check | Safe uploads |
| ADR-13 | Virtual signal timed by Webster's method (IRC:93-1985), cycle at most 120 s, green at least 16 s | A recognised Indian guideline; the signal is a simulation and controls no real lights |
| ADR-14 | No supervised accident model; the UK STATS19 XGBoost model was removed | No Hyderabad labels to train or validate one |
