// src/components/dashboard/RiskTrendChart.jsx
//
// Provisional Risk Index over time, from saved assessments (/api/assessments: score, category,
// created_at, location_id). One location at a time (selector), so points from different places are
// never joined into one line. Only points with a numeric score are plotted; dot colour = the backend's
// category. Every registry location is listed, also without a score (D80). Fewer than 2 scored points → an honest empty state. Reference bands show the approved tiers.

import { useMemo, useState, useId } from 'react'
import {
  ResponsiveContainer, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ReferenceArea,
} from 'recharts'
import { EmptyState, RiskBadge, PartialScoreNote, Badge } from '../ui/primitives.jsx'
import { formatDateTime, locationLabel, missingScoreInputs } from '../../utils/format.js'
import { RISK_HEX, riskHex } from './riskData.js'
import '../../styles/pages/dashboard.css'

const NO_LOCATION = '__no_location__'

// Approved tiers (docs/AI_AND_RISK_METHODOLOGY.md): Low 0–34, Medium 35–66, High 67–84, Critical 85–100.
const BANDS = [
  { key: 'Low', y1: 0, y2: 35 },
  { key: 'Medium', y1: 35, y2: 67 },
  { key: 'High', y1: 67, y2: 85 },
  { key: 'Critical', y1: 85, y2: 100 },
]

function shortDate(t) {
  const d = new Date(t)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { month: 'short', day: '2-digit' })
}

function TrendTooltip({ active, payload }) {
  if (!active || !payload || !payload.length) return null
  const p = payload[0].payload
  return (
    <div className="rs-dashboard-tooltip">
      <div className="rs-small rs-muted">{formatDateTime(p.created_at)}</div>
      <div className="rs-row" style={{ gap: 'var(--rs-s2)', marginTop: 4 }}>
        <RiskBadge category={p.category} />
        <strong style={{ fontVariantNumeric: 'tabular-nums' }}>{p.score}</strong>
        <span className="rs-muted">/ 100</span>
      </div>
      <PartialScoreNote assessment={p} />
    </div>
  )
}

function CategoryDot({ cx, cy, payload }) {
  if (typeof cx !== 'number' || typeof cy !== 'number') return null
  const hex = riskHex(payload && payload.category)
  return <circle key={payload && payload.id} cx={cx} cy={cy} r={4.5} fill={hex} stroke="#050B1A" strokeWidth={1.5} />
}

/**
 * @param {object} props
 * @param {object[]} props.assessments  Saved assessments, newest first (one API page).
 * @param {number|null} props.total     Total saved assessments reported by the API.
 * @param {Map} props.locationsById
 */
export default function RiskTrendChart({ assessments, total, locationsById }) {
  const selectId = useId()

  // Scored points grouped by location, oldest first within each group. Registry locations start empty, so
  // a location without a score is still listed.
  const groups = useMemo(() => {
    const map = new Map()
    for (const id of locationsById ? locationsById.keys() : []) map.set(id, [])
    for (const a of assessments || []) {
      if (typeof a.score !== 'number' || !Number.isFinite(a.score)) continue
      const t = new Date(a.created_at).getTime()
      if (Number.isNaN(t)) continue
      const key = a.location_id || NO_LOCATION
      if (!map.has(key)) map.set(key, [])
      map.get(key).push({ id: a.id, t, score: a.score, category: a.category, created_at: a.created_at, inputs: a.inputs })
    }
    for (const list of map.values()) list.sort((x, y) => x.t - y.t)
    return [...map.entries()]
      .map(([key, points]) => ({ key, points, label: key === NO_LOCATION ? 'No location given' : locationLabel(key, locationsById) }))
      .sort((a, b) => b.points.length - a.points.length)
  }, [assessments, locationsById])

  const [chosen, setChosen] = useState(null)
  const current = groups.find((g) => g.key === chosen) || groups[0] || null
  const points = current ? current.points : []
  const mixedInputs = new Set(points.map((p) => missingScoreInputs(p).join())).size > 1
  const fetched = (assessments || []).length
  const scoredTotal = groups.reduce((n, g) => n + g.points.length, 0)

  return (
    <div className="rs-stack">
      <div className="rs-dashboard-trend-head">
        {groups.length > 0 && (
          <div className="rs-field rs-dashboard-trend-select">
            <label className="rs-label" htmlFor={selectId}>Location</label>
            <select
              id={selectId}
              className="rs-select"
              value={current ? current.key : ''}
              onChange={(e) => setChosen(e.target.value)}
            >
              {groups.map((g) => (
                <option key={g.key} value={g.key}>{g.label} — {g.points.length > 0 ? `${g.points.length} scored` : 'No score yet'}</option>
              ))}
            </select>
          </div>
        )}
      </div>

      {points.length < 2 ? (
        <EmptyState compact title="Not enough saved assessments to show a trend">
          {points.length === 1
            ? 'This location has one scored assessment. A trend needs at least two.'
            : scoredTotal > 0
              ? 'This location has no risk score yet. Analyse a video and choose this location to add one.'
              : 'No saved assessment has a numeric score yet. Analyse a video for a registry location to start a history.'}
        </EmptyState>
      ) : (
        <>
          <div
            className="rs-dashboard-chart"
            role="img"
            aria-label={`Line chart of ${points.length} Provisional Risk Index scores for ${current.label}, from ${formatDateTime(points[0].created_at)} to ${formatDateTime(points[points.length - 1].created_at)}. A data table follows.`}
          >
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={points} margin={{ top: 10, right: 16, left: -12, bottom: 0 }}>
                {BANDS.map((b) => (
                  <ReferenceArea key={b.key} y1={b.y1} y2={b.y2} fill={RISK_HEX[b.key]} fillOpacity={0.06} stroke="none" ifOverflow="hidden" />
                ))}
                <CartesianGrid stroke="#1A2B4D" strokeDasharray="3 4" vertical={false} />
                <XAxis
                  dataKey="t" type="number" scale="time" domain={['dataMin', 'dataMax']}
                  tickFormatter={shortDate} stroke="#7C8DB0" tick={{ fontSize: 11 }} tickLine={false}
                />
                <YAxis domain={[0, 100]} ticks={[0, 35, 67, 85, 100]} stroke="#7C8DB0" tick={{ fontSize: 11 }} tickLine={false} />
                <Tooltip content={<TrendTooltip />} cursor={{ stroke: '#2E4A80' }} />
                <Line
                  type="linear" dataKey="score" name="Provisional Risk Index"
                  stroke="#22D3EE" strokeWidth={2} dot={<CategoryDot />} activeDot={{ r: 6 }}
                  isAnimationActive={false}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
          {mixedInputs && (
            <p className="rs-small" style={{ margin: 0 }}>
              These scores were not all made with the same inputs, so do not compare them directly. The table shows what is missing.
            </p>
          )}
          <div className="rs-row rs-small rs-muted" style={{ gap: 'var(--rs-s4)' }}>
            {BANDS.map((b) => (
              <span key={b.key} className="rs-row" style={{ gap: 6 }}>
                <span className="rs-dashboard-band" style={{ '--c': RISK_HEX[b.key] }} aria-hidden="true" />
                {b.key} band
              </span>
            ))}
            <span>Dot colour = saved category</span>
          </div>
          <details className="rs-dashboard-details">
            <summary>Show the plotted values as a table</summary>
            <div className="rs-table-wrap">
              <table className="rs-table">
                <thead>
                  <tr><th scope="col">Saved</th><th scope="col">Score</th><th scope="col">Category</th><th scope="col">Inputs</th></tr>
                </thead>
                <tbody>
                  {points.map((p) => (
                    <tr key={p.id}>
                      <td>{formatDateTime(p.created_at)}</td>
                      <td className="rs-cell-strong">{p.score}</td>
                      <td><RiskBadge category={p.category} /></td>
                      <td>{missingScoreInputs(p).length === 0 ? 'All three' : <PartialScoreNote assessment={p} />}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
      {scoredTotal === 0 && fetched > 0 && (
        <Badge tone="grey" dot={false}>{fetched} saved assessment{fetched === 1 ? '' : 's'} without a numeric score (insufficient data)</Badge>
      )}
    </div>
  )
}
