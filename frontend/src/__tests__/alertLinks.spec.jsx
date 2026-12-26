// D89 (F8): links between an alert and its record. The API is mocked; these tests check the page only.
// A link from an analysis must open its own alert, the list shows the stored score, and a filter change
// must not leave a non-matching alert open.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

vi.mock('../services/socket.js', () => ({
  default: { connected: false, active: false, connect: vi.fn(), on: vi.fn(), off: vi.fn(), io: { on: () => {}, off: () => {} } },
  updateSocketAuth: vi.fn(),
}))
vi.mock('../context/AuthContext.jsx', () => ({
  useAuth: () => ({ token: 'test-token', user: { role: 'operator', name: 'Test Operator' } }),
}))
vi.mock('../services/api.js', () => ({
  fetchLocations: vi.fn(), fetchAlerts: vi.fn(), fetchAlert: vi.fn(), updateAlertStatus: vi.fn(),
  addAlertNote: vi.fn(), fetchAlertActions: vi.fn(), fetchAnalysis: vi.fn(), fetchAssessments: vi.fn(), fetchAssessment: vi.fn(),
}))

import * as api from '../services/api.js'
import Alerts from '../pages/Alerts.jsx'
import AnalysisDetail from '../pages/AnalysisDetail.jsx'

const alertOf = (id, category, score) => ({
  id, assessment_id: `assess-${id}`, location_id: 'miyapur', category, status: 'New',
  reasons: [{ type: 'score', score, category, completeness_pct: 70, method_version: 'pri-1' }],
  created_at: '2026-12-19T07:00:00Z',
})
const NEWEST = alertOf('newest01', 'High', 74)
const OLDER = alertOf('older001', 'Critical', 85)

const renderAt = (path) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/alerts" element={<Alerts />} />
      <Route path="/analyses/:jobId" element={<AnalysisDetail />} />
    </Routes>
  </MemoryRouter>
)
const detailText = () => document.querySelector('#rs-alert-detail')?.textContent || ''

beforeEach(() => {
  vi.clearAllMocks()
  api.fetchLocations.mockResolvedValue({ locations: [{ id: 'miyapur', name: 'Miyapur', verified: true }] })
  api.fetchAlerts.mockImplementation(async ({ category, assessment_id: aid } = {}) => {
    const items = [NEWEST, OLDER].filter((a) => (!category || a.category === category) && (!aid || a.assessment_id === aid))
    return { items, total: items.length, limit: 20, offset: 0 }
  })
  api.fetchAlert.mockResolvedValue(OLDER)
  api.fetchAlertActions.mockResolvedValue({ items: [], total: 0 })
})
afterEach(() => cleanup())

describe('Alert and record links (D89)', () => {
  it('opens the linked alert, not the newest one', async () => {
    renderAt('/alerts?alert=older001')
    await waitFor(() => expect(detailText()).toContain('Alert older001'))
    expect(api.fetchAlert).toHaveBeenCalledWith('older001')
    expect(detailText()).not.toContain('newest01')
  })

  it('without a link, opens the newest alert', async () => {
    renderAt('/alerts')
    await waitFor(() => expect(detailText()).toContain('Alert newest01'))
  })

  it('says the alert no longer exists when the linked alert is unknown', async () => {
    api.fetchAlert.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }))
    renderAt('/alerts?alert=gone')
    expect(await screen.findByText('Alert no longer exists')).toBeTruthy()
    expect(document.querySelector('#rs-alert-detail')).toBeNull()
  })

  it('shows the stored score of each alert in the list', async () => {
    renderAt('/alerts')
    await waitFor(() => expect(document.querySelectorAll('.rs-alerts-item')).toHaveLength(2))
    const rows = [...document.querySelectorAll('.rs-alerts-item')].map((el) => el.textContent)
    expect(rows[0]).toContain('Score 74')
    expect(rows[1]).toContain('Score 85')
  })

  it('a filter change opens a matching alert', async () => {
    renderAt('/alerts')
    await waitFor(() => expect(detailText()).toContain('Alert newest01'))
    fireEvent.click(screen.getByRole('button', { name: 'Critical' }))
    await waitFor(() => expect(detailText()).toContain('Alert older001'))
  })

  it('the analysis page shows its alert with a link to that alert', async () => {
    api.fetchAnalysis.mockResolvedValue({ id: 'job-1', status: 'succeeded', finished_at: '2026-12-19T07:00:00Z', video: { original_filename: 'a.mp4', location_id: 'miyapur' }, result: { frames: [] } })
    api.fetchAssessments.mockResolvedValue({ items: [{ id: 'assess-older001', analysis_job_id: 'job-1', score: 85, category: 'Critical', inputs: {}, factors: [], missing_inputs: [], sources: {} }], total: 1 })
    renderAt('/analyses/job-1')
    const link = await screen.findByRole('link', { name: 'Open this alert' })
    expect(link.getAttribute('href')).toBe('/alerts?alert=older001')
  })
})
