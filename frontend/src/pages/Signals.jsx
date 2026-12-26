// src/pages/Signals.jsx
//
// Signals page (SG2, F16). A VIRTUAL signal: it controls no real traffic light.
//   - Location select from GET /api/locations. The state comes from GET /api/signals/:id, polled about
//     once a second while the page is open. The poll stops on unmount, on a location change and after a 401.
//   - Four lane cards (North, East, South, West): three lamps plus the light written in words; seconds
//     left in the current phase; green time when known; the lane's video with detection boxes; the count
//     used for the green time and where it came from. A null count is never shown as 0.
//   - Each lane: upload a video, choose an analysed one, or type a count when there is no video.
//   - Override buttons: POST /api/signals/:id/override (operators and admins only).
// No values are invented: a missing value is shown as "—" or as its explicit text.

import { useState, useEffect, useRef, useCallback } from 'react'
import { Link } from 'react-router-dom'
import { useAuth } from '../context/AuthContext.jsx'
import { fetchAnalyses, fetchLocations, fetchSignalState, fetchVideoLibrary, overrideSignalLane } from '../services/api.js'
import LaneVideo from '../components/LaneVideo.jsx'
import LaneControls from '../components/LaneControls.jsx'
import {
  PageHeader, Panel, ErrorState, LoadingState, Notice, cx,
} from '../components/ui/primitives.jsx'
import { MISSING } from '../utils/format.js'
import '../styles/pages/signals.css'

const LANES = ['North', 'East', 'South', 'West']
const LAMPS = ['red', 'yellow', 'green']
const POLL_MS = 1000
const LIGHT_WORDS = { green: 'Green', yellow: 'Yellow', red: 'Red' }
const NETWORK_MESSAGE = 'Could not reach the server. Check that the backend is running.'
const NOT_FOUND_MESSAGE = 'No virtual signal exists for this location.'
const FORBIDDEN_MESSAGE = 'Only operators and admins can override.'
const SESSION_MESSAGE = 'Your session has ended. Log in again to continue.'

function describeLoadError(err, fallback) {
  if (err instanceof TypeError) return NETWORK_MESSAGE
  if (err.status === 404) return NOT_FOUND_MESSAGE
  return err.message || fallback
}

function describeOverrideError(err) {
  if (err instanceof TypeError) return NETWORK_MESSAGE
  if (err.status === 401) return SESSION_MESSAGE
  if (err.status === 403) return FORBIDDEN_MESSAGE
  if (err.status === 404) return NOT_FOUND_MESSAGE
  return err.message || 'The override failed.'
}

function phaseText(signal) {
  const lane = signal.current_lane || MISSING
  if (signal.phase === 'green') return `Green — ${lane} has the right of way`
  if (signal.phase === 'yellow') return `Yellow — ${lane} is clearing`
  if (signal.phase === 'all_red') return 'All red — junction clearing'
  return `Phase: ${MISSING}`
}

function countLine(lane) {
  const { vehicles, count_source: source } = lane
  if (source && source.type === 'typed_by_hand') return `${vehicles} vehicles — typed by hand`
  return `${vehicles} vehicles`
}

function LaneCard({ name, lane, signal, analyses, library, onState }) {
  const video = lane && lane.video
  const pending = lane && lane.pending_upload
  const isCurrent = signal.current_lane === name
  const light = lane && typeof lane.light === 'string' && LIGHT_WORDS[lane.light] ? lane.light : null
  const secondsLeft = isCurrent && typeof signal.seconds_left === 'number' ? `${signal.seconds_left} s` : MISSING
  // Only a real vehicle count is shown; green time and "no video" lines were removed on owner request (D104).
  const hasCount = lane && typeof lane.vehicles === 'number' && Number.isFinite(lane.vehicles)

  return (
    <article className={cx('rs-signals-lane', isCurrent && 'is-current')} aria-labelledby={`signal-lane-${name}`}>
      <div className="rs-signals-lane__head">
        <h3 className="rs-signals-lane__name" id={`signal-lane-${name}`}>{name}</h3>
        {isCurrent && <span className="rs-signals-lane__tag">In this phase</span>}
      </div>

      <div className="rs-signals-lamps" aria-hidden="true">
        {LAMPS.map((colour) => (
          <span key={colour} className={cx('rs-signals-lamp', `rs-signals-lamp--${colour}`, light === colour && 'is-on')} />
        ))}
      </div>
      <p className="rs-signals-light">Light: {light ? LIGHT_WORDS[light] : MISSING}</p>

      <p className="rs-signals-line">Seconds left in this phase: {secondsLeft}</p>
      {hasCount && <p className="rs-signals-line">{countLine(lane)}</p>}

      {video
        ? <LaneVideo lane={name} video={video} playing={light === 'green' || light === 'yellow'} />
        : <p className="rs-signals-novideo">{`No video yet. Upload or choose a video for ${name}.`}</p>}
      {video && (
        <>
          <p className="rs-signals-line">Vehicles in view now: {video.vehicles_in_view ?? MISSING}</p>
          {!video.improved_counting && (
            <p className="rs-signals-line">Old analysis: this count is usually too low. Upload the video again to get the new count.</p>
          )}
        </>
      )}
      {!video && typeof lane?.typed_count === 'number' && (
        <p className="rs-signals-line">{`Typed by hand: ${lane.typed_count} vehicles, used at the next turn`}</p>
      )}
      {pending && pending.status === 'failed' && (
        <p className="rs-error-text">{`Analysis of ${pending.original_filename} failed: ${pending.error_summary || 'unknown reason'}`}</p>
      )}
      {pending && pending.status !== 'failed' && (
        <p className="rs-signals-line" role="status">{`Analysing ${pending.original_filename}…`}</p>
      )}
      <LaneControls
        locationId={signal.location_id}
        name={name}
        lane={lane}
        analyses={analyses}
        library={library}
        onState={onState}
      />
    </article>
  )
}

export default function Signals() {
  const { token } = useAuth()

  const aliveRef = useRef(true)
  // Bumped when a poll must be discarded: a new location, or an override request.
  const requestIdRef = useRef(0)

  const [locations, setLocations] = useState([])
  const [locationsLoading, setLocationsLoading] = useState(false)
  const [locationsError, setLocationsError] = useState(null)
  const [locationId, setLocationId] = useState('')

  const [signal, setSignal] = useState(null) // last state received for the chosen location
  const [signalError, setSignalError] = useState(null) // text of the latest failed read
  const [analyses, setAnalyses] = useState([]) // succeeded analyses, for the lane video choice
  const [library, setLibrary] = useState([]) // D107: video files in the project's videos folder
  const [authLost, setAuthLost] = useState(false)
  const [overriding, setOverriding] = useState(false)
  const [overrideMessage, setOverrideMessage] = useState(null) // { type: 'ok' | 'error', text }

  const needsLogin = !token || authLost

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const loadLocations = useCallback(async () => {
    setLocationsLoading(true)
    setLocationsError(null)
    try {
      const res = await fetchLocations()
      if (!aliveRef.current) return
      if (!res || !Array.isArray(res.locations)) {
        throw new Error('Unexpected response from the server (locations).')
      }
      setLocations(res.locations)
    } catch (err) {
      if (!aliveRef.current) return
      if (err.status === 401) {
        setAuthLost(true)
        return
      }
      setLocationsError(err instanceof TypeError ? NETWORK_MESSAGE : err.message || 'Could not load locations.')
    } finally {
      if (aliveRef.current) setLocationsLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!token) return
    setAuthLost(false)
    loadLocations()
  }, [token, loadLocations])

  // Poll the chosen location's state about once a second. Cleared on unmount, on a location change
  // and after a 401. A read that arrives after a newer request started (or after the location
  // changed) is ignored, so the page never shows an older state over a newer one.
  useEffect(() => {
    if (!token || !locationId || authLost) return undefined
    let cancelled = false
    let inFlight = false
    let timer = null
    requestIdRef.current += 1
    setSignal(null)
    setSignalError(null)
    setOverrideMessage(null)

    const tick = async () => {
      if (inFlight) return
      inFlight = true
      const requestId = requestIdRef.current
      try {
        const data = await fetchSignalState(locationId)
        if (cancelled || requestId !== requestIdRef.current) return
        setSignal(data)
        setSignalError(null)
      } catch (err) {
        if (cancelled || requestId !== requestIdRef.current) return
        if (err.status === 401) {
          cancelled = true
          clearInterval(timer)
          setAuthLost(true)
          return
        }
        setSignalError(describeLoadError(err, 'Could not load the signal.'))
      } finally {
        inFlight = false
      }
    }

    tick()
    timer = setInterval(tick, POLL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [token, locationId, authLost])

  // The list for "Choose an analysed video". Read again when an upload finishes analysing.
  const analysing = signal && signal.lanes
    ? LANES.filter((name) => ['queued', 'running'].includes(signal.lanes[name]?.pending_upload?.status)).length
    : 0
  useEffect(() => {
    if (!token || !locationId || authLost) return undefined
    let cancelled = false
    fetchAnalyses({ limit: 100 })
      .then((res) => {
        if (!cancelled && res && Array.isArray(res.items)) setAnalyses(res.items.filter((job) => job.status === 'succeeded'))
      })
      .catch(() => {}) // the choice stays empty; uploading and the signal still work
    fetchVideoLibrary()
      .then((res) => {
        if (!cancelled && res && Array.isArray(res.items)) setLibrary(res.items)
      })
      .catch(() => {}) // the folder videos are just not offered
    return () => { cancelled = true }
  }, [token, locationId, authLost, analysing])

  // A lane change returns the whole new state. An older poll must not replace it.
  const applyState = useCallback((data) => {
    if (!aliveRef.current) return
    requestIdRef.current += 1
    setSignal(data)
  }, [])

  async function chooseLane(lane) {
    if (!locationId || overriding) return
    const requestId = ++requestIdRef.current
    const target = locationId
    setOverriding(true)
    setOverrideMessage(null)
    try {
      const data = await overrideSignalLane(target, lane)
      if (!aliveRef.current || requestId !== requestIdRef.current) return
      setSignal(data)
      setSignalError(null)
      setOverrideMessage({
        type: 'ok',
        text: `Override set for ${lane}. It gets the next green, after the current lane's yellow and all-red.`,
      })
    } catch (err) {
      if (!aliveRef.current || requestId !== requestIdRef.current) return
      if (err.status === 401) setAuthLost(true)
      setOverrideMessage({ type: 'error', text: describeOverrideError(err) })
    } finally {
      if (aliveRef.current) setOverriding(false)
    }
  }

  if (needsLogin) {
    return (
      <>
        <PageHeader eyebrow="Virtual signal" title="Signals" />
        <Notice tone="warn" title="Please log in">
          Your session has ended. <Link to="/login" state={{ from: '/signals' }}>Log in again</Link> to view the virtual signal.
        </Notice>
      </>
    )
  }

  return (
    <>
      <PageHeader
        eyebrow="Virtual signal"
        title="Signals"
        subtitle="Green times by Webster's method (IRC:93-1985). Busier lanes get longer green."
      />

      <Panel id="signals-location" title="Monitoring location" icon="signal">
        <div className="rs-stack">
          <div className="rs-field">
            <label className="rs-label" htmlFor="signals-location-select">Location</label>
            <select
              id="signals-location-select"
              className="rs-select rs-signals-select"
              value={locationId}
              onChange={(e) => setLocationId(e.target.value)}
              disabled={locationsLoading || locations.length === 0}
            >
              <option value="" disabled>
                {locationsLoading ? 'Loading locations…' : locationsError ? 'Locations unavailable' : 'Choose a location'}
              </option>
              {locations.map((loc) => (
                <option key={loc.id} value={loc.id}>
                  {loc.name}
                </option>
              ))}
            </select>
            {locationsError && (
              <span className="rs-error-text" role="alert">Could not load locations: {locationsError}</span>
            )}
          </div>
        </div>
      </Panel>

      {!locationId && (
        <p className="rs-hint">Choose a location to see its four lanes.</p>
      )}

      {locationId && !signal && signalError && (
        <ErrorState title="No signal state" message={signalError} />
      )}
      {locationId && !signal && !signalError && (
        <LoadingState label="Loading the signal state…" />
      )}

      {locationId && signal && (
        <>
          <Panel id="signals-state" title="Lanes" icon="signal">
            <div className="rs-stack">
              <p className="rs-signals-phase" role="status" aria-live="polite">{phaseText(signal)}</p>
              {signalError && (
                <Notice tone="warn">
                  The latest update failed: {signalError}. The lanes show the last state received.
                </Notice>
              )}
              <div className="rs-signals-lanes">
                {LANES.map((name) => (
                  <LaneCard
                    key={`${signal.location_id}-${name}`}
                    name={name}
                    lane={signal.lanes ? signal.lanes[name] : null}
                    signal={signal}
                    analyses={analyses}
                    library={library}
                    onState={applyState}
                  />
                ))}
              </div>
            </div>
          </Panel>

          <Panel id="signals-override" title="Override" icon="route" subtitle="Give a lane the next green.">
            <div className="rs-stack">
              <div className="rs-signals-overrides">
                {LANES.map((name) => (
                  <button
                    key={name}
                    type="button"
                    className="rs-btn"
                    disabled={overriding}
                    onClick={() => chooseLane(name)}
                  >
                    {`Give green to ${name}`}
                  </button>
                ))}
              </div>
              <p className="rs-small rs-muted" style={{ margin: 0 }}>
                {signal.override_lane ? `Override waiting: ${signal.override_lane}` : 'No override waiting.'}
              </p>
              <div role="status" aria-live="polite">
                {overrideMessage && overrideMessage.type === 'ok' && (
                  <Notice tone="ok">{overrideMessage.text}</Notice>
                )}
                {overrideMessage && overrideMessage.type === 'error' && (
                  <Notice tone="error">{overrideMessage.text}</Notice>
                )}
              </div>
            </div>
          </Panel>
        </>
      )}
    </>
  )
}
