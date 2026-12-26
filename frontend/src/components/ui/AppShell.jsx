// src/components/ui/AppShell.jsx
//
// RoadSense AI application shell: sidebar navigation, top bar (breadcrumbs, real connection state,
// notification settings, user), skip link and the global alert banner. Pages render in <Outlet />.

import { useEffect, useState } from 'react'
import { NavLink, Link, Outlet, useLocation } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext.jsx'
import Icon, { BrandMark } from './Icon.jsx'
import { cx } from './primitives.jsx'
import useSocketStatus from '../../hooks/useSocketStatus.js'

export const NAV_GROUPS = [
  {
    label: 'Operations',
    links: [
      { to: '/', label: 'Command Center', icon: 'dashboard', end: true },
      { to: '/analyses', label: 'Analyses', icon: 'analyses' },
      { to: '/signals', label: 'Signals', icon: 'signal' },
      { to: '/alerts', label: 'Alerts', icon: 'alert' },
      { to: '/live-map', label: 'Traffic Map', icon: 'map' },
    ],
  },
]

const CRUMBS = [
  { match: /^\/$/, trail: [{ label: 'Command Center' }] },
  { match: /^\/analyses\/[^/]+$/, trail: [{ label: 'Analyses', to: '/analyses' }, { label: 'Analysis detail' }] },
  { match: /^\/assessments\/[^/]+$/, trail: [{ label: 'Analyses', to: '/analyses' }, { label: 'Assessment detail' }] },
  { match: /^\/analyses$/, trail: [{ label: 'Analyses' }] },
  { match: /^\/signals$/, trail: [{ label: 'Signals' }] },
  { match: /^\/alerts$/, trail: [{ label: 'Alerts' }] },
  { match: /^\/live-map$/, trail: [{ label: 'Traffic Map' }] },
]

function Breadcrumbs({ pathname }) {
  const found = CRUMBS.find((c) => c.match.test(pathname))
  const trail = found ? found.trail : []
  return (
    <nav className="rs-topbar__crumbs" aria-label="Breadcrumb">
      <Link to="/">RoadSense</Link>
      {trail.map((t, i) => (
        <span key={t.label} className="rs-row" style={{ gap: 'var(--rs-s2)', flexWrap: 'nowrap' }}>
          <Icon name="chevronRight" size={14} />
          {t.to && i < trail.length - 1 ? <Link to={t.to}>{t.label}</Link> : <span aria-current="page">{t.label}</span>}
        </span>
      ))}
    </nav>
  )
}

const SIGNAL_TEXT = {
  connected: 'Live link connected',
  connecting: 'Connecting…',
  disconnected: 'Live link offline',
  idle: 'Live link not started',
}

/** Traffic-signal style indicator driven only by the real socket state. */
export function ConnectionSignal() {
  const { state } = useSocketStatus()
  return (
    <span className="rs-signal" data-state={state} role="status" aria-live="polite" title="Real-time connection to the RoadSense backend (Socket.IO)">
      <span className="rs-signal__lamps" aria-hidden="true">
        <span className="rs-signal__lamp rs-signal__lamp--r" />
        <span className="rs-signal__lamp rs-signal__lamp--a" />
        <span className="rs-signal__lamp rs-signal__lamp--g" />
      </span>
      {SIGNAL_TEXT[state]}
    </span>
  )
}

export default function AppShell() {
  const { user, logout } = useAuth()
  const location = useLocation()
  const [navOpen, setNavOpen] = useState(false)

  // Close the mobile drawer on navigation and on Escape.
  useEffect(() => { setNavOpen(false) }, [location.pathname])
  useEffect(() => {
    if (!navOpen) return undefined
    const onKey = (e) => { if (e.key === 'Escape') setNavOpen(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [navOpen])

  const initials = (user?.name || user?.email || '?').trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase()

  return (
    <div className={cx('rs-app', navOpen && 'is-nav-open')}>
      <a href="#rs-main" className="rs-skip-link">Skip to content</a>

      <aside className="rs-sidebar" id="rs-sidebar" aria-label="Main navigation">
        <Link to="/" className="rs-brand" aria-label="RoadSense AI — Command Center">
          <BrandMark className="rs-brand__mark" />
          <span>
            <span className="rs-brand__name">RoadSense <span>AI</span></span>
            <span className="rs-brand__tag">Hyderabad traffic intelligence</span>
          </span>
        </Link>

        <nav className="rs-nav">
          {NAV_GROUPS.map((group) => (
            <div key={group.label} className="rs-nav" role="group" aria-label={group.label}>
              <span className="rs-nav__group" aria-hidden="true">{group.label}</span>
              {group.links.map((link) => (
                <NavLink
                  key={link.to}
                  to={link.to}
                  end={link.end}
                  className={({ isActive }) => cx('rs-nav__link', isActive && 'is-active')}
                >
                  <Icon name={link.icon} />
                  {link.label}
                  {link.hint && <span className="rs-nav__hint">{link.hint}</span>}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>

        <div className="rs-sidebar__foot">
          {user && (
            <div className="rs-user">
              <span className="rs-user__avatar" aria-hidden="true">{initials}</span>
              <span style={{ minWidth: 0, flex: 1 }}>
                <span className="rs-user__name" title={user.email}>{user.name || user.email}</span>
                <span className="rs-user__role">{user.role}</span>
              </span>
              <button type="button" className="rs-btn rs-btn--ghost rs-btn--icon rs-btn--sm" onClick={logout} aria-label="Log out" title="Log out">
                <Icon name="logout" />
              </button>
            </div>
          )}
        </div>
      </aside>
      <div className="rs-scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />

      <div className="rs-main">
        <header className="rs-topbar">
          <button
            type="button"
            className="rs-btn rs-btn--ghost rs-btn--icon rs-topbar__menu"
            aria-label={navOpen ? 'Close navigation' : 'Open navigation'}
            aria-expanded={navOpen}
            aria-controls="rs-sidebar"
            onClick={() => setNavOpen((v) => !v)}
          >
            <Icon name={navOpen ? 'close' : 'menu'} />
          </button>
          <Breadcrumbs pathname={location.pathname} />
          <span className="rs-topbar__spacer" />
          <div className="rs-topbar__actions">
            <ConnectionSignal />
          </div>
        </header>

        <main id="rs-main" className="rs-content" tabIndex={-1}>
          <Outlet />
        </main>
      </div>

    </div>
  )
}
