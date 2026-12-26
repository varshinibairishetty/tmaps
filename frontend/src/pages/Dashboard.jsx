// src/pages/Dashboard.jsx
//
// Command Center (T6.4). Real data only:
//   - /api/locations + /api/assessments?location_id&limit=1&demo=false → RiskMap (latest observed assessment per location)
//   - /api/risk/location/:id                              → LiveConditions (real weather and road speed)
//   - /api/analyses?limit=6                                → activity feed and the analyses total
//   - /api/alerts?status=New|Under Review|Escalated        → open alerts feed and the open-alert totals
//   - /api/assessments?limit=100&demo=false                → Provisional Risk Index trend (observed only)
//   - /api/assessments/summary                             → saved total (observed) and "Assessments by category"
//   - socket 'analysis_job_updated'                        → refetch jobs; refetch risk/alerts/trend/summary on success
// Every indicator is an API total or a count over API data, with a one-line definition. Missing data is
// shown as missing. A failed refresh keeps the last loaded data and says "Last updated … — refresh failed".
// The hero backdrop is decorative and never implies live footage.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useAuth } from '../context/AuthContext.jsx'
import socket from '../services/socket.js'
import {
  fetchAnalyses, fetchAlerts, fetchAssessments, fetchAssessmentSummary,
} from '../services/api.js'
import { Panel, RoadBackdrop, LoadingState, ErrorState, Notice } from '../components/ui/primitives.jsx'
import Icon from '../components/ui/Icon.jsx'
import RiskMap from '../components/dashboard/RiskMap.jsx'
import RiskTrendChart from '../components/dashboard/RiskTrendChart.jsx'
import ActivityPanel from '../components/dashboard/ActivityPanel.jsx'
import AlertsPanel from '../components/dashboard/AlertsPanel.jsx'
import LiveConditions from '../components/dashboard/LiveConditions.jsx'
import { loadLocationRisk, indexLocations, errorMessage, locationStatus, STATUS_LOOKUP_FAILED } from '../components/dashboard/riskData.js'
import { formatNumber, formatDateTime } from '../utils/format.js'
import '../styles/pages/dashboard.css'

const OPEN_ALERT_STATUSES = ['New', 'Under Review', 'Escalated']
const FEED_SIZE = 6
const TREND_PAGE = 100
const ACTIVE_JOB_REFRESH_MS = 10000

// Numbers only. Anything else (missing, non-finite, text) is missing, never 0.
function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

// Shown next to a count or panel when its last refresh failed after data had loaded.
function staleText(state) {
  return state && state.error && state.updatedAt
    ? `Last updated ${formatDateTime(state.updatedAt)} — refresh failed`
    : null
}

function greetingFor(date) {
  const h = date.getHours()
  if (h < 12) return 'Good morning'
  if (h < 17) return 'Good afternoon'
  return 'Good evening'
}

// The clock only re-renders the hero once a minute.
function useMinuteClock() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 30000)
    return () => clearInterval(id)
  }, [])
  return now
}

function Indicator({ label, value, note, stale, definition, loading, icon }) {
  const missing = value === null || value === undefined
  return (
    <div className="rs-dashboard-indicator">
      <span className="rs-metric__label"><Icon name={icon} size={14} />{label}</span>
      {loading ? (
        <span className="rs-skeleton rs-dashboard-indicator__skeleton" aria-hidden="true" />
      ) : (
        <span className={missing ? 'rs-metric__value rs-metric__value--missing' : 'rs-metric__value'}>
          {missing ? 'Unavailable' : formatNumber(value)}
        </span>
      )}
      {note && !loading && <span className="rs-dashboard-indicator__note">{note}</span>}
      {stale && !loading && <span className="rs-dashboard-indicator__note rs-error-text" role="status">{stale}</span>}
      <span className="rs-metric__note">{definition}</span>
    </div>
  )
}

export default function Dashboard() {
  const { user } = useAuth()
  const now = useMinuteClock()
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  // ── Locations + latest assessment per location ─────────────────────────
  const [risk, setRisk] = useState({ locations: [], latest: new Map(), loading: true, error: null, updatedAt: null })
  const loadRisk = useCallback(async () => {
    try {
      const data = await loadLocationRisk()
      if (alive.current) setRisk({ ...data, loading: false, error: null, updatedAt: new Date() })
    } catch (err) {
      if (alive.current) setRisk((r) => ({ ...r, loading: false, error: err }))
    }
  }, [])

  // ── Analysis jobs ─────────────────────────────────────────────────────
  const [jobs, setJobs] = useState({ items: [], total: null, loading: true, error: null, updatedAt: null })
  const loadJobs = useCallback(async () => {
    try {
      const page = await fetchAnalyses({ limit: FEED_SIZE, offset: 0 })
      if (alive.current) {
        setJobs({
          items: Array.isArray(page?.items) ? page.items : [],
          total: typeof page?.total === 'number' ? page.total : null,
          loading: false,
          error: null,
          updatedAt: new Date(),
        })
      }
    } catch (err) {
      if (alive.current) setJobs((j) => ({ ...j, loading: false, error: err }))
    }
  }, [])

  // ── Open alerts (one call per open status; the totals come from the API) ──
  // All three calls must succeed: a partial sum would be a wrong total, so one failure makes the total Unavailable.
  const [alerts, setAlerts] = useState({ items: [], totals: null, loading: true, error: null, updatedAt: null })
  const loadAlerts = useCallback(async () => {
    try {
      const pages = await Promise.all(OPEN_ALERT_STATUSES.map((status) => fetchAlerts({ status, limit: FEED_SIZE, offset: 0 })))
      const totals = {}
      const merged = []
      pages.forEach((page, i) => {
        totals[OPEN_ALERT_STATUSES[i]] = typeof page?.total === 'number' ? page.total : null
        if (Array.isArray(page?.items)) merged.push(...page.items)
      })
      merged.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      if (alive.current) setAlerts({ items: merged.slice(0, FEED_SIZE), totals, loading: false, error: null, updatedAt: new Date() })
    } catch (err) {
      if (alive.current) setAlerts((a) => ({ ...a, loading: false, error: err }))
    }
  }, [])

  // ── Saved assessments (observed only, for the trend) ───────────────────
  const [assess, setAssess] = useState({ items: [], total: null, loading: true, error: null, updatedAt: null })
  const loadAssessments = useCallback(async () => {
    try {
      const page = await fetchAssessments({ limit: TREND_PAGE, offset: 0, demo: false })
      if (alive.current) {
        setAssess({
          items: Array.isArray(page?.items) ? page.items : [],
          total: typeof page?.total === 'number' ? page.total : null,
          loading: false,
          error: null,
          updatedAt: new Date(),
        })
      }
    } catch (err) {
      if (alive.current) setAssess((a) => ({ ...a, loading: false, error: err }))
    }
  }, [])

  // ── Assessment category summary (observed totals; demo counted separately, D59) ──
  const [summary, setSummary] = useState({ data: null, loading: true, error: null, updatedAt: null })
  const loadSummary = useCallback(async () => {
    try {
      const data = await fetchAssessmentSummary()
      if (alive.current) setSummary({ data, loading: false, error: null, updatedAt: new Date() })
    } catch (err) {
      if (alive.current) setSummary((s) => ({ ...s, loading: false, error: err }))
    }
  }, [])

  const loadAll = useCallback(() => {
    loadRisk()
    loadJobs()
    loadAlerts()
    loadAssessments()
    loadSummary()
  }, [loadRisk, loadJobs, loadAlerts, loadAssessments, loadSummary])

  useEffect(() => { loadAll() }, [loadAll])

  // Live job updates: refetch the feed; a finished job can add an assessment and an alert, so refetch those too.
  useEffect(() => {
    let jobTimer = null
    let dataTimer = null
    const onJobUpdated = (payload) => {
      clearTimeout(jobTimer)
      jobTimer = setTimeout(loadJobs, 250)
      if (payload && (payload.status === 'succeeded' || payload.status === 'failed')) {
        clearTimeout(dataTimer)
        dataTimer = setTimeout(() => { loadRisk(); loadAlerts(); loadAssessments(); loadSummary() }, 400)
      }
    }
    socket.on('analysis_job_updated', onJobUpdated)
    return () => {
      socket.off('analysis_job_updated', onJobUpdated)
      clearTimeout(jobTimer)
      clearTimeout(dataTimer)
    }
  }, [loadJobs, loadRisk, loadAlerts, loadAssessments, loadSummary])

  // Backup refresh while a visible job is queued or running (in case a socket event is missed).
  const hasActiveJob = jobs.items.some((j) => j.status === 'queued' || j.status === 'running')
  useEffect(() => {
    if (!hasActiveJob) return undefined
    const id = setInterval(loadJobs, ACTIVE_JOB_REFRESH_MS)
    return () => clearInterval(id)
  }, [hasActiveJob, loadJobs])

  const locationsById = useMemo(() => indexLocations(risk.locations), [risk.locations])

  // Indicators: API totals only. Saved total = observed total from the summary.
  const observedSavedTotal = numberOrNull(summary.data?.all_saved?.observed?.total)
  const openTotals = alerts.totals
  const openAlertTotal = openTotals && OPEN_ALERT_STATUSES.every((s) => typeof openTotals[s] === 'number')
    ? OPEN_ALERT_STATUSES.reduce((n, s) => n + openTotals[s], 0)
    : null
  const anyLookupFailed = risk.locations.some((l) => locationStatus(risk.latest.get(l.id)) === STATUS_LOOKUP_FAILED)
  const assessedCount = risk.error || anyLookupFailed
    ? null
    : risk.locations.filter((l) => {
      const e = risk.latest.get(l.id)
      return e && e.assessment
    }).length

  const firstName = typeof user?.name === 'string' && user.name.trim() !== '' ? user.name.trim().split(/\s+/)[0] : null
  const dateText = now.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  const timeText = now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })

  return (
    <>
      {/* ── Hero ─────────────────────────────────────────────────────── */}
      <section className="rs-hero rs-enter rs-dashboard-hero" aria-labelledby="rs-dashboard-title">
        <RoadBackdrop />
        <div className="rs-dashboard-hero__inner">
          <div>
            <span className="rs-eyebrow">RoadSense AI · Hyderabad</span>
            <h1 className="rs-hero__title" id="rs-dashboard-title">Command <em>Center</em></h1>
            <p className="rs-dashboard-hero__greeting">
              {greetingFor(now)}{firstName ? `, ${firstName}` : ''}.{' '}
              <span className="rs-muted">
                <time dateTime={now.toISOString()}>{dateText} · {timeText}</time>
              </span>
            </p>
          </div>
          <nav className="rs-dashboard-hero__actions" aria-label="Quick actions">
            <Link className="rs-btn rs-btn--primary" to="/analyses"><Icon name="upload" size={16} /> Analyse a video</Link>
            <Link className="rs-btn" to="/alerts"><Icon name="alert" size={16} /> Review alerts</Link>
            <Link className="rs-btn rs-btn--ghost" to="/live-map"><Icon name="map" size={16} /> Open traffic map</Link>
          </nav>
        </div>
      </section>

      {/* ── Indicators (API totals only) ─────────────────────────────── */}
      <section className="rs-panel rs-dashboard-indicators" aria-label="Key indicators">
        <Indicator
          icon="analyses" label="Analyses" loading={jobs.loading} value={jobs.total}
          stale={staleText(jobs)}
          definition="Videos you have uploaded for analysis."
        />
        <Indicator
          icon="alert" label="Open alerts" loading={alerts.loading} value={openAlertTotal}
          note={openTotals && openAlertTotal !== null ? `New ${openTotals.New} · Under Review ${openTotals['Under Review']} · Escalated ${openTotals.Escalated}` : null}
          stale={staleText(alerts)}
          definition="Alerts from High/Critical assessments not yet resolved or dismissed."
        />
        <Indicator
          icon="shield" label="Videos with a risk score" loading={summary.loading} value={observedSavedTotal}
          stale={staleText(summary)}
          definition="Risk results saved from your uploaded videos."
        />
        <Indicator
          icon="pin" label="Locations with a result" loading={risk.loading} value={assessedCount}
          note={assessedCount !== null ? `of ${risk.locations.length} location${risk.locations.length === 1 ? '' : 's'}` : null}
          stale={staleText(risk)}
          definition="Locations that have at least one analysed video."
        />
      </section>

      {/* ── Map (focal) + feeds ──────────────────────────────────────── */}
      <div className="rs-grid rs-grid--main">
        <Panel
          id="rs-dashboard-map"
          title="Risk map"
          icon="map"
          subtitle="Latest risk level at each location"
          actions={<Link className="rs-btn rs-btn--ghost rs-btn--sm" to="/live-map">Full map <Icon name="arrowRight" size={14} /></Link>}
          flush
          className="rs-dashboard-mappanel"
        >
          {risk.loading && risk.locations.length === 0 ? (
            <LoadingState label="Loading locations and assessments…" />
          ) : risk.error && risk.locations.length === 0 ? (
            <ErrorState title="Locations could not be loaded" message={errorMessage(risk.error)} onRetry={loadRisk} />
          ) : (
            <div className="rs-dashboard-mapwrap">
              {risk.error && (
                <Notice tone="warn">
                  Last updated {formatDateTime(risk.updatedAt)} — refresh failed. {errorMessage(risk.error)} Showing the last loaded data.
                </Notice>
              )}
              <RiskMap locations={risk.locations} latest={risk.latest} height={460} />
            </div>
          )}
        </Panel>

        <div className="rs-stack rs-dashboard-side">
          <AlertsPanel
            alerts={alerts.items} openTotal={openAlertTotal} loading={alerts.loading}
            error={alerts.error} onRetry={loadAlerts} locationsById={locationsById}
          />
          <ActivityPanel
            jobs={jobs.items} total={jobs.total} loading={jobs.loading}
            error={jobs.error} onRetry={loadJobs} locationsById={locationsById}
          />
        </div>
      </div>

      <LiveConditions locations={risk.locations} />

      {/* ── Trend, full width ─────────────────────────────────────────── */}
      <div className="rs-dashboard-trend">
        <Panel id="rs-dashboard-trend" title="Provisional Risk Index over time" icon="chart" subtitle="Risk score of each location over time">
          {assess.loading && assess.items.length === 0 ? (
            <LoadingState compact label="Loading saved assessments…" />
          ) : assess.error && assess.items.length === 0 ? (
            <ErrorState compact title="Assessments could not be loaded" message={errorMessage(assess.error)} onRetry={loadAssessments} />
          ) : (
            <>
              {assess.error && (
                <p className="rs-small rs-error-text" role="status" style={{ margin: '0 0 var(--rs-s3)' }}>
                  Last updated {formatDateTime(assess.updatedAt)} — refresh failed. {errorMessage(assess.error)} Showing the last loaded data.
                </p>
              )}
              <RiskTrendChart assessments={assess.items} total={assess.total} locationsById={locationsById} />
            </>
          )}
        </Panel>
      </div>
    </>
  )
}
