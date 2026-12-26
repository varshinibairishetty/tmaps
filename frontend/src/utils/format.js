// src/utils/format.js
//
// Shared display helpers for the RoadSense AI UI. They only format values that exist; a missing value
// is returned as null (or the caller's chosen text), never as a default number, place or status.
//
// Risk categories come from the backend (backend/utils/riskIndex.js). The frontend never computes a
// category from a score; these maps only decide how an existing category looks.

export const MISSING = '—'

/** True for null, undefined, '' and NaN. A measured 0 is NOT missing. */
export function isMissing(value) {
  return value === null || value === undefined || value === '' || (typeof value === 'number' && Number.isNaN(value))
}

/** All locations are in Hyderabad, so dates are shown and entered in India time (IST, UTC+05:30). */
export const APP_TIMEZONE = 'Asia/Kolkata'
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000

/** ISO date-time → date and time in India time, or MISSING. Invalid text is shown as given. */
export function formatDateTime(value, { withSeconds = false } = {}) {
  if (isMissing(value)) return MISSING
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString(undefined, {
    timeZone: APP_TIMEZONE,
    year: 'numeric', month: 'short', day: '2-digit',
    hour: '2-digit', minute: '2-digit', ...(withSeconds ? { second: '2-digit' } : {}),
  })
}

/** ISO date-time → "5 min ago" style text, or MISSING. `now` is injectable for tests. */
export function formatRelative(value, now = Date.now()) {
  if (isMissing(value)) return MISSING
  const t = new Date(value).getTime()
  if (Number.isNaN(t)) return String(value)
  const diff = Math.round((now - t) / 1000)
  const abs = Math.abs(diff)
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })
  if (abs < 60) return rtf.format(-diff, 'second')
  if (abs < 3600) return rtf.format(-Math.round(diff / 60), 'minute')
  if (abs < 86400) return rtf.format(-Math.round(diff / 3600), 'hour')
  return rtf.format(-Math.round(diff / 86400), 'day')
}

export function shortId(id) {
  return typeof id === 'string' && id !== '' ? id.slice(0, 8) : MISSING
}

/** Number with fixed decimals, or MISSING. 0 stays 0. */
export function formatNumber(value, digits = 0) {
  if (isMissing(value) || typeof value !== 'number') return MISSING
  return value.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

/** The browser's IANA timezone, e.g. "Asia/Calcutta". */
export const BROWSER_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone

/** datetime-local value, read as India time (IST) whatever the computer's timezone → ISO-8601 UTC, or null. */
export function localToIsoUtc(local) {
  if (!local || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(local)) return null
  const date = new Date(`${local.length === 16 ? `${local}:00` : local}+05:30`)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/** A date → datetime-local value in India time (minutes), e.g. the latest time a picker may offer. */
export function dateToLocalInput(date) {
  const ist = new Date(date.getTime() + IST_OFFSET_MS)
  const pad = (n) => String(n).padStart(2, '0')
  return `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}T${pad(ist.getUTCHours())}:${pad(ist.getUTCMinutes())}`
}

// ── Score inputs (D95) ──────────────────────────────────────────────────────
const SCORE_INPUTS = [['T', 'traffic'], ['W', 'weather'], ['H', 'accident history']]

/** Names of the inputs a saved score was made without, e.g. ['weather']. Empty when there is no score. */
export function missingScoreInputs(assessment) {
  if (!assessment || typeof assessment.score !== 'number' || !assessment.inputs) return []
  return SCORE_INPUTS.filter(([key]) => typeof assessment.inputs[key] !== 'number').map(([, name]) => name)
}

/** Full sentence about a score made without every input, or null when nothing is missing. */
export function partialScoreText(assessment) {
  const missing = missingScoreInputs(assessment)
  if (missing.length === 0) return null
  const used = SCORE_INPUTS.map(([, name]) => name).filter((name) => !missing.includes(name))
  const names = missing.join(' and ')
  return `${names.charAt(0).toUpperCase()}${names.slice(1)} ${missing.length > 1 ? 'are' : 'is'} missing. This score uses ${used.join(' and ')} only. `
    + 'Do not compare it directly with a score that uses all three inputs.'
}

// ── Risk categories (Provisional Risk Index) ────────────────────────────────
export const RISK_LABEL = 'Provisional Risk Index — not a validated accident probability'

export const RISK_CATEGORIES = [
  { key: 'Low', range: '0–34', tone: 'green', color: 'var(--rs-risk-low)' },
  { key: 'Medium', range: '35–66', tone: 'amber', color: 'var(--rs-risk-medium)' },
  { key: 'High', range: '67–84', tone: 'red', color: 'var(--rs-risk-high)' },
  { key: 'Critical', range: '85–100', tone: 'purple', color: 'var(--rs-risk-critical)' },
]

/**
 * Visual meta for a backend category. Unknown or missing → neutral grey.
 * "Insufficient data" (score null) and "Not assessed" (no assessment) are neutral, never a risk colour.
 */
export function riskMeta(category) {
  const found = RISK_CATEGORIES.find((c) => c.key === category)
  if (found) return { label: found.key, tone: found.tone, color: found.color, known: true }
  if (category === 'Insufficient data') return { label: 'Insufficient data', tone: 'grey', color: 'var(--rs-risk-none)', known: false }
  if (isMissing(category)) return { label: 'Not assessed', tone: 'grey', color: 'var(--rs-risk-none)', known: false }
  return { label: String(category), tone: 'grey', color: 'var(--rs-risk-none)', known: false }
}

// ── Analysis job statuses (backend: queued, running, succeeded, failed) ─────
export const JOB_STATUS = {
  queued: { label: 'Queued', tone: 'blue', text: 'Waiting for the AI service.' },
  running: { label: 'Running', tone: 'amber', text: 'The AI service is processing the video.' },
  succeeded: { label: 'Succeeded', tone: 'green', text: 'Detection finished and the result was saved.' },
  failed: { label: 'Failed', tone: 'red', text: 'The analysis did not finish.' },
}

export function jobStatusMeta(status) {
  return JOB_STATUS[status] || { label: isMissing(status) ? MISSING : String(status), tone: 'grey', text: '' }
}

// ── Alert statuses and transitions (mirror of backend/repositories/alertRepository.js ALLOWED_TRANSITIONS).
// The backend is the authority: it rejects anything else with 409. This mirror only decides which buttons
// to offer; a 409 from the server is always shown to the operator.
export const ALERT_STATUSES = ['New', 'Under Review', 'Escalated', 'Resolved', 'Dismissed']

export const ALERT_TRANSITIONS = Object.freeze({
  'New': ['Under Review', 'Dismissed'],
  'Under Review': ['Escalated', 'Resolved', 'Dismissed'],
  'Escalated': ['Resolved', 'Dismissed'],
  'Resolved': ['Under Review'],
  'Dismissed': ['Under Review'],
})

export const ALERT_NOTE_MAX = 2000

export function alertStatusMeta(status) {
  switch (status) {
    case 'New': return { label: 'New', tone: 'cyan' }
    case 'Under Review': return { label: 'Under Review', tone: 'amber' }
    case 'Escalated': return { label: 'Escalated', tone: 'red' }
    case 'Resolved': return { label: 'Resolved', tone: 'green' }
    case 'Dismissed': return { label: 'Dismissed', tone: 'grey' }
    default: return { label: isMissing(status) ? MISSING : String(status), tone: 'grey' }
  }
}

// ── Locations ───────────────────────────────────────────────────────────────
/** The location name; the raw id when the location is unknown; MISSING when absent. */
export function locationLabel(id, locationsById) {
  if (isMissing(id)) return MISSING
  const loc = locationsById && locationsById.get ? locationsById.get(id) : null
  if (!loc) return String(id)
  const name = loc.name || loc.id
  return name
}
