// src/components/ui/RefreshButton.jsx
//
// D111: one Refresh button for every page. The pages already reloaded their data, but when nothing had changed
// the click showed no sign of it, so it looked broken. This button spins while it reloads (at least a short
// moment, so the click is visible) and then says "Updated" or "Refresh failed" for a few seconds.

import { useEffect, useRef, useState } from 'react'
import Icon from './Icon.jsx'

const MIN_SPIN_MS = 600
const RESULT_MS = 2500

/**
 * @param {object} props
 * @param {() => (Promise<unknown>|unknown)} props.onRefresh  Reloads the page data. A rejected promise counts as a failure.
 * @param {string} [props.label]      Accessible name, e.g. "Refresh the job list".
 * @param {boolean} [props.disabled]
 * @param {boolean} [props.small]     Small button style.
 */
export default function RefreshButton({ onRefresh, label = 'Refresh', disabled = false, small = false }) {
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState(null) // 'ok' | 'error' | null
  const alive = useRef(true)
  const timer = useRef(null)

  useEffect(() => () => { alive.current = false; clearTimeout(timer.current) }, [])

  async function handleClick() {
    if (busy) return
    clearTimeout(timer.current)
    setBusy(true)
    setResult(null)
    const started = Date.now()
    let ok = true
    try {
      const value = await onRefresh()
      if (value === false) ok = false
    } catch {
      ok = false
    }
    const wait = MIN_SPIN_MS - (Date.now() - started)
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
    if (!alive.current) return
    setBusy(false)
    setResult(ok ? 'ok' : 'error')
    timer.current = setTimeout(() => { if (alive.current) setResult(null) }, RESULT_MS)
  }

  return (
    <span className="rs-refresh">
      <button
        type="button"
        className={small ? 'rs-btn rs-btn--sm' : 'rs-btn'}
        onClick={handleClick}
        disabled={disabled || busy}
        aria-busy={busy}
        aria-label={label}
      >
        <Icon name="refresh" className={busy ? 'rs-refresh__spin' : undefined} /> {busy ? 'Refreshing…' : 'Refresh'}
      </button>
      <span className="rs-refresh__result" role="status" aria-live="polite">
        {result === 'ok' && <span className="rs-refresh__ok">Updated</span>}
        {result === 'error' && <span className="rs-refresh__error">Refresh failed</span>}
      </span>
    </span>
  )
}
