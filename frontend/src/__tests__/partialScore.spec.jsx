// D95: a score made without every input says so wherever scores are shown side by side.
import { describe, it, expect, afterEach, beforeAll } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { PartialScoreNote } from '../components/ui/primitives.jsx'
import RiskTrendChart from '../components/dashboard/RiskTrendChart.jsx'
import { missingScoreInputs, partialScoreText } from '../utils/format.js'

beforeAll(() => {
  globalThis.ResizeObserver = globalThis.ResizeObserver || class { observe() {} unobserve() {} disconnect() {} }
})
afterEach(() => cleanup())

const full = { id: 'a', score: 47, category: 'Medium', location_id: 'x', created_at: '2026-12-19T13:00:00Z', inputs: { T: 85, W: 0, H: 28.8 } }
const noWeather = { ...full, id: 'b', score: 63, created_at: '2026-12-19T14:00:00Z', inputs: { T: 85, W: null, H: 28.8 } }

describe('score made without every input', () => {
  it('names what is missing; a real 0 is not missing; no score means no note', () => {
    expect(missingScoreInputs(full)).toEqual([])
    expect(partialScoreText(full)).toBeNull()
    expect(missingScoreInputs(noWeather)).toEqual(['weather'])
    expect(partialScoreText({ ...full, inputs: { T: 85, W: null, H: null } })).toMatch(/^Weather and accident history are missing\. This score uses traffic only\. Do not compare/)
    expect(missingScoreInputs({ ...noWeather, score: null })).toEqual([])
    render(<PartialScoreNote assessment={noWeather} />)
    expect(screen.getByText('Without weather')).toBeTruthy()
  })

  it('the trend warns when its scores used different inputs, and only then', () => {
    const locationsById = new Map([['x', { id: 'x', name: 'X' }]])
    render(<RiskTrendChart assessments={[noWeather, full]} total={2} locationsById={locationsById} />)
    expect(screen.getByText(/not all made with the same inputs/)).toBeTruthy()
    expect(screen.getByText('All three')).toBeTruthy()
    expect(screen.getByText('Without weather')).toBeTruthy()
    cleanup()
    render(<RiskTrendChart assessments={[{ ...full, id: 'c', created_at: '2026-12-19T15:00:00Z' }, full]} total={2} locationsById={locationsById} />)
    expect(screen.queryByText(/not all made with the same inputs/)).toBeNull()
  })
})
