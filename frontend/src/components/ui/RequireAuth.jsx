// src/components/ui/RequireAuth.jsx
//
// Route guard (T6.1): without a token the user is sent to /login, and returned to the page they wanted
// after signing in. The backend still enforces every permission; this only avoids showing empty pages.

import { Navigate, useLocation } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext.jsx'
import { LoadingState } from './primitives.jsx'

export default function RequireAuth({ children }) {
  const { token, user, loading } = useAuth()
  const location = useLocation()

  if (!token) {
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />
  }
  if (loading && !user) {
    return <LoadingState label="Checking your session…" />
  }
  return children
}
