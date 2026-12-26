// src/components/ui/ConfirmDialog.jsx
//
// Confirmation for an action that cannot be undone. The browser's own modal <dialog> keeps the focus inside
// and closes on Escape. Cancel comes first, so it has the focus when the dialog opens.

import { useEffect, useId, useRef } from 'react'
import Icon from './Icon.jsx'

export default function ConfirmDialog({ title, children, confirmLabel, busy = false, error, onConfirm, onCancel }) {
  const ref = useRef(null)
  const titleId = useId()
  useEffect(() => {
    const dialog = ref.current
    if (typeof dialog.showModal === 'function') dialog.showModal()
    else dialog.setAttribute('open', '')
    return () => { if (typeof dialog.close === 'function') dialog.close() }
  }, [])
  return (
    <dialog
      ref={ref}
      className="rs-confirm"
      aria-labelledby={titleId}
      onCancel={(e) => { e.preventDefault(); if (!busy) onCancel() }}
    >
      <h2 id={titleId}>{title}</h2>
      {children}
      {error && <p className="rs-error-text" role="alert">{error}</p>}
      <div className="rs-confirm__actions">
        <button type="button" className="rs-btn" onClick={onCancel} disabled={busy}>Cancel</button>
        <button type="button" className="rs-btn rs-btn--danger" onClick={onConfirm} disabled={busy}>
          <Icon name="trash" /> {confirmLabel}
        </button>
      </div>
    </dialog>
  )
}
