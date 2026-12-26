// backend/server.js
//
// RoadSense AI backend: Express REST API and Socket.IO on one port.
//   • Login (JWT), locations, video analyses, risk assessments, alerts, the virtual signal, weather and road speed.
//   • Socket.IO sends 'analysis_job_updated' to logged-in users when an analysis job changes status.
// Legacy detection-file, incident, notification and camera features were removed before the GitHub push (D113).

const http    = require('http');
const express = require('express');
const cors    = require('cors');
const path    = require('path');
// Load .env before any local module is required, so DATA_DIR, SEED_* and the other settings
// are visible to the stores at require time. Existing environment variables are never overridden.
require('dotenv').config({ path: path.resolve(__dirname, '.env') });
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const fs      = require('fs');
const { Server } = require('socket.io');
const userRepository = require('./repositories/userRepository');
const weatherRepository = require('./repositories/weatherRepository');
const { generateToken, authenticate, requireRole, wsAuthMiddleware } = require('./utils/auth');
const videoLibraryService = require('./services/videoLibraryService');
const { parseVideoUpload } = require('./utils/multipartParser');
const locationRepository = require('./repositories/locationRepository');   // L1: SQLite is the source of truth for location reads
const { getLocationWeather } = require('./services/weatherService');
const { getLocationTrafficFlow, isTomTomConfigured } = require('./services/trafficService');
const { getAccidentListing, getLocationAccidentHistory, parseHistoryPeriod, HistoryQueryError } = require('./services/accidentHistoryService');
const accidentStatisticsService = require('./services/accidentStatisticsService'); // S1: official Telangana yearly totals (reference only)
const logger = require('./utils/logger');
const { resolveUploadDir } = require('./config/paths');
const analysisJobService = require('./services/analysisJobService');   // T3.4 analysis jobs (ADR-3)
const assessmentRepository = require('./repositories/assessmentRepository'); // T5.2 risk assessments (F7)
const alertRepository = require('./repositories/alertRepository');         // T5.3 alerts (F8)
const aiStatusService = require('./services/aiStatusService');     // T3.8 (D60) AI service and model status
const uploadRetentionService = require('./services/uploadRetentionService'); // T7.3 upload retention
const analysisRepository = require('./repositories/analysisRepository');       // stored video path for playback
const signalService = require('./services/signalService');                   // SG1 (D71-D73) virtual signal
const { LANES: SIGNAL_LANES } = require('./utils/signalTiming');               // SG1: North, East, South, West

const app    = express();
const server = http.createServer(app);   // share one port for HTTP + WebSockets
const PORT   = process.env.PORT || 5000;
const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://localhost:8000';

const ALLOWED_ORIGINS = (process.env.CORS_ORIGIN || 'http://localhost:5173,http://127.0.0.1:5173,http://localhost:5000')
  .split(',')
  .map(o => o.trim())
  .filter(Boolean);
// This server's own address is never a cross-origin caller: the built UI it serves loads its
// assets with `crossorigin`, so the browser sends this Origin even on same-origin requests.
// Always allow it, so a CORS_ORIGIN list that omits it cannot break the UI (HTTP 500 on /assets).
for (const own of [`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`]) {
  if (!ALLOWED_ORIGINS.includes(own)) ALLOWED_ORIGINS.push(own);
}

app.use(cors({
  origin(origin, callback) {
    if (!origin || ALLOWED_ORIGINS.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error(`Origin ${origin} not permitted by CORS policy.`));
  },
  credentials: true
}));
app.use(express.json());
app.use(logger.httpMiddleware());

// ─── Socket.io setup ─────────────────────────────────────────────────────────
const io = new Server(server, {
  cors: {
    origin: ALLOWED_ORIGINS,
    methods: ['GET', 'POST']
  }
});

io.use(wsAuthMiddleware);

// ─── Socket.io — connection handling ─────────────────────────────────────────
// Analysis job events go only to logged-in sockets. Guests never join this room.
io.on('connection', (socket) => {
  if (socket.user && socket.user.role !== 'guest') socket.join('analysis_jobs');
});

// ─── REST Routes ─────────────────────────────────────────────────────────────

// ─── Authentication & User Session Endpoints ─────────────────────────────────

// POST /api/auth/login
// Verifies credentials and returns user profile + JWT token
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ error: 'Validation Error', message: 'Email and password are required.' });
  }

  const user = userRepository.findByEmail(email);
  if (!user || !userRepository.validatePassword(password, user.passwordHash)) {
    return res.status(401).json({ error: 'Unauthorized', message: 'Invalid email or password.' });
  }

  const { passwordHash: _, ...safeUser } = user;
  const token = generateToken(safeUser);
  logger.info('AUTH', `User logged in: ${safeUser.email} (${safeUser.role})`);

  return res.json({
    success: true,
    message: 'Logged in successfully.',
    user: safeUser,
    token
  });
});

// GET /api/auth/me
// Returns current authenticated user info from token
app.get('/api/auth/me', authenticate, (req, res) => {
  const user = userRepository.findById(req.user.id);
  if (!user) {
    return res.status(404).json({ error: 'Not Found', message: 'User record not found.' });
  }
  const { passwordHash: _, ...safeUser } = user;
  return res.json({ user: safeUser });
});

// Root route: the built frontend owns `/`; without a build, the API listing at GET /api is shown.
app.get('/', (req, res, next) => {
  if (hasBuiltFrontend) return next();
  return res.redirect('/api');
});

// ─── Health check ─────────────────────────────────────────────────────────────
// Public liveness check: states only, no file paths or secrets. 503 when the database cannot be read.
const healthCheckHandler = (req, res) => {
  let databaseOk = true;
  try {
    locationRepository.listLocations();
  } catch (err) {
    databaseOk = false;
    logger.error('HEALTH', `Database check failed: ${err.message}`);
  }
  res.status(databaseOk ? 200 : 503).json({
    status: databaseOk ? 'healthy' : 'degraded',
    service: 'roadsense-backend',
    timestamp: new Date().toISOString(),
    checks: {
      database: { status: databaseOk ? 'healthy' : 'unavailable' },
      websocket: { status: 'healthy', connected_clients: io.engine.clientsCount },
      system: {
        uptime_seconds: Math.round(process.uptime()),
        memory_rss_mb: Math.round(process.memoryUsage().rss / 1024 / 1024)
      }
    }
  });
};

app.get('/health', healthCheckHandler);
app.get('/api/health', healthCheckHandler);

// ============================================================================
// Analysis jobs (T3.4, ADR-3): POST /api/analyses, GET /api/analyses, GET /api/analyses/:id
// The job worker calls the AI service /detect and stores its real response. Status changes are
// emitted as 'analysis_job_updated' to the 'analysis_jobs' room (authenticated sockets only).
// ============================================================================
analysisJobService.setEmitter((p) => io.to('analysis_jobs').emit('analysis_job_updated', p));

const ANALYSIS_UPLOAD_ERROR_NAMES = {
  400: 'Bad Request',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type'
};
// D93: a video cannot be recorded in the future. The margin only covers a browser clock that runs slightly ahead.
const RECORDED_AT_CLOCK_MARGIN_MS = 5 * 60 * 1000;
const RECORDED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const INTEGER_TEXT_PATTERN = /^\d+$/;

/** Parses a query integer. Returns the default when absent, or null when invalid or out of range. */
function parseIntegerQuery(raw, defaultValue, min, max) {
  if (raw === undefined) return defaultValue;
  if (typeof raw !== 'string' || !INTEGER_TEXT_PATTERN.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || (max !== undefined && n > max)) return null;
  return n;
}

// POST /api/analyses: multipart video upload. Responds 202 with the queued job.
app.post('/api/analyses', authenticate, async (req, res) => {
  let uploadDir;
  try {
    uploadDir = resolveUploadDir();
  } catch (err) {
    logger.error('ANALYSIS', `Upload refused: ${err.message}`);
    return res.status(500).json({ error: 'Upload directory misconfigured', message: err.message });
  }

  let fileInfo;
  try {
    fileInfo = await parseVideoUpload(req, uploadDir);
  } catch (err) {
    const statusCode = [400, 413, 415].includes(err.statusCode) ? err.statusCode : 400;
    logger.error('ANALYSIS', `Upload rejected (${statusCode}): ${err.message}`);
    return res.status(statusCode).json({ error: ANALYSIS_UPLOAD_ERROR_NAMES[statusCode], message: err.message });
  }

  // A field error means the saved file must not stay on disk and no records are created.
  const discardAndRespond = (statusCode, errorName, message) => {
    try {
      fs.unlinkSync(fileInfo.filepath);
    } catch (unlinkErr) {
      logger.error('ANALYSIS', `Could not remove rejected upload: ${unlinkErr.message}`);
    }
    return res.status(statusCode).json({ error: errorName, message });
  };

  const fields = fileInfo.fields || {};

  const rawLocation = typeof fields.location_id === 'string' ? fields.location_id.trim() : '';
  let locationId = null;
  if (rawLocation !== '') {
    let location;
    try {
      location = locationRepository.findActiveLocation(rawLocation);
    } catch (err) {
      logger.error('ANALYSIS', `Location lookup failed: ${err.message}`);
      return discardAndRespond(503, 'Service Unavailable', 'Location registry unavailable.');
    }
    if (!location) {
      return discardAndRespond(400, 'Bad Request', 'Unknown location_id');
    }
    locationId = location.id;
  }

  // SG1 (D72): optional lane of the video. It only makes sense with a registry location.
  const rawApproach = typeof fields.approach === 'string' ? fields.approach.trim() : '';
  let approach = null;
  if (rawApproach !== '') {
    if (!SIGNAL_LANES.includes(rawApproach)) {
      return discardAndRespond(400, 'Bad Request', `approach must be one of ${SIGNAL_LANES.join(', ')}`);
    }
    if (locationId === null) {
      return discardAndRespond(400, 'Bad Request', 'approach requires a location_id');
    }
    approach = rawApproach;
  }

  const rawRecordedAt = typeof fields.recorded_at === 'string' ? fields.recorded_at.trim() : '';
  let recordedAt = null;
  if (rawRecordedAt !== '') {
    if (!RECORDED_AT_PATTERN.test(rawRecordedAt) || Number.isNaN(Date.parse(rawRecordedAt))) {
      return discardAndRespond(
        400,
        'Bad Request',
        'recorded_at must be an ISO-8601 date-time with a timezone, for example 2026-12-01T08:30:00Z'
      );
    }
    if (Date.parse(rawRecordedAt) > Date.now() + RECORDED_AT_CLOCK_MARGIN_MS) {
      return discardAndRespond(400, 'Bad Request', 'The recording date and time cannot be in the future.');
    }
    recordedAt = rawRecordedAt;
  }

  try {
    // userId comes from the verified JWT, never from the request body.
    const job = analysisJobService.createAnalysis({
      fileInfo,
      locationId,
      approach,
      recordedAt,
      userId: req.user.id
    });
    return res.status(202).json({ job_id: job.id, status: job.status });
  } catch (err) {
    logger.error('ANALYSIS', `Analysis job could not be created: ${err.message}`);
    return discardAndRespond(500, 'Internal Error', 'Analysis job could not be created.');
  }
});

// GET /api/analyses?limit&offset: newest first. limit 1-100 (default 20), offset >= 0 (default 0).
app.get('/api/analyses', authenticate, (req, res) => {
  const limit = parseIntegerQuery(req.query.limit, 20, 1, 100);
  if (limit === null) {
    return res.status(400).json({ error: 'Bad Request', message: 'limit must be an integer from 1 to 100' });
  }
  const offset = parseIntegerQuery(req.query.offset, 0, 0);
  if (offset === null) {
    return res.status(400).json({ error: 'Bad Request', message: 'offset must be an integer of 0 or more' });
  }
  const page = analysisJobService.listAnalyses({ limit, offset });
  const lanes = signalService.lanesByJob();
  const items = page.items.map((job) => ({ ...job, signal_lanes: lanes.get(job.id) || [] }));
  return res.json({ items, total: page.total, limit, offset });
});

// DELETE /api/analyses/:id (D82, admin): deletes the job, its risk assessment, alerts with their actions, lane
// choices and the video file. Cannot be undone. 409 while the job is queued or running.
app.delete('/api/analyses/:id', authenticate, requireRole(['admin']), (req, res) => {
  let outcome;
  try {
    outcome = uploadRetentionService.deleteJob(req.params.id, { actorId: req.user.id });
  } catch (err) {
    logger.error('RETENTION', `Job deletion failed for ${req.params.id}: ${err.message}`);
    return res.status(500).json({ error: 'Internal Server Error', message: 'The job could not be deleted.' });
  }
  if (outcome.status === 'not_found') return res.status(404).json({ error: 'Not Found', message: 'This job no longer exists.' });
  if (outcome.status === 'busy') {
    return res.status(409).json({ error: 'Conflict', message: 'This job is still being analysed. Delete it when the analysis has finished.' });
  }
  signalService.forgetJob(req.params.id);
  return res.json({ job_id: String(req.params.id), deleted: outcome.deleted, file: outcome.file });
});

// DELETE /api/analyses/:id/video (T7.3, admin): deletes the uploaded video FILE of this job. The job, its
// result, assessments and alerts are kept. 409 while any job of the video is queued or running.
app.delete('/api/analyses/:id/video', authenticate, requireRole(['admin']), (req, res) => {
  let outcome;
  try {
    outcome = uploadRetentionService.deleteJobVideo(req.params.id, { actorId: req.user.id });
  } catch (err) {
    logger.error('RETENTION', `Video deletion failed for job ${req.params.id}: ${err.message}`);
    return res.status(500).json({ error: 'Internal Server Error', message: 'The video could not be deleted.' });
  }
  if (outcome.status === 'not_found') return res.status(404).json({ error: 'Not Found' });
  if (outcome.status === 'busy') {
    return res.status(409).json({ error: 'Conflict', message: 'The video is still being analysed. Try again when the analysis has finished.' });
  }
  if (outcome.status === 'refused') {
    return res.status(409).json({ error: 'Conflict', message: 'The stored video is outside the upload directory and was not deleted.' });
  }
  return res.json({ job_id: String(req.params.id), video_id: outcome.video_id, deleted: outcome.deleted, already_absent: outcome.already_absent });
});

// GET /api/analyses/:id/video: the uploaded video file. Login required, like every other analysis route.
app.get('/api/analyses/:id/video', authenticate, (req, res) => {
  const file = uploadRetentionService.storedVideoPath(analysisRepository.getJobStoragePath(req.params.id));
  if (!file) return res.status(404).json({ error: 'Not Found' });
  return res.sendFile(file, { dotfiles: 'deny', headers: { 'Cache-Control': 'private, no-store' } }, (err) => {
    if (!err || res.headersSent) return;
    res.status(404).json({ error: 'Not Found', message: 'The video file is no longer stored.' });
  });
});

// GET /api/analyses/:id/boxes: vehicle boxes over time, for drawing over the video.
app.get('/api/analyses/:id/boxes', authenticate, (req, res) => {
  const boxes = signalService.getVideoBoxes(req.params.id);
  if (!boxes) return res.status(404).json({ error: 'Not Found' });
  return res.json(boxes);
});

// GET /api/analyses/:id: the job with its result.
app.get('/api/analyses/:id', authenticate, (req, res) => {
  const job = analysisJobService.getAnalysis(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'Not Found' });
  }
  return res.json(job);
});

// ----------------------------------------------------------------------------
// SG1 (D71-D73): VIRTUAL signal. It drives dashboard lamps and a countdown only; it controls no real traffic light.
// Lane counts come from the newest succeeded analysis per location and approach (D72).
// ----------------------------------------------------------------------------

function sendSignalOutcome(res, outcome) {
  if (outcome.status === 'ok') return res.json(outcome.state);
  if (outcome.status === 'not_found') return res.status(404).json({ error: 'Not Found' });
  const messages = {
    bad_lane: `lane must be one of ${SIGNAL_LANES.join(', ')}`,
    bad_video: 'job_id must be a video whose analysis succeeded',
    bad_count: `vehicles must be a whole number from 0 to ${signalService.MAX_TYPED_COUNT}, or null`
  };
  return res.status(400).json({ error: 'Bad Request', message: messages[outcome.status] });
}

// GET /api/signals/:locationId: the signal state at this moment. 404 for an unknown or inactive location.
app.get('/api/signals/:locationId', authenticate, (req, res) => {
  let state;
  try {
    state = signalService.getSignalState(req.params.locationId);
  } catch (err) {
    logger.error('SIGNAL', `Signal state failed: ${err.message}`);
    return res.status(503).json({ error: 'Service Unavailable', message: 'Signal state unavailable.' });
  }
  if (!state) {
    return res.status(404).json({ error: 'Not Found' });
  }
  return res.json(state);
});

// POST /api/signals/:locationId/override: body { lane }. Operator or admin. 404 unknown location, 400 bad lane.
app.post('/api/signals/:locationId/override', authenticate, requireRole(['admin', 'operator']), (req, res) => {
  const lane = req.body && typeof req.body === 'object' ? req.body.lane : undefined;
  let outcome;
  try {
    outcome = signalService.overrideLane(req.params.locationId, lane);
  } catch (err) {
    logger.error('SIGNAL', `Signal override failed: ${err.message}`);
    return res.status(503).json({ error: 'Service Unavailable', message: 'Signal override unavailable.' });
  }
  return sendSignalOutcome(res, outcome);
});

// POST /api/signals/:locationId/lanes/:lane/video: body { job_id }. Uses an already analysed video for the lane.
app.post('/api/signals/:locationId/lanes/:lane/video', authenticate, requireRole(['admin', 'operator']), (req, res) => {
  let outcome;
  try {
    outcome = signalService.chooseLaneVideo(req.params.locationId, req.params.lane, req.body && req.body.job_id, req.user.id);
  } catch (err) {
    logger.error('SIGNAL', `Choosing a lane video failed: ${err.message}`);
    return res.status(503).json({ error: 'Service Unavailable', message: 'The video could not be chosen.' });
  }
  return sendSignalOutcome(res, outcome);
});

// POST /api/signals/:locationId/lanes/:lane/count: body { vehicles: 0-200 or null }. For a lane without a video.
app.post('/api/signals/:locationId/lanes/:lane/count', authenticate, requireRole(['admin', 'operator']), (req, res) => {
  let outcome;
  try {
    outcome = signalService.setTypedCount(req.params.locationId, req.params.lane, req.body ? req.body.vehicles : undefined);
  } catch (err) {
    logger.error('SIGNAL', `Saving a typed count failed: ${err.message}`);
    return res.status(503).json({ error: 'Service Unavailable', message: 'The count could not be saved.' });
  }
  return sendSignalOutcome(res, outcome);
});

// D107: the project's video folder (videos/), offered in each lane's video list on the Signals page.
// GET /api/video-library: { items: [{ name, size_bytes }] }, natural order (Video 2 before Video 10).
app.get('/api/video-library', authenticate, (req, res) => {
  try {
    return res.json({ items: videoLibraryService.listLibraryVideos() });
  } catch (err) {
    logger.error('VIDEO_LIBRARY', `Listing the video folder failed: ${err.message}`);
    return res.status(503).json({ error: 'Service Unavailable', message: 'The video folder could not be read.' });
  }
});

// POST /api/signals/:locationId/lanes/:lane/library-video: body { name }. Copies the folder video (the original is
// not changed) and starts a normal analysis for this location and lane. 202 { job_id, status: 'queued' }.
app.post('/api/signals/:locationId/lanes/:lane/library-video', authenticate, requireRole(['admin', 'operator']), (req, res) => {
  const lane = req.params.lane;
  if (!SIGNAL_LANES.includes(lane)) {
    return res.status(400).json({ error: 'Bad Request', message: `lane must be one of ${SIGNAL_LANES.join(', ')}` });
  }
  let location;
  try {
    location = locationRepository.findActiveLocation(req.params.locationId);
  } catch (err) {
    logger.error('VIDEO_LIBRARY', `Location lookup failed: ${err.message}`);
    return res.status(503).json({ error: 'Service Unavailable', message: 'Location registry unavailable.' });
  }
  if (!location) return res.status(404).json({ error: 'Not Found', message: 'Unknown location.' });
  let outcome;
  try {
    outcome = videoLibraryService.analyseForLane({
      name: req.body && req.body.name, locationId: location.id, lane, userId: req.user.id
    });
  } catch (err) {
    logger.error('VIDEO_LIBRARY', `Starting a folder video analysis failed: ${err.message}`);
    return res.status(500).json({ error: 'Internal Error', message: 'The analysis could not be started.' });
  }
  if (outcome.status === 'queued') return res.status(202).json({ job_id: outcome.job_id, status: 'queued' });
  const code = { not_found: 404, invalid: 400, too_large: 413 }[outcome.status] || 400;
  return res.status(code).json({ error: code === 404 ? 'Not Found' : code === 413 ? 'Payload Too Large' : 'Bad Request', message: outcome.message });
});

// ----------------------------------------------------------------------------
// T3.8 (D60): AI service and model status. Authenticated. A sanitised proxy of the AI GET /health.
// ready is true or false only for a valid AI response; otherwise null. No host, port, URL, path or error text.
// ----------------------------------------------------------------------------

// GET /api/system/status: { checked_at, cached, age_ms, backend, ai_service, model }. Cached for 15 s (see aiStatusService).
app.get('/api/system/status', authenticate, async (req, res) => {
  try {
    const status = await aiStatusService.getSystemStatus();
    return res.json(status);
  } catch (err) {
    logger.error('SYSTEM', `System status failed: ${err && err.message ? String(err.message).slice(0, 300) : 'unknown error'}`);
    return res.status(500).json({ error: 'Internal Server Error', message: 'System status unavailable.' });
  }
});

// ----------------------------------------------------------------------------
// T5.2 (F7): RiskAssessment per successful analysis job. Read-only here; assessments are created by the job worker.
// ----------------------------------------------------------------------------

// Weather readings for display (UI simplification, 2026-12-16). The assessment stores only the weather
// record id, so the readings saved for that run are attached on read: rain, visibility and wind for the
// recording hour, exactly as stored (null stays null). Nothing is recalculated or stored here.
// `weather` is null when the run has no weather record or the record cannot be read.
function attachWeather(assessment) {
  if (!assessment || typeof assessment !== 'object') return assessment;
  const id = assessment.sources && assessment.sources.W ? assessment.sources.W.weather_record_id : null;
  let weather = null;
  if (id) {
    try {
      const rec = weatherRepository.getWeatherRecord(id);
      if (rec) {
        const v = rec.variables && typeof rec.variables === 'object' ? rec.variables : {};
        const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
        weather = {
          provider: rec.provider ?? null,
          observed_time: rec.observed_time ?? null,
          requested_time: rec.requested_time ?? null,
          freshness: rec.freshness ?? null,
          precipitation_mm: num(v.precipitation_mm),
          visibility_km: num(v.visibility_km),
          wind_speed_10m_kmh: num(v.wind_speed_10m_kmh),
          missing_inputs: Array.isArray(v.missing_inputs) ? v.missing_inputs : []
        };
      }
    } catch (err) {
      logger.warn('ASSESSMENT', `Weather record lookup failed: ${err.message}`);
    }
  }
  return { ...assessment, weather };
}

// GET /api/assessments?limit&offset&analysis_job_id&location_id&demo: newest first. Same paging rules as /api/analyses.
// demo (T5.7, D59): 'true' = demo flag exactly true; 'false' = observed only (flag exactly false); absent = unchanged.
app.get('/api/assessments', authenticate, (req, res) => {
  const limit = parseIntegerQuery(req.query.limit, 20, 1, 100);
  if (limit === null) {
    return res.status(400).json({ error: 'Bad Request', message: 'limit must be an integer from 1 to 100' });
  }
  const offset = parseIntegerQuery(req.query.offset, 0, 0);
  if (offset === null) {
    return res.status(400).json({ error: 'Bad Request', message: 'offset must be an integer of 0 or more' });
  }
  const filters = {};
  for (const name of ['analysis_job_id', 'location_id']) {
    const raw = req.query[name];
    if (raw === undefined) continue;
    if (typeof raw !== 'string' || raw.trim() === '') {
      return res.status(400).json({ error: 'Bad Request', message: `${name} must be a non-empty string when given` });
    }
    filters[name] = raw.trim();
  }
  let demo;
  if (req.query.demo !== undefined) {
    if (req.query.demo === 'true') demo = true;
    else if (req.query.demo === 'false') demo = false;
    else {
      return res.status(400).json({ error: 'Bad Request', message: 'demo must be true or false when given' });
    }
  }
  try {
    const page = assessmentRepository.listAssessments({ limit, offset, ...filters, demo });
    return res.json({ items: page.items.map(attachWeather), total: page.total, limit, offset });
  } catch (err) {
    logger.error('ASSESSMENT', `Assessment list failed: ${err.message}`);
    return res.status(503).json({ error: 'Service Unavailable', message: 'Assessment store unavailable.' });
  }
});

// GET /api/assessments/summary?location_id: category counts over ALL saved assessments (T5.7, D59).
// Registered before /:id so that "summary" is never read as an id. location_id must be an active registry id.
app.get('/api/assessments/summary', authenticate, (req, res) => {
  const raw = req.query.location_id;
  let locationId;
  if (raw !== undefined) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      return res.status(400).json({ error: 'Bad Request', message: 'location_id must be a non-empty string when given' });
    }
    locationId = raw.trim();
  }
  try {
    if (locationId !== undefined && !locationRepository.isActiveLocationId(locationId)) {
      return res.status(400).json({ error: 'Bad Request', message: 'location_id must be an active registry location id' });
    }
    return res.json(assessmentRepository.summarizeAssessments({ location_id: locationId }));
  } catch (err) {
    logger.error('ASSESSMENT', `Assessment summary failed: ${err.message}`);
    return res.status(500).json({ error: 'Internal Server Error', message: 'Assessment summary unavailable.' });
  }
});

// GET /api/assessments/:id: one assessment. 404 when unknown.
app.get('/api/assessments/:id', authenticate, (req, res) => {
  let assessment;
  try {
    assessment = assessmentRepository.getAssessment(req.params.id);
  } catch (err) {
    logger.error('ASSESSMENT', `Assessment lookup failed: ${err.message}`);
    return res.status(503).json({ error: 'Service Unavailable', message: 'Assessment store unavailable.' });
  }
  if (!assessment) {
    return res.status(404).json({ error: 'Not Found' });
  }
  return res.json(attachWeather(assessment));
});

// ----------------------------------------------------------------------------
// T5.3 (F8, D45-D46): alerts raised from High and Critical assessments. Read-only: status changes are T5.4.
// ----------------------------------------------------------------------------

const ALERT_FILTER_STATUSES = alertRepository.ALERT_STATUSES;
const ALERT_FILTER_CATEGORIES = ['High', 'Critical'];

// GET /api/alerts?limit&offset&assessment_id&location_id&status&category: newest first. Same paging rules as /api/assessments.
app.get('/api/alerts', authenticate, (req, res) => {
  const limit = parseIntegerQuery(req.query.limit, 20, 1, 100);
  if (limit === null) {
    return res.status(400).json({ error: 'Bad Request', message: 'limit must be an integer from 1 to 100' });
  }
  const offset = parseIntegerQuery(req.query.offset, 0, 0);
  if (offset === null) {
    return res.status(400).json({ error: 'Bad Request', message: 'offset must be an integer of 0 or more' });
  }
  const filters = {};
  for (const name of ['assessment_id', 'location_id']) {
    const raw = req.query[name];
    if (raw === undefined) continue;
    if (typeof raw !== 'string' || raw.trim() === '') {
      return res.status(400).json({ error: 'Bad Request', message: `${name} must be a non-empty string when given` });
    }
    filters[name] = raw.trim();
  }
  if (req.query.status !== undefined) {
    if (typeof req.query.status !== 'string' || !ALERT_FILTER_STATUSES.includes(req.query.status)) {
      return res.status(400).json({ error: 'Bad Request', message: `status must be one of ${ALERT_FILTER_STATUSES.join(', ')}` });
    }
    filters.status = req.query.status;
  }
  if (req.query.category !== undefined) {
    if (typeof req.query.category !== 'string' || !ALERT_FILTER_CATEGORIES.includes(req.query.category)) {
      return res.status(400).json({ error: 'Bad Request', message: 'category must be High or Critical' });
    }
    filters.category = req.query.category;
  }
  try {
    const page = alertRepository.listAlerts({ limit, offset, ...filters });
    return res.json({ items: page.items, total: page.total, limit, offset });
  } catch (err) {
    logger.error('ALERT', `Alert list failed: ${err.message}`);
    return res.status(503).json({ error: 'Service Unavailable', message: 'Alert store unavailable.' });
  }
});

// GET /api/alerts/:id: one alert. 404 when unknown.
app.get('/api/alerts/:id', authenticate, (req, res) => {
  let alert;
  try {
    alert = alertRepository.getAlert(req.params.id);
  } catch (err) {
    logger.error('ALERT', `Alert lookup failed: ${err.message}`);
    return res.status(503).json({ error: 'Service Unavailable', message: 'Alert store unavailable.' });
  }
  if (!alert) {
    return res.status(404).json({ error: 'Not Found' });
  }
  return res.json(alert);
});

// ----------------------------------------------------------------------------
// T5.4 (F8): alert status changes and operator notes. Each write is one transaction with its operator_actions row
// (alertRepository). actor is the JWT user id; a body actor or from_status is ignored. No socket event is sent.
// ----------------------------------------------------------------------------

const ALERT_NOTE_MAX_LENGTH = 2000;

// Returns { ok: true, note } (trimmed, or null when absent and optional) or { ok: false, message }.
// A present note must be a string whose trimmed value is non-empty and at most 2000 characters. An empty note is
// refused, never silently dropped.
function parseAlertNote(raw, { required }) {
  if (raw === undefined) {
    return required ? { ok: false, message: 'note is required' } : { ok: true, note: null };
  }
  if (typeof raw !== 'string') return { ok: false, message: 'note must be a string' };
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: false, message: 'note must not be empty' };
  if (trimmed.length > ALERT_NOTE_MAX_LENGTH) {
    return { ok: false, message: `note must be at most ${ALERT_NOTE_MAX_LENGTH} characters` };
  }
  return { ok: true, note: trimmed };
}

// The actor is the JWT user id only. Returns null when the token carries no usable id.
function alertActorFrom(req) {
  const id = req.user ? req.user.id : undefined;
  if (id === undefined || id === null || String(id).trim() === '') return null;
  return String(id);
}

// PATCH /api/alerts/:id/status {status, note?}: one allowed transition (FEATS F8), with one operator_actions row.
app.patch('/api/alerts/:id/status', authenticate, (req, res) => {
  const actor = alertActorFrom(req);
  if (actor === null) {
    return res.status(401).json({ error: 'Unauthorized', message: 'Token has no user id.' });
  }
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ error: 'Bad Request', message: 'Request body must be a JSON object.' });
  }
  const toStatus = body.status;
  if (typeof toStatus !== 'string' || !alertRepository.ALERT_STATUSES.includes(toStatus)) {
    return res.status(400).json({
      error: 'Bad Request',
      message: `status must be exactly one of ${alertRepository.ALERT_STATUSES.join(', ')}`
    });
  }
  const note = parseAlertNote(body.note, { required: false });
  if (!note.ok) {
    return res.status(400).json({ error: 'Bad Request', message: note.message });
  }

  let result;
  try {
    result = alertRepository.changeAlertStatus({ alertId: req.params.id, toStatus, actor, note: note.note });
  } catch (err) {
    logger.error('ALERT', `Alert status change failed: ${err.message}`);
    return res.status(503).json({ error: 'Service Unavailable', message: 'Alert store unavailable.' });
  }
  if (result.ok) {
    return res.json({ alert: result.alert, action: result.action });
  }
  if (result.reason === 'not_found') {
    return res.status(404).json({ error: 'Not Found' });
  }
  if (result.reason === 'forbidden_transition') {
    return res.status(409).json({
      error: 'Conflict',
      message: `Transition from ${result.from_status} to ${toStatus} is not allowed.`,
      from_status: result.from_status,
      allowed: result.allowed
    });
  }
  return res.status(409).json({
    error: 'Conflict',
    message: 'The alert status changed while this request was running. Reload and try again.',
    from_status: result.from_status,
    allowed: result.allowed
  });
});

// POST /api/alerts/:id/actions {note}: adds a note with no status change (action 'note').
app.post('/api/alerts/:id/actions', authenticate, (req, res) => {
  const actor = alertActorFrom(req);
  if (actor === null) {
    return res.status(401).json({ error: 'Unauthorized', message: 'Token has no user id.' });
  }
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ error: 'Bad Request', message: 'Request body must be a JSON object.' });
  }
  const note = parseAlertNote(body.note, { required: true });
  if (!note.ok) {
    return res.status(400).json({ error: 'Bad Request', message: note.message });
  }

  let result;
  try {
    result = alertRepository.addAlertNote({ alertId: req.params.id, actor, note: note.note });
  } catch (err) {
    logger.error('ALERT', `Alert note failed: ${err.message}`);
    return res.status(503).json({ error: 'Service Unavailable', message: 'Alert store unavailable.' });
  }
  if (!result.ok) {
    return res.status(404).json({ error: 'Not Found' });
  }
  return res.status(201).json({ action: result.action });
});

// GET /api/alerts/:id/actions (T6.5b, F8): the alert's action history, oldest first, exactly as stored. Read-only.
// 404 when the alert is unknown (listAlertActions alone would return [] for an unknown id). Query and body are ignored.
app.get('/api/alerts/:id/actions', authenticate, (req, res) => {
  let alert;
  let items;
  try {
    alert = alertRepository.getAlert(req.params.id);
    if (!alert) {
      return res.status(404).json({ error: 'Not Found' });
    }
    items = alertRepository.listAlertActions(alert.id);
  } catch (err) {
    logger.error('ALERT', `Alert action history failed: ${err.message}`);
    return res.status(503).json({ error: 'Service Unavailable', message: 'Alert store unavailable.' });
  }
  return res.json({ alert_id: alert.id, items, total: items.length });
});

// ============================================================================
// Mode B: Location-Based Accident Risk Analysis & Historical Provenance Endpoints
// ============================================================================

// GET /api/locations — List configured monitoring locations for Mode B
// L1: read from SQLite (active rows), in the same legacy object shape as config/locations.js.
app.get('/api/locations', (req, res) => {
  const locs = locationRepository.listLocations().map(loc => locationRepository.toLegacyLocation(loc));
  res.json({
    success: true,
    total: locs.length,
    locations: locs
  });
});

// GET /api/accidents/statistics — Official Telangana state yearly road-accident totals (S1).
// Read-only reference data: background context only, never used in any risk score or prediction.
app.get('/api/accidents/statistics', (req, res) => {
  try {
    res.json({
      success: true,
      ...accidentStatisticsService.getStatistics()
    });
  } catch (err) {
    logger.error('ACCIDENT_STATISTICS', `Official accident statistics unavailable: ${err.message}`);
    res.status(503).json({ success: false, error: 'Service Unavailable', message: 'Official accident statistics unavailable.' });
  }
});

// GET /api/accidents/historical — All recorded historical corridor sample records
app.get('/api/accidents/historical', (req, res) => {
  // T4.2: fixtures (tagged demo_fixture) only when DEMO_MODE=true; otherwise the verified records (L4).
  try {
    res.json({
      success: true,
      ...getAccidentListing()
    });
  } catch (err) {
    logger.error('ACCIDENT_HISTORY', `Accident listing failed: ${err.message}`);
    res.status(503).json({ success: false, error: 'Service Unavailable', message: 'Accident record store unavailable.' });
  }
});

// GET /api/accidents/historical/:locationId — Location-specific historical accident records
// L4: optional ?from=YYYY-MM-DD&to=YYYY-MM-DD (inclusive, real mode). A malformed date gives 400.
app.get('/api/accidents/historical/:locationId', (req, res) => {
  let history;
  try {
    const period = parseHistoryPeriod(req.query);
    history = getLocationAccidentHistory(req.params.locationId, period);
  } catch (err) {
    if (err instanceof HistoryQueryError) {
      return res.status(400).json({ success: false, error: 'Bad Request', message: err.message });
    }
    logger.error('ACCIDENT_HISTORY', `Location accident history failed: ${err.message}`);
    return res.status(503).json({ success: false, error: 'Service Unavailable', message: 'Accident record store unavailable.' });
  }
  res.json({
    success: true,
    ...history
  });
});

// GET /api/risk/location/:locationId — Mode B Spatiotemporally Aligned Accident Risk Analysis
app.get('/api/risk/location/:locationId', async (req, res) => {
  const locId = req.params.locationId;

  // Express 4 does not forward errors thrown inside async handlers, so a SQLite failure here must be caught.
  let location;
  try {
    const locationRecord = locationRepository.findActiveLocation(locId);
    if (!locationRecord) {
      return res.status(404).json({
        success: false,
        error: 'Not Found',
        message: `Location '${locId}' is not configured in Hyderabad monitoring roster.`
      });
    }

    // The downstream services receive the same legacy object shape as before (L1).
    location = locationRepository.toLegacyLocation(locationRecord);
  } catch (err) {
    logger.error('RISK_LOCATION', `Location lookup failed for ${locId}: ${err.message}`);
    return res.status(503).json({ success: false, error: 'Service Unavailable', message: 'Location registry unavailable.' });
  }

  try {
    const forceRefresh = req.query.refresh === 'true';

    // 1. Retrieve weather for the exact coordinates of this location
    const weather = await getLocationWeather(location, forceRefresh);

    // 2. Retrieve traffic flow if provider configured
    const traffic = await getLocationTrafficFlow(location, forceRefresh);

    // 3. Retrieve historical accident context for this specific junction
    const accidentHistory = getLocationAccidentHistory(location.id);

    const weatherConditions = weather?.conditions || null;

    // 4. T5.2 (D41): this route is context-only. It computes no risk score, tier or composite index and
    // defaults no weather value. Risk assessments are created per analysed video (GET /api/assessments).
    const flowMetrics = traffic?.metrics;

    // 5. Data Provenance & Alignment Audit Table (context rows only; no score row)
    // L4: real linked verified records within 500 m. Context only; never part of any risk score (D40, D41).
    const historyLinked = accidentHistory.is_official_verified === true && accidentHistory.total_recorded_accidents > 0;
    const dataProvenance = [
      {
        feature: 'Location & Corridor Identification',
        value: `${location.name} (${location.corridor})`,
        provenance: 'VERIFIED_LOCATION_CONFIG',
        source: 'WGS84 Coordinates Database',
        timestamp: new Date().toISOString(),
        status: 'ALIGNED'
      },
      {
        feature: 'Ambient Weather & Road Surface Risk',
        value: weatherConditions?.temperature_c != null
          ? `${weatherConditions.temperature_c}°C, ${weatherConditions.condition_text || 'Clear'} (Precipitation: ${weatherConditions.precipitation_mm ?? 'N/A'}mm)`
          : 'Data Unavailable',
        provenance: weatherConditions?.temperature_c != null ? 'API_RETRIEVED' : 'UNAVAILABLE',
        source: weather.provider || 'Open-Meteo REST API',
        timestamp: weather.retrieved_at,
        status: weatherConditions?.temperature_c != null ? 'ALIGNED' : 'UNAVAILABLE'
      },
      {
        feature: 'Traffic Flow & Delay',
        value: flowMetrics
          ? `${flowMetrics.current_speed_kmh} km/h (Delay: +${flowMetrics.delay_seconds}s, Congestion: ${flowMetrics.congestion_pct}%)`
          : (isTomTomConfigured() ? 'Unavailable' : 'TomTom API Key Pending'),
        provenance: flowMetrics ? 'API_RETRIEVED' : (isTomTomConfigured() ? 'UNAVAILABLE' : 'UNCONFIGURED'),
        source: 'TomTom Traffic Flow API',
        timestamp: traffic?.retrieved_at || new Date().toISOString(),
        status: flowMetrics ? 'ALIGNED' : 'MISSING_NOT_FABRICATED'
      },
      {
        feature: 'Corridor Historical Context',
        value: historyLinked
            ? `${accidentHistory.total_recorded_accidents} reported accidents within 500 m (nearby matches, low confidence; context only — not used in any risk score)`
            : 'No individual accident records for this location',
        provenance: historyLinked ? 'RETRIEVED_REFERENCE_RECORDS' : 'NO_VERIFIED_DATA',
        source: accidentHistory.source,
        timestamp: new Date().toISOString(),
        status: historyLinked ? 'CONTEXT_ONLY' : 'MISSING_NOT_FABRICATED'
      }
    ];

    res.json({
      success: true,
      mode: 'MODE_B_LOCATION_BASED',
      location: {
        id: location.id,
        name: location.name,
        short_name: location.short_name,
        corridor: location.corridor,
        category: location.category,
        speed_limit_kmh: location.speed_limit_kmh,
        coordinates: {
          latitude: location.latitude,
          longitude: location.longitude
        }
      },
      retrieved_at: new Date().toISOString(),
      risk_assessment: null,
      assessment_note: 'Risk is assessed per analysed video. See /api/assessments.',
      weather: weather,
      traffic_flow: traffic,
      accident_history: accidentHistory,
      data_provenance_audit: dataProvenance
    });
  } catch (err) {
    logger.error('MODE_B_RISK', `Error evaluating location risk for ${locId}: ${err.message}`);
    res.status(500).json({ success: false, error: err.message });
  }
});

// API listing
app.get('/api', (req, res) => {
  res.json({
    name: 'RoadSense AI — Backend API',
    endpoints: {
      login:            'POST /api/auth/login',
      me:               'GET /api/auth/me',
      health:           'GET /api/health',
      locations:        'GET /api/locations',
      locationRisk:     'GET /api/risk/location/:locationId',
      analyses:         'POST /api/analyses, GET /api/analyses, GET|DELETE /api/analyses/:id',
      assessments:      'GET /api/assessments, GET /api/assessments/summary, GET /api/assessments/:id',
      alerts:           'GET /api/alerts, GET /api/alerts/:id, PATCH /api/alerts/:id/status, GET|POST /api/alerts/:id/actions',
      signals:          'GET /api/signals/:locationId, POST /api/signals/:locationId/override and /lanes/:lane/{video,count,library-video}',
      videoLibrary:     'GET /api/video-library',
      systemStatus:     'GET /api/system/status',
      accidents:        'GET /api/accidents/statistics, GET /api/accidents/historical[/:locationId]'
    }
  });
});

// ─── Static Production Frontend Serving ──────────────────────────────────────
const frontendDistPath = path.resolve(__dirname, '../frontend/dist');
const hasBuiltFrontend = fs.existsSync(path.join(frontendDistPath, 'index.html'));

if (hasBuiltFrontend) {
  // Serve built static assets from frontend/dist
  app.use(express.static(frontendDistPath));

  // Client-side SPA routing fallback (serves index.html for React Router pages)
  app.get('*', (req, res, next) => {
    // Preserve API routes and Socket.io endpoints
    if (req.path.startsWith('/api') || req.path.startsWith('/socket.io')) {
      return next();
    }
    res.sendFile(path.join(frontendDistPath, 'index.html'));
  });
  console.log(`[Static] Serving production frontend build from: ${frontendDistPath}`);
} else {
  console.log(`[Static] Production frontend dist not found. Operating in API-only mode.`);
}

// ─── Central error handler (L1 follow-up) ─────────────────────────────────────
// Errors that reach here are answered as JSON. Express's default page would include the stack trace and
// absolute file paths. 4xx errors keep their status (for example malformed JSON bodies); everything else
// is 500 with a generic message. Full diagnostics stay in the server log only.
// Express requires all four parameters to recognise an error handler, so `next` is kept.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const s = err && (err.status || err.statusCode);
  const status = (Number.isInteger(s) && s >= 400 && s < 500) ? s : 500;
  logger.error('HTTP_ERROR', `${req.method} ${req.path} -> ${status}: ${err && err.message}`, { stack: err && err.stack });
  if (status === 500) {
    return res.status(500).json({ error: 'Internal Server Error', message: 'An internal error occurred.' });
  }
  const message = err.type === 'entity.parse.failed'
    ? 'Request body is not valid JSON.'
    : (err.expose ? err.message : 'The request could not be processed.');
  return res.status(status).json({ error: http.STATUS_CODES[status] || 'Error', message });
});

// ─── Start Server ─────────────────────────────────────────────────────────────
if (require.main === module) {
  // T3.4: jobs left queued or running by a previous process cannot resume. They are marked failed (no retry).
  try {
    const recovered = analysisJobService.recoverInterruptedJobs();
    logger.info('ANALYSIS', `Startup recovery: ${recovered} interrupted analysis job(s) marked failed`);
  } catch (err) {
    logger.error('ANALYSIS', `Startup recovery failed: ${err.message}`);
  }
  // T7.3: delete uploaded video files older than UPLOAD_RETENTION_DAYS (off when unset). DB rows are kept.
  try {
    uploadRetentionService.cleanupExpiredUploads();
  } catch (err) {
    logger.error('RETENTION', `Startup cleanup failed: ${err.message}`);
  }
  server.listen(PORT, () => {
    logger.info('SERVER', `Traffic Backend API listening on http://localhost:${PORT}`);
    logger.info('SERVER', `Socket.io WebSocket ready on ws://localhost:${PORT}`);
    console.log(`RoadSense AI  →  http://localhost:${PORT}`);
  });
}

module.exports = { app, server, io };
