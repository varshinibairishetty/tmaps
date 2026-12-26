// State tests for the Alerts page action history (T6.5b, F8 criterion 5). The API is mocked; these tests check
// what the page shows for the server history (loading, entries, empty, 404, 401, generic failure with Retry) and
// that the history is reloaded after a successful status change or note. They do not test the backend.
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
  fetchAlerts: vi.fn(),
  fetchAlert: vi.fn(),
  updateAlertStatus: vi.fn(),
  addAlertNote: vi.fn(),
  fetchAlertActions: vi.fn(),
}))

import * as api from '../services/api.js'
import Alerts from '../pages/Alerts.jsx'

const LOCATIONS = {
  locations: [
    { id: 'madhapur', name: 'Madhapur', verified: false, latitude: 17.4481, longitude: 78.3915 },
  ],
}

const ALERT = {
  id: 'alert-1',
  assessment_id: 'assess-1',
  location_id: 'madhapur',
  category: 'High',
  status: 'New',
  reasons: [],
  created_at: '2026-12-15T08:00:00Z',
}

// Server shape (alertRepository.listAlertActions), oldest first.
const ACTIONS = [
  {
    id: 'act-1', alert_id: 'alert-1', actor: 'user-123', timestamp: '2026-12-16T09:00:00Z',
    action: 'status_change', note: 'Opened for checking', from_status: 'New', to_status: 'Under Review',
  },
  {
    id: 'act-2', alert_id: 'alert-1', actor: 'user-456', timestamp: '2026-12-16T09:30:00Z',
    action: 'note', note: 'Called the duty officer', from_status: null, to_status: null,
  },
]

function apiError(message, status) {
  const err = new Error(message)
  err.status = status
  return err
}

function renderPage() {
  return render(<MemoryRouter><Alerts /></MemoryRouter>)
}

// The list selects the first alert on load, so the detail (and its history) appears without a click.
async function waitForDetail() {
  await waitFor(() => {
    if (!document.querySelector('#rs-alert-detail')) throw new Error('detail not rendered yet')
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  api.fetchLocations.mockResolvedValue(LOCATIONS)
  api.fetchAlerts.mockResolvedValue({ items: [ALERT], total: 1, limit: 20, offset: 0 })
  api.fetchAlert.mockResolvedValue(ALERT)
  api.fetchAlertActions.mockResolvedValue({ alert_id: 'alert-1', items: [], total: 0 })
})
afterEach(() => cleanup())

describe('Alerts page: action history from the server', () => {
  it('requests the history of the open alert', async () => {
    renderPage()
    await waitForDetail()
    await waitFor(() => expect(api.fetchAlertActions).toHaveBeenCalledWith('alert-1'))
  })

  it('shows each entry with the User ID, time, transition or "Note added", and note, in the order given', async () => {
    api.fetchAlertActions.mockResolvedValue({ alert_id: 'alert-1', items: ACTIONS, total: 2 })
    const { container } = renderPage()
    await waitForDetail()

    expect(await screen.findByText('New → Under Review')).toBeTruthy()
    expect(screen.getByText('Note added')).toBeTruthy()
    expect(screen.getByText('Opened for checking')).toBeTruthy()
    expect(screen.getByText('Called the duty officer')).toBeTruthy()
    expect(screen.getByText('user-123')).toBeTruthy()
    expect(screen.getByText('user-456')).toBeTruthy()
    expect(screen.getAllByText(/User ID:/)).toHaveLength(2)

    const times = container.querySelectorAll('#rs-alert-detail .rs-timeline time')
    expect(Array.from(times).map((t) => t.getAttribute('dateTime'))).toEqual(['2026-12-16T09:00:00Z', '2026-12-16T09:30:00Z'])

    const items = container.querySelectorAll('ol[aria-label="Action history, oldest first"] > li')
    expect(items).toHaveLength(2)
    expect(items[0].textContent).toContain('New → Under Review')
    expect(items[1].textContent).toContain('Note added')
  })

  it('shows the empty message for an alert with no actions', async () => {
    renderPage()
    await waitForDetail()
    expect(await screen.findByText('No actions recorded for this alert yet.')).toBeTruthy()
  })

  it('shows "This alert was not found." for a 404', async () => {
    api.fetchAlertActions.mockRejectedValue(apiError('Not Found', 404))
    renderPage()
    await waitForDetail()
    expect(await screen.findByText('This alert was not found.')).toBeTruthy()
  })

  it('shows the session-expired message with a login link for a 401', async () => {
    api.fetchAlertActions.mockRejectedValue(apiError('Unauthorized', 401))
    renderPage()
    await waitForDetail()
    expect(await screen.findByText(/Your session has ended/)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Log in' }).getAttribute('href')).toBe('/login')
  })

  it('shows "Unavailable" with a Retry button for a generic failure, and Retry reloads the history', async () => {
    api.fetchAlertActions
      .mockRejectedValueOnce(apiError('Service Unavailable', 503))
      .mockResolvedValueOnce({ alert_id: 'alert-1', items: ACTIONS, total: 2 })
    renderPage()
    await waitForDetail()

    expect(await screen.findByText('Unavailable')).toBeTruthy()
    expect(screen.getByText('The action history could not be loaded.')).toBeTruthy()
    expect(api.fetchAlertActions).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /Retry/ }))

    expect(await screen.findByText('Note added')).toBeTruthy()
    expect(api.fetchAlertActions).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('Unavailable')).toBeNull()
  })

  it('reloads the history after a successful status change', async () => {
    api.fetchAlertActions
      .mockResolvedValueOnce({ alert_id: 'alert-1', items: [], total: 0 })
      .mockResolvedValueOnce({ alert_id: 'alert-1', items: [ACTIONS[0]], total: 1 })
    api.updateAlertStatus.mockResolvedValue({
      alert: { ...ALERT, status: 'Under Review' },
      action: ACTIONS[0],
    })
    renderPage()
    await waitForDetail()
    expect(await screen.findByText('No actions recorded for this alert yet.')).toBeTruthy()

    fireEvent.click(await screen.findByRole('button', { name: /set status to Under Review/ }))

    expect(await screen.findByText('New → Under Review')).toBeTruthy()
    expect(api.updateAlertStatus).toHaveBeenCalledWith('alert-1', 'Under Review', undefined)
    expect(api.fetchAlertActions).toHaveBeenCalledTimes(2)
  })

  it('reloads the history after a successful note', async () => {
    api.fetchAlertActions
      .mockResolvedValueOnce({ alert_id: 'alert-1', items: [], total: 0 })
      .mockResolvedValueOnce({ alert_id: 'alert-1', items: [ACTIONS[1]], total: 1 })
    api.addAlertNote.mockResolvedValue({ action: ACTIONS[1] })
    renderPage()
    await waitForDetail()
    expect(await screen.findByText('No actions recorded for this alert yet.')).toBeTruthy()

    fireEvent.change(screen.getByLabelText(/Note \(optional/), { target: { value: 'Called the duty officer' } })
    fireEvent.click(screen.getByRole('button', { name: /Add note/ }))

    expect(await screen.findByText('Called the duty officer')).toBeTruthy()
    expect(api.addAlertNote).toHaveBeenCalledWith('alert-1', 'Called the duty officer')
    expect(api.fetchAlertActions).toHaveBeenCalledTimes(2)
  })

  it('does not reload the history when a status change fails', async () => {
    api.updateAlertStatus.mockRejectedValue(apiError('Conflict', 409))
    api.fetchAlert.mockResolvedValue(ALERT)
    renderPage()
    await waitForDetail()
    expect(await screen.findByText('No actions recorded for this alert yet.')).toBeTruthy()

    fireEvent.click(await screen.findByRole('button', { name: /set status to Under Review/ }))

    expect(await screen.findByText(/This change is not allowed/)).toBeTruthy()
    expect(api.fetchAlertActions).toHaveBeenCalledTimes(1)
  })
})
