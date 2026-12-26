// src/main.jsx
//
// JavaScript entry point for the RoadSense AI frontend.
// AuthProvider → BrowserRouter → routes. Every page except /login is behind RequireAuth (T6.1) and
// renders inside the AppShell (sidebar, top bar, real connection indicator, alert banner).

import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import './index.css';
import './styles/roadsense.css';

import { AuthProvider } from './context/AuthContext.jsx';
import AppShell from './components/ui/AppShell.jsx';
import RequireAuth from './components/ui/RequireAuth.jsx';
import Dashboard from './pages/Dashboard.jsx';
import LiveMap from './pages/LiveMap.jsx';
import Analyses from './pages/Analyses.jsx';
import Signals from './pages/Signals.jsx';
import AnalysisDetail from './pages/AnalysisDetail.jsx';
import Alerts from './pages/Alerts.jsx';
import Login from './pages/Login.jsx';

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <AuthProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route
            element={
              <RequireAuth>
                <AppShell />
              </RequireAuth>
            }
          >
            <Route path="/" element={<Dashboard />} />
            <Route path="/analyses" element={<Analyses />} />
            <Route path="/signals" element={<Signals />} />
            <Route path="/analyses/:jobId" element={<AnalysisDetail />} />
            <Route path="/assessments/:assessmentId" element={<AnalysisDetail />} />
            <Route path="/alerts" element={<Alerts />} />
            <Route path="/live-map" element={<LiveMap />} />
            {/* D81, D86: /analytics, /video-library, /cameras, /incidents and /accident-risk were removed; old links open the Command Center. */}
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </AuthProvider>
  </React.StrictMode>
);
