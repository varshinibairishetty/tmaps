// src/pages/LiveMap.jsx
//
// Traffic Map (T6.6, partial). Registry locations (/api/locations) coloured by the latest saved
// assessment for each (/api/assessments?location_id&limit=1). The location list beside the map shows
// the same data and stays usable if map tiles fail. Filters by latest category (incl. Not assessed).
// No zones, no legacy scores, no historical accident points (no verified Hyderabad/Telangana dataset yet, T4.2).
// Refreshes after an 'analysis_job_updated' event reports a finished job (a new assessment may exist).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import socket from '../services/socket.js'
import {
  PageHeader, Panel, Notice, RiskBadge, PartialScoreNote, UnverifiedBadge, LoadingState, ErrorState, EmptyState,
} from '../components/ui/primitives.jsx'
import RefreshButton from '../components/ui/RefreshButton.jsx'
import RiskMap from '../components/dashboard/RiskMap.jsx'
import {
  loadLocationRisk, locationStatus, errorMessage, riskHex, NONE_HEX, STATUS_ORDER,
  STATUS_NOT_ASSESSED, STATUS_LOOKUP_FAILED, STATUS_INSUFFICIENT,
} from '../components/dashboard/riskData.js'
import { formatDateTime, formatRelative } from '../utils/format.js'
import '../styles/pages/map.css'

const ALL = 'All'

function Swatch({ status }) {
  const hollow = status === STATUS_NOT_ASSESSED || status === STATUS_LOOKUP_FAILED
  const color = status === STATUS_INSUFFICIENT || hollow ? NONE_HEX : riskHex(status)
  return <span className={hollow ? 'rs-livemap-swatch rs-livemap-swatch--hollow' : 'rs-livemap-swatch'} style={{ '--c': color }} aria-hidden="true" />
}

export default function LiveMap() {
  const [state, setState] = useState({ locations: [], latest: new Map(), loading: true, error: null, loadedAt: null })
  const [filter, setFilter] = useState(ALL)
  const [selectedId, setSelectedId] = useState(null)
  const alive = useRef(true)

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true }))
    try {
      const data = await loadLocationRisk()
      if (alive.current) setState({ ...data, loading: false, error: null, loadedAt: new Date().toISOString() })
    } catch (err) {
      if (alive.current) setState((s) => ({ ...s, loading: false, error: err }))
      return false
    }
  }, [])

  useEffect(() => {
    alive.current = true
    load()
    let timer = null
    const onJobUpdated = (payload) => {
      if (payload && (payload.status === 'succeeded' || payload.status === 'failed')) {
        clearTimeout(timer)
        timer = setTimeout(load, 400)
      }
    }
    socket.on('analysis_job_updated', onJobUpdated)
    return () => {
      alive.current = false
      clearTimeout(timer)
      socket.off('analysis_job_updated', onJobUpdated)
    }
  }, [load])

  const rows = useMemo(() => state.locations.map((loc) => {
    const entry = state.latest.get(loc.id)
    return { loc, entry, status: locationStatus(entry) }
  }), [state.locations, state.latest])

  const counts = useMemo(() => {
    const c = new Map()
    for (const r of rows) c.set(r.status, (c.has(r.status) ? c.get(r.status) : 0) + 1)
    return c
  }, [rows])

  // Filter options: every status that occurs, in a fixed order, plus "Not assessed" always.
  const options = useMemo(() => {
    const present = STATUS_ORDER.filter((s) => counts.has(s) || s === STATUS_NOT_ASSESSED)
    const extra = [...counts.keys()].filter((s) => !STATUS_ORDER.includes(s))
    return [ALL, ...present, ...extra]
  }, [counts])

  const visibleRows = filter === ALL ? rows : rows.filter((r) => r.status === filter)
  const visibleLocations = useMemo(() => visibleRows.map((r) => r.loc), [visibleRows])
  const effectiveSelected = visibleRows.some((r) => r.loc.id === selectedId) ? selectedId : null

  const lookupFailures = counts.has(STATUS_LOOKUP_FAILED) ? counts.get(STATUS_LOOKUP_FAILED) : 0

  return (
    <>
      <PageHeader
        eyebrow="Traffic map"
        title="Traffic Map"
        subtitle="Each location coloured by its latest risk level."
        actions={(
          <RefreshButton onRefresh={load} label="Refresh the traffic map" />
        )}
      >
        {state.loadedAt && (
          <p className="rs-small rs-muted" style={{ margin: 'var(--rs-s2) 0 0' }} aria-live="polite">
            Loaded {formatRelative(state.loadedAt)} ({formatDateTime(state.loadedAt, { withSeconds: true })})
          </p>
        )}
      </PageHeader>

      {state.error && state.locations.length > 0 && (
        <Notice tone="warn" title="Refresh failed">{errorMessage(state.error)} Showing the last loaded data.</Notice>
      )}
      {lookupFailures > 0 && (
        <Notice tone="warn" title="Some assessments could not be loaded">
          {lookupFailures} location{lookupFailures === 1 ? '' : 's'} show “Unavailable” because the latest assessment lookup failed.
        </Notice>
      )}

      {state.loading && state.locations.length === 0 ? (
        <Panel><LoadingState label="Loading locations and assessments…" /></Panel>
      ) : state.error && state.locations.length === 0 ? (
        <Panel><ErrorState title="Locations could not be loaded" message={errorMessage(state.error)} onRetry={load} /></Panel>
      ) : state.locations.length === 0 ? (
        <Panel><EmptyState title="No registry locations">The location registry is empty, so there is nothing to map.</EmptyState></Panel>
      ) : (
        <>
          <div className="rs-livemap-filters" role="group" aria-label="Filter locations by latest category">
            <span className="rs-label" id="rs-livemap-filter-label">Latest category</span>
            <div className="rs-segment" aria-labelledby="rs-livemap-filter-label">
              {options.map((opt) => (
                <button key={opt} type="button" aria-pressed={filter === opt} onClick={() => setFilter(opt)}>
                  {opt !== ALL && <Swatch status={opt} />}
                  {opt}
                  <span className="rs-livemap-count">{opt === ALL ? rows.length : (counts.has(opt) ? counts.get(opt) : 0)}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="rs-livemap-layout">
            <div className="rs-livemap-map">
              <RiskMap
                locations={visibleLocations}
                latest={state.latest}
                selectedId={effectiveSelected}
                onSelect={setSelectedId}
              />
            </div>

            <Panel
              id="rs-livemap-list"
              title="Locations"
              icon="pin"
              subtitle={`${visibleRows.length} of ${rows.length} shown`}
              flush
            >
              {visibleRows.length === 0 ? (
                <EmptyState compact title={`No locations are ${filter}`}>Choose another category to see more locations.</EmptyState>
              ) : (
                <ul className="rs-livemap-list" aria-live="polite">
                  {visibleRows.map(({ loc, entry, status }) => {
                    const a = entry && entry.assessment
                    const selected = effectiveSelected === loc.id
                    return (
                      <li key={loc.id} className={selected ? 'rs-livemap-item is-selected' : 'rs-livemap-item'}>
                        <button
                          type="button"
                          className="rs-livemap-item__main"
                          aria-pressed={selected}
                          aria-label={`Show ${loc.name || loc.id} on the map`}
                          onClick={() => setSelectedId(loc.id)}
                        >
                          <span className="rs-livemap-item__name">
                            {loc.name || loc.id}
                          </span>
                          <span className="rs-row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                            <RiskBadge category={status === STATUS_LOOKUP_FAILED ? 'Unavailable' : status === STATUS_NOT_ASSESSED ? null : status} />
                            {a && typeof a.score === 'number' && <span className="rs-livemap-item__score">{a.score}</span>}
                          </span>
                          <span className="rs-livemap-item__meta">
                            {loc.verified !== true && <UnverifiedBadge title={loc.coordinate_provenance ? `Coordinates: ${loc.coordinate_provenance}` : 'Coordinates have not been verified'} />}
                            <span>{loc.corridor || 'Corridor not recorded'}</span>
                            <PartialScoreNote assessment={a} />
                            <span>{a ? `Assessed ${formatDateTime(a.created_at)}` : status === STATUS_LOOKUP_FAILED ? 'Assessment lookup failed' : 'No saved assessment'}</span>
                          </span>
                        </button>
                        {a && (
                          <div className="rs-livemap-item__links">
                            <Link to={`/assessments/${encodeURIComponent(a.id)}`}>Open assessment</Link>
                            {a.analysis_job_id && <Link to={`/analyses/${encodeURIComponent(a.analysis_job_id)}`}>Open analysis</Link>}
                          </div>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
            </Panel>
          </div>
        </>
      )}
    </>
  )
}
