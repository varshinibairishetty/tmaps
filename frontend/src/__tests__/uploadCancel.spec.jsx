// UI acceptance fix 2: the Analyses page must not claim "no job was created" unless that is certain.
// The backend creates the job only after it has received the whole file (POST /api/analyses), so:
//   - cancel while bytes are still being sent  → no job (certain)
//   - every byte sent (100 % or upload 'load') → cancel is withdrawn; a lost reply is reported as unknown
// The upload helper is mocked so each test controls progress, the 'sent' signal and the outcome.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

vi.mock('../services/socket.js', () => ({
  default: { connected: false, active: false, connect: vi.fn(), on: vi.fn(), off: vi.fn(), io: { on: () => {}, off: () => {} } },
  updateSocketAuth: vi.fn(),
}))

vi.mock('../context/AuthContext.jsx', () => ({
  useAuth: () => ({ token: 'test-token', user: { role: 'operator', name: 'Test Operator' } }),
}))

vi.mock('../services/api.js', () => ({
  fetchLocations: vi.fn(),
  fetchAnalyses: vi.fn(),
  createAnalysisWithProgress: vi.fn(),
}))

import * as api from '../services/api.js'
import Analyses from '../pages/Analyses.jsx'

const FILE_SIZE = 1000

// A controllable stand-in for createAnalysisWithProgress.
function fakeUpload() {
  const ctl = {}
  api.createAnalysisWithProgress.mockImplementation((opts) => {
    ctl.opts = opts
    ctl.abort = vi.fn(() => {
      const err = new Error('Upload cancelled')
      err.aborted = true
      err.sent = !!ctl.sentFired
      ctl.reject(err)
    })
    const promise = new Promise((resolve, reject) => { ctl.resolve = resolve; ctl.reject = reject })
    return { promise, abort: ctl.abort }
  })
  return ctl
}

async function startUpload() {
  const { container } = render(<MemoryRouter><Analyses /></MemoryRouter>)
  await screen.findByRole('option', { name: /Madhapur/ })
  const input = container.querySelector('input[type="file"]')
  const file = new File([new Uint8Array(FILE_SIZE)], 'clip.mp4', { type: 'video/mp4' })
  fireEvent.change(input, { target: { files: [file] } })
  fireEvent.change(screen.getByLabelText('Location'), { target: { value: 'madhapur' } })
  fireEvent.change(screen.getByLabelText('Recorded at (IST)'), { target: { value: '2026-12-16T09:30' } })
  const submit = screen.getByRole('button', { name: /Upload and analyse/ })
  expect(submit.disabled).toBe(false)
  fireEvent.click(submit)
  await waitFor(() => expect(api.createAnalysisWithProgress).toHaveBeenCalledTimes(1))
}

beforeEach(() => {
  vi.clearAllMocks()
  globalThis.URL.createObjectURL = vi.fn(() => 'blob:preview')
  globalThis.URL.revokeObjectURL = vi.fn()
  api.fetchLocations.mockResolvedValue({ locations: [{ id: 'madhapur', name: 'Madhapur', verified: false }] })
  api.fetchAnalyses.mockResolvedValue({ items: [], total: 0, limit: 20, offset: 0 })
})
afterEach(() => cleanup())

describe('Analyses upload cancellation', () => {
  it('cancel while bytes are still being sent: says no job was created, and only then', async () => {
    const ctl = fakeUpload()
    await startUpload()
    act(() => ctl.opts.onProgress({ loaded: 400, total: FILE_SIZE }))

    const cancel = screen.getByRole('button', { name: /Cancel upload/ })
    const listCallsBefore = api.fetchAnalyses.mock.calls.length
    fireEvent.click(cancel)

    expect(ctl.abort).toHaveBeenCalledTimes(1)
    expect(await screen.findByText(/Upload cancelled before the whole file was sent/)).toBeTruthy()
    expect(screen.getByText(/so no job was created/)).toBeTruthy()
    // The list is re-read so the page reflects the server, not an assumption.
    await waitFor(() => expect(api.fetchAnalyses.mock.calls.length).toBeGreaterThan(listCallsBefore))
  })

  it('near completion (99 %) the upload can still be cancelled', async () => {
    const ctl = fakeUpload()
    await startUpload()
    act(() => ctl.opts.onProgress({ loaded: FILE_SIZE - 10, total: FILE_SIZE }))

    expect(screen.getByRole('button', { name: /Cancel upload/ })).toBeTruthy()
    expect(screen.queryByTestId('upload-cannot-cancel')).toBeNull()
  })

  it('at 100 % of bytes the cancel button is withdrawn and the page waits for the server', async () => {
    const ctl = fakeUpload()
    await startUpload()
    act(() => ctl.opts.onProgress({ loaded: FILE_SIZE, total: FILE_SIZE }))

    expect(screen.queryByRole('button', { name: /Cancel upload/ })).toBeNull()
    expect(screen.getByTestId('upload-cannot-cancel').textContent).toMatch(/can no longer be cancelled/)
    expect(screen.getByText(/waiting for the server to confirm the job/)).toBeTruthy()
    expect(ctl.abort).not.toHaveBeenCalled()
  })

  it('after the upload "sent" signal the server-created job is shown when the reply arrives', async () => {
    const ctl = fakeUpload()
    await startUpload()
    act(() => ctl.opts.onSent())
    expect(screen.queryByRole('button', { name: /Cancel upload/ })).toBeNull()

    await act(async () => ctl.resolve({ job_id: 'job-123', status: 'queued' }))

    expect(await screen.findByText(/Upload received — job job-123 queued/)).toBeTruthy()
    expect(screen.getByRole('link', { name: /Open job/ }).getAttribute('href')).toBe('/analyses/job-123')
    expect(screen.queryByText(/no job was created/)).toBeNull()
  })

  it('if the reply is lost after every byte was sent, the outcome is reported as unknown and the list re-read', async () => {
    const ctl = fakeUpload()
    await startUpload()
    act(() => ctl.opts.onSent())
    const listCallsBefore = api.fetchAnalyses.mock.calls.length

    const lost = new TypeError('Network request failed')
    lost.sent = true
    await act(async () => ctl.reject(lost))

    expect(await screen.findByText(/A job may have been created/)).toBeTruthy()
    expect(screen.queryByText(/no job was created/)).toBeNull()
    await waitFor(() => expect(api.fetchAnalyses.mock.calls.length).toBeGreaterThan(listCallsBefore))
    // Page 1, where a newly created job would appear.
    expect(api.fetchAnalyses).toHaveBeenLastCalledWith({ limit: 20, offset: 0 })
  })
})

// SG2: the optional lane (approach) on the upload form. Lane is disabled without a location, is sent
// with the upload when a location and lane are chosen, and is reset to none when the location is cleared.
describe('Analyses lane choice (SG2)', () => {
  async function renderForm() {
    const { container } = render(<MemoryRouter><Analyses /></MemoryRouter>)
    await screen.findByRole('option', { name: /Madhapur/ })
    return container
  }

  it('the Lane select is disabled until a location is chosen', async () => {
    await renderForm()
    const lane = screen.getByLabelText('Lane (for the virtual signal)')
    expect(lane.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Location'), { target: { value: 'madhapur' } })
    expect(screen.getByLabelText('Lane (for the virtual signal)').disabled).toBe(false)
  })

  it('submitting with lane East passes approach East to the upload', async () => {
    fakeUpload()
    const container = await renderForm()
    const input = container.querySelector('input[type="file"]')
    const file = new File([new Uint8Array(FILE_SIZE)], 'clip.mp4', { type: 'video/mp4' })
    fireEvent.change(input, { target: { files: [file] } })
    fireEvent.change(screen.getByLabelText('Location'), { target: { value: 'madhapur' } })
    fireEvent.change(screen.getByLabelText('Lane (for the virtual signal)'), { target: { value: 'East' } })
    fireEvent.change(screen.getByLabelText('Recorded at (IST)'), { target: { value: '2026-12-16T09:30' } })
    fireEvent.click(screen.getByRole('button', { name: /Upload and analyse/ }))

    await waitFor(() => expect(api.createAnalysisWithProgress).toHaveBeenCalledTimes(1))
    expect(api.createAnalysisWithProgress.mock.calls[0][0]).toEqual(expect.objectContaining({ locationId: 'madhapur', approach: 'East' }))
  })

  it('clearing the location resets the lane to none', async () => {
    await renderForm()
    fireEvent.change(screen.getByLabelText('Location'), { target: { value: 'madhapur' } })
    fireEvent.change(screen.getByLabelText('Lane (for the virtual signal)'), { target: { value: 'East' } })
    expect(screen.getByLabelText('Lane (for the virtual signal)').value).toBe('East')

    fireEvent.change(screen.getByLabelText('Location'), { target: { value: '' } })

    const lane = screen.getByLabelText('Lane (for the virtual signal)')
    expect(lane.value).toBe('')
    expect(lane.disabled).toBe(true)
  })
})
