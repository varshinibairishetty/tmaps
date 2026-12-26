// src/components/dashboard/RiskMap.jsx
//
// Leaflet map of the registry locations (/api/locations), each marker coloured by the LATEST saved
// assessment for that location (/api/assessments). Shared by the Command Center and the Traffic Map.
//   - No assessment → hollow dashed grey "Not assessed" marker.
//   - Score null    → grey "Insufficient data" marker.
//   - Lookup failed → hollow dashed grey "Unavailable" marker (never shown as Not assessed or Low).
// Positions are registry coordinates (unverified unless verified === true); no position is invented.
// No historical accident points, zones or legacy scores are drawn. Tiles: OpenStreetMap (credit behind an "i" button).
// If tiles fail, a notice says the background is unavailable; markers and the page's table still work.

import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { MapContainer, TileLayer, CircleMarker, Popup, useMap } from 'react-leaflet'
import 'leaflet/dist/leaflet.css'
import '../../styles/pages/map.css'
import { RiskBadge, RiskLegend, RiskLabelNote, PartialScoreNote, Badge, cx } from '../ui/primitives.jsx'
import Icon from '../ui/Icon.jsx'
import { formatDateTime } from '../../utils/format.js'
import {
  riskHex, NONE_HEX, locationStatus, hasCoordinates,
  STATUS_NOT_ASSESSED, STATUS_INSUFFICIENT, STATUS_LOOKUP_FAILED,
} from './riskData.js'

// Initial view before the markers are fitted (same centre the previous map used).
const INITIAL_CENTER = [17.442, 78.382]
const INITIAL_ZOOM = 12

function prefersReducedMotion() {
  return typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function markerStyle(status, selected) {
  const base = { weight: selected ? 4 : 2, opacity: 1 }
  if (status === STATUS_NOT_ASSESSED || status === STATUS_LOOKUP_FAILED) {
    return { ...base, color: NONE_HEX, fillColor: NONE_HEX, fillOpacity: 0.05, dashArray: '3 4' }
  }
  if (status === STATUS_INSUFFICIENT) {
    return { ...base, color: NONE_HEX, fillColor: NONE_HEX, fillOpacity: 0.3 }
  }
  const hex = riskHex(status)
  return { ...base, color: hex, fillColor: hex, fillOpacity: 0.55 }
}

// Fits the view to the markers once per set of positions.
function FitToMarkers({ points }) {
  const map = useMap()
  const key = points.map((p) => p.join(',')).join(';')
  useEffect(() => {
    if (points.length === 1) map.setView(points[0], 14)
    else if (points.length > 1) map.fitBounds(points, { padding: [48, 48], maxZoom: 15 })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, map])
  return null
}

// Leaflet only follows window resizes. The panel can also grow when the feeds beside it load, so the map
// is told about every change of its own size.
function FollowSize() {
  const map = useMap()
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(() => map.invalidateSize())
    observer.observe(map.getContainer())
    return () => observer.disconnect()
  }, [map])
  return null
}

// Centres on the selected location and opens its popup (selection comes from the page's list).
function FocusSelected({ selectedId, positions, markerRefs }) {
  const map = useMap()
  useEffect(() => {
    if (!selectedId) return
    const pos = positions.get(selectedId)
    if (!pos) return
    map.setView(pos, Math.max(map.getZoom(), 14), { animate: !prefersReducedMotion() })
    const marker = markerRefs.current.get(selectedId)
    if (marker) marker.openPopup()
  }, [selectedId, positions, markerRefs, map])
  return null
}

function PopupBody({ loc, entry, status }) {
  const a = entry && entry.assessment
  return (
    <div className="rs-riskmap-popup">
      <div className="rs-riskmap-popup__name">
        <strong>{loc.name || loc.id}</strong>
      </div>
      {loc.corridor && <div className="rs-small rs-muted">{loc.corridor}</div>}
      {loc.verified !== true && (
        <div className="rs-small rs-muted">
          Coordinates: {loc.coordinate_provenance || 'provenance not recorded'}
        </div>
      )}
      <div className="rs-riskmap-popup__risk">
        {status === STATUS_NOT_ASSESSED && <span>No saved assessment for this location yet.</span>}
        {status === STATUS_LOOKUP_FAILED && <span>Latest assessment could not be loaded.</span>}
        {a && (
          <>
            <div className="rs-row" style={{ gap: 'var(--rs-s2)' }}>
              <RiskBadge category={status} />
              <span className="rs-riskmap-popup__score">
                {typeof a.score === 'number' ? <>{a.score}<span className="rs-muted"> / 100</span></> : <span className="rs-muted">No score</span>}
              </span>
            </div>
            <PartialScoreNote assessment={a} />
            <div className="rs-small rs-muted">Saved {formatDateTime(a.created_at)}</div>
            <Link className="rs-riskmap-popup__link" to={`/assessments/${encodeURIComponent(a.id)}`}>
              Open assessment <Icon name="arrowRight" size={12} />
            </Link>
          </>
        )}
      </div>
      <RiskLabelNote />
    </div>
  )
}

// D113 (owner request): the OpenStreetMap credit is no longer a line of text on the map. It is folded into a small
// "i" button in the corner that shows the credit when clicked or hovered. This compact form is the one the OSM
// attribution guidelines allow for maps, so the credit the OpenStreetMap licence requires is still available.
// The "Leaflet" link in front of it stays removed.
function CompactAttribution() {
  const map = useMap()
  useEffect(() => {
    const control = map.attributionControl
    if (!control) return undefined
    control.setPrefix(false)
    const box = control.getContainer()
    if (!box) return undefined
    box.classList.add('rs-attr-compact')
    box.setAttribute('role', 'button')
    box.setAttribute('tabindex', '0')
    box.setAttribute('aria-label', 'Map data credit')
    const toggle = (e) => {
      if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return
      if (e.target && e.target.tagName === 'A') return // let the credit link open
      box.classList.toggle('is-open')
    }
    box.addEventListener('click', toggle)
    box.addEventListener('keydown', toggle)
    return () => {
      box.removeEventListener('click', toggle)
      box.removeEventListener('keydown', toggle)
    }
  }, [map])
  return null
}

/**
 * @param {object} props
 * @param {object[]} props.locations   Registry locations (/api/locations).
 * @param {Map} props.latest           id → { assessment, total, error } from loadLocationRisk().
 * @param {string} [props.selectedId]  Location to centre on and open.
 * @param {(id: string) => void} [props.onSelect]
 * @param {number|string} [props.height]
 */
export default function RiskMap({ locations, latest, selectedId, onSelect, height = 440, className }) {
  const [tileError, setTileError] = useState(false)
  const markerRefs = useRef(new Map())

  const placed = useMemo(() => (locations || []).filter(hasCoordinates), [locations])
  const unplaced = (locations || []).length - placed.length
  const points = useMemo(() => placed.map((l) => [l.latitude, l.longitude]), [placed])
  const positions = useMemo(() => new Map(placed.map((l) => [l.id, [l.latitude, l.longitude]])), [placed])

  const tileHandlers = useMemo(() => ({ tileerror: () => setTileError(true) }), [])

  return (
    <div
      className={cx('rs-map rs-map--dark-tiles rs-riskmap', className)}
      style={{ height }}
      role="region"
      aria-label="Map of registry locations coloured by the latest saved Provisional Risk Index. The location list on this page shows the same data."
    >
      <MapContainer center={INITIAL_CENTER} zoom={INITIAL_ZOOM} scrollWheelZoom style={{ height: '100%', width: '100%' }}>
        <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
          // T7.5 review: the OSMF Tile Usage Policy names exactly this URL; the a/b/c subdomains
          // "may be slower or withdrawn without notice".
          url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
          eventHandlers={tileHandlers}
        />
        <CompactAttribution />
        <FollowSize />
        <FitToMarkers points={points} />
        <FocusSelected selectedId={selectedId} positions={positions} markerRefs={markerRefs} />
        {placed.map((loc) => {
          const entry = latest ? latest.get(loc.id) : null
          const status = locationStatus(entry)
          const selected = selectedId === loc.id
          return (
            <CircleMarker
              key={loc.id}
              center={[loc.latitude, loc.longitude]}
              radius={selected ? 14 : 11}
              pathOptions={markerStyle(status, selected)}
              eventHandlers={onSelect ? { click: () => onSelect(loc.id) } : undefined}
              ref={(m) => {
                if (m) markerRefs.current.set(loc.id, m)
                else markerRefs.current.delete(loc.id)
              }}
            >
              <Popup>
                <PopupBody loc={loc} entry={entry} status={status} />
              </Popup>
            </CircleMarker>
          )
        })}
      </MapContainer>

      <div className="rs-map__overlay rs-map__overlay--bl">
        <div className="rs-map__card">
          <RiskLegend includeInsufficient includeNotAssessed />
        </div>
      </div>

      {(tileError || unplaced > 0) && (
        <div className="rs-map__overlay rs-map__overlay--tl rs-riskmap-notes" aria-live="polite">
          {tileError && (
            <div className="rs-map__card rs-riskmap-note" role="status">
              <Icon name="warning" size={14} />
              Map background unavailable (tiles could not load). Markers and the location list still work.
            </div>
          )}
          {unplaced > 0 && (
            <div className="rs-map__card rs-riskmap-note">
              <Icon name="info" size={14} />
              {unplaced} location{unplaced === 1 ? ' has' : 's have'} no valid coordinates and {unplaced === 1 ? 'is' : 'are'} only listed.
            </div>
          )}
        </div>
      )}

      {placed.length === 0 && (
        <div className="rs-riskmap-empty">
          <Badge tone="grey" dot={false}>No locations with coordinates to show</Badge>
        </div>
      )}
    </div>
  )
}
