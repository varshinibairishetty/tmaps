// src/hooks/useSocketStatus.js
//
// The real state of the shared Socket.IO connection, for the live indicator.
//   'idle'         — not started (e.g. logged out); shown as "Offline", never as live
//   'connecting'   — a connection or reconnection attempt is in progress
//   'connected'    — the socket reports connected
//   'disconnected' — the socket was connected and dropped, or the last attempt failed
// The hook never disconnects the shared socket (T6.8): pages and the shell share one connection.

import { useEffect, useState } from 'react'
import socket from '../services/socket.js'

function initialState() {
  if (socket.connected) return 'connected'
  if (socket.active) return 'connecting'
  return 'idle'
}

export default function useSocketStatus({ autoConnect = true } = {}) {
  const [state, setState] = useState(initialState)
  const [lastChangeAt, setLastChangeAt] = useState(null)

  useEffect(() => {
    const set = (s) => { setState(s); setLastChangeAt(new Date().toISOString()) }
    const onConnect = () => set('connected')
    const onDisconnect = () => set(socket.active ? 'connecting' : 'disconnected')
    const onError = () => set('disconnected')
    const onAttempt = () => set('connecting')

    socket.on('connect', onConnect)
    socket.on('disconnect', onDisconnect)
    socket.on('connect_error', onError)
    socket.io.on('reconnect_attempt', onAttempt)

    if (autoConnect && !socket.connected && !socket.active) {
      set('connecting')
      socket.connect()
    } else {
      setState(initialState())
    }

    return () => {
      socket.off('connect', onConnect)
      socket.off('disconnect', onDisconnect)
      socket.off('connect_error', onError)
      socket.io.off('reconnect_attempt', onAttempt)
    }
  }, [autoConnect])

  return { state, connected: state === 'connected', lastChangeAt }
}
