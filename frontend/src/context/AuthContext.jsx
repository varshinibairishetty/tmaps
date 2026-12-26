// src/context/AuthContext.jsx
//
// React Context providing Authentication state and Role-Based Access Control (RBAC).
// Manages JWT token storage in localStorage and seamless session restoration.

import { createContext, useContext, useState, useEffect } from 'react';
import { loginUser, fetchCurrentUser, onAuthExpired } from '../services/api.js';
import { updateSocketAuth } from '../services/socket.js';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(() => {
    try {
      const savedUser = localStorage.getItem('traffic_ai_user');
      return savedUser ? JSON.parse(savedUser) : null;
    } catch {
      return null;
    }
  });

  const [token, setToken] = useState(() => {
    return localStorage.getItem('traffic_ai_token') || null;
  });

  const [loading, setLoading] = useState(true);
  // True after the server rejected the stored token (401). The login page explains why the user is
  // there; a normal "Log out" leaves it false.
  const [sessionExpired, setSessionExpired] = useState(false);

  // Validate session on app initialization. Only a 401 (expired or invalid token) ends the session;
  // a network error or a 5xx keeps it, so a backend restart does not log everyone out.
  useEffect(() => {
    async function verifySession() {
      if (token) {
        try {
          const res = await fetchCurrentUser();
          if (res.user) {
            setUser(res.user);
            localStorage.setItem('traffic_ai_user', JSON.stringify(res.user));
          }
        } catch (err) {
          if (err && err.status === 401) {
            endSession(true);
          } else {
            console.warn('Session check failed; keeping the session:', err && err.message);
          }
        }
      }
      setLoading(false);
    }
    verifySession();
  }, []);

  // Any API request answered with 401 ends the session it was sent with (UI acceptance fix 1).
  // Without this, the stale token stayed stored and /login redirected straight back to the failing page.
  // The token check ignores a late 401 for an older token after the user has signed in again.
  useEffect(() => {
    return onAuthExpired((tokenUsed) => {
      if (tokenUsed && tokenUsed === localStorage.getItem('traffic_ai_token')) {
        endSession(true);
      }
    });
  }, []);

  const login = async (email, password) => {
    const data = await loginUser({ email, password });
    if (data.token && data.user) {
      setToken(data.token);
      setUser(data.user);
      localStorage.setItem('traffic_ai_token', data.token);
      localStorage.setItem('traffic_ai_user', JSON.stringify(data.user));
      updateSocketAuth(data.token);
      setSessionExpired(false);
      return data.user;
    }
    throw new Error('Invalid response from authentication server');
  };

  function endSession(expired) {
    setToken(null);
    setUser(null);
    setSessionExpired(expired);
    localStorage.removeItem('traffic_ai_token');
    localStorage.removeItem('traffic_ai_user');
    updateSocketAuth(null);
  }

  const logout = () => endSession(false);

  const isAdmin = user?.role === 'admin';
  const isOperator = user?.role === 'operator';
  const isAuthenticated = !!token && !!user;

  const value = {
    user,
    token,
    loading,
    isAuthenticated,
    isAdmin,
    isOperator,
    sessionExpired,
    login,
    logout
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
