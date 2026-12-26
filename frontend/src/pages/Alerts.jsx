// src/pages/Alerts.jsx
//
// Operator alerts (T6.5, F8). Reads the SQLite alerts from GET /api/alerts and changes them through
// PATCH /api/alerts/:id/status and POST /api/alerts/:id/actions. These are NOT the legacy incidents
// (/incidents). An alert exists only for a saved assessment whose backend category is High or Critical.
//
// Honesty rules applied here:
//   • Category, status, reasons and times are shown exactly as stored. Nothing is computed in the browser.
//   • The transitions offered mirror the backend table (ALERT_TRANSITIONS); the server stays the authority
//     and a 409 is always shown.
//   • The action history is read from GET /api/alerts/:id/actions (T6.5b), oldest first, exactly as stored.
//     Nothing is computed or reordered in the browser, and it is reloaded after each successful change or note.
//   • /alerts?alert=<id> opens that alert (links from an analysis and the Command Center), never another one.
//   • The actor is never sent: the server takes it from the JWT, and the history shows it as "User ID".

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import {
  PageHeader, Panel, RiskBadge, AlertStatusBadge, UnverifiedBadge, EmptyState, ErrorState,
  Notice, Badge, cx,
} from '../components/ui/primitives.jsx'
import Icon from '../components/ui/Icon.jsx'
import RefreshButton from '../components/ui/RefreshButton.jsx'
import { fetchAlerts, fetchAlert, updateAlertStatus, addAlertNote, fetchAlertActions, fetchLocations } from '../services/api.js'
import {
  ALERT_STATUSES, ALERT_TRANSITIONS, ALERT_NOTE_MAX, formatDateTime, formatRelative, formatNumber,
  locationLabel, isMissing, shortId, MISSING,
} from '../utils/format.js'
import '../styles/pages/alerts.css'

const PAGE_SIZE = 20
const POLL_MS = 30000
const CONFIRM_STATUSES = ['Dismissed', 'Resolved']

const INPUT_NAMES = {
  T: 'Traffic sub-index (Rt from the analysed video)',
  W: 'Weather sub-index (grid estimate)',
  H: 'Historical accident sub-index',
}

const STATUS_VERB = {
  'Under Review': 'Start review',
  'Escalated': 'Escalate',
  'Resolved': 'Resolve',
  'Dismissed': 'Dismiss',
}

/** "historical_context_not_available" → "Historical context not available". Text from the API, made readable. */
function humanise(text) {
  if (isMissing(text)) return MISSING
  const s = String(text).replace(/_/g, ' ').trim()
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function inputName(key) {
  return INPUT_NAMES[key] ? `${key} — ${INPUT_NAMES[key]}` : (isMissing(key) ? MISSING : String(key))
}

/** Readable text for any value the reasons array may carry. */
function plain(value) {
  if (isMissing(value)) return MISSING
  if (typeof value === 'number') return formatNumber(value, Number.isInteger(value) ? 0 : 2)
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (Array.isArray(value)) return value.length ? value.map(plain).join(', ') : MISSING
  return Object.entries(value).map(([k, v]) => `${humanise(k)}: ${plain(v)}`).join('; ')
}

/** The score saved with the alert (its 'score' reason), or null. Nothing is computed. */
function storedScore(alert) {
  const entry = Array.isArray(alert.reasons) ? alert.reasons.find((r) => r && r.type === 'score') : null
  return entry && typeof entry.score === 'number' ? entry.score : null
}

function errorMessage(err, { fallback = 'The request failed.' } = {}) {
  if (!err) return fallback
  if (err instanceof TypeError) return 'Cannot reach the RoadSense server. Check that the backend is running.'
  if (err.status === 401) return 'Your session has ended. Log in again to continue.'
  if (err.status === 404) return 'This alert no longer exists.'
  if (err.status === 409) return "This change is not allowed from the alert's current status — it may have been changed by someone else."
  return err.message || fallback
}

// ── Reasons (stored with the alert, copied from the assessment) ────────────
function AlertReasons({ reasons }) {
  if (isMissing(reasons)) return <p className="rs-muted rs-small">No reasons were stored with this alert.</p>
  if (!Array.isArray(reasons)) {
    if (typeof reasons !== 'object') return <p className="rs-small">{plain(reasons)}</p>
    return (
      <dl className="rs-kv">
        {Object.entries(reasons).map(([k, v]) => (
          <div key={k} style={{ display: 'contents' }}><dt>{humanise(k)}</dt><dd>{plain(v)}</dd></div>
        ))}
      </dl>
    )
  }
  if (reasons.length === 0) return <p className="rs-muted rs-small">No reasons were stored with this alert.</p>

  const factors = reasons.filter((r) => r && r.type === 'factor')
  const missing = reasons.filter((r) => r && r.type === 'missing_input')
  const labels = reasons.filter((r) => r && r.type === 'label')
  const scores = reasons.filter((r) => r && r.type === 'score')
  const other = reasons.filter((r) => !r || !['factor', 'missing_input', 'label', 'score'].includes(r.type))

  return (
    <div className="rs-stack rs-alerts-reasons">
      {scores.map((s, i) => (
        <dl className="rs-kv" key={`score-${i}`}>
          <dt>Score</dt>
          <dd>
            {isMissing(s.score) ? 'Insufficient data' : formatNumber(s.score, 0)}
            {' '}<RiskBadge category={s.category} />
          </dd>
          <dt>Input completeness</dt>
          <dd>{isMissing(s.completeness_pct) ? MISSING : `${formatNumber(s.completeness_pct, 0)}%`}</dd>
          <dt>Method version</dt>
          <dd className="rs-alerts-mono">{plain(s.method_version)}</dd>
        </dl>
      ))}

      {factors.length > 0 && (
        <div className="rs-table-wrap">
          <table className="rs-table rs-alerts-factors">
            <caption className="rs-visually-hidden">Inputs that contributed to the score</caption>
            <thead>
              <tr><th scope="col">Input</th><th scope="col">Value</th><th scope="col">Weight used</th><th scope="col">Contribution</th></tr>
            </thead>
            <tbody>
              {factors.map((f, i) => (
                <tr key={`${f.input}-${i}`}>
                  <td className="rs-cell-strong">{inputName(f.input)}</td>
                  <td>{formatNumber(f.value, 1)}</td>
                  <td>{formatNumber(f.weight, 2)}</td>
                  <td>{formatNumber(f.contribution, 1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {missing.length > 0 && (
        <div>
          <h4 className="rs-alerts-subhead">Missing inputs (left out of the score)</h4>
          <ul className="rs-alerts-missing">
            {missing.map((m, i) => (
              <li key={`${m.input}-${i}`}>
                <Badge tone="grey" outline dot={false}>{isMissing(m.input) ? MISSING : m.input}</Badge>
                <span>
                  {INPUT_NAMES[m.input] || 'Input'} — {Array.isArray(m.reasons) && m.reasons.length
                    ? m.reasons.map(humanise).join('; ')
                    : 'no reason recorded'}
                </span>
              </li>
            ))}
          </ul>
          <p className="rs-small" style={{ margin: 0 }}>Do not compare this score directly with a score that uses all three inputs.</p>
        </div>
      )}

      {labels.map((l, i) => (
        <p className="rs-small rs-muted" key={`label-${i}`} style={{ margin: 0 }}>
          Stored label: {isMissing(l.text) ? MISSING : l.text}
        </p>
      ))}

      {other.length > 0 && (
        <ul className="rs-alerts-missing">
          {other.map((o, i) => <li key={`other-${i}`}><span>{plain(o)}</span></li>)}
        </ul>
      )}
    </div>
  )
}

// ── Server action history (T6.5b) ──────────────────────────────────────────
// Shows the items exactly as the API returns them (oldest first). Nothing is computed or reordered here.
function ActionHistory({ state, onRetry }) {
  if (state.status === 'loading') {
    return (
      <p className="rs-row rs-small rs-muted" role="status" aria-live="polite">
        <span className="rs-spinner" aria-hidden="true" /> Loading action history…
      </p>
    )
  }
  if (state.status === 'error') {
    const httpStatus = state.error && state.error.status
    if (httpStatus === 401) {
      return <Notice tone="error">{errorMessage(state.error)} <Link to="/login">Log in</Link></Notice>
    }
    if (httpStatus === 404) {
      return <Notice tone="warn">This alert was not found.</Notice>
    }
    return (
      <ErrorState compact title="Unavailable" message="The action history could not be loaded." onRetry={onRetry} />
    )
  }
  if (state.items.length === 0) {
    return <p className="rs-muted rs-small">No actions recorded for this alert yet.</p>
  }
  return (
    <ol className="rs-timeline" aria-label="Action history, oldest first">
      {state.items.map((a) => (
        <li className="rs-timeline__item" key={a.id}>
          <span className="rs-timeline__dot" aria-hidden="true" />
          <div className="rs-small">
            <strong>
              {a.action === 'status_change'
                ? `${isMissing(a.from_status) ? MISSING : a.from_status} → ${isMissing(a.to_status) ? MISSING : a.to_status}`
                : 'Note added'}
            </strong>
            <span className="rs-muted"> · <time dateTime={a.timestamp}>{formatDateTime(a.timestamp, { withSeconds: true })}</time></span>
            <div className="rs-muted">User ID: <span className="rs-alerts-mono">{isMissing(a.actor) ? MISSING : a.actor}</span></div>
            {!isMissing(a.note) && <p className="rs-alerts-note">{a.note}</p>}
          </div>
        </li>
      ))}
    </ol>
  )
}

// ── Detail panel with actions ──────────────────────────────────────────────
function AlertDetail({ alert, locationsById, onUpdated, onGone }) {
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(null) // 'status' | 'note' | null
  const [confirming, setConfirming] = useState(null)
  const [notice, setNotice] = useState(null) // { tone, text, login? }
  const [history, setHistory] = useState({ status: 'loading', items: [], error: null })
  const historyReqRef = useRef(0)

  // Loads the server history for this alert. A response for an older request is ignored.
  const loadHistory = useCallback(async () => {
    const reqId = ++historyReqRef.current
    setHistory((h) => ({ ...h, status: 'loading' }))
    try {
      const data = await fetchAlertActions(alert.id)
      if (reqId !== historyReqRef.current) return
      const items = Array.isArray(data && data.items) ? data.items : []
      setHistory({ status: 'ok', items, error: null })
    } catch (err) {
      if (reqId !== historyReqRef.current) return
      setHistory({ status: 'error', items: [], error: err })
    }
  }, [alert.id])

  useEffect(() => {
    loadHistory()
    return () => { historyReqRef.current += 1 }
  }, [loadHistory])

  // A different alert resets the form state.
  useEffect(() => {
    setNote('')
    setConfirming(null)
    setNotice(null)
  }, [alert.id])

  const trimmed = note.trim()
  const tooLong = trimmed.length > ALERT_NOTE_MAX
  const transitions = ALERT_TRANSITIONS[alert.status] || []
  const loc = alert.location_id && locationsById ? locationsById.get(alert.location_id) : null

  async function refetchAfterConflict() {
    try {
      const fresh = await fetchAlert(alert.id)
      if (fresh && fresh.id) onUpdated(fresh)
    } catch (e) {
      if (e && e.status === 404) onGone(alert.id)
    }
  }

  function handleError(err) {
    setNotice({ tone: 'error', text: errorMessage(err), login: err && err.status === 401 })
    if (err && err.status === 409) refetchAfterConflict()
    if (err && err.status === 404) onGone(alert.id)
  }

  async function changeStatus(toStatus) {
    if (busy || tooLong) return
    setConfirming(null)
    setBusy('status')
    setNotice(null)
    try {
      const res = await updateAlertStatus(alert.id, toStatus, trimmed === '' ? undefined : trimmed)
      if (res && res.alert) onUpdated(res.alert)
      setNote('')
      setNotice({ tone: 'ok', text: `Status changed to ${toStatus}.` })
      loadHistory()
    } catch (err) {
      handleError(err)
    } finally {
      setBusy(null)
    }
  }

  async function submitNote() {
    if (busy || trimmed === '' || tooLong) return
    setBusy('note')
    setNotice(null)
    try {
      await addAlertNote(alert.id, trimmed)
      setNote('')
      setNotice({ tone: 'ok', text: 'Note added.' })
      loadHistory()
    } catch (err) {
      handleError(err)
    } finally {
      setBusy(null)
    }
  }

  const noteId = `rs-alert-note-${alert.id}`

  return (
    <Panel
      id="rs-alert-detail"
      className={cx('rs-alerts-detail', alert.category === 'Critical' && 'rs-alerts-detail--critical')}
      title={`Alert ${shortId(alert.id)}`}
      icon="alert"
      actions={<><RiskBadge category={alert.category} size="lg" /><AlertStatusBadge status={alert.status} /></>}
    >
      <div className="rs-stack">
        <dl className="rs-kv">
          <dt>Created</dt>
          <dd>
            <time dateTime={alert.created_at}>{formatDateTime(alert.created_at)}</time>
            <span className="rs-muted"> · {formatRelative(alert.created_at)}</span>
          </dd>
          <dt>Location</dt>
          <dd>
            {isMissing(alert.location_id) ? (
              <span className="rs-muted">No location recorded</span>
            ) : loc ? (
              <span className="rs-row" style={{ gap: 'var(--rs-s2)' }}>
                {loc.name || loc.id}
                {loc.verified !== true && <UnverifiedBadge />}
              </span>
            ) : (
              <span>{alert.location_id} <span className="rs-muted">(not in the location list)</span></span>
            )}
          </dd>
          <dt>Assessment</dt>
          <dd>
            <Link to={`/assessments/${encodeURIComponent(alert.assessment_id)}`} className="rs-alerts-link">
              View assessment <Icon name="arrowRight" size={14} />
            </Link>
          </dd>
          <dt>Alert id</dt>
          <dd className="rs-alerts-mono">{alert.id}</dd>
        </dl>

        <section aria-labelledby="rs-alert-reasons-h">
          <h3 className="rs-alerts-section-title" id="rs-alert-reasons-h">Why this alert was raised</h3>
          <AlertReasons reasons={alert.reasons} />
        </section>

        <section aria-labelledby="rs-alert-actions-h" className="rs-alerts-actions">
          <h3 className="rs-alerts-section-title" id="rs-alert-actions-h">Operator actions</h3>

          <div className="rs-field">
            <label className="rs-label" htmlFor={noteId}>Note (optional for a status change)</label>
            <textarea
              id={noteId}
              className="rs-textarea"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              disabled={busy !== null}
              aria-invalid={tooLong ? 'true' : undefined}
              aria-describedby={`${noteId}-count`}
              placeholder="What did you check or decide?"
            />
            <span id={`${noteId}-count`} className={tooLong ? 'rs-error-text' : 'rs-hint'}>
              {trimmed.length} / {ALERT_NOTE_MAX} characters{tooLong ? ' — the note is too long' : ''}
            </span>
          </div>

          {transitions.length === 0 ? (
            <p className="rs-muted rs-small">No status change is available from {alert.status}.</p>
          ) : (
            <div className="rs-row" role="group" aria-label="Change status">
              {transitions.map((to) => (
                <button
                  key={to}
                  type="button"
                  className={cx('rs-btn rs-btn--sm', to === 'Escalated' && 'rs-btn--danger', to === 'Under Review' && 'rs-btn--primary')}
                  disabled={busy !== null || tooLong}
                  aria-expanded={CONFIRM_STATUSES.includes(to) ? confirming === to : undefined}
                  onClick={() => (CONFIRM_STATUSES.includes(to) ? setConfirming(to) : changeStatus(to))}
                >
                  {STATUS_VERB[to] || to}
                  <span className="rs-visually-hidden"> (set status to {to})</span>
                </button>
              ))}
              <button
                type="button"
                className="rs-btn rs-btn--sm rs-btn--ghost"
                disabled={busy !== null || trimmed === '' || tooLong}
                onClick={submitNote}
                title={trimmed === '' ? 'Write a note first' : undefined}
              >
                <Icon name="note" /> Add note
              </button>
            </div>
          )}
          {transitions.length === 0 && (
            <div className="rs-row">
              <button type="button" className="rs-btn rs-btn--sm" disabled={busy !== null || trimmed === '' || tooLong} onClick={submitNote}>
                <Icon name="note" /> Add note
              </button>
            </div>
          )}

          {confirming && (
            <div className="rs-alerts-confirm" role="group" aria-label={`Confirm ${confirming}`}>
              <p style={{ margin: 0 }}>
                Mark this alert as <strong>{confirming}</strong>?
                {trimmed !== '' ? ' Your note will be saved with the change.' : ' No note will be saved.'}
              </p>
              <div className="rs-row">
                <button type="button" className="rs-btn rs-btn--sm rs-btn--primary" disabled={busy !== null} onClick={() => changeStatus(confirming)}>
                  Yes, mark {confirming}
                </button>
                <button type="button" className="rs-btn rs-btn--sm rs-btn--ghost" disabled={busy !== null} onClick={() => setConfirming(null)}>
                  Cancel
                </button>
              </div>
            </div>
          )}

          <div role="status" aria-live="polite" className="rs-alerts-live">
            {busy && <span className="rs-row rs-small rs-muted"><span className="rs-spinner" aria-hidden="true" /> Saving…</span>}
            {notice && (
              <Notice tone={notice.tone === 'ok' ? 'ok' : 'error'}>
                {notice.text}
                {notice.login && <> <Link to="/login">Log in</Link></>}
              </Notice>
            )}
          </div>
        </section>

        <section aria-labelledby="rs-alert-history-h">
          <h3 className="rs-alerts-section-title" id="rs-alert-history-h">Action history</h3>
          <ActionHistory state={history} onRetry={loadHistory} />
        </section>
      </div>
    </Panel>
  )
}

// ── Page ───────────────────────────────────────────────────────────────────
function Segment({ label, options, value, onChange }) {
  return (
    <div className="rs-alerts-filter">
      <span className="rs-label" id={`seg-${label}`}>{label}</span>
      <div className="rs-segment" role="group" aria-labelledby={`seg-${label}`}>
        {options.map((o) => (
          <button key={o.value} type="button" aria-pressed={value === o.value} onClick={() => onChange(o.value)}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  )
}

const STATUS_OPTIONS = [{ value: '', label: 'All' }, ...ALERT_STATUSES.map((s) => ({ value: s, label: s }))]
const CATEGORY_OPTIONS = [{ value: '', label: 'All' }, { value: 'High', label: 'High' }, { value: 'Critical', label: 'Critical' }]

export default function Alerts() {
  const [status, setStatus] = useState('')
  const [category, setCategory] = useState('')
  const [offset, setOffset] = useState(0)
  const [page, setPage] = useState({ items: [], total: null })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [selected, setSelected] = useState(null)
  const [goneId, setGoneId] = useState(null)
  const [locationsById, setLocationsById] = useState(null)
  const [lastLoaded, setLastLoaded] = useState(null)
  const requestRef = useRef(0)
  const [params, setParams] = useSearchParams()
  const linkedId = params.get('alert')
  const linkedRef = useRef(linkedId)
  linkedRef.current = linkedId

  // A link from a record opens its own alert, also when that alert is not on this page of the list.
  useEffect(() => {
    if (!linkedId) return undefined
    let cancelled = false
    setSelected(null)
    setGoneId(null)
    fetchAlert(linkedId)
      .then((a) => { if (!cancelled && a && a.id) setSelected(a) })
      .catch((err) => { if (!cancelled && err && err.status === 404) setGoneId(linkedId) })
    return () => { cancelled = true }
  }, [linkedId])

  const load = useCallback(async ({ quiet = false } = {}) => {
    const reqId = ++requestRef.current
    if (!quiet) setLoading(true)
    try {
      const data = await fetchAlerts({ limit: PAGE_SIZE, offset, status: status || undefined, category: category || undefined })
      if (reqId !== requestRef.current) return
      const items = Array.isArray(data && data.items) ? data.items : []
      const total = typeof (data && data.total) === 'number' ? data.total : null
      if (items.length === 0 && offset > 0 && total !== null && total > 0) {
        setOffset(Math.max(0, Math.floor((total - 1) / PAGE_SIZE) * PAGE_SIZE))
        return
      }
      setPage({ items, total })
      setError(null)
      setLastLoaded(new Date().toISOString())
      setSelected((prev) => {
        if (prev) {
          const fresh = items.find((a) => a.id === prev.id)
          return fresh || prev
        }
        return linkedRef.current ? null : (items[0] || null)
      })
    } catch (err) {
      if (reqId !== requestRef.current) return
      if (!quiet) setError(err)
      return false
    } finally {
      if (reqId === requestRef.current) setLoading(false)
    }
  }, [offset, status, category])

  useEffect(() => { load() }, [load])

  // Quiet refresh every 30 s while the tab is visible. Not a live feed: alerts have no socket event.
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') load({ quiet: true })
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [load])

  useEffect(() => {
    let cancelled = false
    fetchLocations()
      .then((data) => {
        if (cancelled) return
        const list = Array.isArray(data && data.locations) ? data.locations : []
        setLocationsById(new Map(list.map((l) => [l.id, l])))
      })
      .catch(() => { if (!cancelled) setLocationsById(new Map()) })
    return () => { cancelled = true }
  }, [])

  const changeFilter = (setter) => (value) => {
    setter(value)
    setOffset(0)
    setSelected(null) // the open alert may not match the new filter; the first match opens instead
    setGoneId(null)
    if (linkedId) setParams({}, { replace: true })
  }

  const onUpdated = useCallback((alert) => {
    setPage((p) => ({ ...p, items: p.items.map((a) => (a.id === alert.id ? alert : a)) }))
    setSelected((prev) => (prev && prev.id === alert.id ? alert : prev))
  }, [])

  const onGone = useCallback((id) => {
    setGoneId(id)
    setPage((p) => ({ ...p, items: p.items.filter((a) => a.id !== id) }))
    setSelected((prev) => (prev && prev.id === id ? null : prev))
  }, [])

  // On narrow screens the open alert is below the list, so a linked alert is scrolled into view once.
  const linkedShown = Boolean(linkedId && selected && selected.id === linkedId && page.items.length > 0)
  useEffect(() => {
    if (linkedShown) document.getElementById('rs-alert-detail')?.scrollIntoView?.({ block: 'nearest' })
  }, [linkedShown])

  const filtered = status !== '' || category !== ''
  const { items, total } = page
  const from = items.length ? offset + 1 : 0
  const to = offset + items.length
  const hasNext = total !== null && to < total

  const listBody = useMemo(() => {
    if (loading && items.length === 0) {
      return (
        <ul className="rs-alerts-list" aria-busy="true" aria-label="Loading alerts">
          {Array.from({ length: 5 }, (_, i) => (
            <li key={i} className="rs-alerts-skel"><span className="rs-skeleton" style={{ width: '40%' }} /><span className="rs-skeleton" style={{ width: '70%' }} /></li>
          ))}
        </ul>
      )
    }
    return null
  }, [loading, items.length])

  let content
  if (error && items.length === 0) {
    content = (
      <Panel>
        <ErrorState
          title="Alerts could not be loaded"
          message={errorMessage(error, { fallback: 'The alert list could not be loaded.' })}
          onRetry={error.status === 401 ? undefined : () => load()}
        />
        {error.status === 401 && <p style={{ textAlign: 'center', margin: 0, paddingBottom: 'var(--rs-s6)' }}><Link to="/login" className="rs-btn rs-btn--primary">Log in</Link></p>}
      </Panel>
    )
  } else if (!loading && items.length === 0) {
    content = (
      <Panel>
        {filtered ? (
          <EmptyState
            title="No alerts match these filters"
            action={<button type="button" className="rs-btn" onClick={() => { setStatus(''); setCategory(''); setOffset(0) }}>Clear filters</button>}
          >
            Try another status or category.
          </EmptyState>
        ) : (
          <EmptyState title="No open alerts">
            Alerts are created only when a saved assessment has a High or Critical Provisional Risk Index.
            Run an analysis with a location to create an assessment.
          </EmptyState>
        )}
      </Panel>
    )
  } else {
    content = (
      <div className="rs-alerts-layout">
        <Panel
          title="Alerts"
          subtitle={total === null ? undefined : `${from}–${to} of ${total}${filtered ? ' matching' : ''}`}
          icon="bell"
          flush
          className="rs-alerts-listpanel"
          footer={(
            <nav className="rs-row rs-alerts-pager" aria-label="Alert pages">
              <button type="button" className="rs-btn rs-btn--sm" disabled={loading || offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>
                <Icon name="chevronLeft" /> Previous
              </button>
              <span className="rs-small rs-muted">Page {Math.floor(offset / PAGE_SIZE) + 1}{total !== null ? ` of ${Math.max(1, Math.ceil(total / PAGE_SIZE))}` : ''}</span>
              <button type="button" className="rs-btn rs-btn--sm" disabled={loading || !hasNext} onClick={() => setOffset(offset + PAGE_SIZE)}>
                Next <Icon name="chevronRight" />
              </button>
            </nav>
          )}
        >
          {listBody || (
            <ul className="rs-alerts-list" aria-busy={loading ? 'true' : undefined}>
              {items.map((a) => {
                const isSel = selected && selected.id === a.id
                return (
                  <li key={a.id}>
                    <button
                      type="button"
                      className={cx('rs-alerts-item', isSel && 'is-selected', a.category === 'Critical' ? 'is-critical' : a.category === 'High' ? 'is-high' : '')}
                      aria-current={isSel ? 'true' : undefined}
                      aria-controls="rs-alert-detail"
                      onClick={() => { setSelected(a); setGoneId(null); if (linkedId) setParams({}, { replace: true }) }}
                    >
                      <span className="rs-alerts-item__lane" aria-hidden="true" />
                      <span className="rs-alerts-item__main">
                        <span className="rs-row" style={{ gap: 'var(--rs-s2)' }}>
                          <RiskBadge category={a.category} />
                          <AlertStatusBadge status={a.status} />
                          {storedScore(a) !== null && <span className="rs-small">Score {formatNumber(storedScore(a), 0)}</span>}
                        </span>
                        <span className="rs-alerts-item__loc">
                          {isMissing(a.location_id) ? 'No location recorded' : locationLabel(a.location_id, locationsById)}
                        </span>
                      </span>
                      <span className="rs-alerts-item__time">
                        <time dateTime={a.created_at} title={formatDateTime(a.created_at)}>{formatRelative(a.created_at)}</time>
                        <span className="rs-alerts-mono">{shortId(a.id)}</span>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          {error && items.length > 0 && (
            <div style={{ padding: 'var(--rs-s4)' }}>
              <Notice tone="warn">The latest refresh failed: {errorMessage(error)}</Notice>
            </div>
          )}
        </Panel>

        <div className="rs-alerts-detailcol">
          {selected ? (
            <AlertDetail
              key={selected.id}
              alert={selected}
              locationsById={locationsById}
              onUpdated={onUpdated}
              onGone={onGone}
            />
          ) : (
            <Panel>
              {goneId ? (
                <EmptyState title="Alert no longer exists" compact>The selected alert was not found on the server.</EmptyState>
              ) : (
                <EmptyState title="Select an alert" compact>Choose an alert from the list to see its details and actions.</EmptyState>
              )}
            </Panel>
          )}
        </div>
      </div>
    )
  }

  return (
    <>
      <PageHeader
        eyebrow="Operator alerts"
        title="Alerts"
        subtitle="High and Critical risk alerts to review."
        actions={(
          <RefreshButton onRefresh={() => load()} label="Refresh the alert list" />
        )}
      >
        <p className="rs-small rs-muted" style={{ margin: 'var(--rs-s2) 0 0' }}>
          {lastLoaded ? `Updated ${formatDateTime(lastLoaded, { withSeconds: true })}` : 'Loading…'}
        </p>
      </PageHeader>

      <Panel className="rs-alerts-filters" as="div">
        <div className="rs-row rs-alerts-filterbar">
          <Segment label="Status" options={STATUS_OPTIONS} value={status} onChange={changeFilter(setStatus)} />
          <Segment label="Category" options={CATEGORY_OPTIONS} value={category} onChange={changeFilter(setCategory)} />
        </div>
      </Panel>

      {content}
    </>
  )
}
