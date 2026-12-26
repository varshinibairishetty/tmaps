// Component tests for shared UI pieces: honest missing states, risk labels, lifecycle, route guard,
// and a connection indicator that never claims "live" without a real connection.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

vi.mock('../services/socket.js', () => {
  const handlers = {}
  const socket = {
    connected: false,
    active: false,
    connect: vi.fn(),
    on: (ev, fn) => { handlers[ev] = fn },
    off: () => {},
    io: { on: () => {}, off: () => {} },
  }
  return { default: socket, updateSocketAuth: vi.fn() }
})

import { Metric, RiskBadge, JobLifecycle, EmptyState, ErrorState, RiskLegend } from '../components/ui/primitives.jsx'
import RequireAuth from '../components/ui/RequireAuth.jsx'
import { ConnectionSignal } from '../components/ui/AppShell.jsx'
import { AuthProvider } from '../context/AuthContext.jsx'

afterEach(() => { cleanup(); localStorage.clear() })

describe('Metric', () => {
  it('shows a measured zero as 0', () => {
    render(<Metric label="Open alerts" value={0} />)
    expect(screen.getByText('0')).toBeTruthy()
  })
  it('shows missing values as unavailable, never as a number', () => {
    render(<Metric label="Analyses" value={null} />)
    expect(screen.getByText('Unavailable')).toBeTruthy()
    expect(screen.queryByText('0')).toBeNull()
  })
})

describe('RiskBadge and legend', () => {
  it('labels a missing category as Not assessed', () => {
    render(<RiskBadge category={null} />)
    expect(screen.getByText('Not assessed')).toBeTruthy()
  })
  it('keeps Insufficient data neutral', () => {
    const { container } = render(<RiskBadge category="Insufficient data" />)
    expect(container.querySelector('.rs-badge--grey')).toBeTruthy()
  })
  it('uses the critical treatment only for Critical', () => {
    const { container } = render(<RiskBadge category="Critical" />)
    expect(container.querySelector('.rs-badge--purple.rs-badge--critical')).toBeTruthy()
  })
  it('lists the four approved tiers', () => {
    render(<RiskLegend />)
    for (const t of ['Low', 'Medium', 'High', 'Critical', 'Not assessed']) expect(screen.getByText(t, { exact: false })).toBeTruthy()
  })
})

describe('JobLifecycle', () => {
  it('marks a failed job as failed, not succeeded', () => {
    render(<JobLifecycle status="failed" />)
    expect(screen.getByText('Failed')).toBeTruthy()
    expect(screen.queryByText('Succeeded')).toBeNull()
  })
  it('marks the running step as current', () => {
    const { container } = render(<JobLifecycle status="running" />)
    const current = container.querySelector('[aria-current="step"]')
    expect(current.textContent).toContain('Running')
  })
})

describe('States', () => {
  it('renders empty and error states with retry', () => {
    const retry = vi.fn()
    render(<><EmptyState title="No analyses yet" /><ErrorState message="Server down" onRetry={retry} /></>)
    expect(screen.getByText('No analyses yet')).toBeTruthy()
    screen.getByText('Retry').click()
    expect(retry).toHaveBeenCalled()
  })
})

describe('RequireAuth', () => {
  it('redirects to /login without a token', () => {
    render(
      <AuthProvider>
        <MemoryRouter initialEntries={['/alerts']}>
          <Routes>
            <Route path="/login" element={<p>login page</p>} />
            <Route path="/alerts" element={<RequireAuth><p>secret</p></RequireAuth>} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    )
    expect(screen.getByText('login page')).toBeTruthy()
    expect(screen.queryByText('secret')).toBeNull()
  })
})

describe('ConnectionSignal', () => {
  it('does not claim a live connection when the socket is not connected', () => {
    render(<ConnectionSignal />)
    const status = screen.getByRole('status')
    expect(status.getAttribute('data-state')).not.toBe('connected')
    expect(status.textContent).not.toMatch(/connected/i)
  })
})
