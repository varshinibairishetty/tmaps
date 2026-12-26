// src/components/ui/primitives.jsx
//
// Shared RoadSense AI building blocks: page header, panel, badges, states, notices, legend,
// lifecycle steps and the decorative road backdrop. Styles live in src/styles/roadsense.css.

import Icon from './Icon.jsx'
import { missingScoreInputs, partialScoreText, RISK_CATEGORIES, riskMeta, jobStatusMeta, alertStatusMeta } from '../../utils/format.js'

export function cx(...parts) {
  return parts.filter(Boolean).join(' ')
}

// ── Layout ──────────────────────────────────────────────────────────────────
export function PageHeader({ eyebrow, title, subtitle, actions, children }) {
  return (
    <header className="rs-page-head rs-enter">
      <div>
        {eyebrow && <span className="rs-eyebrow">{eyebrow}</span>}
        <h1 className="rs-page-title">{title}</h1>
        {subtitle && <p className="rs-page-sub">{subtitle}</p>}
        {children}
      </div>
      {actions && <div className="rs-page-actions">{actions}</div>}
    </header>
  )
}

export function Panel({ title, subtitle, icon, actions, footer, flush, accent, className, children, as: Tag = 'section', ...rest }) {
  const headingId = rest.id ? `${rest.id}-title` : undefined
  return (
    <Tag className={cx('rs-panel', accent && 'rs-panel--accent', className)} aria-labelledby={title ? headingId : undefined} {...rest}>
      {(title || actions) && (
        <div className="rs-panel__head">
          <div>
            {title && (
              <h2 className="rs-panel__title" id={headingId}>
                {icon && <Icon name={icon} />}
                {title}
              </h2>
            )}
            {subtitle && <p className="rs-panel__sub">{subtitle}</p>}
          </div>
          {actions && <div className="rs-row">{actions}</div>}
        </div>
      )}
      <div className={cx('rs-panel__body', flush && 'rs-panel__body--flush')}>{children}</div>
      {footer && <div className="rs-panel__foot">{footer}</div>}
    </Tag>
  )
}

/** A number only when the API gave one. Otherwise an explicit missing text. */
export function Metric({ label, value, missingText = 'Unavailable', note, icon }) {
  const missing = value === null || value === undefined || value === ''
  return (
    <div className="rs-metric">
      <span className="rs-metric__label">{icon && <Icon name={icon} size={14} />}{label}</span>
      <span className={cx('rs-metric__value', missing && 'rs-metric__value--missing')}>{missing ? missingText : value}</span>
      {note && <span className="rs-metric__note">{note}</span>}
    </div>
  )
}

// ── Badges ──────────────────────────────────────────────────────────────────
export function Badge({ tone = 'grey', dot = true, size, outline, className, children, title, ...rest }) {
  return (
    <span className={cx('rs-badge', `rs-badge--${tone}`, size === 'lg' && 'rs-badge--lg', outline && 'rs-badge--outline', className)} title={title} {...rest}>
      {dot && <span className="rs-badge__dot" aria-hidden="true" />}
      {children}
    </span>
  )
}

/** Risk category from the backend. Missing → "Not assessed"; "Insufficient data" stays neutral. */
export function RiskBadge({ category, size }) {
  const meta = riskMeta(category)
  return (
    <Badge tone={meta.tone} size={size} className={category === 'Critical' ? 'rs-badge--critical' : undefined}>
      {meta.label}
    </Badge>
  )
}

export function JobStatusBadge({ status }) {
  const meta = jobStatusMeta(status)
  return (
    <Badge tone={meta.tone} className={status === 'running' ? 'rs-badge--running' : undefined}>
      {meta.label}
    </Badge>
  )
}

export function AlertStatusBadge({ status }) {
  const meta = alertStatusMeta(status)
  return <Badge tone={meta.tone}>{meta.label}</Badge>
}

/** Demo data is always badged. */
export function DemoBadge() {
  return <Badge tone="purple" outline title="Demo data — not a real observation">DEMO</Badge>
}

export function UnverifiedBadge({ title = 'Coordinates and details have not been verified' }) {
  return <Badge tone="grey" outline dot={false} title={title}>Unverified</Badge>
}

// ── States ──────────────────────────────────────────────────────────────────
function RoadArt() {
  return (
    <svg className="rs-state__art" viewBox="0 0 120 72" aria-hidden="true" focusable="false">
      <path d="M6 66 C 40 40, 70 38, 114 8" stroke="currentColor" strokeWidth="10" fill="none" strokeLinecap="round" />
      <path d="M6 66 C 40 40, 70 38, 114 8" stroke="var(--rs-cyan)" strokeOpacity="0.5" strokeWidth="1.5" strokeDasharray="5 7" fill="none" strokeLinecap="round" />
      <circle cx="62" cy="40" r="4" fill="var(--rs-bg)" stroke="var(--rs-cyan)" strokeWidth="1.5" />
    </svg>
  )
}

export function EmptyState({ title, children, action, compact }) {
  return (
    <div className={cx('rs-state', compact && 'rs-state--compact')}>
      <RoadArt />
      <h3 className="rs-state__title">{title}</h3>
      {children && <p className="rs-state__text">{children}</p>}
      {action}
    </div>
  )
}

export function LoadingState({ label = 'Loading…', compact }) {
  return (
    <div className={cx('rs-state', compact && 'rs-state--compact')} role="status" aria-live="polite">
      <span className="rs-spinner" aria-hidden="true" />
      <p className="rs-state__text">{label}</p>
    </div>
  )
}

export function ErrorState({ title = 'Something went wrong', message, onRetry, compact }) {
  return (
    <div className={cx('rs-state', compact && 'rs-state--compact')} role="alert">
      <Icon name="warning" size={32} style={{ color: 'var(--rs-red)' }} />
      <h3 className="rs-state__title">{title}</h3>
      {message && <p className="rs-state__text">{message}</p>}
      {onRetry && (
        <button type="button" className="rs-btn" onClick={onRetry}>
          <Icon name="refresh" /> Retry
        </button>
      )}
    </div>
  )
}

export function Notice({ tone = 'info', title, children, icon }) {
  const toneClass = tone === 'warn' ? 'rs-notice--warn' : tone === 'error' ? 'rs-notice--error' : tone === 'ok' ? 'rs-notice--ok' : tone === 'muted' ? 'rs-notice--muted' : ''
  const iconName = icon || (tone === 'warn' || tone === 'error' ? 'warning' : tone === 'ok' ? 'check' : 'info')
  return (
    <div className={cx('rs-notice', toneClass)} role={tone === 'error' ? 'alert' : undefined}>
      <Icon name={iconName} />
      <div>
        {title && <strong>{title}. </strong>}
        {children}
      </div>
    </div>
  )
}

/** The mandatory label for every risk score. */
/** Short mark beside a score that was made without every input (D95). Nothing when all inputs were used. */
export function PartialScoreNote({ assessment }) {
  const missing = missingScoreInputs(assessment)
  if (missing.length === 0) return null
  return <span className="rs-small rs-muted" title={partialScoreText(assessment)}>Without {missing.join(' and ')}</span>
}

export function RiskLabelNote() {
  return (
    <p className="rs-small rs-muted" style={{ margin: 0 }}>
      <strong style={{ color: 'var(--rs-text-2)' }}>Provisional Risk Index</strong> — not a validated accident probability.
    </p>
  )
}

export function RiskLegend({ includeNotAssessed = true, includeInsufficient = false }) {
  return (
    <div className="rs-legend" role="list" aria-label="Risk category legend">
      {RISK_CATEGORIES.map((c) => (
        <span className="rs-legend__item" role="listitem" key={c.key}>
          <span className="rs-legend__swatch" style={{ '--c': c.color }} aria-hidden="true" />
          {c.key} <span className="rs-muted">{c.range}</span>
        </span>
      ))}
      {includeInsufficient && (
        <span className="rs-legend__item" role="listitem">
          <span className="rs-legend__swatch rs-legend__swatch--hollow" style={{ '--c': 'var(--rs-risk-none)' }} aria-hidden="true" />
          Insufficient data
        </span>
      )}
      {includeNotAssessed && (
        <span className="rs-legend__item" role="listitem">
          <span className="rs-legend__swatch rs-legend__swatch--hollow" style={{ '--c': 'var(--rs-risk-none)' }} aria-hidden="true" />
          Not assessed
        </span>
      )}
    </div>
  )
}

/** Analysis lifecycle from the real job status. No percentages. */
export function JobLifecycle({ status }) {
  const idx = status === 'queued' ? 0 : status === 'running' ? 1 : status === 'succeeded' || status === 'failed' ? 2 : -1
  const last = status === 'failed' ? { label: 'Failed', cls: 'is-failed', icon: 'x' } : { label: 'Succeeded', cls: status === 'succeeded' ? 'is-success' : '', icon: 'check' }
  const steps = [
    { key: 'queued', label: 'Queued', icon: 'clock' },
    { key: 'running', label: 'Running', icon: 'refresh' },
    { key: 'done', label: last.label, icon: last.icon },
  ]
  return (
    <ol className="rs-steps" aria-label={`Analysis status: ${jobStatusMeta(status).label}`}>
      {steps.map((s, i) => {
        const done = idx > i
        const current = idx === i
        const cls = cx('rs-step', done && 'is-done', current && 'is-current', i === 2 && idx === 2 && last.cls)
        return (
          <li key={s.key} className="rs-row" style={{ flex: i < 2 ? 1 : 'none', gap: 0, flexWrap: 'nowrap' }}>
            <span className={cls} aria-current={current ? 'step' : undefined}>
              <span className="rs-step__node"><Icon name={s.icon} /></span>
              {s.label}
            </span>
            {i < 2 && <span className={cx('rs-step__line', idx > i && 'is-done')} aria-hidden="true" />}
          </li>
        )
      })}
    </ol>
  )
}

/** Decorative illuminated road network. Purely visual (aria-hidden); never implies live footage. */
export function RoadBackdrop({ className, variant = 'wide' }) {
  return (
    <svg
      className={cx('rs-road-backdrop', className)}
      viewBox={variant === 'tall' ? '0 0 600 900' : '0 0 1200 400'}
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={`rs-road-${variant}`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#2F80FF" stopOpacity="0" />
          <stop offset="0.5" stopColor="#2F80FF" stopOpacity="0.55" />
          <stop offset="1" stopColor="#22D3EE" stopOpacity="0.9" />
        </linearGradient>
      </defs>
      {variant === 'tall' ? (
        <g fill="none" strokeLinecap="round">
          <path d="M-40 820 C 160 640, 260 520, 330 420 S 470 180, 660 80" stroke="#0F1E3A" strokeWidth="70" />
          <path d="M-40 820 C 160 640, 260 520, 330 420 S 470 180, 660 80" stroke={`url(#rs-road-${variant})`} strokeWidth="2" />
          <path className="rs-lane" d="M-40 820 C 160 640, 260 520, 330 420 S 470 180, 660 80" stroke="#22D3EE" strokeOpacity="0.7" strokeWidth="2" />
          <path d="M-60 300 C 120 360, 260 430, 330 420 S 520 520, 680 700" stroke="#0C1830" strokeWidth="44" />
          <path className="rs-lane rs-lane--slow" d="M-60 300 C 120 360, 260 430, 330 420 S 520 520, 680 700" stroke="#2F80FF" strokeOpacity="0.55" strokeWidth="1.6" />
          <path d="M120 -20 C 160 200, 220 330, 330 420" stroke="#0C1830" strokeWidth="26" />
          <path className="rs-lane rs-lane--slow" d="M120 -20 C 160 200, 220 330, 330 420" stroke="#5B9BFF" strokeOpacity="0.4" strokeWidth="1.2" />
          <circle className="rs-node" cx="330" cy="420" r="7" fill="#22D3EE" />
          <circle cx="330" cy="420" r="20" stroke="#22D3EE" strokeOpacity="0.3" />
          <circle className="rs-node" cx="178" cy="602" r="4" fill="#2F80FF" />
          <circle className="rs-node" cx="476" cy="246" r="4" fill="#2F80FF" />
          <circle className="rs-node" cx="520" cy="548" r="4" fill="#5B9BFF" />
        </g>
      ) : (
        <g fill="none" strokeLinecap="round">
          <path d="M520 420 C 700 300, 820 220, 1240 140" stroke="#0F1E3A" strokeWidth="56" />
          <path d="M520 420 C 700 300, 820 220, 1240 140" stroke={`url(#rs-road-${variant})`} strokeWidth="2" />
          <path className="rs-lane" d="M520 420 C 700 300, 820 220, 1240 140" stroke="#22D3EE" strokeOpacity="0.65" strokeWidth="1.8" />
          <path d="M700 -20 C 760 120, 860 240, 1240 330" stroke="#0C1830" strokeWidth="34" />
          <path className="rs-lane rs-lane--slow" d="M700 -20 C 760 120, 860 240, 1240 330" stroke="#2F80FF" strokeOpacity="0.5" strokeWidth="1.4" />
          <path d="M880 420 C 900 300, 960 180, 1060 -20" stroke="#0C1830" strokeWidth="22" />
          <path className="rs-lane rs-lane--slow" d="M880 420 C 900 300, 960 180, 1060 -20" stroke="#5B9BFF" strokeOpacity="0.35" strokeWidth="1.1" />
          <circle className="rs-node" cx="905" cy="232" r="6" fill="#22D3EE" />
          <circle cx="905" cy="232" r="18" stroke="#22D3EE" strokeOpacity="0.28" />
          <circle className="rs-node" cx="1086" cy="176" r="4" fill="#2F80FF" />
          <circle className="rs-node" cx="768" cy="318" r="4" fill="#5B9BFF" />
          <circle className="rs-node" cx="1150" cy="300" r="3.5" fill="#2F80FF" />
        </g>
      )}
    </svg>
  )
}
