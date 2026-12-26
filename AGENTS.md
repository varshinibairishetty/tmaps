# AGENTS.md — Rules for Coding Agents (RoadSense AI)

> Mandatory for every AI assistant and contributor. Read this file, then [`docs/tasks.md`](docs/tasks.md), before inspecting or changing code.
> Project: **RoadSense AI**, the Multimodal AI-Based Smart Traffic Management and Accident Risk Prediction System (Hyderabad). It is decision support for traffic-control-room operators: not a guarantee, not dispatch, and not live CCTV.

---

## 1. Sources of truth

| Topic | File |
|---|---|
| What to build next, task status, pending decisions | [`docs/tasks.md`](docs/tasks.md) |
| Architecture, APIs, config, architecture decisions (ADR) | [`PLATFORM.md`](PLATFORM.md) |
| Features, status, acceptance criteria | [`FEATS.md`](FEATS.md) |
| One-page overview of the final system | [`docs/PROJECT_SUMMARY.md`](docs/PROJECT_SUMMARY.md) |
| Data sources used (origin, date, licence) | [`docs/DATA_SOURCES.md`](docs/DATA_SOURCES.md) |
| Original audit (2026-12-08, before the rebuild) | [`docs/PROJECT_AUDIT.md`](docs/PROJECT_AUDIT.md) |
| Detection semantics, risk formula | [`docs/AI_AND_RISK_METHODOLOGY.md`](docs/AI_AND_RISK_METHODOLOGY.md) |
| Signal timing (Webster, IRC:93-1985) | [`docs/SIGNAL_TIMING_NOTES.md`](docs/SIGNAL_TIMING_NOTES.md) |
| Accident history source | [`docs/ACCIDENT_HISTORY_NOTES.md`](docs/ACCIDENT_HISTORY_NOTES.md) |
| Database tables | [`docs/DATABASE_DOCUMENTATION.md`](docs/DATABASE_DOCUMENTATION.md) |
| Test evidence | [`docs/TESTING_REPORT.md`](docs/TESTING_REPORT.md) |
| Limits | [`docs/KNOWN_LIMITATIONS.md`](docs/KNOWN_LIMITATIONS.md) |
| Obsolete-file decisions | [`docs/CLEANUP_REPORT.md`](docs/CLEANUP_REPORT.md) |

The old `docs/archive/`, `docs/platform/` and `docs/feats/` folders were removed (D113). Their history is in Git.

---

## 2. Two-model workflow (binding)

```
Opus: plan / decide ──▶ Owner approves ──▶ Haiku: implement ONE task ──▶ tests ──▶ Opus: review diff + evidence
      ▲                                                                                  │
      └────────────── Haiku: fix review findings ◀────────────── findings ◀──────────────┘
```

| Role | Model | Does | Must not |
|---|---|---|---|
| Planner / reviewer | Claude Opus | Requirements, architecture, task breakdown, acceptance criteria, methodology decisions, reviewing every task's diff and evidence, setting `DONE` | Approve without seeing test output |
| Implementer | Claude Haiku (session switched to Haiku, or the `.claude/agents/haiku-implementer.md` subagent) | One approved task at a time: code, tests, docs, task status up to `IN_REVIEW` | See below |

The implementer must **not**:
- Start a task whose dependencies are not `DONE` or whose decisions (`D#`) are unresolved.
- Change architecture without approval. That includes:
  - adding or removing services, routes, WebSocket events, dependencies, DB tables or env vars not named in the task
  - changing risk weights or thresholds
  - changing service boundaries

  If such a change is needed, set the task to `BLOCKED`, write the question, and stop.
- Touch files outside the task's *Files* list, except for the tests and docs the task names.
- Delete or rename files unless the task says so **and** `docs/CLEANUP_REPORT.md` marks the owner's approval.
- Commit, push, or switch branches.
- Set `DONE`, or claim a test passed without pasting its output.

Hand off to Opus when you hit a conflicting requirement, a methodology or data question, or the same failure twice.

---

## 3. Service boundaries

1. **Frontend** (`frontend/`) uses only `src/services/api.js` and `socket.js`. It never touches files or the AI service directly.
2. **Backend** (`backend/`) owns auth, persistence, external context (weather, TomTom), the risk index, alerts, the virtual signal and the video library. It never loads model weights and starts no child processes (`spawnSync` was removed, ADR-2).
3. **AI service** (`ai-service/`) handles video decoding and inference only. It has no user, session or alert logic.
4. **Risk logic exists once.** The traffic sub-index T lives in `backend/utils/riskCalculator.js`, mirrored in `ai-service/risk_calculator.py`. The Provisional Risk Index R lives in `backend/utils/riskIndex.js`. Any change to weights, thresholds or normalisation updates the code, both mirrors and `docs/AI_AND_RISK_METHODOLOGY.md` **in the same task**.

---

## 4. Data integrity (non-negotiable)

Every value shown or stored belongs to exactly one of these categories:

1. **Observed:** model output from a real video (detections, boxes, frame times).
2. **Derived:** computed by a documented formula from observed or retrieved inputs (density, T, W, H, R).
3. **Retrieved context:** from a named provider, with timestamp and freshness (weather, TomTom).
4. **Reference records:** with provenance and `verification_status` (accident data).
5. **Demo:** not allowed in the running system (D87). Any old demo record must stay tagged `source: "demo"` and badged "DEMO".

**Never:**
- fabricate a fallback metric (e.g. `|| 42`, `|| 12`, `* 1.4`, speed from count)
- label a failed run as measured
- call detection sums "unique vehicles"
- present demo or hand-authored records as official
- invent coordinates, accident statistics, API responses, credentials or test results
- attach a UK-trained model's output to Hyderabad assessments

When an input is missing, show it as missing (`null` plus `missing_inputs`). Never substitute a default.

The risk score is a **Provisional Risk Index, not a validated accident probability**. The documents say so. The owner removed the label from the screens (D101, D108); do not add it back unasked.

---

## 5. Computer vision rules (`ai-service/`)

- Validate paths with `pathlib`, and confine them to the allowed roots (`videos/`, `ai-service/uploads/`, `ai-service/sample_video/`). Check `cap.isOpened()`, validate fps and frame count, and release the capture in `finally`.
- Load the YOLO model **once** (module-level cache in `detector.py`). Never load it per frame or per request.
- Vehicle classes are only COCO 2 car, 3 motorcycle, 5 bus, 7 truck.
- Frame sampling and frame limits are configurable (`FRAME_INTERVAL`, `MAX_FRAMES` in `config.py`).
- Keep these separate: per-frame detections, detection sums, and the tracker estimate (labelled unvalidated). Do not output speed, queue length or throughput.
- Allowed formats are `.mp4`, `.avi`, `.mov`, with a magic-byte check.

## 6. Machine learning rules

- No supervised model may influence operator-facing risk until it meets `docs/AI_AND_RISK_METHODOLOGY.md` §7:
  - Hyderabad-relevant labels
  - a temporal and spatial split
  - comparison against R with PR-AUC and Brier score
  - error analysis
- Never generate synthetic accident labels, and never report metrics that were not produced by running code. Cite the script and output file for any metric.

---

## 7. Security & privacy

- Secrets go only in `.env` files (gitignored). Every variable is documented in `.env.example` with a placeholder. No credentials in source, including frontend demo logins and test fixtures (tests read them from env).
- Passwords are hashed with bcryptjs, at least 10 rounds, and never logged or returned.
- `authenticate` on every mutation route. `requireRole(['admin'])` for configuration and deletions. Actor identity comes from the JWT, never from the request body.
- Uploads: enforce the size cap, use server-generated names, safe paths and the extension plus magic-byte allowlist. Never trust client filenames.
- No face recognition or plate reading. Retention is documented and configurable.

## 8. Dependencies

- Local-first and free: no paid APIs, no mandatory cloud, Docker or Kubernetes. TomTom is optional and RoadSense must work without it.
- Declare dependencies in `frontend/package.json`, `backend/package.json` or `ai-service/requirements.txt`. Add one only when a task names it.

---

## 9. Commands & verification

| Purpose | Command (PowerShell, from the repo root) |
|---|---|
| Backend tests | `cd backend; npm test` |
| One backend suite | `cd backend; npx jest __tests__/<name>.test.js` |
| AI tests | `cd ai-service; .\.venv\Scripts\python.exe -m pytest tests/ -q` |
| Frontend build | `npm --prefix frontend run build` |
| Frontend tests (Vitest 4, T7.4) | `npm --prefix frontend test` |
| Frontend dependency audit (T7.7) | `npm --prefix frontend audit` (expect `found 0 vulnerabilities`) |
| E2E smoke (T7.6) | `node scripts/e2e-smoke.mjs` (or `npm run smoke`): starts its own AI service on 8100 and backend on 5100 with temp data; ends with a `SMOKE: <n> passed, <m> failed, <k> not exercised` line |
| Runtime-data guard | `git status --porcelain backend/data ai-service/detection_output.json` must be unchanged by tests |
| Run backend / frontend / AI | `cd backend; npm start` · `cd frontend; npm run dev` · `cd ai-service; .\.venv\Scripts\python.exe -m uvicorn main:app --port 8000` |

In sandboxed Windows shells, supertest may fail with `connect EACCES`. Report it as an environment limitation, with the output, not as a pass.

### Documentation to update in the same task

| Change | Update |
|---|---|
| Route added, changed or removed | `PLATFORM.md` §6 |
| WebSocket event or payload | `PLATFORM.md` §6 |
| Detection parameters, classes or indicator semantics | `docs/AI_AND_RISK_METHODOLOGY.md` §1, `FEATS.md` F3/F4 |
| Risk weights, thresholds or inputs | `docs/AI_AND_RISK_METHODOLOGY.md`, both risk code files |
| Schema or persistence | `PLATFORM.md` §3, `docs/DATABASE_DOCUMENTATION.md` |
| Feature status | `FEATS.md` (only with test evidence) |
| Task progress | `docs/tasks.md` (status plus an Evidence line) |
| Test runs | `docs/TESTING_REPORT.md` |
| File removal | `docs/CLEANUP_REPORT.md` |
| Agent rules | `AGENTS.md` |

---

## 10. Task report format (every task, including failures)

```
TASK: T#.# <title>
STATUS: IN_REVIEW | BLOCKED | PARTIAL
FILES CHANGED: <path> — <what>
ACCEPTANCE CRITERIA: [x]/[ ] <criterion> — <evidence>
COMMANDS RUN: <command> → <exact summary line, e.g. "Tests: 92 passed, 92 total">
ENVIRONMENT NOTES: <sandbox limits, network, skipped tests>
DOCS UPDATED: <files>
OPEN ISSUES / OUT OF SCOPE: <noticed but not changed>
NEXT TASK: <id>
```
