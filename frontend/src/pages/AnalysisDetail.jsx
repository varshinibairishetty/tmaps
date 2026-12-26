// src/pages/AnalysisDetail.jsx
//
// Analysis detail (T6.3). Two routes:
//   /analyses/:jobId             → GET /api/analyses/:id (job + result when finished)
//                                  + GET /api/assessments?analysis_job_id=:id&limit=1 (saved assessment, if any)
//   /assessments/:assessmentId   → GET /api/assessments/:id, then GET /api/analyses/:analysis_job_id
// Compact dashboard view (UI refinement, 2026-12-16): summary cards (risk, traffic, weather, accident history),
// the vehicle mix and a plain score breakdown. Technical run metrics, formulas and source lists stay in the API
// but are not shown. A genuine 0 is kept distinct from a missing input. Nothing is computed beyond display wording.
// Nothing is computed here: no score, category or indicator is derived in the browser.

import { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import { Link, useParams } from 'react-router-dom'
import { fetchAnalysis, fetchAssessments, fetchAssessment, fetchAlerts, fetchLocations } from '../services/api.js'
import socket from '../services/socket.js'
import Icon from '../components/ui/Icon.jsx'
import RefreshButton from '../components/ui/RefreshButton.jsx'
import OpenMeteoCredit from '../components/OpenMeteoCredit.jsx'
import {
  PageHeader, Panel, RiskBadge, JobStatusBadge, AlertStatusBadge, DemoBadge, UnverifiedBadge,
  EmptyState, LoadingState, ErrorState, Notice, JobLifecycle, cx,
} from '../components/ui/primitives.jsx'
import {
  formatDateTime, formatNumber, shortId, locationLabel, riskMeta, isMissing, MISSING, partialScoreText,
} from '../utils/format.js'
import '../styles/pages/analysis-detail.css'

const NETWORK_MESSAGE = 'Could not reach the server. Check that the backend is running.'
// The job is marked succeeded before the weather lookup and the assessment are saved, so for a short
// time after finishing an assessment may not exist yet. Re-check during this window only.
const ASSESSMENT_WAIT_MS = 90000
const ASSESSMENT_RECHECK_MS = 5000

const REASON_TEXT = {
  historical_context_not_available: 'No accident history is available for this location',
  ward_count_not_published: 'The accident study did not publish a crash count for this location\'s ward',
  no_location: 'No location was given for the video',
  weather_record_unavailable: 'No weather record was saved for this run',
  no_detection_result: 'No detection result',
  no_frames: 'No sampled frames in the result',
  latest_frame_vehicle_count_not_numeric: 'The latest frame’s detection count is not a number',
  latest_frame_vehicle_count_negative: 'The latest frame’s detection count is negative',
  rt_not_finite_or_out_of_range: 'The traffic sub-index is out of range',
  provider_semantics_unverified: 'Provider meaning of this value is unverified',
}

function reasonText(reason) {
  if (isMissing(reason)) return MISSING
  if (typeof reason !== 'string') {
    if (reason && typeof reason.reason === 'string') return reasonText(reason.reason)
    return JSON.stringify(reason)
  }
  if (REASON_TEXT[reason]) return REASON_TEXT[reason]
  const text = reason.replace(/_/g, ' ')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** Why weather is missing from a score, in plain words. Uses only what was saved for the run. */
function missingWeatherText(assessment, weather, reasons) {
  const saved = [...reasons, ...(weather && Array.isArray(weather.missing_inputs) ? weather.missing_inputs : [])]
    .filter((r) => typeof r === 'string')
  const has = (pattern) => saved.some((r) => pattern.test(r))
  if (has(/^no_location$/)) return 'No location was given for the video.'
  if (weather && Date.parse(weather.requested_time) > Date.parse(assessment.created_at)) {
    return 'The recording date was in the future, so there is no weather for it.'
  }
  if (has(/: (timeout|fetch_failed|http_status_(429|5\d\d))$/)) return 'The weather service was not available when this video was analysed.'
  if (has(/^visibility: not_provided_by_source$/)) {
    return 'The weather service has no visibility records for a recording this old, so weather cannot be scored.'
  }
  return 'No complete weather record was found for the recording time.'
}

const CLASS_ORDER = ['car', 'motorcycle', 'bus', 'truck']

function describeError(err, fallback) {
  if (err instanceof TypeError) return NETWORK_MESSAGE
  return (err && err.message) || fallback
}

function isIndicator(obj) {
  return obj && typeof obj === 'object' && 'value' in obj
}

// ── Score dial (backend score and category only) ─────────────────────────────
function ScoreDial({ score, category }) {
  const meta = riskMeta(category)
  const hasScore = typeof score === 'number' && Number.isFinite(score)
  const r = 70
  const c = 2 * Math.PI * r
  const clamped = hasScore ? Math.max(0, Math.min(100, score)) : 0
  return (
    <div
      className="rs-dial rs-detail-dial"
      role="img"
      aria-label={hasScore ? `Provisional Risk Index ${score} of 100, category ${meta.label}` : 'Provisional Risk Index: insufficient data, no score'}
    >
      <svg viewBox="0 0 168 168" aria-hidden="true" focusable="false">
        <circle cx="84" cy="84" r={r} fill="none" stroke="var(--rs-surface-3)" strokeWidth="12" />
        {!hasScore && (
          <circle cx="84" cy="84" r={r} fill="none" stroke="var(--rs-risk-none)" strokeOpacity="0.5" strokeWidth="2" strokeDasharray="4 7" />
        )}
        {hasScore && (
          <circle
            cx="84" cy="84" r={r} fill="none"
            stroke={meta.color} strokeWidth="12" strokeLinecap="round"
            strokeDasharray={c} strokeDashoffset={c * (1 - clamped / 100)}
            className="rs-detail-dial__arc"
          />
        )}
      </svg>
      <div className="rs-dial__center">
        <span className="rs-dial__value" style={{ color: hasScore ? meta.color : 'var(--rs-grey)' }}>{hasScore ? score : MISSING}</span>
        <span className="rs-dial__unit">{hasScore ? 'of 100' : 'Insufficient data'}</span>
      </div>
    </div>
  )
}

// ── Page ─────────────────────────────────────────────────────────────────────
export default function AnalysisDetail() {
  const { jobId, assessmentId } = useParams()
  const byAssessment = typeof assessmentId === 'string' && assessmentId !== ''

  const aliveRef = useRef(true)
  const requestIdRef = useRef(0)

  const [job, setJob] = useState(null)
  const [assessment, setAssessment] = useState(undefined) // undefined: not loaded; null: none saved
  const [assessmentError, setAssessmentError] = useState(null)
  const [alert, setAlert] = useState(null)
  const [locations, setLocations] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null) // { kind: 'auth' | 'notfound' | 'other', message, what }
  const [refreshing, setRefreshing] = useState(false)

  const locationById = useMemo(() => new Map(locations.map((loc) => [loc.id, loc])), [locations])

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  // Registry labels only; a failure just leaves the raw id on screen.
  useEffect(() => {
    fetchLocations()
      .then((res) => {
        if (aliveRef.current && res && Array.isArray(res.locations)) setLocations(res.locations)
      })
      .catch(() => {})
  }, [])

  const load = useCallback(async ({ quiet = false } = {}) => {
    const requestId = ++requestIdRef.current
    const current = () => aliveRef.current && requestId === requestIdRef.current
    if (quiet) setRefreshing(true)
    else {
      setLoading(true)
      setError(null)
    }
    try {
      let nextAssessment
      let nextJob
      let nextAssessmentError = null
      if (byAssessment) {
        try {
          nextAssessment = await fetchAssessment(assessmentId)
        } catch (err) {
          err.what = 'assessment'
          throw err
        }
        if (!nextAssessment || typeof nextAssessment.analysis_job_id !== 'string') {
          throw new Error('Unexpected response from the server (assessment).')
        }
        try {
          nextJob = await fetchAnalysis(nextAssessment.analysis_job_id)
        } catch (err) {
          err.what = 'analysis'
          throw err
        }
      } else {
        try {
          nextJob = await fetchAnalysis(jobId)
        } catch (err) {
          err.what = 'analysis'
          throw err
        }
        try {
          const page = await fetchAssessments({ analysis_job_id: jobId, limit: 1 })
          nextAssessment = page && Array.isArray(page.items) && page.items.length > 0 ? page.items[0] : null
        } catch (err) {
          if (err.status === 401) throw err
          nextAssessment = null
          nextAssessmentError = describeError(err, 'Could not load the assessment.')
        }
      }
      if (!nextJob || typeof nextJob.id !== 'string') {
        throw new Error('Unexpected response from the server (analysis).')
      }

      let nextAlert = null
      if (nextAssessment && typeof nextAssessment.id === 'string') {
        try {
          const alerts = await fetchAlerts({ assessment_id: nextAssessment.id, limit: 1 })
          nextAlert = alerts && Array.isArray(alerts.items) && alerts.items.length > 0 ? alerts.items[0] : null
        } catch {
          nextAlert = null // optional link only; the page works without it
        }
      }

      if (!current()) return
      setJob(nextJob)
      setAssessment(nextAssessment)
      setAssessmentError(nextAssessmentError)
      setAlert(nextAlert)
      setError(null)
    } catch (err) {
      if (!current()) return
      if (err && err.status === 401) setError({ kind: 'auth' })
      else if (err && err.status === 404) setError({ kind: 'notfound', what: err.what })
      else setError({ kind: 'other', message: describeError(err, 'Could not load this analysis.') })
      return false
    } finally {
      if (current()) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [byAssessment, assessmentId, jobId])

  useEffect(() => {
    setJob(null)
    setAssessment(undefined)
    setAlert(null)
    load()
  }, [load])

  const status = job ? job.status : null
  const loadedJobId = job ? job.id : null
  const active = status === 'queued' || status === 'running'

  // Live status for this job while it is queued or running. The shared socket is never disconnected.
  useEffect(() => {
    if (!loadedJobId || !active) return undefined
    const id = loadedJobId
    socket.connect()
    const onUpdate = (payload) => {
      if (payload && payload.job_id === id) load({ quiet: true })
    }
    socket.on('analysis_job_updated', onUpdate)
    return () => {
      socket.off('analysis_job_updated', onUpdate)
    }
  }, [loadedJobId, active, load])

  // Just finished, no assessment yet: it may still be in the weather / assessment step. Re-check briefly.
  const finishedMs = job && job.finished_at ? new Date(job.finished_at).getTime() : NaN
  const awaitingAssessment =
    status === 'succeeded' && assessment === null && !assessmentError &&
    Number.isFinite(finishedMs) && Date.now() - finishedMs < ASSESSMENT_WAIT_MS
  useEffect(() => {
    if (!awaitingAssessment) return undefined
    const timer = setTimeout(() => load({ quiet: true }), ASSESSMENT_RECHECK_MS)
    return () => clearTimeout(timer)
  }, [awaitingAssessment, load, job, assessment])

  const backAction = (
    <Link to="/analyses" className="rs-btn rs-btn--ghost">
      <Icon name="chevronLeft" /> All analyses
    </Link>
  )

  // ── Page-level states ──────────────────────────────────────────────────────
  if (loading && !job) {
    return (
      <>
        <PageHeader eyebrow="Video analysis" title={byAssessment ? 'Assessment' : 'Analysis'} actions={backAction} />
        <LoadingState label={byAssessment ? 'Loading the assessment…' : 'Loading the analysis…'} />
      </>
    )
  }

  if (error && error.kind === 'auth') {
    return (
      <>
        <PageHeader eyebrow="Video analysis" title={byAssessment ? 'Assessment' : 'Analysis'} actions={backAction} />
        <Notice tone="warn" title="Please log in">
          Your session has ended. <Link to="/login">Log in again</Link> to view this analysis.
        </Notice>
      </>
    )
  }

  if (error && error.kind === 'notfound') {
    const what = error.what === 'assessment' ? 'assessment' : 'analysis'
    return (
      <>
        <PageHeader eyebrow="Video analysis" title={`No such ${what}`} actions={backAction} />
        <Panel>
          <EmptyState
            title={`This ${what} was not found`}
            action={<Link to="/analyses" className="rs-btn">Back to analyses</Link>}
          >
            The link may be wrong, or the record no longer exists.
          </EmptyState>
        </Panel>
      </>
    )
  }

  if (error && !job) {
    return (
      <>
        <PageHeader eyebrow="Video analysis" title={byAssessment ? 'Assessment' : 'Analysis'} actions={backAction} />
        <Panel>
          <ErrorState title="Could not load this analysis" message={error.message} onRetry={() => load()} />
        </Panel>
      </>
    )
  }

  if (!job) return null

  const video = job.video || {}
  const result = job.result && typeof job.result === 'object' ? job.result : null
  const loc = !isMissing(video.location_id) ? locationById.get(video.location_id) : null
  const locUnverified = !!loc && loc.verified !== true // not while the locations are still loading
  const placeName = isMissing(video.location_id)
    ? 'No location'
    : (loc && typeof loc.name === 'string' && loc.name !== '' ? loc.name : locationLabel(video.location_id, locationById))
  const done = status === 'succeeded' || status === 'failed'

  return (
    <div className="rs-detail">
      <PageHeader
        eyebrow={`Analysis ${shortId(job.id)}`}
        title={placeName}
        subtitle={
          <span className="rs-detail-meta">
            {locUnverified && <UnverifiedBadge />}
            <JobStatusBadge status={status} />
            <span>Recorded {formatDateTime(video.recorded_at)}</span>
            {!isMissing(video.original_filename) && <span className="rs-detail-meta__file" title={video.original_filename}>{video.original_filename}</span>}
          </span>
        }
        actions={
          <>
            <RefreshButton onRefresh={() => load({ quiet: true })} label="Refresh this analysis" />
            {backAction}
          </>
        }
      />

      {error && error.kind === 'other' && (
        <Notice tone="error" title="Refresh failed">{error.message}</Notice>
      )}

      {!done && (
        <Panel id="detail-job" title="Analysis in progress" icon="analyses" className="rs-detail-job">
          <div className="rs-detail-job__top" aria-live="polite">
            <JobLifecycle status={status} />
            {status === 'running' && <div className="rs-lane-progress" role="img" aria-label="The AI is processing the video" />}
          </div>
          <p className="rs-small rs-muted">This page updates when the status changes.</p>
        </Panel>
      )}

      {status === 'failed' && (
        <Notice tone="error" title="The analysis failed">
          {job.error_summary || 'No reason was recorded.'}
        </Notice>
      )}

      {done && (
        <AssessmentView
          status={status}
          result={result}
          assessment={assessment}
          assessmentError={assessmentError}
          awaiting={awaitingAssessment}
          alert={alert}
          onRecheck={() => load({ quiet: true })}
          refreshing={refreshing}
        />
      )}
    </div>
  )
}

// ── Helpers for the summary ──────────────────────────────────────────────────
const CLASS_LABEL = { car: 'Cars', motorcycle: 'Motorcycles', bus: 'Buses', truck: 'Trucks' }

// Vehicle mix (share of detections by type) from the AI result. Nothing is computed beyond percentages.
function vehicleMix(result) {
  const indicators = result && result.indicators && typeof result.indicators === 'object' ? result.indicators : null
  const mixInd = indicators && isIndicator(indicators.class_mix) ? indicators.class_mix : null
  const mix = mixInd && mixInd.value && typeof mixInd.value === 'object' ? mixInd.value : null
  if (!mix) return []
  return [...CLASS_ORDER.filter((k) => k in mix), ...Object.keys(mix).filter((k) => !CLASS_ORDER.includes(k))]
    .filter((k) => typeof mix[k] === 'number' && Number.isFinite(mix[k]))
    .map((k) => ({ key: k, name: CLASS_LABEL[k] || k, pct: Math.max(0, Math.min(100, mix[k] * 100)) }))
}

// Plain words for the traffic level T (0–100). The bands are the documented Rt tiers (Low 0–34,
// Medium 35–66, High 67–84, Critical 85–100; backend/config/riskConfig.js), only renamed for traffic.
function trafficWord(t) {
  if (typeof t !== 'number' || !Number.isFinite(t)) return null
  if (t >= 85) return 'Very heavy traffic'
  if (t >= 67) return 'Heavy traffic'
  if (t >= 35) return 'Moderate traffic'
  return 'Light traffic'
}

function SummaryCard({ icon, label, value, tone, children, testId }) {
  return (
    <div className={cx('rs-detail-card', tone && `rs-detail-card--${tone}`)} data-testid={testId}>
      <span className="rs-detail-card__label"><Icon name={icon} /> {label}</span>
      <span className="rs-detail-card__value">{value}</span>
      {children && <div className="rs-detail-card__body">{children}</div>}
    </div>
  )
}

// ── Main view: summary cards, vehicle mix, score breakdown ───────────────────
function AssessmentView({ status, result, assessment, assessmentError, awaiting, alert, onRecheck, refreshing }) {
  const mixRows = vehicleMix(result)
  const top = mixRows.length > 0 ? [...mixRows].sort((x, y) => y.pct - x.pct)[0] : null
  // A real 0 with no vehicle detections at all reads as "No vehicles detected", not "Light traffic".
  const trafficText = (t) => (t === 0 && !top ? 'No vehicles detected' : trafficWord(t))

  if (!assessment) {
    let title
    let text
    if (status === 'failed') {
      title = 'No risk assessment'
      text = 'An assessment is only created after a successful analysis.'
    } else if (assessmentError) {
      title = 'Could not load the assessment'
      text = assessmentError
    } else if (awaiting) {
      title = 'Preparing the assessment…'
      text = 'Looking up the weather and saving the result.'
    } else {
      title = 'No saved assessment for this analysis'
      text = 'The server did not save an assessment for this job.'
    }
    return (
      <Panel id="detail-assessment" title="Provisional Risk Index" icon="shield">
        <div aria-live="polite">
          <EmptyState
            compact
            title={title}
            action={status === 'succeeded' ? (
              <button type="button" className="rs-btn rs-btn--sm" onClick={onRecheck} disabled={refreshing}>
                <Icon name="refresh" /> Check again
              </button>
            ) : null}
          >
            {text}
          </EmptyState>
        </div>
      </Panel>
    )
  }

  const a = assessment
  const sources = a.sources && typeof a.sources === 'object' ? a.sources : {}
  const isDemo = sources.demo === true || sources.source === 'demo'
  const factors = Array.isArray(a.factors) ? a.factors : []
  const factorByKey = new Map(factors.filter((f) => f && typeof f.input === 'string').map((f) => [f.input, f]))
  const inputs = a.inputs && typeof a.inputs === 'object' ? a.inputs : {}
  const missing = Array.isArray(a.missing_inputs) ? a.missing_inputs : []
  const missingByKey = new Map(missing.filter((m) => m && typeof m.input === 'string').map((m) => [m.input, m]))
  const meta = riskMeta(a.category)
  const hasScore = typeof a.score === 'number' && Number.isFinite(a.score)

  const tFactor = factorByKey.get('T')
  const wFactor = factorByKey.get('W')
  const tValue = tFactor && typeof tFactor.value === 'number' ? tFactor.value : (typeof inputs.T === 'number' ? inputs.T : null)
  const wValue = wFactor && typeof wFactor.value === 'number' ? wFactor.value : null
  const wx = a.weather && typeof a.weather === 'object' ? a.weather : null
  const wxReadings = wx ? [
    { key: 'rain', label: 'Rainfall', value: wx.precipitation_mm, unit: 'mm' },
    { key: 'vis', label: 'Visibility', value: wx.visibility_km, unit: 'km' },
    { key: 'wind', label: 'Wind speed', value: wx.wind_speed_10m_kmh, unit: 'km/h' },
  ].filter((r) => typeof r.value === 'number') : []
  const wxAvailable = wFactor !== undefined && wValue !== null
  const wMissing = missingByKey.get('W')
  const wxReason = wxAvailable ? null : missingWeatherText(a, wx, wMissing && Array.isArray(wMissing.reasons) ? wMissing.reasons : [])
  // D94: new analyses use the weather at the time of analysis, so the card says which time it is from.
  const wxTime = wxReadings.length > 0 && wx.requested_time ? formatDateTime(wx.requested_time) : null
  // Says on the score itself which inputs are missing, so it is not compared with a full score.
  const scoreNote = partialScoreText(a)
  const reasonFor = (key) => {
    const m = missingByKey.get(key)
    return m && Array.isArray(m.reasons) && m.reasons.length > 0 ? m.reasons.map(reasonText).join('; ') : null
  }

  // Weather wording: a genuine 0 (weather available, no adverse condition) is different from missing weather.
  let wxValue
  let wxTone
  if (wxAvailable && wValue === 0) { wxValue = 'No adverse weather'; wxTone = 'ok' }
  else if (wxAvailable) { wxValue = 'Adverse weather'; wxTone = 'warn' }
  else { wxValue = 'Weather unavailable'; wxTone = 'muted' }

  // Accident history (D91): area level from ward statistics. Everything shown comes from the saved assessment.
  const hFactor = factorByKey.get('H')
  const hSource = sources.H && typeof sources.H === 'object' ? sources.H : {}
  const hWards = Array.isArray(hSource.wards) ? hSource.wards : []

  const breakdown = [
    {
      key: 'T',
      name: 'Traffic',
      used: !!tFactor,
      points: tFactor ? tFactor.contribution : null,
      detail: tFactor ? `${trafficText(tValue)} (level ${formatNumber(tValue, 0)} of 100)` : (reasonFor('T') || 'Not measured'),
    },
    {
      key: 'W',
      name: 'Weather',
      used: !!wFactor,
      points: wFactor ? wFactor.contribution : null,
      detail: wFactor
        ? (wValue === 0 ? 'No rain, good visibility and light wind, so nothing is added' : `Weather level ${formatNumber(wValue, 0)} of 100`)
        : 'Not included: weather unavailable',
    },
    {
      key: 'H',
      name: 'Accident history',
      used: !!hFactor,
      points: hFactor ? hFactor.contribution : null,
      detail: hFactor ? `Area level ${formatNumber(hFactor.value, 0)} of 100` : 'Not included: historical accident data unavailable',
    },
  ]

  return (
    <>
      <section className="rs-detail-cards" aria-label="Summary">
        {/* Risk */}
        <div className={cx('rs-detail-card', 'rs-detail-card--risk')} data-testid="card-risk">
          <ScoreDial score={hasScore ? a.score : null} category={a.category} />
          <div className="rs-detail-card__risk-text">
            <span className="rs-detail-card__label"><Icon name="shield" /> Risk</span>
            <RiskBadge category={a.category} size="lg" />
            {isDemo && <DemoBadge />}
            {scoreNote && <span className="rs-detail-card__note" data-testid="score-note">{scoreNote}</span>}
            {!meta.known && hasScore && <span className="rs-detail-card__note">Category “{String(a.category)}” as sent by the server.</span>}
          </div>
        </div>

        {/* Traffic */}
        <SummaryCard
          testId="card-traffic"
          icon="car"
          label="Traffic"
          value={tFactor ? trafficText(tValue) : 'Not measured'}
          tone={tFactor ? undefined : 'muted'}
        >
          {top ? <>Mostly {top.name.toLowerCase()} ({formatNumber(top.pct, 0)}%)</> : (tFactor ? 'In the sampled frames' : 'No traffic result')}
        </SummaryCard>

        {/* Weather */}
        <SummaryCard testId="card-weather" icon="weather" label="Weather" value={wxValue} tone={wxTone}>
          {wxReadings.length > 0 && (
            <dl className="rs-detail-wx">
              {wxReadings.map((r) => (
                <div key={r.key} title={r.key === 'vis' ? `Objects can generally be seen up to about ${formatNumber(r.value, 1)} km` : undefined}>
                  <dt>{r.label}</dt>
                  <dd>{formatNumber(r.value, 1)} {r.unit}</dd>
                </div>
              ))}
            </dl>
          )}
          {wxTime && <span className="rs-detail-card__note">Weather at this location on {wxTime}</span>}
          {wx && <OpenMeteoCredit provider={wx.provider} />}
          {!wxAvailable && <span>Not included in the score. {wxReason}</span>}
        </SummaryCard>

        {/* Accident history */}
        <SummaryCard
          testId="card-history"
          icon="history"
          label="Accident history"
          value={hFactor ? `Level ${formatNumber(hFactor.value, 0)} of 100` : 'Unavailable'}
          tone={hFactor ? undefined : 'muted'}
        >
          {hFactor ? (
            <>
              {hWards.length > 0 && (
                <dl className="rs-detail-wx">
                  {hWards.map((w) => (
                    <div key={w.ward_no}>
                      <dt>{w.name}</dt>
                      <dd>{w.exact ? w.count_min : `${w.count_min}–${w.count_max}`} fatal pedestrian crashes</dd>
                    </div>
                  ))}
                </dl>
              )}
            </>
          ) : 'Historical accident data unavailable'}
        </SummaryCard>
      </section>

      {alert && (
        <Notice tone="warn" title="Alert raised">
          <span className="rs-detail-alert">
            This assessment raised an alert <RiskBadge category={alert.category} /> <AlertStatusBadge status={alert.status} />{' '}
            <Link to={`/alerts?alert=${encodeURIComponent(alert.id)}`}>Open this alert</Link>
          </span>
        </Notice>
      )}

      <div className="rs-detail-grid">
        <Panel id="detail-detections" title="Vehicle mix" icon="car">
          {mixRows.length > 0 ? (
            <ul className="rs-detail-mix" aria-label="Share of vehicle detections by type">
              {mixRows.map((row) => (
                <li key={row.key} className="rs-detail-mix__row">
                  <span className="rs-detail-mix__name">{row.name}</span>
                  <span className="rs-detail-mix__bar" aria-hidden="true">
                    <span className="rs-detail-mix__fill" style={{ width: `${row.pct}%` }} />
                  </span>
                  <span className="rs-detail-mix__pct">{formatNumber(row.pct, 0)}%</span>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState compact title="No vehicles detected">
              The AI found no cars, motorcycles, buses or trucks in this video.
            </EmptyState>
          )}
        </Panel>

        <Panel id="detail-assessment" title="Score breakdown" icon="shield">
          {hasScore && factors.length > 0 && (
            <div className="rs-detail-stack" role="img" aria-label={`Score contributions: ${factors.map((f) => `${f.input} ${formatNumber(f.contribution, 1)}`).join(', ')}`}>
              {factors.map((f) => (
                <span
                  key={f.input}
                  className={cx('rs-detail-stack__seg', `rs-detail-stack__seg--${String(f.input).toLowerCase()}`)}
                  style={{ width: `${Math.max(0, Math.min(100, typeof f.contribution === 'number' ? f.contribution : 0))}%` }}
                />
              ))}
            </div>
          )}
          <ul className="rs-detail-break" aria-label="Score breakdown">
            {breakdown.map((row) => (
              <li key={row.key} className={cx('rs-detail-break__row', `rs-detail-factor--${row.key.toLowerCase()}`, !row.used && 'is-missing')}>
                <span className="rs-detail-factor__swatch" aria-hidden="true" />
                <span className="rs-detail-break__text">
                  <span className="rs-detail-break__name">{row.name}</span>
                  <span className="rs-detail-break__detail">{row.detail}</span>
                </span>
                <span className="rs-detail-break__pts">
                  {row.used ? `+${formatNumber(typeof row.points === 'number' ? row.points : 0, 1)}` : '—'}
                </span>
              </li>
            ))}
            {hasScore && (
              <li className="rs-detail-break__row rs-detail-break__total">
                <span className="rs-detail-break__text"><span className="rs-detail-break__name">Score</span></span>
                <span className="rs-detail-break__pts">{formatNumber(a.score, 0)} / 100</span>
              </li>
            )}
            {!hasScore && (
              <li className="rs-detail-break__row rs-detail-break__total">
                <span className="rs-detail-break__text"><span className="rs-detail-break__name">No score</span>
                  <span className="rs-detail-break__detail">Traffic from the video is needed for a score.</span></span>
                <span className="rs-detail-break__pts">—</span>
              </li>
            )}
          </ul>
        </Panel>
      </div>
    </>
  )
}
