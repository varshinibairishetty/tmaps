// src/components/dashboard/riskData.js
//
// Data helpers shared by the Command Center (Dashboard) and the Traffic Map (LiveMap).
// Only real API data: /api/locations (registry) and /api/assessments (saved Provisional Risk Index
// results). Nothing here invents a score, category or coordinate. The category always comes from the
// backend; the frontend never derives one from a score.

import { fetchLocations, fetchAssessments } from '../../services/api.js'

// Hex mirrors of the risk tokens in roadsense.css. Leaflet and Recharts draw SVG attributes, where CSS
// variables are not reliable, so markers and chart dots use these. Colour = meaning only.
export const RISK_HEX = Object.freeze({
  Low: '#22C55E',
  Medium: '#F59E0B',
  High: '#EF4444',
  Critical: '#A855F7',
})
export const NONE_HEX = '#8A97B1'

export function riskHex(category) {
  return RISK_HEX[category] || NONE_HEX
}

// Map / list status of a location. The first four are backend categories.
export const STATUS_NOT_ASSESSED = 'Not assessed'
export const STATUS_INSUFFICIENT = 'Insufficient data'
export const STATUS_LOOKUP_FAILED = 'Unavailable'
export const STATUS_ORDER = ['Critical', 'High', 'Medium', 'Low', STATUS_INSUFFICIENT, STATUS_NOT_ASSESSED, STATUS_LOOKUP_FAILED]

/**
 * Status of one location from its latest saved assessment.
 * entry: { assessment, error } from loadLocationRisk(). No assessment → "Not assessed";
 * score null → "Insufficient data"; otherwise the backend category, as given.
 */
export function locationStatus(entry) {
  if (!entry || entry.error) return entry && entry.error ? STATUS_LOOKUP_FAILED : STATUS_NOT_ASSESSED
  const a = entry.assessment
  if (!a) return STATUS_NOT_ASSESSED
  if (typeof a.score !== 'number' || !Number.isFinite(a.score)) return STATUS_INSUFFICIENT
  return typeof a.category === 'string' && a.category !== '' ? a.category : STATUS_INSUFFICIENT
}

/** True when the registry location has usable WGS84 coordinates. Never substitutes a position. */
export function hasCoordinates(loc) {
  return Boolean(loc)
    && typeof loc.latitude === 'number' && Number.isFinite(loc.latitude) && Math.abs(loc.latitude) <= 90
    && typeof loc.longitude === 'number' && Number.isFinite(loc.longitude) && Math.abs(loc.longitude) <= 180
}

/** Operator-facing text for an API error (status-aware helpers set err.status). */
export function errorMessage(err) {
  if (!err) return null
  if (err.status === 401) return 'Your session is no longer valid. Sign in again to load this data.'
  if (err.status === 403) return 'Your account is not allowed to view this data.'
  if (err instanceof TypeError) return 'Could not reach the server. Check that the backend is running.'
  return err.message || 'The request failed.'
}

/**
 * Loads the location registry and the latest saved assessment for each location.
 * One /api/assessments?location_id=…&limit=1&demo=false call per location (the registry is small).
 * demo=false (D59): only observed assessments are used, so a demo-only location is "Not assessed".
 * A failed per-location lookup is kept as { error } so it is shown as "Unavailable", never as
 * "Not assessed".
 * @returns {Promise<{locations: object[], latest: Map<string, {assessment: object|null, total: number|null, error: Error|null}>}>}
 */
export async function loadLocationRisk() {
  const res = await fetchLocations()
  const locations = Array.isArray(res?.locations) ? res.locations : []
  const settled = await Promise.allSettled(
    locations.map((loc) => fetchAssessments({ location_id: loc.id, limit: 1, demo: false })),
  )
  const latest = new Map()
  locations.forEach((loc, i) => {
    const r = settled[i]
    if (r.status === 'fulfilled') {
      const items = Array.isArray(r.value?.items) ? r.value.items : []
      latest.set(loc.id, {
        assessment: items[0] || null,
        total: typeof r.value?.total === 'number' ? r.value.total : null,
        error: null,
      })
    } else {
      latest.set(loc.id, { assessment: null, total: null, error: r.reason || new Error('Lookup failed') })
    }
  })
  return { locations, latest }
}

/** Map of id → location for locationLabel(). */
export function indexLocations(locations) {
  return new Map((locations || []).map((l) => [l.id, l]))
}
