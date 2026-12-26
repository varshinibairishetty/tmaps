// SG2: the Signals page (virtual signal, F16). The API and auth are mocked; these tests check what the
// page shows and does, not the backend. The virtual signal controls no real traffic light.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, act, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

vi.mock('../context/AuthContext.jsx', () => ({
  useAuth: () => ({ token: 'test-token', user: { role: 'operator', name: 'Test Operator' } }),
}))

vi.mock('../services/api.js', () => ({
  fetchLocations: vi.fn(),
  fetchSignalState: vi.fn(),
  overrideSignalLane: vi.fn(),
  fetchAnalyses: vi.fn(),
  fetchVideoLibrary: vi.fn(),
  analyseLibraryVideo: vi.fn(),
  chooseSignalVideo: vi.fn(),
  setSignalCount: vi.fn(),
  createAnalysisWithProgress: vi.fn(),
  fetchVideoBlob: vi.fn(),
  fetchVideoBoxes: vi.fn(),
}))

import * as api from '../services/api.js'
import Signals from '../pages/Signals.jsx'
import { boxesAt } from '../components/LaneVideo.jsx'

const LOCATIONS = {
  locations: [{ id: 'madhapur', name: 'Madhapur', verified: false }],
}

// North is green with a count; East has no video (vehicles null); South and West are red.
const STATE = {
  location_id: 'madhapur',
  virtual: true,
  phase: 'green',
  current_lane: 'North',
  seconds_left: 21,
  override_lane: null,
  lanes: {
    North: { light: 'green', green_seconds: 33, vehicles: 14, count_source: { job_id: 'job-1', original_filename: 'madhapur.mp4' } },
    East: { light: 'red', green_seconds: null, vehicles: null, count_source: null },
    South: { light: 'red', green_seconds: null, vehicles: null, count_source: null },
    West: { light: 'red', green_seconds: null, vehicles: null, count_source: null },
  },
}

// Lets pending promise callbacks (locations, polls) run inside act.
async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

// Renders the page and chooses Madhapur, so the first poll starts.
async function renderAndChoose() {
  const utils = render(<MemoryRouter><Signals /></MemoryRouter>)
  await screen.findByRole('option', { name: /Madhapur/ })
  fireEvent.change(screen.getByLabelText('Location'), { target: { value: 'madhapur' } })
  await screen.findByRole('heading', { name: 'North' })
  return utils
}

beforeEach(() => {
  vi.clearAllMocks()
  api.fetchLocations.mockResolvedValue(LOCATIONS)
  api.fetchSignalState.mockResolvedValue(STATE)
  api.fetchAnalyses.mockResolvedValue({ items: [] })
  api.fetchVideoLibrary.mockResolvedValue({ items: [] })
  api.fetchVideoBlob.mockResolvedValue(new Blob(['x']))
  api.fetchVideoBoxes.mockResolvedValue({ frames: [{ t: 0, boxes: [[1, 2, 11, 22]] }] })
  URL.createObjectURL = vi.fn(() => 'blob:test')
  URL.revokeObjectURL = vi.fn()
  HTMLMediaElement.prototype.play = vi.fn(() => Promise.resolve())
  HTMLMediaElement.prototype.pause = vi.fn()
})
afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe('Signals page', () => {
  it('renders the four lanes from the mocked state', async () => {
    await renderAndChoose()

    for (const name of ['North', 'East', 'South', 'West']) {
      expect(screen.getByRole('heading', { name })).toBeTruthy()
    }
    expect(api.fetchSignalState).toHaveBeenCalledWith('madhapur')
    expect(screen.getByText('Green — North has the right of way')).toBeTruthy()
    expect(screen.getByText('Seconds left in this phase: 21 s')).toBeTruthy()
    expect(screen.queryByText(/^Green time:/)).toBeNull()
  })

  it('does not show the Webster cycle line or the all-red line (removed on owner request, D104)', async () => {
    api.fetchSignalState.mockResolvedValue({
      ...STATE,
      timing: { method: "Webster's method (IRC:93-1985 Appendix 3)", cycle_s: 120, webster_cycle_s: 173, capped: true, lost_time_s: 36 },
    })
    await renderAndChoose()
    expect(screen.queryByText(/^Cycle 120 s/)).toBeNull()
    expect(screen.queryByText(/all lanes stay red/)).toBeNull()
  })

  it('shows no cycle line when the state has no timing', async () => {
    await renderAndChoose()
    expect(screen.queryByText(/^Cycle /)).toBeNull()
  })

  it('writes each light in words beside its lamps, so colour is not the only cue', async () => {
    const { container } = await renderAndChoose()

    expect(screen.getByText('Light: Green')).toBeTruthy()
    expect(screen.getAllByText('Light: Red').length).toBe(3)
    // The lamps are visual only and hidden from assistive technology; the words carry the meaning.
    const lamps = container.querySelectorAll('.rs-signals-lamps')
    expect(lamps.length).toBe(4)
    expect(lamps[0].getAttribute('aria-hidden')).toBe('true')
    expect(lamps[0].querySelectorAll('.rs-signals-lamp.is-on').length).toBe(1)
  })

  it('shows no count line for a started lane with a null count, and never 0', async () => {
    // East's turn has started (green 15 s) and it has no analysed video: vehicles null.
    api.fetchSignalState.mockResolvedValue({
      ...STATE,
      lanes: { ...STATE.lanes, East: { light: 'red', green_seconds: 15, vehicles: null, count_source: null } },
    })
    await renderAndChoose()

    const east = screen.getByRole('article', { name: 'East' })
    expect(within(east).queryByText('No video — minimum time')).toBeNull()
    expect(within(east).queryByText(/^0 vehicles/)).toBeNull()
  })

  it('a lane whose turn has not started (green null) shows no count line and never 0', async () => {
    await renderAndChoose()

    const east = screen.getByRole('article', { name: 'East' })
    expect(within(east).queryByText("Count is read when this lane's turn starts")).toBeNull()
    expect(within(east).queryByText(/^0 vehicles/)).toBeNull()
  })

  it('shows the count alone, without the file name', async () => {
    await renderAndChoose()

    const north = screen.getByRole('article', { name: 'North' })
    expect(within(north).getByText('14 vehicles')).toBeTruthy()
    expect(within(north).queryByText('No video — minimum time')).toBeNull()
  })

  it('names the timing method in short, shows the phase line and no old formula or verification note', async () => {
    await renderAndChoose()

    expect(screen.getByText(/Green times by Webster's method \(IRC:93-1985\)/)).toBeTruthy()
    expect(screen.queryByText(/Recorded traffic cannot react/)).toBeNull()
    expect(screen.queryByText(/Green time = 5/)).toBeNull()
    expect(screen.queryByText(/verified/)).toBeNull()
    api.fetchSignalState.mockResolvedValue({ ...STATE, phase: 'all_red', current_lane: 'East', seconds_left: 2 })
    await waitFor(() => expect(screen.getByText('All red — junction clearing')).toBeTruthy(), { timeout: 3000 })
  })

  it('an override calls the API with the lane and applies the returned state', async () => {
    api.overrideSignalLane.mockResolvedValue({ ...STATE, override_lane: 'East' })
    await renderAndChoose()

    fireEvent.click(screen.getByRole('button', { name: 'Give green to East' }))

    await waitFor(() => expect(api.overrideSignalLane).toHaveBeenCalledWith('madhapur', 'East'))
    expect(await screen.findByText(/Override set for East/)).toBeTruthy()
    expect(screen.getByText('Override waiting: East')).toBeTruthy()
  })

  it('shows the 403 override error in words', async () => {
    const err = new Error('Forbidden')
    err.status = 403
    api.overrideSignalLane.mockRejectedValue(err)
    await renderAndChoose()

    fireEvent.click(screen.getByRole('button', { name: 'Give green to South' }))

    expect(await screen.findByText('Only operators and admins can override.')).toBeTruthy()
    expect(screen.queryByText(/Override set for/)).toBeNull()
  })

  it('polls about once a second and stops when the page unmounts', async () => {
    vi.useFakeTimers()
    const { unmount } = render(<MemoryRouter><Signals /></MemoryRouter>)
    await flush()
    fireEvent.change(screen.getByLabelText('Location'), { target: { value: 'madhapur' } })
    await flush()
    expect(api.fetchSignalState).toHaveBeenCalledTimes(1)

    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        vi.advanceTimersByTime(1000)
      })
      await flush()
    }
    expect(api.fetchSignalState).toHaveBeenCalledTimes(4)

    unmount()
    const callsAtUnmount = api.fetchSignalState.mock.calls.length
    await act(async () => {
      vi.advanceTimersByTime(5000)
    })
    expect(api.fetchSignalState.mock.calls.length).toBe(callsAtUnmount)
  })

  it('a 401 from the signal read shows the log-in notice and polling stops', async () => {
    vi.useFakeTimers()
    const err = new Error('Unauthorized')
    err.status = 401
    api.fetchSignalState.mockRejectedValue(err)
    render(<MemoryRouter><Signals /></MemoryRouter>)
    await flush()
    fireEvent.change(screen.getByLabelText('Location'), { target: { value: 'madhapur' } })
    await flush()

    expect(screen.getByText(/Please log in/)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Log in again' }).getAttribute('href')).toBe('/login')
    const callsAfter401 = api.fetchSignalState.mock.calls.length
    expect(callsAfter401).toBe(1)

    await act(async () => {
      vi.advanceTimersByTime(3000)
    })
    await flush()
    expect(api.fetchSignalState.mock.calls.length).toBe(callsAfter401)
  })

  it('a 404 shows the not-found message in words', async () => {
    const err = new Error('Not found')
    err.status = 404
    api.fetchSignalState.mockRejectedValue(err)
    render(<MemoryRouter><Signals /></MemoryRouter>)
    await screen.findByRole('option', { name: /Madhapur/ })
    fireEvent.change(screen.getByLabelText('Location'), { target: { value: 'madhapur' } })
    expect(await screen.findByText('No virtual signal exists for this location.')).toBeTruthy()
    expect(screen.getByText('No signal state')).toBeTruthy()
  })
})

const VIDEO = {
  job_id: 'job-1', original_filename: 'madhapur.mp4', file_available: true, position_s: 3, duration_s: 8,
  improved_counting: true, vehicles_in_view: 19, mean_vehicles_in_view: 19.6, unique_vehicles_estimate: 84,
}
const withLane = (name, lane, rest = {}) => ({
  ...STATE, ...rest, lanes: { ...STATE.lanes, [name]: { ...STATE.lanes[name], ...lane } },
})
const article = (name) => within(screen.getByRole('article', { name }))

describe('boxesAt', () => {
  const frames = [
    { t: 0, boxes: [[0, 0, 10, 10, 2, 0.9, 1], [50, 50, 60, 60, 2, 0.9, 2]] },
    { t: 0.2, boxes: [[20, 40, 30, 50, 2, 0.9, 1], [90, 90, 99, 99, 2, 0.9, 3]] },
  ]
  it('moves a followed vehicle between its two places and never changes the number of boxes', () => {
    expect(boxesAt(frames, 0)).toEqual(frames[0].boxes)
    const half = boxesAt(frames, 0.1)
    expect(half).toHaveLength(2)
    expect(half[0]).toEqual([10, 20, 20, 30])
    expect(half[1]).toBe(frames[0].boxes[1]) // not followed: stays where it was detected
    expect(boxesAt(frames, 5)).toEqual(frames[1].boxes)
    expect(boxesAt([], 1)).toEqual([])
  })
  it('leaves boxes without track ids (older analyses) where they were detected', () => {
    const old = [{ t: 0, boxes: [[0, 0, 1, 1]] }, { t: 1, boxes: [[9, 9, 10, 10]] }]
    expect(boxesAt(old, 0.5)).toEqual([[0, 0, 1, 1]])
  })
})

describe('Signals page: videos, counts and controls', () => {
  it('shows the video with a box, and shows the count in view without the estimate of different vehicles', async () => {
    api.fetchSignalState.mockResolvedValue(withLane('North', {
      vehicles: 22, count_source: { type: 'video_window', job_id: 'job-1', original_filename: 'madhapur.mp4' }, video: VIDEO,
    }))
    const { container } = await renderAndChoose()
    expect(article('North').getByText('22 vehicles')).toBeTruthy()
    expect(article('North').getByText('Vehicles in view now: 19')).toBeTruthy()
    expect(article('North').queryByText(/Different vehicles/)).toBeNull()

    const el = await screen.findByLabelText('North traffic video')
    fireEvent.loadedMetadata(el)
    await waitFor(() => expect(container.querySelectorAll('.rs-signals-video rect').length).toBe(1))
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled()
    expect(el.currentTime).toBe(3)
  })

  it('shows no demo or direction note on the lane (D78)', async () => {
    const state = withLane('North', { video: { ...VIDEO, demo: true } })
    state.lanes.East = { ...state.lanes.East, video: { ...VIDEO, demo: false } }
    api.fetchSignalState.mockResolvedValue(state)
    await renderAndChoose()
    expect(article('North').queryByText(/demo|not verified/i)).toBeNull()
    expect(article('East').queryByText(/demo|not verified/i)).toBeNull()
  })

  it('does not play a lane on red', async () => {
    api.fetchSignalState.mockResolvedValue(withLane('East', { video: { ...VIDEO, unique_vehicles_estimate: null } }))
    await renderAndChoose()
    fireEvent.loadedMetadata(await screen.findByLabelText('East traffic video'))
    await flush()
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled()
  })

  it('works without videos: empty place, typed count sent and labelled, bad number refused', async () => {
    api.setSignalCount.mockResolvedValue(withLane('East', { typed_count: 25 }))
    await renderAndChoose()
    expect(article('East').getByText('No video yet. Upload or choose a video for East.')).toBeTruthy()
    const input = screen.getByLabelText('Type a vehicle count for East')
    fireEvent.change(input, { target: { value: '2.5' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save count for East' }))
    expect(await screen.findByText('Type a whole number from 0 to 200.')).toBeTruthy()
    expect(api.setSignalCount).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '25' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save count for East' }))
    await waitFor(() => expect(api.setSignalCount).toHaveBeenCalledWith('madhapur', 'East', 25))
    expect(await screen.findByText('Typed by hand: 25 vehicles, used at the next turn')).toBeTruthy()
  })

  it('shows a typed count that was used as typed by hand', async () => {
    api.fetchSignalState.mockResolvedValue(withLane('North', { vehicles: 7, count_source: { type: 'typed_by_hand' } }))
    await renderAndChoose()
    expect(article('North').getByText('7 vehicles — typed by hand')).toBeTruthy()
  })

  it('uploads a video with the location and lane', async () => {
    api.createAnalysisWithProgress.mockReturnValue({ promise: Promise.resolve({ job_id: 'j', status: 'queued' }), abort: vi.fn() })
    await renderAndChoose()
    const file = new File(['x'], 'west.mp4', { type: 'video/mp4' })
    fireEvent.change(screen.getByLabelText('Video file for West'), { target: { files: [file] } })
    await waitFor(() => expect(api.createAnalysisWithProgress).toHaveBeenCalledWith(
      expect.objectContaining({ file, locationId: 'madhapur', approach: 'West' })))
    expect(await screen.findByText(/Uploaded\. It is used here/)).toBeTruthy()
  })

  it('offers only succeeded analyses and sends the chosen one', async () => {
    const job = (id, status) => ({ id, status, created_at: '2026-12-18T00:00:00Z', video: { original_filename: `${id}.mp4`, location_id: null } })
    api.fetchAnalyses.mockResolvedValue({ items: [job('good', 'succeeded'), job('bad', 'failed')] })
    api.chooseSignalVideo.mockResolvedValue(STATE)
    await renderAndChoose()
    const select = screen.getByLabelText('Choose a video for South')
    await waitFor(() => expect(within(select).getByRole('option', { name: 'good' })).toBeTruthy())
    expect(within(select).queryByRole('option', { name: 'bad' })).toBeNull()
    fireEvent.change(select, { target: { value: 'job:good' } })
    await waitFor(() => expect(api.chooseSignalVideo).toHaveBeenCalledWith('madhapur', 'South', 'good'))
  })

  it('lists each video once by name only, with no location or date (D106)', async () => {
    const job = (id, name, loc, at) => ({ id, status: 'succeeded', created_at: at, video: { original_filename: name, location_id: loc } })
    api.fetchAnalyses.mockResolvedValue({ items: [
      job('j3', 'Video 1.mp4', 'kphb-colony', '2026-12-21T15:19:00Z'),
      job('j2', 'Video 2.mp4', 'secunderabad', '2026-12-21T15:17:00Z'),
      job('j1', 'Video 1.mp4', 'hitec-city', '2026-12-21T15:14:00Z'),
    ] })
    await renderAndChoose()
    const select = screen.getByLabelText('Choose a video for South')
    await waitFor(() => expect(within(select).getByRole('option', { name: 'Video 1' })).toBeTruthy())
    const names = within(select).getAllByRole('option').map((o) => o.textContent)
    expect(names).toEqual(['Choose a video', 'Video 1', 'Video 2'])
    expect(within(select).getByRole('option', { name: 'Video 1' }).value).toBe('job:j3')
  })

  it('also lists every video in the project video folder, in number order, and analyses one for the lane when chosen (D107)', async () => {
    api.fetchAnalyses.mockResolvedValue({ items: [
      { id: 'j1', status: 'succeeded', created_at: '2026-12-21T15:14:00Z', video: { original_filename: 'Video 1.mp4', location_id: 'hitec-city' } },
    ] })
    api.fetchVideoLibrary.mockResolvedValue({ items: [
      { name: 'Video 1.mp4', size_bytes: 10 }, { name: 'Video 2.mp4', size_bytes: 10 }, { name: 'Video 10.mp4', size_bytes: 10 },
    ] })
    api.analyseLibraryVideo.mockResolvedValue({ job_id: 'new', status: 'queued' })
    await renderAndChoose()
    const select = screen.getByLabelText('Choose a video for South')
    await waitFor(() => expect(within(select).getByRole('option', { name: 'Video 10' })).toBeTruthy())
    const options = within(select).getAllByRole('option')
    expect(options.map((o) => o.textContent)).toEqual(['Choose a video', 'Video 1', 'Video 2', 'Video 10'])
    expect(options[1].value).toBe('job:j1') // already analysed: reused, not analysed again
    fireEvent.change(select, { target: { value: 'lib:Video 2.mp4' } })
    await waitFor(() => expect(api.analyseLibraryVideo).toHaveBeenCalledWith('madhapur', 'South', 'Video 2.mp4'))
    expect(api.chooseSignalVideo).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByText(/Analysing this video/)).toBeTruthy())
  })

  it('says when an upload is being analysed or failed', async () => {
    const state = withLane('East', { pending_upload: { status: 'running', original_filename: 'e.mp4' } }, { high_risk: true })
    state.lanes.South = { ...state.lanes.South, pending_upload: { status: 'failed', original_filename: 's.mp4', error_summary: 'The video could not be read.' } }
    api.fetchSignalState.mockResolvedValue(state)
    await renderAndChoose()
    expect(article('East').getByText('Analysing e.mp4…')).toBeTruthy()
    expect(article('South').getByText('Analysis of s.mp4 failed: The video could not be read.')).toBeTruthy()
  })
})
