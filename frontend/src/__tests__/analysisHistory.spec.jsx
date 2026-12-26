// D91: the analysis page shows the saved area accident history, and says so plainly when there is none.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

vi.mock('../services/socket.js', () => ({
  default: { connected: false, active: false, connect: vi.fn(), on: vi.fn(), off: vi.fn(), io: { on: () => {}, off: () => {} } },
  updateSocketAuth: vi.fn(),
}))
vi.mock('../context/AuthContext.jsx', () => ({ useAuth: () => ({ token: 't', user: { role: 'operator', name: 'Test' } }) }))
vi.mock('../services/api.js', () => ({
  fetchAnalysis: vi.fn(), fetchAssessments: vi.fn(), fetchAssessment: vi.fn(), fetchAlerts: vi.fn(), fetchLocations: vi.fn(),
}))

import * as api from '../services/api.js'
import AnalysisDetail from '../pages/AnalysisDetail.jsx'

const JOB = { id: 'job-1', status: 'succeeded', finished_at: '2026-12-01T00:00:00.000Z', video: { location_id: 'hitec-city' }, result: {} }
const base = {
  id: 'a-1', analysis_job_id: 'job-1', location_id: 'hitec-city', score: 45, category: 'Medium',
  label: 'Provisional Risk Index — not a validated accident probability', completeness_pct: 100, missing_inputs: [],
}

async function open(assessment) {
  api.fetchAnalysis.mockResolvedValue(JOB)
  api.fetchAssessments.mockResolvedValue({ items: [assessment], total: 1 })
  api.fetchAlerts.mockResolvedValue({ items: [], total: 0 })
  api.fetchLocations.mockResolvedValue({ locations: [] })
  render(
    <MemoryRouter initialEntries={['/analyses/job-1']}>
      <Routes><Route path="/analyses/:jobId" element={<AnalysisDetail />} /></Routes>
    </MemoryRouter>,
  )
  return within(await screen.findByTestId('card-history'))
}

afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('accident history on the analysis page', () => {
  it('shows the level and the wards with their counts, without the long text or a source link (D108)', async () => {
    const card = await open({
      ...base,
      inputs: { T: 68, W: 0, H: 46 },
      factors: [{ input: 'T', value: 68, weight: 0.45, contribution: 30.6 }, { input: 'W', value: 0, weight: 0.25, contribution: 0 },
        { input: 'H', value: 46, weight: 0.3, contribution: 13.8 }],
      sources: { H: { kind: 'reference_statistics', highest_ward_count: 33, radius_m: 500, period: { from: '2017-01-01', to: '2019-12-31' }, source_url: 'https://example.org/study',
        wards: [{ ward_no: 107, name: 'Madhapur', count_min: 6, count_max: 9, exact: false }, { ward_no: 104, name: 'Kondapur', count_min: 23, count_max: 23, exact: true }] } },
    })
    expect(card.getByText('Level 46 of 100')).toBeTruthy()
    expect(card.queryByText(/2017|2019|Level 100 means|design choices/)).toBeNull()
    expect(card.getByText('6–9 fatal pedestrian crashes')).toBeTruthy()
    expect(card.getByText('23 fatal pedestrian crashes')).toBeTruthy()
    expect(card.queryByRole('link')).toBeNull()
    expect(screen.getByText('Area level 46 of 100')).toBeTruthy()
    expect(screen.getByText('+13.8')).toBeTruthy()
  })

  it('an older assessment without history still says it is unavailable', async () => {
    const card = await open({
      ...base, inputs: { T: 68, W: 0, H: null },
      factors: [{ input: 'T', value: 68, weight: 0.64, contribution: 43.7 }],
      missing_inputs: [{ input: 'H', reasons: ['historical_context_not_available'] }],
      sources: { H: { kind: 'missing', reason: 'historical_context_not_available' } },
    })
    expect(card.getByText('Unavailable')).toBeTruthy()
    expect(card.queryByRole('link')).toBeNull()
    expect(card.queryByText(/Level 100 means/)).toBeNull()
  })
})
