// src/components/dashboard/LiveConditions.jsx
//
// "Conditions now" (D87): real weather (Open-Meteo) and real road speed (TomTom) for each location, from
// GET /api/risk/location/:id. Every value is what the provider returned, with the time it was retrieved.
// A missing value is "Unavailable". Nothing is estimated, and nothing here feeds the Provisional Risk Index.

import { useCallback, useEffect, useState } from 'react'
import { Panel, LoadingState } from '../ui/primitives.jsx'
import OpenMeteoCredit from '../OpenMeteoCredit.jsx'
import { fetchLocationRiskAnalysis } from '../../services/api.js'
import { formatDateTime } from '../../utils/format.js'

const REFRESH_MS = 10 * 60 * 1000 // TomTom's free daily quota is limited; the server also caches each answer.
const UNAVAILABLE = 'Unavailable'

const isNumber = (v) => typeof v === 'number' && Number.isFinite(v)
const withUnit = (v, unit) => (isNumber(v) ? `${v}${unit}` : UNAVAILABLE)

function Retrieved({ source }) {
  if (!source || !source.retrieved_at) return null
  const old = source.data_freshness === 'stale'
  return (
    <span className="rs-small rs-muted" style={{ display: 'block' }}>
      {old ? 'Last known, ' : ''}{formatDateTime(source.retrieved_at)}
    </span>
  )
}

function Row({ location, result }) {
  const weather = result && result.weather
  const traffic = result && result.traffic_flow
  const c = weather && weather.conditions
  const m = traffic && traffic.metrics
  const closed = !!m && (m.road_closed === true || m.road_closure === true)
  return (
    <tr>
      <th scope="row">{location.short_name || location.name || location.id}</th>
      <td>
        {c && c.condition_text && isNumber(c.temperature_c) ? `${c.condition_text}, ${c.temperature_c} °C` : UNAVAILABLE}
        {c && <Retrieved source={weather} />}
      </td>
      <td>{withUnit(c && c.precipitation_mm, ' mm')}</td>
      <td className="rs-cell-strong">
        {closed ? 'Road closed' : withUnit(m && m.current_speed_kmh, ' km/h')}
        {m && <Retrieved source={traffic} />}
      </td>
      <td>{withUnit(m && m.free_flow_speed_kmh, ' km/h')}</td>
    </tr>
  )
}

export default function LiveConditions({ locations }) {
  const [results, setResults] = useState(null)
  const ids = locations.map((l) => l.id).join(',')

  const load = useCallback(async () => {
    const list = ids === '' ? [] : ids.split(',')
    const settled = await Promise.allSettled(list.map((id) => fetchLocationRiskAnalysis(id)))
    return new Map(list.map((id, i) => [id, settled[i].status === 'fulfilled' ? settled[i].value : null]))
  }, [ids])

  useEffect(() => {
    if (ids === '') return undefined
    let alive = true
    const run = () => load().then((map) => { if (alive) setResults(map) })
    run()
    const timer = setInterval(run, REFRESH_MS)
    return () => { alive = false; clearInterval(timer) }
  }, [ids, load])

  if (locations.length === 0) return null
  return (
    <Panel
      id="rs-dashboard-conditions"
      title="Conditions now"
      icon="clock"
      subtitle="Weather from Open-Meteo and road speed from TomTom, at each location"
      footer={<OpenMeteoCredit provider="Open-Meteo" />}
      flush
    >
      {results === null ? (
        <LoadingState compact label="Loading weather and road speed…" />
      ) : (
        <div className="rs-table-wrap">
          <table className="rs-table" aria-label="Weather and road speed now">
            <thead>
              <tr>
                <th scope="col">Location</th>
                <th scope="col">Weather</th>
                <th scope="col">Rain</th>
                <th scope="col">Speed now</th>
                <th scope="col">Speed on a clear road</th>
              </tr>
            </thead>
            <tbody>
              {locations.map((l) => <Row key={l.id} location={l} result={results.get(l.id)} />)}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  )
}
