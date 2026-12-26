// T6.3 acceptance check: on the analysis / assessment detail page, a null Provisional Risk Index score is
// shown as "Insufficient data", never as 0. A real score of 0 must still be shown as 0.
// The API, socket and auth are mocked. The assessment fixtures follow the shape the backend returns
// (backend/services/assessmentService.js, backend/utils/riskIndex.js; backend/__tests__/assessments.test.js
// "insufficient data through the worker": score null, category "Insufficient data", T missing "no_frames").
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

vi.mock('../services/socket.js', () => ({
  default: { connected: false, active: false, connect: vi.fn(), on: vi.fn(), off: vi.fn(), io: { on: () => {}, off: () => {} } },
  updateSocketAuth: vi.fn(),
}))

vi.mock('../context/AuthContext.jsx', () => ({
  useAuth: () => ({ token: 'test-token', user: { role: 'operator', name: 'Test Operator' } }),
}))

vi.mock('../services/api.js', () => ({
  fetchAnalysis: vi.fn(),
  fetchAssessments: vi.fn(),
  fetchAssessment: vi.fn(),
  fetchAlerts: vi.fn(),
  fetchLocations: vi.fn(),
}))

import * as api from '../services/api.js'
import AnalysisDetail from '../pages/AnalysisDetail.jsx'

const LABEL = 'Provisional Risk Index — not a validated accident probability'

const JOB = {
  id: 'job-null-1',
  status: 'succeeded',
  location_id: 'madhapur',
  created_at: '2026-12-16T04:00:00.000Z',
  started_at: '2026-12-16T04:00:01.000Z',
  finished_at: '2026-12-16T04:00:20.000Z',
  video: { original_filename: 'clip.mp4' },
  result: { frames: [], frames_processed: 0, frame_interval: 5, total_frames_in_video: 0 },
}

const WEATHER_SOURCE = {
  kind: 'retrieved_context',
  weather_record_id: 'w-1',
  provider: 'open-meteo-forecast',
  observed_time: '2026-12-16T04:00:00.000Z',
  freshness: 'fresh',
  time_basis: 'nearest_hour',
}

// Score null: T is missing, so the backend produces no score (riskIndex.js: score null, factors []).
const NULL_ASSESSMENT = {
  id: 'assess-null-1',
  analysis_job_id: JOB.id,
  location_id: 'madhapur',
  score: null,
  category: 'Insufficient data',
  label: LABEL,
  inputs: { T: null, W: 0, H: null },
  factors: [],
  completeness_pct: 25,
  missing_inputs: [
    { input: 'T', reasons: ['no_frames'] },
    { input: 'H', reasons: ['historical_context_not_available'] },
  ],
  method_version: 'pri-1',
  sources: {
    T: { kind: 'observed', analysis_job_id: JOB.id, frames_processed: 0, missing_reason: 'no_frames' },
    W: WEATHER_SOURCE,
    H: { kind: 'missing', reason: 'historical_context_not_available' },
    demo: false,
  },
  location_provenance: null,
  created_at: '2026-12-16T04:00:21.000Z',
}

// A real score of 0 (T = 0 and W = 0 are valid inputs): must be shown as 0, not as missing.
const ZERO_ASSESSMENT = {
  ...NULL_ASSESSMENT,
  id: 'assess-zero-1',
  score: 0,
  category: 'Low',
  inputs: { T: 0, W: 0, H: null },
  factors: [
    { input: 'T', value: 0, weight: 0.643, contribution: 0 },
    { input: 'W', value: 0, weight: 0.357, contribution: 0 },
  ],
  completeness_pct: 70,
  missing_inputs: [{ input: 'H', reasons: ['historical_context_not_available'] }],
  sources: { ...NULL_ASSESSMENT.sources, T: { kind: 'observed', analysis_job_id: JOB.id, frames_processed: 41, missing_reason: null } },
}

function renderAt(path) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/analyses/:jobId" element={<AnalysisDetail />} />
        <Route path="/assessments/:assessmentId" element={<AnalysisDetail />} />
      </Routes>
    </MemoryRouter>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  api.fetchLocations.mockResolvedValue({ locations: [{ id: 'madhapur', name: 'Madhapur', verified: false }] })
  api.fetchAnalysis.mockResolvedValue(JOB)
  api.fetchAlerts.mockResolvedValue({ items: [], total: 0 })
})
afterEach(() => cleanup())

describe('Assessment detail: null score (T6.3 acceptance)', () => {
  it('opened by assessment id: shows "Insufficient data" and no 0 score', async () => {
    api.fetchAssessment.mockResolvedValue(NULL_ASSESSMENT)
    const { container } = renderAt('/assessments/assess-null-1')

    const dial = await screen.findByRole('img', { name: /insufficient data, no score/i })
    expect(dial.querySelector('.rs-dial__value').textContent).toBe('—')
    expect(dial.querySelector('.rs-dial__unit').textContent).toBe('Insufficient data')
    expect(dial.textContent).not.toMatch(/\b0\b/)
    expect(dial.textContent).not.toMatch(/of 100/)
    // No coloured score arc is drawn for a missing score.
    expect(dial.querySelector('.rs-detail-dial__arc')).toBeNull()

    expect(screen.getByText('Traffic from the video is needed for a score.')).toBeTruthy()
    expect(screen.getByTestId('card-traffic').textContent).toContain('Not measured')
    // Nowhere on the page is a score of 0 claimed.
    expect(container.textContent).not.toMatch(/\b0 of 100\b/)
    expect(screen.queryByRole('img', { name: /Provisional Risk Index 0 of 100/ })).toBeNull()
    // The missing traffic input is explained, not filled with a default.
    expect(screen.getAllByText(/No sampled frames in the result/).length).toBeGreaterThan(0)
  })

  it('opened by job id: the same null score is shown as "Insufficient data"', async () => {
    api.fetchAssessments.mockResolvedValue({ items: [NULL_ASSESSMENT], total: 1, limit: 1, offset: 0 })
    renderAt('/analyses/job-null-1')

    const dial = await screen.findByRole('img', { name: /insufficient data, no score/i })
    expect(dial.querySelector('.rs-dial__value').textContent).toBe('—')
    expect(dial.querySelector('.rs-dial__unit').textContent).toBe('Insufficient data')
    expect(api.fetchAssessments).toHaveBeenCalledWith({ analysis_job_id: 'job-null-1', limit: 1 })
  })

  it('a real score of 0 is still shown as 0 (missing and zero are different)', async () => {
    api.fetchAssessment.mockResolvedValue(ZERO_ASSESSMENT)
    renderAt('/assessments/assess-zero-1')

    const dial = await screen.findByRole('img', { name: /Provisional Risk Index 0 of 100, category Low/ })
    expect(dial.querySelector('.rs-dial__value').textContent).toBe('0')
    expect(dial.querySelector('.rs-dial__unit').textContent).toBe('of 100')
    expect(screen.queryByText(/needed for a score/)).toBeNull()
  })
})

// UI simplification (2026-12-16): technical run metrics, the per-frame graph and the Sources list are not
// shown; the vehicle mix and the weather readings saved for the run are. Missing weather is said plainly.
const FULL_JOB = {
  ...JOB,
  id: 'job-full-1',
  video: { original_filename: 'clip.mp4', location_id: 'madhapur', recorded_at: '2026-12-03T14:57:00.000Z' },
  result: {
    frames: [{ frame_index: 0, timestamp_sec: 0, vehicle_count: 5 }, { frame_index: 5, timestamp_sec: 0.2, vehicle_count: 6 }],
    frames_processed: 72,
    frame_interval: 5,
    total_frames_in_video: 360,
    processing_time_sec: 11.85,
    indicators: {
      mean_vehicles_per_sampled_frame: { value: 5.65, unit: 'detections' },
      peak_vehicles_in_frame: { value: 11, unit: 'detections' },
      latest_vehicles_in_frame: { value: 5, unit: 'detections' },
      detection_sum_over_sampled_frames: { value: 407, unit: 'detections' },
      density_pct: { value: 20, unit: '%' },
      density_band: { value: 'Free Flow', unit: 'category' },
      tracked_vehicle_estimate: { value: 182, unit: 'tracks' },
      detection_sum_by_class: { value: { car: 320, motorcycle: 60, bus: 20, truck: 7 }, unit: 'detections' },
      class_mix: { value: { car: 0.786, motorcycle: 0.147, bus: 0.049, truck: 0.017 }, unit: 'share' },
    },
  },
}

const SCORED = {
  ...ZERO_ASSESSMENT,
  id: 'assess-full-1',
  analysis_job_id: FULL_JOB.id,
  score: 13,
  inputs: { T: 20, W: 0, H: null },
  factors: [
    { input: 'T', value: 20, weight: 0.643, contribution: 12.9 },
    { input: 'W', value: 0, weight: 0.357, contribution: 0 },
  ],
  weather: {
    provider: 'open-meteo-forecast',
    observed_time: '2026-12-03T15:00:00.000Z',
    requested_time: '2026-12-03T14:57:00.000Z',
    freshness: 'live',
    precipitation_mm: 0,
    visibility_km: 9.3,
    wind_speed_10m_kmh: 7.1,
    missing_inputs: [],
  },
}

describe('Analysis detail: compact dashboard view', () => {
  async function openFull(assessment) {
    api.fetchAnalysis.mockResolvedValue(FULL_JOB)
    api.fetchAssessments.mockResolvedValue({ items: [assessment], total: 1, limit: 1, offset: 0 })
    const view = renderAt('/analyses/job-full-1')
    await screen.findByTestId('card-risk')
    return view
  }

  it('hides technical metrics, graphs, formulas, source lists and long explanations', async () => {
    const { container } = await openFull(SCORED)
    const text = container.textContent
    for (const gone of [
      'Sampled frames processed', 'Frames in the video', 'Frame interval', 'AI processing time',
      'Mean detections', 'Peak detections', 'latest sampled frame', 'summed over sampled frames',
      'Corridor density', 'Density band', 'IoU tracker', 'Detections per sampled frame', 'Detections by class',
      'Sources', 'Assessment id', 'Method version', 'Approved formula', 'R = ', 'combines traffic in the video',
      'left out, never guessed', 'not measured at the junction', 'Based on 2 of 3', 'open-meteo-forecast',
    ]) {
      expect(text, gone).not.toContain(gone)
    }
    expect(container.querySelector('.recharts-wrapper')).toBeNull()
    // The risk card's label line was removed on owner request (D108).
    expect(screen.queryByText(LABEL)).toBeNull()
    // The location is the page title.
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Madhapur')
  })

  it('summary cards: risk, traffic in plain words, vehicle mix', async () => {
    await openFull(SCORED)
    expect(screen.getByRole('img', { name: /Provisional Risk Index 13 of 100, category Low/ })).toBeTruthy()
    const traffic = screen.getByTestId('card-traffic').textContent
    expect(traffic).toContain('Light traffic')
    expect(traffic).toContain('Mostly cars (79%)')
    const mix = screen.getByRole('list', { name: /Share of vehicle detections by type/ })
    expect(mix.textContent).toMatch(/Cars\s*79%/)
  })

  it('weather available with a genuine 0: "No adverse weather", readings shown, +0.0 in the breakdown', async () => {
    await openFull(SCORED)
    const card = screen.getByTestId('card-weather').textContent
    expect(card).toContain('No adverse weather')
    expect(card).toMatch(/Rainfall\s*0\.0 mm/)
    expect(card).toMatch(/Visibility\s*9\.3 km/)
    expect(card).toMatch(/Wind speed\s*7\.1 km\/h/)
    const rows = screen.getByRole('list', { name: 'Score breakdown' }).textContent
    expect(rows).toMatch(/Traffic\s*Light traffic \(level 20 of 100\)\s*\+12\.9/)
    expect(rows).toMatch(/Weather\s*No rain, good visibility and light wind, so nothing is added\s*\+0\.0/)
    expect(rows).toMatch(/Score\s*13 \/ 100/)
    // The CC BY 4.0 credit Open-Meteo requires is shown once, in the weather card (D112).
    expect(screen.getAllByTestId('open-meteo-credit')).toHaveLength(1)
    expect(within(screen.getByTestId('card-weather')).getByText('Weather data by Open-Meteo.com')).toBeTruthy()
  })

  // D93: the page says why weather is missing and that the score was made without it.
  it.each([
    ['service down', { requested_time: '2026-12-03T09:00:00.000Z', freshness: 'unavailable', missing_inputs: ['precipitation: http_status_503'] },
      ['precipitation: record_unavailable'], /weather service was not available/],
    ['future date', { requested_time: '2027-01-08T13:05:00.000Z', freshness: 'unavailable', missing_inputs: ['precipitation: http_status_503'] },
      ['precipitation: record_unavailable'], /recording date was in the future/],
    ['old recording', { requested_time: '2024-03-10T10:20:00.000Z', freshness: 'live', precipitation_mm: 0.3, wind_speed_10m_kmh: 12, missing_inputs: ['visibility: not_provided_by_source'] },
      ['visibility: not_provided_by_source'], /no visibility records for a recording this old/],
    ['no record', null, ['weather_record_unavailable'], /No complete weather record was found/],
  ])('missing weather is explained: %s', async (_name, weather, reasons, expected) => {
    await openFull({
      ...SCORED,
      created_at: '2026-12-19T13:07:00.000Z',
      weather,
      score: 63,
      category: 'Medium',
      inputs: { T: 85, W: null, H: 28.8 },
      factors: [{ input: 'T', value: 85, weight: 0.6, contribution: 51 }, { input: 'H', value: 28.8, weight: 0.4, contribution: 11.52 }],
      missing_inputs: [{ input: 'W', reasons }],
    })
    const card = screen.getByTestId('card-weather').textContent
    expect(card).toContain('Weather unavailable')
    expect(card).toContain('Not included in the score.')
    expect(card).toMatch(expected)
    expect(screen.getByTestId('score-note').textContent).toBe(
      'Weather is missing. This score uses traffic and accident history only. Do not compare it directly with a score that uses all three inputs.')
  })

  it('has no "Current-condition assessment…" line under the risk (removed on owner request, D108)', async () => {
    await openFull({ ...SCORED, created_at: '2026-12-19T13:16:42.000Z', weather: { ...SCORED.weather, requested_time: '2026-12-19T13:16:40.000Z' } })
    expect(screen.queryByTestId('score-basis')).toBeNull()
    expect(screen.queryByText(/uploaded video footage/)).toBeNull()
  })

  it('readings say which time they are from (D94)', async () => {
    await openFull({ ...SCORED, weather: { ...SCORED.weather, requested_time: '2026-12-19T13:14:00.000Z' } })
    expect(screen.getByTestId('card-weather').textContent).toMatch(/Weather at this location on .*2026/)
  })

  it('no missing-weather note when weather is in the score', async () => {
    await openFull({ ...SCORED, inputs: { T: 20, W: 0, H: 30 } })
    expect(screen.queryByTestId('score-note')).toBeNull()
    expect(screen.getByTestId('card-weather').textContent).not.toContain('Not included')
  })

  it('missing weather is not a zero: "Weather unavailable", no readings, no points, no credit', async () => {
    const noWeather = {
      ...SCORED,
      weather: null,
      factors: [{ input: 'T', value: 20, weight: 1, contribution: 20 }],
      score: 20,
      inputs: { T: 20, W: null, H: null },
      missing_inputs: [
        { input: 'W', reasons: ['weather_record_unavailable'] },
        { input: 'H', reasons: ['historical_context_not_available'] },
      ],
    }
    await openFull(noWeather)
    const card = screen.getByTestId('card-weather').textContent
    expect(card).toContain('Weather unavailable')
    expect(card).toContain('Not included in the score')
    expect(card).not.toMatch(/mm|km/)
    expect(card).not.toContain('No adverse weather')
    const rows = screen.getByRole('list', { name: 'Score breakdown' }).textContent
    expect(rows).toMatch(/Weather\s*Not included: weather unavailable\s*—/)
    expect(rows).not.toContain('+0.0')
    expect(screen.queryByTestId('open-meteo-credit')).toBeNull()
  })

  it('a real traffic level of 0 with no vehicles says "No vehicles detected", not "Light traffic"', async () => {
    const empty = {
      ...SCORED,
      score: 0,
      factors: [{ input: 'T', value: 0, weight: 0.643, contribution: 0 }, { input: 'W', value: 0, weight: 0.357, contribution: 0 }],
      inputs: { T: 0, W: 0, H: null },
    }
    api.fetchAnalysis.mockResolvedValue({ ...FULL_JOB, result: { ...FULL_JOB.result, indicators: {} } })
    api.fetchAssessments.mockResolvedValue({ items: [empty], total: 1, limit: 1, offset: 0 })
    renderAt('/analyses/job-full-1')
    const card = (await screen.findByTestId('card-traffic')).textContent
    expect(card).toContain('No vehicles detected')
    expect(card).not.toContain('Light traffic')
    expect(screen.getByRole('list', { name: 'Score breakdown' }).textContent).toMatch(/No vehicles detected \(level 0 of 100\)\s*\+0\.0/)
  })

  it('accident history: shown as unavailable, never as a value', async () => {
    await openFull(SCORED)
    const card = screen.getByTestId('card-history').textContent
    expect(card).toContain('Unavailable')
    expect(card).toContain('Historical accident data unavailable')
    const rows = screen.getByRole('list', { name: 'Score breakdown' }).textContent
    expect(rows).toMatch(/Accident history\s*Not included: historical accident data unavailable\s*—/)
  })
})
