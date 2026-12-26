// D93: the upload form refuses a recording time in the future and says so.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

vi.mock('../services/socket.js', () => ({
  default: { connected: false, active: false, connect: vi.fn(), on: vi.fn(), off: vi.fn(), io: { on: () => {}, off: () => {} } },
  updateSocketAuth: vi.fn(),
}))
vi.mock('../context/AuthContext.jsx', () => ({ useAuth: () => ({ token: 't', user: { role: 'operator', name: 'Test' } }) }))
vi.mock('../services/api.js', () => ({ fetchLocations: vi.fn(), fetchAnalyses: vi.fn(), createAnalysisWithProgress: vi.fn() }))

import * as api from '../services/api.js'
import Analyses from '../pages/Analyses.jsx'
import { dateToLocalInput } from '../utils/format.js'

const local = (offsetMinutes) => dateToLocalInput(new Date(Date.now() + offsetMinutes * 60000))

async function openForm() {
  const { container } = render(<MemoryRouter><Analyses /></MemoryRouter>)
  await screen.findByRole('option', { name: /KPHB Colony/ })
  const file = new File([new Uint8Array(10)], 'clip.mp4', { type: 'video/mp4' })
  fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [file] } })
  fireEvent.change(screen.getByLabelText('Location'), { target: { value: 'kphb-colony' } })
  return { input: screen.getByLabelText('Recorded at (IST)'), form: container.querySelector('form') }
}

beforeEach(() => {
  vi.clearAllMocks()
  globalThis.URL.createObjectURL = vi.fn(() => 'blob:preview')
  globalThis.URL.revokeObjectURL = vi.fn()
  api.fetchLocations.mockResolvedValue({ locations: [{ id: 'kphb-colony', name: 'KPHB Colony' }] })
  api.fetchAnalyses.mockResolvedValue({ items: [], total: 0, limit: 20, offset: 0 })
})
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('Recorded at', () => {
  it('a future time shows a message, marks the field and cannot be uploaded', async () => {
    const { input, form } = await openForm()
    fireEvent.change(input, { target: { value: local(20 * 24 * 60) } })
    expect(screen.getByRole('alert').textContent).toBe('This date is in the future. Enter the date and time the video was recorded.')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByRole('button', { name: /Upload and analyse/ }).disabled).toBe(true)
    fireEvent.submit(form)
    expect(api.createAnalysisWithProgress).not.toHaveBeenCalled()
  })

  it('a past time clears the message and enables the upload', async () => {
    const { input } = await openForm()
    fireEvent.change(input, { target: { value: local(60) } })
    expect(screen.getByRole('alert')).toBeTruthy()
    fireEvent.change(input, { target: { value: local(-60) } })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: /Upload and analyse/ }).disabled).toBe(false)
  })

  it('the picker stops at the current time, also when the page was opened earlier', async () => {
    const { input } = await openForm()
    vi.useFakeTimers({ now: new Date(Date.UTC(2030, 0, 2, 3, 35)), toFake: ['Date'] }) // 09:05 in India (IST)
    fireEvent.focus(input)
    expect(input.getAttribute('max')).toBe('2030-01-02T09:05')
  })
})
