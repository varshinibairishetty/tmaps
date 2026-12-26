// src/components/dashboard/ActivityPanel.jsx
//
// Latest analysis jobs (/api/analyses, newest first). Presentational: the page owns fetching and the
// 'analysis_job_updated' subscription. Running jobs show the indeterminate lane bar (no percentage:
// the AI service reports no progress). Missing fields are shown as "—".

import { Link } from 'react-router-dom'
import { Panel, JobStatusBadge, EmptyState, LoadingState, ErrorState } from '../ui/primitives.jsx'
import Icon from '../ui/Icon.jsx'
import { formatDateTime, formatRelative, locationLabel, shortId } from '../../utils/format.js'
import { errorMessage } from './riskData.js'

export default function ActivityPanel({ jobs, total, loading, error, onRetry, locationsById }) {
  const items = Array.isArray(jobs) ? jobs : []
  return (
    <Panel
      id="rs-dashboard-activity"
      title="Analysis activity"
      icon="analyses"
      subtitle={typeof total === 'number' ? `Latest ${items.length} of ${total} analysis jobs` : 'Latest analysis jobs'}
      actions={<Link className="rs-btn rs-btn--ghost rs-btn--sm" to="/analyses">All analyses <Icon name="arrowRight" size={14} /></Link>}
      flush
    >
      {loading && items.length === 0 ? (
        <LoadingState compact label="Loading analysis jobs…" />
      ) : error && items.length === 0 ? (
        <ErrorState compact title="Analysis jobs could not be loaded" message={errorMessage(error)} onRetry={onRetry} />
      ) : items.length === 0 ? (
        <EmptyState compact title="No analyses yet" action={<Link className="rs-btn rs-btn--primary rs-btn--sm" to="/analyses">Analyse a video</Link>}>
          Upload a traffic video to create the first analysis job.
        </EmptyState>
      ) : (
        <ul className="rs-dashboard-feed" aria-live="polite" aria-relevant="text">
          {items.map((job) => {
            const video = job.video || {}
            return (
              <li key={job.id} className="rs-dashboard-feed__item">
                <Link className="rs-dashboard-feed__link" to={`/analyses/${encodeURIComponent(job.id)}`}>
                  <span className="rs-dashboard-feed__top">
                    <span className="rs-dashboard-feed__title">
                      {locationLabel(video.location_id, locationsById) === '—' ? 'No location given' : locationLabel(video.location_id, locationsById)}
                    </span>
                    <JobStatusBadge status={job.status} />
                  </span>
                  {job.status === 'running' && <span className="rs-lane-progress" aria-hidden="true" />}
                  <span className="rs-dashboard-feed__meta">
                    <span>Job {shortId(job.id)}</span>
                    <span>Recorded {formatDateTime(video.recorded_at)}</span>
                    <span title={formatDateTime(job.created_at)}>Created {formatRelative(job.created_at)}</span>
                  </span>
                </Link>
              </li>
            )
          })}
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
