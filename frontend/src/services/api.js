// src/services/api.js
//
// Centralised API client for the Smart Traffic Management frontend.
// All fetch calls target the Express backend on http://localhost:5000.
// Includes JWT Authorization headers from localStorage when available.

const BASE_URL = import.meta.env.VITE_API_BASE_URL || 'http://localhost:5000';

function getAuthHeaders() {
  const token = localStorage.getItem('traffic_ai_token');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// ─── Session expiry (UI acceptance fix 1) ─────────────────────────────────────
// The backend answers 401 only when the token is missing, expired or invalid (utils/auth.js), or for
// a wrong password on POST /api/auth/login. A 401 on any other request that carried a token therefore
// means the session has ended. Listeners (AuthContext) are told which token failed, so a late 401 for an
// old token can never end a newer, valid session. 403 (wrong role) and other errors never end a session.
const LOGIN_PATH = '/api/auth/login';
const authExpiredListeners = new Set();

function currentToken() {
  return localStorage.getItem('traffic_ai_token') || null;
}

export function onAuthExpired(listener) {
  authExpiredListeners.add(listener);
  return () => authExpiredListeners.delete(listener);
}

function reportUnauthorized(status, tokenUsed, path) {
  if (status !== 401 || !tokenUsed || path === LOGIN_PATH) return;
  for (const listener of [...authExpiredListeners]) {
    try {
      listener(tokenUsed);
    } catch {
      // A failing listener must not hide the original request error.
    }
  }
}

async function apiFetch(path, options = {}) {
  const tokenUsed = currentToken();
  const headers = {
    'Content-Type': 'application/json',
    ...getAuthHeaders(),
    ...(options.headers || {})
  };

  const res = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers
  });

  if (!res.ok) {
    let errorMsg = `API ${path} returned ${res.status}`;
    try {
      const data = await res.json();
      errorMsg = data.message || data.error || errorMsg;
    } catch {
      const text = await res.text();
      if (text) errorMsg = text;
    }
    reportUnauthorized(res.status, tokenUsed, path);
    const err = new Error(errorMsg);
    err.status = res.status;
    throw err;
  }

  return res.json();
}

// ─── Authentication API Endpoints ─────────────────────────────────────────────

// POST /api/auth/login
export async function loginUser(credentials) {
  return apiFetch('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify(credentials)
  });
}

// GET /api/auth/me
export async function fetchCurrentUser() {
  return apiFetch('/api/auth/me');
}

// ─── Locations and location conditions ───────────────────────────────────────

// GET /api/locations — List configured monitoring locations for Mode B
export async function fetchLocations() {
  return apiFetch('/api/locations');
}

// GET /api/risk/location/:locationId — Mode B Aligned Location Accident Risk Analysis
export async function fetchLocationRiskAnalysis(locationId = 'hitec-city', refresh = false) {
  return apiFetch(`/api/risk/location/${locationId}${refresh ? '?refresh=true' : ''}`);
}

// ─── Analysis Jobs (T6.2, POST/GET /api/analyses) ────────────────────────────
// The helper below is separate from apiFetch so that the thrown Error carries `status`
// (401 / 413 / 415 must stay distinguishable). apiFetch and the functions above are unchanged.

// Reads a JSON response. On non-2xx, throws an Error with `status` and the server's message.
async function readJsonOrThrow(res, fallbackMessage, tokenUsed = null, path = '') {
  if (!res.ok) {
    reportUnauthorized(res.status, tokenUsed, path);
    let errorMsg = fallbackMessage;
    try {
      const data = await res.json();
      errorMsg = data.message || data.error || errorMsg;
    } catch {
      const text = await res.text();
      if (text) errorMsg = text;
    }
    const err = new Error(errorMsg);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// GET /api/analyses?limit&offset — newest first. Returns { items, total, limit, offset }.
export async function fetchAnalyses({ limit = 20, offset = 0 } = {}) {
  const query = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  const tokenUsed = currentToken();
  const res = await fetch(`${BASE_URL}/api/analyses?${query.toString()}`, {
    headers: getAuthHeaders()
  });
  return readJsonOrThrow(res, `API /api/analyses returned ${res.status}`, tokenUsed, '/api/analyses');
}

// GET /api/analyses/:id — one job, including its result when finished.
export async function fetchAnalysis(id) {
  const tokenUsed = currentToken();
  const res = await fetch(`${BASE_URL}/api/analyses/${encodeURIComponent(id)}`, {
    headers: getAuthHeaders()
  });
  return readJsonOrThrow(res, `API /api/analyses/${id} returned ${res.status}`, tokenUsed, '/api/analyses/:id');
}

// ─── RoadSense UI redesign (2026-12-16): read/write helpers for the existing routes ──────────────
// All errors carry `status` so pages can tell 401 / 403 / 404 / 409 apart. Existing functions above
// are unchanged. No endpoint here is new: each one exists in backend/server.js.

// JSON request with auth headers; throws Error{status, message} on a non-2xx response.
export async function requestJson(path, { method = 'GET', body } = {}) {
  const tokenUsed = currentToken();
  const headers = { ...getAuthHeaders() };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return readJsonOrThrow(res, `API ${path} returned ${res.status}`, tokenUsed, path);
}

function pageQuery(params = {}, allowed = []) {
  const query = new URLSearchParams();
  for (const key of ['limit', 'offset', ...allowed]) {
    const value = params[key];
    if (value !== undefined && value !== null && value !== '') query.append(key, String(value));
  }
  const qs = query.toString();
  return qs ? `?${qs}` : '';
}

// GET /api/assessments?limit&offset&analysis_job_id&location_id&demo — newest first, { items, total, limit, offset }.
// demo (T5.7, D59): false = observed only, true = demo only; omitted = unchanged (all rows).
export async function fetchAssessments(params = {}) {
  return requestJson(`/api/assessments${pageQuery(params, ['analysis_job_id', 'location_id', 'demo'])}`);
}

// GET /api/assessments/:id — one saved assessment (404 when none).
export async function fetchAssessment(id) {
  return requestJson(`/api/assessments/${encodeURIComponent(id)}`);
}

// GET /api/assessments/summary?location_id — category counts over saved assessments (T5.7, D59).
// Returns { generated_at, location_id, all_saved, latest_per_location, method_versions }.
export async function fetchAssessmentSummary(params = {}) {
  return requestJson(`/api/assessments/summary${pageQuery(params, ['location_id'])}`);
}

// GET /api/alerts?limit&offset&assessment_id&location_id&status&category — newest first.
export async function fetchAlerts(params = {}) {
  return requestJson(`/api/alerts${pageQuery(params, ['assessment_id', 'location_id', 'status', 'category'])}`);
}

// GET /api/alerts/:id
export async function fetchAlert(id) {
  return requestJson(`/api/alerts/${encodeURIComponent(id)}`);
}

// PATCH /api/alerts/:id/status { status, note? } — 409 when the transition is not allowed.
export async function updateAlertStatus(id, status, note) {
  const body = { status };
  if (typeof note === 'string' && note.trim() !== '') body.note = note;
  return requestJson(`/api/alerts/${encodeURIComponent(id)}/status`, { method: 'PATCH', body });
}

// POST /api/alerts/:id/actions { note } — adds an operator note without changing the status.
export async function addAlertNote(id, note) {
  return requestJson(`/api/alerts/${encodeURIComponent(id)}/actions`, { method: 'POST', body: { note } });
}

// GET /api/alerts/:id/actions — the alert's action history, oldest first. Returns { alert_id, items, total }.
// 404 for an unknown alert (the page shows its own message), 503 when the alert store is unavailable.
export async function fetchAlertActions(id) {
  return requestJson(`/api/alerts/${encodeURIComponent(id)}/actions`);
}

// POST /api/analyses with real upload progress (XMLHttpRequest reports bytes sent; fetch cannot).
// onProgress receives { loaded, total } in bytes — upload progress only, NOT AI processing progress.
// Resolves with the 202 body { job_id, status }; rejects with Error{status, message}. Returns
// { promise, abort } so the page can cancel an upload.
// onSent() is called once every byte of the request body has been handed over (xhr.upload 'load').
// From then on the server may already be creating the job (backend/server.js creates it only after the
// whole body is parsed), so the page must no longer promise "no job was created".
// A rejection carries `sent: true` when it happened after onSent (abort, network loss): outcome unknown.
// approach (SG2, optional) is sent only when set; see createAnalysis.
export function createAnalysisWithProgress({ file, locationId, recordedAt, approach, onProgress, onSent } = {}) {
  const xhr = new XMLHttpRequest();
  const promise = new Promise((resolve, reject) => {
    const formData = new FormData();
    formData.append('video', file);
    if (locationId) formData.append('location_id', locationId);
    if (recordedAt) formData.append('recorded_at', recordedAt);
    if (approach) formData.append('approach', approach);

    xhr.open('POST', `${BASE_URL}/api/analyses`);
    const token = localStorage.getItem('traffic_ai_token');
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.responseType = 'text';

    let sent = false;
    if (xhr.upload) {
      if (typeof onProgress === 'function') {
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) onProgress({ loaded: e.loaded, total: e.total });
        };
      }
      xhr.upload.onload = () => {
        sent = true;
        if (typeof onSent === 'function') onSent();
      };
    }
    xhr.onload = () => {
      let data = null;
      try { data = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch { data = null; }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
        return;
      }
      reportUnauthorized(xhr.status, token, '/api/analyses');
      const err = new Error((data && (data.message || data.error)) || `Upload failed with status ${xhr.status}`);
      err.status = xhr.status;
      reject(err);
    };
    // Network failure: same shape as fetch's TypeError so pages can show a "cannot reach server" message.
    xhr.onerror = () => {
      const err = new TypeError('Network request failed');
      err.sent = sent;
      reject(err);
    };
    xhr.onabort = () => {
      const err = new Error('Upload cancelled');
      err.aborted = true;
      err.sent = sent;
      reject(err);
    };
    xhr.send(formData);
  });
  return { promise, abort: () => xhr.abort() };
}

// ─── Virtual signal (SG2, GET/POST /api/signals/:locationId — SG1 backend) ────────────────────
// The virtual signal controls no real traffic light. Errors carry `status` (401 / 403 / 404 / 400).

// GET /api/signals/:locationId — { location_id, virtual, phase, current_lane, seconds_left, override_lane, lanes }.
export async function fetchSignalState(locationId) {
  return requestJson(`/api/signals/${encodeURIComponent(locationId)}`);
}

// POST /api/signals/:locationId/lanes/:lane/video { job_id } — use an already analysed video for the lane.
export async function chooseSignalVideo(locationId, lane, jobId) {
  return requestJson(`/api/signals/${encodeURIComponent(locationId)}/lanes/${lane}/video`, {
    method: 'POST',
    body: { job_id: jobId }
  });
}

// GET /api/video-library — { items: [{ name, size_bytes }] }: the project's video folder (D107).
export async function fetchVideoLibrary() {
  return requestJson('/api/video-library')
}

// POST /api/signals/:locationId/lanes/:lane/library-video { name } — analyse a folder video for this lane (D107).
export async function analyseLibraryVideo(locationId, lane, name) {
  return requestJson(`/api/signals/${encodeURIComponent(locationId)}/lanes/${lane}/library-video`, {
    method: 'POST',
    body: { name }
  });
}

// POST /api/signals/:locationId/lanes/:lane/count { vehicles } — typed count for a lane without a video.
export async function setSignalCount(locationId, lane, vehicles) {
  return requestJson(`/api/signals/${encodeURIComponent(locationId)}/lanes/${lane}/count`, {
    method: 'POST',
    body: { vehicles }
  });
}

// GET /api/analyses/:id/boxes — { duration_s, improved_counting, frames: [{ t, boxes }] } in video pixels.
export async function fetchVideoBoxes(jobId) {
  return requestJson(`/api/analyses/${encodeURIComponent(jobId)}/boxes`);
}

// GET /api/analyses/:id/video as a Blob. A <video src> cannot send the login token, and a token must not be
// put in a URL, so the file is fetched with the normal header and played from memory.
export async function fetchVideoBlob(jobId, signal) {
  const path = `/api/analyses/${encodeURIComponent(jobId)}/video`;
  const tokenUsed = currentToken();
  const res = await fetch(`${BASE_URL}${path}`, { headers: getAuthHeaders(), signal });
  if (!res.ok) return readJsonOrThrow(res, `API ${path} returned ${res.status}`, tokenUsed, path);
  return res.blob();
}

// DELETE /api/analyses/:id (admin, D82): the job, its risk score, alerts, lane choices and video file.
export async function deleteAnalysis(jobId) {
  return requestJson(`/api/analyses/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
}

// POST /api/signals/:locationId/override { lane } — operator or admin. Returns the same shape as the GET.
export async function overrideSignalLane(locationId, lane) {
  return requestJson(`/api/signals/${encodeURIComponent(locationId)}/override`, {
    method: 'POST',
    body: { lane }
  });
}
