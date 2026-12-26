// UI acceptance fix 1: an expired or invalid session must end cleanly instead of looping
// /login → protected page → 401 → /login. These tests use the real AuthProvider, RequireAuth, Login
// page and services/api.js; only fetch() and the socket are replaced.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'
import { useEffect, useState } from 'react'

vi.mock('../services/socket.js', () => ({
  default: { connected: false, active: false, connect: vi.fn(), on: vi.fn(), off: vi.fn(), io: { on: () => {}, off: () => {} } },
  updateSocketAuth: vi.fn(),
}))

import { AuthProvider, useAuth } from '../context/AuthContext.jsx'
import RequireAuth from '../components/ui/RequireAuth.jsx'
import Login from '../pages/Login.jsx'
import { requestJson } from '../services/api.js'

const USER = { id: 'u1', name: 'Test Operator', role: 'operator' }

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) }
}

// A protected page that loads data the way the real pages do.
function AlertsProbe() {
  const location = useLocation()
  const [state, setState] = useState('loading')
  useEffect(() => {
    requestJson('/api/alerts').then(() => setState('loaded'), (err) => setState(`error ${err.status}`))
  }, [])
  return <div>Protected page {location.pathname}{location.search}: {state}</div>
}

function TokenProbe() {
  const { token } = useAuth()
  return <div data-testid="token">{token || 'none'}</div>
}

function renderApp(initialPath) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <AuthProvider>
        <TokenProbe />
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/alerts" element={<RequireAuth><AlertsProbe /></RequireAuth>} />
          <Route path="/" element={<RequireAuth><div>Home</div></RequireAuth>} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>
  )
}

let fetchMock
beforeEach(() => {
  localStorage.clear()
  fetchMock = vi.fn()
  globalThis.fetch = fetchMock
})
afterEach(() => { cleanup(); localStorage.clear() })

describe('expired session', () => {
  it('a 401 clears the stale token, shows the login page with a notice, and does not bounce back', async () => {
    localStorage.setItem('traffic_ai_token', 'expired-token')
    localStorage.setItem('traffic_ai_user', JSON.stringify(USER))
    fetchMock.mockImplementation(async (url) => {
      if (String(url).endsWith('/api/auth/me')) return jsonResponse(200, { user: USER })
      return jsonResponse(401, { error: 'Unauthorized', message: 'Token has expired or is invalid.' })
    })

    renderApp('/alerts?status=New')

    expect(await screen.findByText(/Your session has ended/)).toBeTruthy()
    expect(localStorage.getItem('traffic_ai_token')).toBeNull()
    expect(screen.getByTestId('token').textContent).toBe('none')
    // Stays on the login page (the old code redirected straight back to the failing page).
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.getByRole('button', { name: /Sign in/ })).toBeTruthy()
    expect(screen.queryByText(/Protected page/)).toBeNull()
  })

  it('signing in again returns to the original internal page, query string included', async () => {
    localStorage.setItem('traffic_ai_token', 'expired-token')
    localStorage.setItem('traffic_ai_user', JSON.stringify(USER))
    let loggedIn = false
    fetchMock.mockImplementation(async (url, opts = {}) => {
      const u = String(url)
      if (u.endsWith('/api/auth/login')) {
        loggedIn = true
        return jsonResponse(200, { token: 'fresh-token', user: USER })
      }
      if (u.endsWith('/api/auth/me')) return jsonResponse(200, { user: USER })
      const auth = opts.headers && opts.headers.Authorization
      if (loggedIn && auth === 'Bearer fresh-token') return jsonResponse(200, { items: [], total: 0 })
      return jsonResponse(401, { message: 'Token has expired or is invalid.' })
    })

    renderApp('/alerts?status=New')
    await screen.findByText(/Your session has ended/)

    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'operator@example.test' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'not-a-real-password' } })
    fireEvent.click(screen.getByRole('button', { name: /Sign in/ }))

    expect(await screen.findByText('Protected page /alerts?status=New: loaded')).toBeTruthy()
    expect(localStorage.getItem('traffic_ai_token')).toBe('fresh-token')
    expect(screen.queryByText(/Your session has ended/)).toBeNull()
  })

  it('a wrong password on the login page does not count as an expired session', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { error: 'Unauthorized', message: 'Invalid email or password.' }))
    renderApp('/login')

    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'operator@example.test' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong' } })
    fireEvent.click(screen.getByRole('button', { name: /Sign in/ }))

    expect(await screen.findByText('Email or password is incorrect')).toBeTruthy()
    expect(screen.queryByText(/Your session has ended/)).toBeNull()
  })
})

describe('a valid session is not ended by unrelated errors', () => {
  it('a 403 (wrong role) keeps the session', async () => {
    localStorage.setItem('traffic_ai_token', 'good-token')
    localStorage.setItem('traffic_ai_user', JSON.stringify(USER))
    fetchMock.mockImplementation(async (url) => {
      if (String(url).endsWith('/api/auth/me')) return jsonResponse(200, { user: USER })
      return jsonResponse(403, { message: 'Forbidden' })
    })

    renderApp('/alerts')

    expect(await screen.findByText(/: error 403/)).toBeTruthy()
    expect(localStorage.getItem('traffic_ai_token')).toBe('good-token')
  })

  it('the backend being unreachable at start-up keeps the session', async () => {
    localStorage.setItem('traffic_ai_token', 'good-token')
    localStorage.setItem('traffic_ai_user', JSON.stringify(USER))
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    renderApp('/')

    expect(await screen.findByText('Home')).toBeTruthy()
    expect(localStorage.getItem('traffic_ai_token')).toBe('good-token')
    warn.mockRestore()
  })

  it('a late 401 for an older token does not end a newer session', async () => {
    localStorage.setItem('traffic_ai_token', 'old-token')
    localStorage.setItem('traffic_ai_user', JSON.stringify(USER))
    let releaseOld
    fetchMock.mockImplementation((url) => {
      if (String(url).endsWith('/api/auth/me')) return Promise.resolve(jsonResponse(200, { user: USER }))
      return new Promise((resolve) => { releaseOld = () => resolve(jsonResponse(401, { message: 'Token has expired or is invalid.' })) })
    })

    renderApp('/')
    await screen.findByText('Home')

    // A request leaves with the old token…
    let outcome
    const pending = requestJson('/api/alerts').catch((err) => { outcome = err.status })
    // …the user signs in again in the meantime (new token stored)…
    localStorage.setItem('traffic_ai_token', 'new-token')
    // …then the old request's 401 arrives.
    await act(async () => { releaseOld(); await pending })

    expect(outcome).toBe(401)
    expect(localStorage.getItem('traffic_ai_token')).toBe('new-token')
  })
})
