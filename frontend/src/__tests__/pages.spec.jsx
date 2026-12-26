// State tests for the Analyses and Alerts pages (T7.4). The API, socket and auth are mocked;
// these tests check what the pages show, not the backend.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

vi.mock('../services/socket.js', () => {
  const socket = {
    connected: false,
    active: false,
    connect: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    io: { on: () => {}, off: () => {} },
  }
  return { default: socket, updateSocketAuth: vi.fn() }
})

vi.mock('../context/AuthContext.jsx', () => ({
  useAuth: () => ({ token: 'test-token', user: { role: 'operator', name: 'Test Operator' } }),
}))

vi.mock('../services/api.js', () => ({
  fetchLocations: vi.fn(),
  fetchAnalyses: vi.fn(),
  createAnalysisWithProgress: vi.fn(),
  fetchAlerts: vi.fn(),
  fetchAlert: vi.fn(),
  updateAlertStatus: vi.fn(),
  addAlertNote: vi.fn(),
  fetchAlertActions: vi.fn(),
}))

import * as api from '../services/api.js'
import Analyses from '../pages/Analyses.jsx'
import Alerts from '../pages/Alerts.jsx'

const LOCATIONS = {
  locations: [
    { id: 'madhapur', name: 'Madhapur', verified: false, latitude: 17.4481, longitude: 78.3915 },
  ],
}

function renderPage(page) {
  return render(<MemoryRouter>{page}</MemoryRouter>)
}

beforeEach(() => {
  vi.clearAllMocks()
  api.fetchLocations.mockResolvedValue(LOCATIONS)
})
afterEach(() => cleanup())

describe('Analyses page', () => {
  it('shows the empty state, no pre-selected location, and a disabled upload', async () => {
    api.fetchAnalyses.mockResolvedValue({ items: [], total: 0, limit: 20, offset: 0 })
    renderPage(<Analyses />)

    expect(await screen.findByText('No analyses yet')).toBeTruthy()
    const select = screen.getByLabelText('Location')
    expect(select.value).toBe('')
    expect(screen.getByRole('option', { name: 'Madhapur' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Upload and analyse/ }).disabled).toBe(true)
  })

  it('shows a failed job with its error summary and no invented values', async () => {
    api.fetchAnalyses.mockResolvedValue({
      items: [{
        id: 'job-1', status: 'failed', created_at: '2026-12-16T09:00:00Z',
        video: { location_id: 'madhapur', recorded_at: '2026-12-16T04:00:00Z' },
        error_summary: 'The AI service could not be reached.',
      }],
      total: 1, limit: 20, offset: 0,
    })
    renderPage(<Analyses />)

    expect(await screen.findByText(/The AI service could not be reached\./)).toBeTruthy()
    expect(screen.getAllByText('Failed').length).toBeGreaterThan(0)
  })

  it('shows the login message when the job list returns 401', async () => {
    const err = new Error('Please log in')
    err.status = 401
    api.fetchAnalyses.mockRejectedValue(err)
    renderPage(<Analyses />)

    expect((await screen.findAllByText(/Please log in/)).length).toBeGreaterThan(0)
  })
})

const NEW_ALERT = {
  id: 'alert-1',
  assessment_id: 'assess-1',
  location_id: 'madhapur',
  category: 'High',
  status: 'New',
  reasons: [],
  created_at: '2026-12-16T09:00:00Z',
}

describe('Alerts page', () => {
  it('shows the empty state when there are no alerts', async () => {
    api.fetchAlerts.mockResolvedValue({ items: [], total: 0, limit: 20, offset: 0 })
    renderPage(<Alerts />)

    expect(await screen.findByText('No open alerts')).toBeTruthy()
  })

  it('offers only the allowed transitions from New and shows the 409 message', async () => {
    api.fetchAlerts.mockResolvedValue({ items: [NEW_ALERT], total: 1, limit: 20, offset: 0 })
    api.fetchAlert.mockResolvedValue(NEW_ALERT)
    const conflict = new Error('Conflict')
    conflict.status = 409
    api.updateAlertStatus.mockRejectedValue(conflict)
    renderPage(<Alerts />)

    // Select the alert from the list.
    const item = await waitFor(() => {
      const el = document.querySelector('.rs-alerts-item')
      if (!el) throw new Error('alert list not rendered yet')
      return el
    })
    fireEvent.click(item)

    // New → Under Review or Dismissed only (mirror of the backend transitions).
    expect(await screen.findByRole('button', { name: /set status to Under Review/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /set status to Dismissed/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /set status to Escalated/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /set status to Resolved/ })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /set status to Under Review/ }))

    expect(await screen.findByText(/This change is not allowed from the alert's current status/)).toBeTruthy()
    expect(api.updateAlertStatus).toHaveBeenCalledWith('alert-1', 'Under Review', undefined)
    // After a 409 the page re-reads the alert instead of guessing its new state.
    await waitFor(() => expect(api.fetchAlert).toHaveBeenCalledWith('alert-1'))
  })
})
