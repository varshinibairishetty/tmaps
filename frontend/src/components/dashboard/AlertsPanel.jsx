// src/components/dashboard/AlertsPanel.jsx
//
// Latest open alerts (status New, Under Review or Escalated) from /api/alerts. Presentational: the page
// fetches. Category and status come from the backend as saved; nothing is derived here.

import { Link } from 'react-router-dom'
import { Panel, RiskBadge, AlertStatusBadge, EmptyState, LoadingState, ErrorState } from '../ui/primitives.jsx'
import Icon from '../ui/Icon.jsx'
import { formatDateTime, formatRelative, locationLabel } from '../../utils/format.js'
import { errorMessage } from './riskData.js'

export default function AlertsPanel({ alerts, openTotal, loading, error, onRetry, locationsById }) {
  const items = Array.isArray(alerts) ? alerts : []
  return (
    <Panel
      id="rs-dashboard-alerts"
      title="Open alerts"
      icon="alert"
      subtitle={typeof openTotal === 'number'
        ? `Latest ${items.length} of ${openTotal} open (New, Under Review, Escalated)`
        : 'New, Under Review and Escalated alerts'}
      actions={<Link className="rs-btn rs-btn--ghost rs-btn--sm" to="/alerts">Review alerts <Icon name="arrowRight" size={14} /></Link>}
      accent={items.length > 0}
      flush
    >
      {loading && items.length === 0 ? (
        <LoadingState compact label="Loading alerts…" />
      ) : error && items.length === 0 ? (
        <ErrorState compact title="Alerts could not be loaded" message={errorMessage(error)} onRetry={onRetry} />
      ) : items.length === 0 ? (
        <EmptyState compact title="No open alerts">
          Alerts are raised only from saved High or Critical assessments. None are waiting for review.
        </EmptyState>
      ) : (
        <ul className="rs-dashboard-feed" aria-live="polite" aria-relevant="text">
          {items.map((alert) => (
            <li key={alert.id} className="rs-dashboard-feed__item">
              <Link className="rs-dashboard-feed__link" to={`/alerts?alert=${encodeURIComponent(alert.id)}`}>
                <span className="rs-dashboard-feed__top">
                  <span className="rs-dashboard-feed__title">
                    {locationLabel(alert.location_id, locationsById) === '—' ? 'No location given' : locationLabel(alert.location_id, locationsById)}
                  </span>
                  <span className="rs-row" style={{ gap: 6 }}>
                    <RiskBadge category={alert.category} />
                    <AlertStatusBadge status={alert.status} />
                  </span>
                </span>
                <span className="rs-dashboard-feed__meta">
                  <span title={formatDateTime(alert.created_at)}>Raised {formatRelative(alert.created_at)}</span>
                  <span>{formatDateTime(alert.created_at)}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {error && items.length > 0 && (
        <p className="rs-small rs-error-text" role="status" style={{ margin: 'var(--rs-s2) var(--rs-s4)' }}>
          Refresh failed: {errorMessage(error)} Showing the last loaded list.
        </p>
      )}
    </Panel>
  )
}
