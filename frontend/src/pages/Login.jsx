// src/pages/Login.jsx
//
// RoadSense AI sign-in (T6.1). Full-screen split layout: a decorative road backdrop with the product
// purpose on one side, the sign-in form on the other. Signs in through useAuth().login(email, password)
// (POST /api/auth/login). No demo accounts or prefilled credentials are shipped in the source (D7).

import { useState } from 'react'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from '../context/AuthContext.jsx'
import Icon, { BrandMark } from '../components/ui/Icon.jsx'
import { RoadBackdrop } from '../components/ui/primitives.jsx'
import '../styles/pages/login.css'

const NETWORK_MESSAGE = 'Cannot reach the RoadSense server. Check that the backend is running, then try again.'

// The older apiFetch helper used by login() throws without a status, so a 401 is also recognised by
// the backend's message ("Invalid email or password.") or the generic "returned 401" text.
function describeLoginError(err) {
  if (err instanceof TypeError) return NETWORK_MESSAGE
  const message = err && typeof err.message === 'string' ? err.message : ''
  if (err && err.status === 401) return 'Email or password is incorrect'
  if (/invalid email or password/i.test(message) || /returned 401\b/.test(message)) return 'Email or password is incorrect'
  return message || 'Sign-in failed. Please try again.'
}

function safeRedirect(from) {
  // Only same-app paths; never an external URL, never back to /login.
  if (typeof from === 'string' && from.startsWith('/') && !from.startsWith('//') && !from.startsWith('/login')) return from
  return '/'
}

export default function Login() {
  const { login, token, sessionExpired } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const target = safeRedirect(location.state && location.state.from)

  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState(null)
  const [submitting, setSubmitting] = useState(false)

  if (token && !submitting) {
    return <Navigate to={target} replace />
  }

  async function handleSubmit(event) {
    event.preventDefault()
    if (submitting) return
    setError(null)
    setSubmitting(true)
    try {
      await login(email.trim(), password)
      navigate(target, { replace: true })
    } catch (err) {
      setError(describeLoginError(err))
      setSubmitting(false)
    }
  }

  const canSubmit = email.trim() !== '' && password !== '' && !submitting

  return (
    <div className="rs-login">
      <section className="rs-login-brand" aria-labelledby="rs-login-brand-title">
        <RoadBackdrop variant="tall" className="rs-login-brand__road" />
        <div className="rs-login-brand__inner">
          <div className="rs-login-brand__logo">
            <BrandMark className="rs-login-brand__mark" />
            <span className="rs-login-brand__name" id="rs-login-brand-title">RoadSense <em>AI</em></span>
          </div>
          <div className="rs-login-brand__copy">
            <span className="rs-eyebrow">Traffic control room · Hyderabad</span>
            <p className="rs-login-brand__headline">
              Smart traffic and <em>accident risk</em> monitoring.
            </p>
          </div>
        </div>
      </section>

      <main className="rs-login-main">
        <div className="rs-login-card rs-enter">
          <div className="rs-login-card__head">
            <h1 className="rs-login-card__title">Sign in</h1>
            <p className="rs-login-card__sub">Use the account your administrator created for you.</p>
          </div>

          {sessionExpired && !error && (
            <div className="rs-notice rs-notice--warn rs-login-card__error" role="status">
              <Icon name="clock" />
              <div>Your session has ended. Sign in again to continue where you left off.</div>
            </div>
          )}

          {error && (
            <div className="rs-notice rs-notice--error rs-login-card__error" role="alert">
              <Icon name="warning" />
              <div>{error}</div>
            </div>
          )}

          <form className="rs-login-form" onSubmit={handleSubmit}>
            <div className="rs-field">
              <label className="rs-label" htmlFor="login-email">Email</label>
              <div className="rs-login-input">
                <Icon name="mail" className="rs-login-input__icon" />
                <input
                  id="login-email"
                  name="email"
                  type="email"
                  className="rs-input"
                  autoComplete="email"
                  inputMode="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  aria-invalid={error ? 'true' : undefined}
                  disabled={submitting}
                  required
                  autoFocus
                />
              </div>
            </div>

            <div className="rs-field">
              <label className="rs-label" htmlFor="login-password">Password</label>
              <div className="rs-login-input">
                <Icon name="lock" className="rs-login-input__icon" />
                <input
                  id="login-password"
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  className="rs-input rs-login-input__field--toggle"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  aria-invalid={error ? 'true' : undefined}
                  disabled={submitting}
                  required
                />
                <button
                  type="button"
                  className="rs-login-input__toggle"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  aria-pressed={showPassword}
                  aria-controls="login-password"
                >
                  {showPassword ? 'Hide' : 'Show'}
                </button>
              </div>
            </div>

            <button type="submit" className="rs-btn rs-btn--primary rs-btn--block rs-login-form__submit" disabled={!canSubmit}>
              {submitting ? (
                <>
                  <span className="rs-spinner" aria-hidden="true" />
                  Signing in…
                </>
              ) : (
                <>
                  Sign in <Icon name="arrowRight" />
                </>
              )}
            </button>
            <p className="rs-visually-hidden" role="status" aria-live="polite">
              {submitting ? 'Signing in' : ''}
            </p>
          </form>
        </div>
      </main>
    </div>
  )
}
