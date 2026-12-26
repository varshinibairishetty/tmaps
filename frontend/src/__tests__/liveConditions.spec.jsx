// "Conditions now" (D87): provider values are shown as given; a missing one is "Unavailable", never a guess.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, within, cleanup } from '@testing-library/react'

vi.mock('../services/api.js', () => ({ fetchLocationRiskAnalysis: vi.fn() }))

const { fetchLocationRiskAnalysis } = await import('../services/api.js')
const { default: LiveConditions } = await import('../components/dashboard/LiveConditions.jsx')

const LOCATIONS = [{ id: 'a', short_name: 'Place A' }, { id: 'b', short_name: 'Place B' }]
const AT = '2026-12-18T18:36:05.608Z'
const full = {
  weather: { retrieved_at: AT, data_freshness: 'live', conditions: { condition_text: 'Overcast', temperature_c: 22.8, precipitation_mm: 0 } },
  traffic_flow: { retrieved_at: AT, data_freshness: 'live', metrics: { current_speed_kmh: 21, free_flow_speed_kmh: 36, road_closed: false } },
}
const row = async (name) => within((await screen.findByRole('rowheader', { name })).closest('tr'))

describe('LiveConditions', () => {
  beforeEach(() => { fetchLocationRiskAnalysis.mockReset() })
  afterEach(cleanup)

  it('shows the provider values, including a real 0', async () => {
    fetchLocationRiskAnalysis.mockResolvedValue(full)
    render(<LiveConditions locations={LOCATIONS} />)
    const a = await row('Place A')
    expect(a.getByText('Overcast, 22.8 °C')).toBeTruthy()
    expect(a.getByText('0 mm')).toBeTruthy()
    expect(a.getByText('21 km/h')).toBeTruthy()
    expect(a.getByText('36 km/h')).toBeTruthy()
  })

  it('shows Unavailable when a provider gives nothing or a location fails', async () => {
    fetchLocationRiskAnalysis.mockImplementation((id) => (id === 'a'
      ? Promise.resolve({ ...full, traffic_flow: { metrics: null } })
      : Promise.reject(new Error('down'))))
    render(<LiveConditions locations={LOCATIONS} />)
    expect((await row('Place A')).getAllByText('Unavailable')).toHaveLength(2)
    expect((await row('Place B')).getAllByText('Unavailable')).toHaveLength(4)
  })

  it('says when the weather is only the last known answer', async () => {
    fetchLocationRiskAnalysis.mockResolvedValue({ ...full, weather: { ...full.weather, data_freshness: 'stale' } })
    render(<LiveConditions locations={LOCATIONS.slice(0, 1)} />)
    expect((await row('Place A')).getByText(/^Last known, /)).toBeTruthy()
  })
})
