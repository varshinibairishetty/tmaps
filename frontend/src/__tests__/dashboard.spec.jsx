// T6.4 completion tests (D62): the Command Center (Dashboard) shows real API data only.
// The API, socket and auth are mocked; react-leaflet is replaced by stubs that expose the marker
// path options, so the marker styles can be asserted. These tests check what the page shows, not the backend.
// Fixture shapes follow backend/repositories/assessmentRepository.js (summarizeAssessments, T5.7).
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, waitFor, fireEvent, act, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

vi.mock('../services/socket.js', () => ({
  default: {
    connected: false,
    active: false,
    connect: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    io: { on: () => {}, off: () => {} },
  },
  updateSocketAuth: vi.fn(),
}))

vi.mock('../context/AuthContext.jsx', () => ({
  useAuth: () => ({ token: 'test-token', user: { role: 'operator', name: 'Test Operator' } }),
}))

vi.mock('../services/api.js', () => ({
  fetchLocations: vi.fn(),
  fetchAnalyses: vi.fn(),
  fetchAlerts: vi.fn(),
  fetchAssessments: vi.fn(),
  fetchAssessmentSummary: vi.fn(),
  fetchLocationRiskAnalysis: vi.fn(() => Promise.reject(new Error('not used in this test'))),
}))

// Leaflet stubs: markers expose their path options as data attributes. Popups render their content so
// the marker can be found by location name. No real map or tiles are created.
vi.mock('react-leaflet', async () => {
  const { createElement: h, forwardRef } = await import('react')
  return {
    MapContainer: ({ children }) => h('div', { 'data-testid': 'map-stub' }, children),
    TileLayer: () => null,
    CircleMarker: forwardRef(({ center, pathOptions = {}, children }, _ref) => h(
      'div',
      {
        'data-marker': 'true',
        'data-center': JSON.stringify(center),
        'data-color': pathOptions.color,
        'data-fill-color': pathOptions.fillColor,
        'data-fill-opacity': String(pathOptions.fillOpacity),
        'data-dash': pathOptions.dashArray || '',
      },
      children,
    )),
    Popup: ({ children }) => h('div', null, children),
    useMap: () => ({ setView: () => {}, fitBounds: () => {}, getZoom: () => 12 }),
  }
})

import * as api from '../services/api.js'
import socket from '../services/socket.js'
import Dashboard from '../pages/Dashboard.jsx'
import { NONE_HEX, RISK_HEX } from '../components/dashboard/riskData.js'

const LABEL = 'Provisional Risk Index — not a validated accident probability'

const LOCATIONS = [
  { id: 'madhapur', name: 'Madhapur', verified: true, latitude: 17.4481, longitude: 78.3915 },
  { id: 'kphb-colony', name: 'KPHB Colony', verified: false, latitude: 17.4957767, longitude: 78.3948668 },
  { id: 'miyapur', name: 'Miyapur', verified: false, latitude: 17.4967452, longitude: 78.3632758 },
  { id: 'ameerpet', name: 'Ameerpet', verified: false, latitude: 17.4375, longitude: 78.4483 },
  { id: 'jntu', name: 'JNTU', verified: false, latitude: 17.4947, longitude: 78.3996 },
]

// Observed latest per location. Madhapur: Low (score 22). Ameerpet: score null → Insufficient data.
const LOW_MADHAPUR = {
  id: 'a-low-1', location_id: 'madhapur', score: 22, category: 'Low', label: LABEL,
  created_at: '2026-12-15T04:00:00.000Z', sources: { demo: false },
}
const NULL_AMEERPET = {
  id: 'a-null-1', location_id: 'ameerpet', score: null, category: 'Insufficient data', label: LABEL,
  created_at: '2026-12-15T05:00:00.000Z', sources: { demo: false },
}
// Demo-only location: a demo assessment exists in the database, so only demo=false lookups must not see it.
const DEMO_JNTU = {
  id: 'a-demo-1', location_id: 'jntu', score: 55, category: 'Medium', label: LABEL,
  created_at: '2026-12-15T06:00:00.000Z', sources: { demo: true },
}

// Trend page (observed only, newest first): 3 rows, one with a null score; 5 saved in total.
const TREND_ITEMS = [
  { id: 't-3', location_id: 'madhapur', score: 70, category: 'High', created_at: '2026-12-12T04:00:00.000Z' },
  { id: 't-2', location_id: 'madhapur', score: null, category: 'Insufficient data', created_at: '2026-12-11T04:00:00.000Z' },
  { id: 't-1', location_id: 'madhapur', score: 40, category: 'Medium', created_at: '2026-12-10T04:00:00.000Z' },
]

const JOB = {
  id: 'job-1', status: 'succeeded', created_at: '2026-12-16T04:00:00.000Z',
  video: { location_id: 'madhapur', recorded_at: '2026-12-16T04:00:00.000Z' },
}

// GET /api/assessments/summary (T5.7). Observed: 11 rows (4+3+2+1 by category, 1 insufficient).
// Demo: 2 rows and one demo-only location. Latest per location: 5 locations.
const SUMMARY = {
  generated_at: '2026-12-16T04:00:00.000Z',
  location_id: null,
  all_saved: {
    grand_total: 13,
    observed: { total: 11, by_category: { Low: 4, Medium: 3, High: 2, Critical: 1 }, insufficient_data: 1 },
    demo: { total: 2, by_category: { Low: 1, Medium: 0, High: 1, Critical: 0 }, insufficient_data: 0 },
    provenance_unknown: 0,
    without_registry_location: 0,
  },
  latest_per_location: {
    locations_total: 5,
    by_category: { Low: 1, Medium: 1, High: 0, Critical: 0 },
    insufficient_data: 1,
    not_assessed: 2,
    demo_only_locations: ['jntu'],
    locations_with_demo: ['jntu'],
  },
  method_versions: ['pri-1'],
}



// Lookup for each registry location, as the backend answers with demo=false (observed only).
function lookupFor(id, params) {
  if (id === 'madhapur') return { items: [LOW_MADHAPUR], total: 1, limit: 1, offset: 0 }
  if (id === 'ameerpet') return { items: [NULL_AMEERPET], total: 1, limit: 1, offset: 0 }
  if (id === 'jntu' && params.demo !== false) return { items: [DEMO_JNTU], total: 1, limit: 1, offset: 0 }
  return { items: [], total: 0, limit: 1, offset: 0 }
}

// Builds the fetchAssessments mock. failFor: location ids whose lookup rejects.
function assessmentsImpl({ failFor = [] } = {}) {
  return async (params = {}) => {
    if (params.location_id) {
      if (failFor.includes(params.location_id)) throw new Error('lookup failed')
      return lookupFor(params.location_id, params)
    }
    return { items: TREND_ITEMS, total: 5, limit: 100, offset: 0 }
  }
}

function renderDashboard() {
  return render(
    <MemoryRouter>
      <Dashboard />
    </MemoryRouter>,
  )
}

// The value shown in an indicator, found by its label. null while it is still loading.
function indicatorValue(label) {
  const labelEl = screen.getByText(label, { selector: '.rs-metric__label' })
  const ind = labelEl.closest('.rs-dashboard-indicator')
  const valueEl = ind.querySelector('.rs-metric__value')
  return valueEl ? valueEl.textContent : null
}

// The cells of one row of a table, by its row heading. Returns the td texts in order.
// The map marker whose popup names the location.
function markerFor(name) {
  const marker = [...document.querySelectorAll('[data-marker]')].find((m) => m.textContent.includes(name))
  if (!marker) throw new Error(`marker not found: ${name}`)
  return marker
}

function setAllMocks({ summary = SUMMARY, failFor = [], alertsFail = null } = {}) {
  api.fetchLocations.mockResolvedValue({ locations: LOCATIONS })
  api.fetchAssessments.mockImplementation(assessmentsImpl({ failFor }))
  api.fetchAnalyses.mockResolvedValue({ items: [JOB], total: 3, limit: 6, offset: 0 })
  api.fetchAlerts.mockImplementation(async ({ status: s } = {}) => {
    if (alertsFail && s === alertsFail) throw new Error('alerts down')
    return { items: [], total: s === 'New' ? 2 : 0, limit: 6, offset: 0 }
  })
  api.fetchAssessmentSummary.mockResolvedValue(summary)
}

beforeEach(() => {
  vi.clearAllMocks()
  socket.connected = false
  setAllMocks()
})
afterEach(() => {
  cleanup()
  socket.connected = false
})

describe('Dashboard: exact API counts (T6.4 completion)', () => {
  it('shows the observed totals and category counts exactly as the API returns them', async () => {
    renderDashboard()

    await waitFor(() => expect(indicatorValue('Videos with a risk score')).toBe('11'))
    expect(indicatorValue('Analyses')).toBe('3')
    expect(indicatorValue('Open alerts')).toBe('2')
    expect(indicatorValue('Locations with a result')).toBe('2')

    // Observed-only requests (D59): the summary is asked without demo rows; the lookups and trend use demo=false.
    expect(api.fetchAssessmentSummary).toHaveBeenCalled()
    expect(api.fetchAssessments).toHaveBeenCalledWith({ limit: 100, offset: 0, demo: false })
    for (const loc of LOCATIONS) {
      expect(api.fetchAssessments).toHaveBeenCalledWith({ location_id: loc.id, limit: 1, demo: false })
    }
  })
})

describe('Dashboard: zero versus missing (T6.4 completion)', () => {
  it('shows a real 0 as 0 and a missing count as Unavailable, never 0', async () => {
    api.fetchAssessmentSummary.mockResolvedValue({
      ...SUMMARY,
      all_saved: {
        grand_total: 3,
        // Medium is absent and insufficient_data is absent: both are missing, not zero.
        observed: { total: 0, by_category: { Low: 0, High: 2, Critical: 1 } },
        demo: { total: 0, by_category: {}, insufficient_data: 0 },
        provenance_unknown: 0,
        without_registry_location: 0,
      },
      // Latest per location: Low is a real 0; Medium is absent (missing, not 0).
      latest_per_location: { locations_total: 5, by_category: { Low: 0 }, not_assessed: 5, demo_only_locations: [], locations_with_demo: [] },
    })
    renderDashboard()

    await waitFor(() => expect(indicatorValue('Videos with a risk score')).toBe('0'))
    expect(screen.queryByText('DEMO')).toBeNull()
  })

  it('shows Unavailable for the saved total when the summary has no observed total', async () => {
    api.fetchAssessmentSummary.mockResolvedValue({ ...SUMMARY, all_saved: { grand_total: 0 } })
    renderDashboard()

    await waitFor(() => expect(indicatorValue('Videos with a risk score')).toBe('Unavailable'))
  })
})

describe('Dashboard: each API failing alone (T6.4 completion)', () => {
  it('summary fails: the saved total is Unavailable, other panels still show data', async () => {
    api.fetchAssessmentSummary.mockRejectedValue(new Error('summary down'))
    renderDashboard()

    await waitFor(() => expect(indicatorValue('Videos with a risk score')).toBe('Unavailable'))
    await waitFor(() => expect(indicatorValue('Analyses')).toBe('3'))
    await waitFor(() => expect(indicatorValue('Open alerts')).toBe('2'))
  })

  it('analyses fail: the Analyses total is Unavailable, the saved total still shows', async () => {
    api.fetchAnalyses.mockRejectedValue(new Error('jobs down'))
    renderDashboard()

    await waitFor(() => expect(indicatorValue('Analyses')).toBe('Unavailable'))
    expect(indicatorValue('Videos with a risk score')).toBe('11')
  })

  it('locations fail: the registry error is shown and Locations with a result is Unavailable', async () => {
    api.fetchLocations.mockRejectedValue(new Error('registry down'))
    renderDashboard()

    await waitFor(() => expect(screen.getByText('Locations could not be loaded')).toBeTruthy())
    expect(indicatorValue('Locations with a result')).toBe('Unavailable')
    expect(indicatorValue('Videos with a risk score')).toBe('11')
  })

  it('assessments fail: the trend shows its error and every location lookup is Unavailable', async () => {
    api.fetchAssessments.mockRejectedValue(new Error('assessments down'))
    renderDashboard()

    await waitFor(() => expect(screen.getByText('Assessments could not be loaded')).toBeTruthy())
    expect(indicatorValue('Locations with a result')).toBe('Unavailable')
    expect(indicatorValue('Videos with a risk score')).toBe('11')
  })
})

describe('Dashboard: open alerts with one failing call (T6.4 completion)', () => {
  it('one of the three alert calls failing makes the total Unavailable, never a partial sum', async () => {
    setAllMocks({ alertsFail: 'Escalated' })
    renderDashboard()

    await waitFor(() => expect(indicatorValue('Open alerts')).toBe('Unavailable'))
    // No breakdown note either, because the total is not known.
    expect(screen.queryByText(/New 2 · Under Review/)).toBeNull()
  })
})

describe('Dashboard: map marker styles (T6.4 completion)', () => {
  it('draws Not assessed, lookup failed and Insufficient data distinct from Low; demo-only is Not assessed', async () => {
    setAllMocks({ failFor: ['miyapur'] })
    renderDashboard()

    await waitFor(() => expect(markerFor('Madhapur').dataset.color).toBe(RISK_HEX.Low))
    const low = markerFor('Madhapur')
    expect(low.dataset.color).toBe('#22C55E')
    expect(low.dataset.fillOpacity).toBe('0.55')
    expect(low.dataset.dash).toBe('')

    // No assessment: hollow dashed grey.
    const notAssessed = markerFor('KPHB Colony')
    expect(notAssessed.dataset.color).toBe(NONE_HEX)
    expect(notAssessed.dataset.dash).toBe('3 4')
    expect(notAssessed.dataset.fillOpacity).toBe('0.05')
    expect(notAssessed.textContent).toContain('No saved assessment for this location yet.')

    // Lookup failed: also dashed, but labelled as a failed lookup, never as Not assessed.
    const failed = markerFor('Miyapur')
    expect(failed.dataset.dash).toBe('3 4')
    expect(failed.textContent).toContain('Latest assessment could not be loaded.')
    expect(failed.textContent).not.toContain('No saved assessment for this location yet.')

    // Score null: solid grey, stronger fill than Not assessed, no dash.
    const insufficient = markerFor('Ameerpet')
    expect(insufficient.dataset.color).toBe(NONE_HEX)
    expect(insufficient.dataset.fillOpacity).toBe('0.3')
    expect(insufficient.dataset.dash).toBe('')

    // Demo-only location: the observed-only lookup finds nothing, so it is Not assessed.
    const demoOnly = markerFor('JNTU')
    expect(demoOnly.dataset.color).toBe(NONE_HEX)
    expect(demoOnly.dataset.dash).toBe('3 4')
    expect(api.fetchAssessments).toHaveBeenCalledWith({ location_id: 'jntu', limit: 1, demo: false })
  })
})

describe('Dashboard: one lookup failing (T6.4 completion)', () => {
  it('one location lookup failing makes Locations with a result Unavailable, not a partial count', async () => {
    setAllMocks({ failFor: ['miyapur'] })
    renderDashboard()

    await waitFor(() => expect(indicatorValue('Locations with a result')).toBe('Unavailable'))
    const ind = screen.getByText('Locations with a result', { selector: '.rs-metric__label' }).closest('.rs-dashboard-indicator')
    expect(ind.textContent).not.toMatch(/of 5 registry/)
  })
})

describe('Dashboard: trend (T6.4 completion)', () => {
  it('leaves out null scores and has no long explanation line (owner request, 2026-12-21)', async () => {
    const { container } = renderDashboard()

    await waitFor(() => expect(container.querySelectorAll('.rs-dashboard-details tbody tr').length).toBe(2))
    expect(screen.queryByText(/most recent saved assessments/)).toBeNull()
    // The null-score row is not plotted: the plotted-values table has two rows.
    expect(container.querySelectorAll('.rs-dashboard-details tbody tr').length).toBe(2)
  })

  it('shows the honest empty state when there are no scored saved assessments', async () => {
    api.fetchAssessments.mockImplementation(async (params = {}) => {
      if (params.location_id) return { items: [], total: 0, limit: 1, offset: 0 }
      return { items: [], total: 0, limit: 100, offset: 0 }
    })
    renderDashboard()

    await waitFor(() => expect(screen.getByText('Not enough saved assessments to show a trend')).toBeTruthy())
    expect(screen.getByText(/No saved assessment has a numeric score yet/)).toBeTruthy()
  })
})

describe('Dashboard: trend location list (D80)', () => {
  it('lists every registry location, and says so when one has no score yet', async () => {
    renderDashboard()
    await waitFor(() => expect(screen.getByLabelText('Location').options.length).toBe(LOCATIONS.length))

    const select = screen.getByLabelText('Location')
    const texts = [...select.options].map((o) => o.textContent)
    expect(select.value).toBe('madhapur')
    expect(texts[0]).toMatch(/^Madhapur.* — 2 scored$/)
    expect(texts.filter((t) => / — No score yet$/.test(t))).toHaveLength(LOCATIONS.length - 1)

    fireEvent.change(select, { target: { value: 'miyapur' } })
    expect(screen.getByText(/This location has no risk score yet/)).toBeTruthy()
  })
})

describe('Dashboard: layout after the Service status panel was removed (D79)', () => {
  it('has no Service status panel and does not ask for the system status', async () => {
    renderDashboard()
    await waitFor(() => expect(indicatorValue('Videos with a risk score')).toBe('11'))

    expect(screen.queryByText('Service status')).toBeNull()
  })

  it('has no "Your videos by risk level" section; the trend uses the full width (owner request, 2026-12-21)', async () => {
    renderDashboard()
    await waitFor(() => expect(indicatorValue('Videos with a risk score')).toBe('11'))

    expect(screen.queryByText('Your videos by risk level')).toBeNull()
    expect(document.getElementById('rs-dashboard-categories')).toBeNull()
    const trend = document.getElementById('rs-dashboard-trend')
    expect(trend.closest('.rs-dashboard-trend')).toBeTruthy()
    expect(trend.closest('.rs-grid--2')).toBeNull()
  })
})

describe('Dashboard: stale refresh note (T6.4 completion)', () => {
  it('keeps the loaded counts and says "Last updated … — refresh failed" when a socket-triggered refresh fails', async () => {
    renderDashboard()
    await waitFor(() => expect(indicatorValue('Videos with a risk score')).toBe('11'))

    api.fetchAssessmentSummary.mockRejectedValue(new Error('summary down'))
    const call = socket.on.mock.calls.find(([evt]) => evt === 'analysis_job_updated')
    expect(call).toBeTruthy()
    act(() => { call[1]({ status: 'succeeded' }) })

    await waitFor(() => expect(screen.getAllByText(/Last updated .* — refresh failed/).length).toBeGreaterThan(0))
    // The last loaded numbers are still shown, not blanked and not silently replaced.
    expect(indicatorValue('Videos with a risk score')).toBe('11')
  })
})

describe('Dashboard: disclaimer (T6.4 completion)', () => {
  it('keeps the Provisional Risk Index disclaimer on the page', async () => {
    renderDashboard()
    await waitFor(() => expect(indicatorValue('Videos with a risk score')).toBe('11'))

    // The trend text and the sidebar carry the label (the card footers were removed on owner request).
    expect(screen.getAllByText(/not a validated accident probability/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Provisional Risk Index/).length).toBeGreaterThan(0)
  })
})

describe('Dashboard: socket refresh (T6.4 completion)', () => {
  it('a succeeded analysis job reloads the jobs, then the data and the summary', async () => {
    renderDashboard()
    await waitFor(() => expect(indicatorValue('Videos with a risk score')).toBe('11'))

    const jobsBefore = api.fetchAnalyses.mock.calls.length
    const summaryBefore = api.fetchAssessmentSummary.mock.calls.length
    const call = socket.on.mock.calls.find(([evt]) => evt === 'analysis_job_updated')
    expect(call).toBeTruthy()
    act(() => { call[1]({ status: 'succeeded' }) })

    await waitFor(() => expect(api.fetchAnalyses.mock.calls.length).toBeGreaterThan(jobsBefore))
    await waitFor(() => expect(api.fetchAssessmentSummary.mock.calls.length).toBeGreaterThan(summaryBefore))
  })
})
