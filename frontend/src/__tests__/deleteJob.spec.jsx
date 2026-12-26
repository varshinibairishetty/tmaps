// D82: deleting an analysis job from the Analyses page. The API, socket and auth are mocked.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const auth = vi.hoisted(() => ({ isAdmin: true }))
vi.mock('../services/socket.js', () => ({
  default: { connected: false, connect: vi.fn(), on: vi.fn(), off: vi.fn(), io: { on: () => {}, off: () => {} } },
  updateSocketAuth: vi.fn(),
}))
vi.mock('../context/AuthContext.jsx', () => ({ useAuth: () => ({ token: 'test-token', isAdmin: auth.isAdmin }) }))
vi.mock('../services/api.js', () => ({
  fetchLocations: vi.fn(), fetchAnalyses: vi.fn(), createAnalysisWithProgress: vi.fn(), deleteAnalysis: vi.fn(),
}))

import * as api from '../services/api.js'
import Analyses from '../pages/Analyses.jsx'

const job = (id, name, extra = {}) => ({
  id, status: 'succeeded', created_at: '2026-12-18T10:00:00.000Z', video: { original_filename: name }, signal_lanes: [], ...extra,
})

beforeEach(() => {
  vi.clearAllMocks()
  auth.isAdmin = true
  api.fetchLocations.mockResolvedValue({ locations: [{ id: 'khairatabad', name: 'Khairatabad', verified: true }] })
  api.fetchAnalyses.mockResolvedValue({
    items: [
      job('job-1', 'road.mp4', { signal_lanes: [{ location_id: 'khairatabad', lane: 'North' }] }),
      job('job-2', 'spare.mp4'),
      job('job-3', 'busy.mp4', { status: 'running' }),
    ],
    total: 3,
  })
})
afterEach(() => cleanup())

async function open(name) {
  render(<MemoryRouter><Analyses /></MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', { name: `Delete ${name}` }))
}
const confirm = () => fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

describe('Delete an analysis job (D82)', () => {
  it('asks first, names the Signals lane, and deletes only after the confirmation', async () => {
    api.deleteAnalysis.mockResolvedValue({ job_id: 'job-1', file: 'deleted' })
    await open('road.mp4')
    expect(screen.getByText(/cannot be undone/)).toBeTruthy()
    expect(screen.getByText(/Khairatabad, North lane/)).toBeTruthy()
    expect(api.deleteAnalysis).not.toHaveBeenCalled()

    const loads = api.fetchAnalyses.mock.calls.length
    confirm()
    expect(await screen.findByText('road.mp4 was deleted.')).toBeTruthy()
    expect(api.deleteAnalysis).toHaveBeenCalledWith('job-1')
    await waitFor(() => expect(api.fetchAnalyses.mock.calls.length).toBeGreaterThan(loads))
  })

  it('Cancel deletes nothing, and an unused video has no Signals warning', async () => {
    await open('spare.mp4')
    expect(screen.queryByText('The Signals page uses this video')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText('Delete this analysis?')).toBeNull()
    expect(api.deleteAnalysis).not.toHaveBeenCalled()
  })

  it('a server error stays in the dialog', async () => {
    api.deleteAnalysis.mockRejectedValue(Object.assign(new Error('The job could not be deleted.'), { status: 500 }))
    await open('spare.mp4')
    confirm()
    expect((await screen.findByRole('alert')).textContent).toBe('The job could not be deleted.')
    expect(screen.getByText('Delete this analysis?')).toBeTruthy()
  })

  it('a running job cannot be deleted, and an operator sees no Delete button', async () => {
    const { unmount } = render(<MemoryRouter><Analyses /></MemoryRouter>)
    expect((await screen.findByRole('button', { name: 'Delete busy.mp4' })).disabled).toBe(true)
    unmount()
    auth.isAdmin = false
    render(<MemoryRouter><Analyses /></MemoryRouter>)
    await screen.findByText('spare.mp4')
    expect(screen.queryByRole('button', { name: /^Delete/ })).toBeNull()
  })

  it('the "How a job runs" box is gone', async () => {
    render(<MemoryRouter><Analyses /></MemoryRouter>)
    await screen.findByText('spare.mp4')
    expect(screen.queryByText('How a job runs')).toBeNull()
  })
})
