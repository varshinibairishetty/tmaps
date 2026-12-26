// src/pages/Analyses.jsx
//
// Analyses page (T6.2, D54–D55; redesigned 2026-12-16). Uploads a traffic video for analysis and lists jobs.
//   - Upload: POST /api/analyses via createAnalysisWithProgress (multipart field `video`, plus location_id
//     and recorded_at). The progress bar shows bytes sent to the server only, never AI progress.
//   - Jobs: GET /api/analyses (newest first, 20 per page). Missing fields show "—".
//   - Live status: the 'analysis_job_updated' socket event, plus a 10 s refresh while a visible job is
//     queued or running. The shared socket is connected here but never disconnected.
//   - F1: every jobs request carries an increasing id; only the latest reply is applied.
//   - F2: a later page that comes back empty while total > 0 steps back to the last valid page.
// No values are invented: a missing field is shown as "—", never as a default.

import { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import { Link } from 'react-router-dom'
import { useAuth } from '../context/AuthContext.jsx'
import { fetchLocations, fetchAnalyses, createAnalysisWithProgress, deleteAnalysis } from '../services/api.js'
import socket from '../services/socket.js'
import Icon from '../components/ui/Icon.jsx'
import RefreshButton from '../components/ui/RefreshButton.jsx'
import ConfirmDialog from '../components/ui/ConfirmDialog.jsx'
import {
  PageHeader, Panel, JobStatusBadge, EmptyState, ErrorState, Notice, cx,
} from '../components/ui/primitives.jsx'
import {
  formatDateTime, shortId, localToIsoUtc, dateToLocalInput, locationLabel, jobStatusMeta, MISSING,
} from '../utils/format.js'
import '../styles/pages/analyses.css'

const PAGE_SIZE = 20
const REFRESH_MS = 10000
const VIDEO_ACCEPT = '.mp4,.avi,.mov'
const VIDEO_EXTENSIONS = ['.mp4', '.avi', '.mov']
const STATUS_ORDER = ['queued', 'running', 'succeeded', 'failed']
// SG2: optional lane for the virtual signal (backend requires a location_id with it).
const APPROACHES = ['North', 'East', 'South', 'West']

// fetch() and the XHR upload reject with a TypeError when the server cannot be reached at all.
const NETWORK_MESSAGE = 'Could not reach the server. Check that the backend is running.'

// Server messages are shown as the server sends them, except the three upload cases named in T6.2.
function describeUploadError(err) {
  if (err.status === 401) return 'Please log in'
  if (err.status === 413) return 'File too large (server limit)'
  if (err.status === 415) return 'File type not supported (.mp4, .avi, .mov only)'
  if (err instanceof TypeError) return NETWORK_MESSAGE
  return err.message || 'Upload failed'
}

function describeLoadError(err, fallback) {
  if (err instanceof TypeError) return NETWORK_MESSAGE
  return err.message || fallback
}

function formatMb(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return MISSING
  return (bytes / (1024 * 1024)).toFixed(1)
}

function formatSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return MISSING
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${formatMb(bytes)} MB`
}

function extensionOf(name) {
  if (typeof name !== 'string') return ''
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot).toLowerCase() : ''
}

// What an operator calls a job: its video's file name, or the short id when there is none.
function jobName(job) {
  return (job && job.video && job.video.original_filename) || `Job ${shortId(job && job.id)}`
}

function joinParts(parts) {
  if (parts.length <= 1) return parts.join('')
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

export default function Analyses() {
  const { token, isAdmin } = useAuth()

  const aliveRef = useRef(true)
  const offsetRef = useRef(0)
  const requestIdRef = useRef(0)
  const fileInputRef = useRef(null)
  const abortRef = useRef(null)
  // True once every byte of the upload has been sent. From then on the server may already have created
  // the job, so the upload can no longer be cancelled honestly (UI acceptance fix 2).
  const sentRef = useRef(false)

  // Locations (registry, from GET /api/locations)
  const [locations, setLocations] = useState([])
  const [locationsLoading, setLocationsLoading] = useState(false)
  const [locationsError, setLocationsError] = useState(null)

  // Jobs (from GET /api/analyses)
  const [offset, setOffset] = useState(0)
  const [jobs, setJobs] = useState(null) // { items, total } once a page has loaded
  const [jobsLoading, setJobsLoading] = useState(false)
  const [jobsError, setJobsError] = useState(null)
  const [authLost, setAuthLost] = useState(false)

  // Deleting a job (administrators only, D82)
  const [toDelete, setToDelete] = useState(null) // the job shown in the confirmation
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState(null)
  const [deleteMessage, setDeleteMessage] = useState(null) // { tone, text }

  // Upload form
  const [file, setFile] = useState(null)
  const [previewUrl, setPreviewUrl] = useState(null)
  const [dragging, setDragging] = useState(false)
  const [locationId, setLocationId] = useState('')
  const [approach, setApproach] = useState('') // '' = none; North, East, South or West
  const [recordedLocal, setRecordedLocal] = useState('')
  const [latestRecorded, setLatestRecorded] = useState(() => dateToLocalInput(new Date())) // the picker's limit: now
  const [uploading, setUploading] = useState(false)
  const [progress, setProgress] = useState(null) // { loaded, total } in bytes, from the XHR upload
  const [uploadSent, setUploadSent] = useState(false) // every byte sent; waiting for the server's reply
  const [uploadMessage, setUploadMessage] = useState(null) // { type: 'success' | 'error' | 'info' | 'warn', text, jobId? }

  const locationById = useMemo(() => new Map(locations.map((loc) => [loc.id, loc])), [locations])

  const recordedIso = localToIsoUtc(recordedLocal)
  const recordedInFuture = !!recordedIso && Date.parse(recordedIso) > Date.now()
  const canSubmit = !!token && !!file && !!locationId && !!recordedIso && !recordedInFuture && !uploading
  const needsLogin = !token || authLost
  const hasActiveJob = !!jobs && jobs.items.some((job) => job.status === 'queued' || job.status === 'running')
  const autoRefresh = !!token && !authLost && hasActiveJob
  const fileExtension = file ? extensionOf(file.name) : ''
  const extensionHint = file && !VIDEO_EXTENSIONS.includes(fileExtension)
  const missingParts = [!file && 'a video', !locationId && 'a location', (!recordedIso || recordedInFuture) && (recordedInFuture ? 'a recording time that is not in the future' : 'the recording time')].filter(Boolean)

  // Local preview of the chosen file. The object URL is revoked when the file changes, after a
  // successful upload (file cleared) and on unmount.
  useEffect(() => {
    if (!file) {
      setPreviewUrl(null)
      return undefined
    }
    const url = URL.createObjectURL(file)
    setPreviewUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  const loadLocations = useCallback(async () => {
    setLocationsLoading(true)
    setLocationsError(null)
    try {
      const res = await fetchLocations()
      if (!aliveRef.current) return
      if (!res || !Array.isArray(res.locations)) {
        throw new Error('Unexpected response from the server (locations).')
      }
      setLocations(res.locations)
    } catch (err) {
      if (aliveRef.current) setLocationsError(describeLoadError(err, 'Could not load locations.'))
    } finally {
      if (aliveRef.current) setLocationsLoading(false)
    }
  }, [])

  const loadJobs = useCallback(async (nextOffset) => {
    const requestId = ++requestIdRef.current
    offsetRef.current = nextOffset
    setOffset(nextOffset)
    setJobsLoading(true)
    let handedOff = false
    try {
      const page = await fetchAnalyses({ limit: PAGE_SIZE, offset: nextOffset })
      // F1: ignore any reply that is not the latest request (or arrives after unmount).
      if (!aliveRef.current || requestId !== requestIdRef.current) return
      if (!page || !Array.isArray(page.items) || typeof page.total !== 'number') {
        throw new Error('Unexpected response from the server (analyses).')
      }
      // F2: a later page came back empty although jobs exist → step back to the last valid page.
      if (page.items.length === 0 && page.total > 0 && nextOffset > 0) {
        const lastValid = Math.floor((page.total - 1) / PAGE_SIZE) * PAGE_SIZE
        if (lastValid < nextOffset) {
          handedOff = true
          loadJobs(lastValid)
          return
        }
      }
      setJobs({ items: page.items, total: page.total })
      setJobsError(null)
      setAuthLost(false)
    } catch (err) {
      if (!aliveRef.current || requestId !== requestIdRef.current) return
      if (err.status === 401) {
        setAuthLost(true)
        setJobsError(null)
      } else {
        setJobsError(describeLoadError(err, 'Could not load analyses.'))
      }
      return false
    } finally {
      if (!handedOff && aliveRef.current && requestId === requestIdRef.current) setJobsLoading(false)
    }
  }, [])

  // Mount / unmount guard (also correct under React StrictMode's double effect run). Cancels a
  // running upload on unmount.
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      if (abortRef.current) {
        abortRef.current()
        abortRef.current = null
      }
    }
  }, [])

  // Load locations and the current page once a token is present.
  useEffect(() => {
    if (!token) return
    setAuthLost(false)
    loadLocations()
    loadJobs(offsetRef.current)
  }, [token, loadLocations, loadJobs])

  // Live status: the existing socket event. The shared socket is never disconnected here.
  useEffect(() => {
    if (!token) return undefined
    socket.connect()
    const onJobUpdated = (payload) => {
      if (!payload || typeof payload.job_id !== 'string') return
      setJobs((prev) => prev && {
        ...prev,
        items: prev.items.map((job) =>
          job.id === payload.job_id && typeof payload.status === 'string' ? { ...job, status: payload.status } : job
        ),
      })
      // Refetch so finished_at and error_summary are filled in from the API.
      loadJobs(offsetRef.current)
    }
    socket.on('analysis_job_updated', onJobUpdated)
    return () => {
      socket.off('analysis_job_updated', onJobUpdated)
    }
  }, [token, loadJobs])

  // Refresh every 10 s while any visible job is queued or running (not after a 401).
  useEffect(() => {
    if (!autoRefresh) return undefined
    const timer = setInterval(() => loadJobs(offsetRef.current), REFRESH_MS)
    return () => clearInterval(timer)
  }, [autoRefresh, loadJobs])

  function chooseFile(next) {
    setFile(next || null)
    setUploadMessage(null)
    setProgress(null)
  }

  function clearFile() {
    chooseFile(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  function onDragOver(event) {
    event.preventDefault()
    if (!uploading) setDragging(true)
  }

  function onDragLeave(event) {
    if (event.currentTarget.contains(event.relatedTarget)) return
    setDragging(false)
  }

  function onDrop(event) {
    event.preventDefault()
    setDragging(false)
    if (uploading) return
    const dropped = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0]
    if (dropped) {
      if (fileInputRef.current) fileInputRef.current.value = ''
      chooseFile(dropped)
    }
  }

  function markSent() {
    sentRef.current = true
    if (aliveRef.current) setUploadSent(true)
  }

  async function handleSubmit(event) {
    event.preventDefault()
    if (!canSubmit) return
    setUploading(true)
    setUploadMessage(null)
    setProgress({ loaded: 0, total: file.size })
    sentRef.current = false
    setUploadSent(false)
    const { promise, abort } = createAnalysisWithProgress({
      file,
      locationId,
      recordedAt: recordedIso,
      approach: locationId && approach ? approach : undefined,
      onProgress: (p) => {
        if (!aliveRef.current) return
        setProgress(p)
        // 100 % of the bytes handed over counts as sent: the server may already have the whole file.
        if (p && p.total > 0 && p.loaded >= p.total) markSent()
      },
      onSent: markSent,
    })
    abortRef.current = abort
    try {
      const res = await promise
      if (!aliveRef.current) return
      if (!res || typeof res.job_id !== 'string') {
        throw new Error('Unexpected response from the server (upload).')
      }
      // Clear the file first: chooseFile() resets the message, so the success message is set after it.
      clearFile()
      setUploadMessage({ type: 'success', text: `Upload received — job ${res.job_id} queued`, jobId: res.job_id })
      setProgress(null)
      // The new job is the newest, so show page 1.
      loadJobs(0)
    } catch (err) {
      if (!aliveRef.current) return
      setProgress(null)
      const wasSent = !!(err && err.sent) || sentRef.current
      // The backend creates the job only after it has received the whole file (POST /api/analyses).
      // Cancelled while bytes were still being sent → the server never had the complete file.
      if (err && err.aborted && !wasSent) {
        setUploadMessage({
          type: 'info',
          text: 'Upload cancelled before the whole file was sent. The server only creates a job after receiving the complete file, so no job was created.',
        })
        loadJobs(offsetRef.current)
        return
      }
      // The file was fully sent but no reply arrived (connection lost or aborted): the outcome is unknown.
      if (wasSent && err && (err.aborted || err instanceof TypeError)) {
        setUploadMessage({
          type: 'warn',
          text: 'The file was fully sent, but no reply came back from the server. A job may have been created — check the list below before uploading the same video again.',
        })
        loadJobs(0)
        return
      }
      if (err.status === 401) setAuthLost(true)
      setUploadMessage({ type: 'error', text: describeUploadError(err) })
    } finally {
      abortRef.current = null
      sentRef.current = false
      if (aliveRef.current) {
        setUploading(false)
        setUploadSent(false)
      }
    }
  }

  function cancelUpload() {
    // Once every byte is sent the server may already be creating the job: cancelling now could leave a
    // job the page claims does not exist, so the request is left to finish.
    if (sentRef.current) return
    if (abortRef.current) abortRef.current()
  }

  function askDelete(job) {
    setDeleteError(null)
    setDeleteMessage(null)
    setToDelete(job)
  }

  async function confirmDelete() {
    const job = toDelete
    const name = jobName(job)
    setDeleting(true)
    setDeleteError(null)
    try {
      const res = await deleteAnalysis(job.id)
      if (!aliveRef.current) return
      setToDelete(null)
      setDeleteMessage(res && res.file === 'failed'
        ? { tone: 'warn', text: `${name} was deleted, but its video file could not be removed from the disk. Details are in the server log.` }
        : { tone: 'ok', text: `${name} was deleted.` })
      loadJobs(offsetRef.current)
    } catch (err) {
      if (!aliveRef.current) return
      if (err.status === 401) {
        setToDelete(null)
        setAuthLost(true)
      } else if (err.status === 404) {
        setToDelete(null)
        setDeleteMessage({ tone: 'warn', text: `${name} was already deleted.` })
        loadJobs(offsetRef.current)
      } else {
        setDeleteError(describeLoadError(err, 'The job could not be deleted.'))
      }
    } finally {
      if (aliveRef.current) setDeleting(false)
    }
  }

  const total = jobs ? jobs.total : 0
  const pageFrom = jobs && jobs.items.length > 0 ? offset + 1 : 0
  const pageTo = jobs ? offset + jobs.items.length : 0
  const canPrev = offset > 0
  const canNext = jobs ? offset + PAGE_SIZE < jobs.total : false

  const pageCounts = useMemo(() => {
    if (!jobs) return null
    const counts = {}
    for (const job of jobs.items) counts[job.status] = job.status in counts ? counts[job.status] + 1 : 1
    return counts
  }, [jobs])

  const percent = progress && progress.total > 0 ? Math.min(100, Math.round((progress.loaded / progress.total) * 100)) : null

  if (needsLogin) {
    return (
      <>
        <PageHeader eyebrow="Video analysis" title="Analyses" />
        <Notice tone="warn" title="Please log in">
          Your session has ended. <Link to="/login" state={{ from: '/analyses' }}>Log in again</Link> to upload videos and view analysis jobs.
        </Notice>
      </>
    )
  }

  return (
    <>
      <PageHeader
        eyebrow="Video analysis"
        title="Analyses"
        subtitle="Upload a traffic video to detect vehicles and get its risk score."
      />

      {/* Upload */}
      <Panel
        id="analyses-upload"
        title="Upload a video"
        icon="upload"
        subtitle=".mp4, .avi or .mov"
        accent
      >
        <form className="rs-analyses-form" onSubmit={handleSubmit}>
          <div className="rs-analyses-form__media">
            <div
              className={cx('rs-dropzone', 'rs-analyses-drop', dragging && 'is-drag', uploading && 'is-disabled')}
              onDragOver={onDragOver}
              onDragEnter={onDragOver}
              onDragLeave={onDragLeave}
              onDrop={onDrop}
            >
              <input
                id="analysis-file"
                ref={fileInputRef}
                type="file"
                accept={VIDEO_ACCEPT}
                disabled={uploading}
                aria-describedby="analysis-file-help"
                onChange={(e) => chooseFile(e.target.files && e.target.files[0] ? e.target.files[0] : null)}
              />
              <Icon name="upload" />
              <label htmlFor="analysis-file" className="rs-analyses-drop__title">
                {file ? 'Choose a different video' : 'Drop a video here or click to browse'}
              </label>
              <span id="analysis-file-help" className="rs-hint">.mp4, .avi or .mov</span>
            </div>

            {file && (
              <div className="rs-analyses-file">
                {previewUrl && (
                  <video className="rs-preview" src={previewUrl} controls muted preload="metadata" aria-label={`Preview of ${file.name}`} />
                )}
                <div className="rs-analyses-file__meta">
                  <div className="rs-analyses-file__name" title={file.name}>
                    <Icon name="analyses" /> <span>{file.name}</span>
                  </div>
                  <span className="rs-muted rs-small">{formatSize(file.size)} · local preview, not yet uploaded</span>
                  {!uploading && (
                    <button type="button" className="rs-btn rs-btn--ghost rs-btn--sm" onClick={clearFile}>
                      <Icon name="x" /> Remove
                    </button>
                  )}
                </div>
                {extensionHint && (
                  <p className="rs-error-text" role="status">
                    This file does not end in .mp4, .avi or .mov. The server will probably reject it (415).
                  </p>
                )}
              </div>
            )}
          </div>

          <div className="rs-analyses-form__fields">
            <div className="rs-field">
              <label className="rs-label" htmlFor="analysis-location">Location</label>
              <select
                id="analysis-location"
                className="rs-select"
                value={locationId}
                onChange={(e) => {
                  const next = e.target.value
                  setLocationId(next)
                  if (!next) setApproach('') // a lane needs a location: clearing it clears the lane
                }}
                disabled={uploading || locationsLoading || locations.length === 0}
                aria-describedby="analysis-location-help"
              >
                <option value="" disabled>
                  {locationsLoading ? 'Loading locations…' : locationsError ? 'Locations unavailable' : 'Choose a location'}
                </option>
                {locations.map((loc) => (
                  <option key={loc.id} value={loc.id}>
                    {loc.name}
                  </option>
                ))}
              </select>
              <span id="analysis-location-help" className="rs-hint">
                Where the video was filmed.
              </span>
              {!locationsLoading && !locationsError && locations.length === 0 && (
                <span className="rs-hint">No monitoring locations are configured.</span>
              )}
              {locationsError && (
                <div className="rs-row rs-analyses-inline-error" role="alert">
                  <span className="rs-error-text">Could not load locations: {locationsError}</span>
                  <button type="button" className="rs-btn rs-btn--sm" onClick={loadLocations} disabled={locationsLoading}>
                    <Icon name="refresh" /> Retry
                  </button>
                </div>
              )}
            </div>

            <div className="rs-field">
              <label className="rs-label" htmlFor="analysis-approach">Lane (for the virtual signal)</label>
              <select
                id="analysis-approach"
                className="rs-select"
                value={approach}
                onChange={(e) => setApproach(e.target.value)}
                disabled={uploading || !locationId}
                aria-describedby="analysis-approach-help"
              >
                <option value="">— none —</option>
                {APPROACHES.map((name) => (
                  <option key={name} value={name}>{name}</option>
                ))}
              </select>
              <span id="analysis-approach-help" className="rs-hint">
                Optional. The lane this video shows, for the Signals page.
              </span>
            </div>

            <div className="rs-field">
              <label className="rs-label" htmlFor="analysis-recorded">Recorded at (IST)</label>
              <input
                id="analysis-recorded"
                className="rs-input"
                type="datetime-local"
                value={recordedLocal}
                max={latestRecorded}
                onFocus={() => setLatestRecorded(dateToLocalInput(new Date()))}
                onChange={(e) => setRecordedLocal(e.target.value)}
                disabled={uploading}
                aria-invalid={recordedInFuture ? 'true' : undefined}
                aria-describedby={recordedInFuture ? 'analysis-recorded-error' : undefined}
              />
              {recordedInFuture && (
                <span id="analysis-recorded-error" className="rs-error-text" role="alert">
                  This date is in the future. Enter the date and time the video was recorded.
                </span>
              )}
            </div>

            {uploading && progress ? (
              <div className="rs-analyses-progress">
                <div className="rs-row rs-analyses-progress__label">
                  <span id="analysis-upload-progress-label">
                    {uploadSent
                      ? 'File sent — waiting for the server to confirm the job…'
                      : <>Uploading — {formatMb(progress.loaded)} of {formatMb(progress.total)} MB</>}
                  </span>
                  {percent !== null && <span className="rs-muted">{percent}%</span>}
                </div>
                <div
                  className="rs-progress"
                  role="progressbar"
                  aria-labelledby="analysis-upload-progress-label"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent === null ? undefined : percent}
                >
                  <div className="rs-progress__bar" style={{ width: `${percent === null ? 0 : percent}%` }} />
                </div>
                {uploadSent ? (
                  <span className="rs-hint" data-testid="upload-cannot-cancel">
                    Upload sent. It can no longer be cancelled.
                  </span>
                ) : (
                  <button type="button" className="rs-btn rs-btn--danger rs-btn--sm" onClick={cancelUpload}>
                    <Icon name="x" /> Cancel upload
                  </button>
                )}
              </div>
            ) : (
              <div className="rs-analyses-submit">
                <button type="submit" className="rs-btn rs-btn--primary" disabled={!canSubmit}>
                  <Icon name="upload" /> Upload and analyse
                </button>
                {missingParts.length > 0 && (
                  <span className="rs-hint">Choose {joinParts(missingParts)} to enable the upload.</span>
                )}
              </div>
            )}

            <div aria-live="polite" role="status" className="rs-analyses-message">
              {uploadMessage && uploadMessage.type === 'success' && (
                <div className="rs-notice rs-notice--ok">
                  <Icon name="check" />
                  <div>
                    <strong>{uploadMessage.text}</strong>
                    <div className="rs-small">
                      The upload is finished; the AI analysis has not run yet. Follow its status in the list below.{' '}
                      <Link to={`/analyses/${encodeURIComponent(uploadMessage.jobId)}`}>Open job</Link>
                    </div>
                  </div>
                </div>
              )}
              {uploadMessage && uploadMessage.type === 'info' && (
                <div className="rs-notice rs-notice--muted">
                  <Icon name="info" />
                  <div>{uploadMessage.text}</div>
                </div>
              )}
              {uploadMessage && uploadMessage.type === 'warn' && (
                <div className="rs-notice rs-notice--warn">
                  <Icon name="warning" />
                  <div>{uploadMessage.text}</div>
                </div>
              )}
            </div>
            {uploadMessage && uploadMessage.type === 'error' && (
              <div className="rs-notice rs-notice--error" role="alert">
                <Icon name="warning" />
                <div>
                  {uploadMessage.text}
                  {uploadMessage.text === 'Please log in' && (
                    <> — <Link to="/login" state={{ from: '/analyses' }}>go to login</Link></>
                  )}
                </div>
              </div>
            )}
          </div>
        </form>
      </Panel>

      {/* Job list */}
      <Panel
        id="analyses-jobs"
        title="Analysis jobs"
        icon="analyses"
        subtitle="One row for each analysed video, newest first"
        flush
        actions={
          <RefreshButton small onRefresh={() => loadJobs(offsetRef.current)} label="Refresh the job list" />
        }
        footer={jobs && jobs.items.length > 0 ? (
          <>
            <span aria-live="polite">
              Showing {pageFrom}–{pageTo} of {total}
              {hasActiveJob && ' · refreshing every 10 s while a job is queued or running'}
            </span>
            <div className="rs-row">
              <button
                type="button"
                className="rs-btn rs-btn--sm"
                onClick={() => loadJobs(Math.max(0, offset - PAGE_SIZE))}
                disabled={!canPrev || jobsLoading}
              >
                <Icon name="chevronLeft" /> Previous
              </button>
              <button
                type="button"
                className="rs-btn rs-btn--sm"
                onClick={() => loadJobs(offset + PAGE_SIZE)}
                disabled={!canNext || jobsLoading}
              >
                Next <Icon name="chevronRight" />
              </button>
            </div>
          </>
        ) : null}
      >
        {deleteMessage && (
          <div className="rs-analyses-panel-notice" role="status">
            <div className={`rs-notice rs-notice--${deleteMessage.tone}`}>
              <Icon name={deleteMessage.tone === 'ok' ? 'check' : 'warning'} />
              <div>{deleteMessage.text}</div>
            </div>
          </div>
        )}

        {jobsError && jobs && (
          <div className="rs-analyses-panel-notice">
            <div className="rs-notice rs-notice--error" role="alert">
              <Icon name="warning" />
              <div className="rs-row" style={{ justifyContent: 'space-between', flex: 1 }}>
                <span>{jobsError}</span>
                <button type="button" className="rs-btn rs-btn--sm" onClick={() => loadJobs(offsetRef.current)} disabled={jobsLoading}>
                  <Icon name="refresh" /> Retry
                </button>
              </div>
            </div>
          </div>
        )}

        {!jobs && jobsError && (
          <ErrorState title="Could not load analyses" message={jobsError} onRetry={() => loadJobs(offsetRef.current)} />
        )}

        {!jobs && !jobsError && (
          <div className="rs-analyses-skeleton" role="status" aria-live="polite">
            <span className="rs-visually-hidden">Loading analyses…</span>
            {[0, 1, 2, 3].map((i) => (
              <div className="rs-analyses-skeleton__row" key={i} aria-hidden="true">
                <span className="rs-skeleton" style={{ width: '12%' }} />
                <span className="rs-skeleton" style={{ width: '10%' }} />
                <span className="rs-skeleton" style={{ width: '22%' }} />
                <span className="rs-skeleton" style={{ width: '18%' }} />
                <span className="rs-skeleton" style={{ width: '14%' }} />
              </div>
            ))}
          </div>
        )}

        {jobs && jobs.total === 0 && (
          <EmptyState title="No analyses yet">
            Upload a recorded traffic video above, choose its location and recording time, and the job will appear here.
          </EmptyState>
        )}

        {jobs && jobs.total > 0 && jobs.items.length === 0 && (
          <EmptyState
            title="This page is empty"
            action={
              <button type="button" className="rs-btn" onClick={() => loadJobs(0)}>
                Go to first page
              </button>
            }
          >
            The jobs that were on this page are no longer there.
          </EmptyState>
        )}

        {jobs && jobs.items.length > 0 && (
          <>
            {pageCounts && (
              <div className="rs-analyses-summary" aria-label="Status counts for the jobs on this page only">
                <span className="rs-small rs-muted">On this page:</span>
                {STATUS_ORDER.filter((s) => pageCounts[s]).map((s) => (
                  <span key={s} className="rs-analyses-summary__item">
                    <JobStatusBadge status={s} /> <span className="rs-analyses-summary__n">{pageCounts[s]}</span>
                  </span>
                ))}
                {Object.keys(pageCounts).filter((s) => !STATUS_ORDER.includes(s)).map((s) => (
                  <span key={s} className="rs-analyses-summary__item">
                    <JobStatusBadge status={s} /> <span className="rs-analyses-summary__n">{pageCounts[s]}</span>
                  </span>
                ))}
              </div>
            )}
            <div className="rs-table-wrap">
              <table className="rs-table rs-analyses-table">
                <caption className="rs-visually-hidden">Analysis jobs, newest first</caption>
                <thead>
                  <tr>
                    <th scope="col">Video</th>
                    <th scope="col">Status</th>
                    <th scope="col">Location</th>
                    <th scope="col">Recorded at</th>
                    <th scope="col">Created</th>
                    <th scope="col">Finished</th>
                    <th scope="col"><span className="rs-visually-hidden">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {jobs.items.map((job) => {
                    const video = job.video || {}
                    const running = job.status === 'running'
                    return (
                      <tr key={job.id} className={cx(running && 'is-running', job.status === 'failed' && 'is-failed')}>
                        <td className="rs-analyses-video">
                          <span className="rs-analyses-video__name" title={jobName(job)}>{jobName(job)}</span>
                          <span className="rs-analyses-video__id" title={job.id}>{shortId(job.id)}</span>
                          {job.error_summary && <span className="rs-analyses-error rs-error-text">{job.error_summary}</span>}
                        </td>
                        <td>
                          <div className="rs-analyses-status">
                            <JobStatusBadge status={job.status} />
                            {running && (
                              <div className="rs-lane-progress rs-analyses-status__lane" role="img" aria-label="Running — no percentage is reported" />
                            )}
                          </div>
                        </td>
                        <td>{locationLabel(video.location_id, locationById)}</td>
                        <td>{formatDateTime(video.recorded_at)}</td>
                        <td>{formatDateTime(job.created_at)}</td>
                        <td>{formatDateTime(job.finished_at)}</td>
                        <td className="rs-analyses-open">
                          {typeof job.id === 'string' && job.id !== '' ? (
                            <Link
                              className="rs-btn rs-btn--sm rs-btn--ghost"
                              to={`/analyses/${encodeURIComponent(job.id)}`}
                              aria-label={`View job ${shortId(job.id)} (${jobStatusMeta(job.status).label})`}
                            >
                              View <Icon name="chevronRight" />
                            </Link>
                          ) : MISSING}
                          {isAdmin && (
                            <button
                              type="button"
                              className="rs-btn rs-btn--sm rs-btn--danger"
                              onClick={() => askDelete(job)}
                              disabled={running || job.status === 'queued'}
                              title={running || job.status === 'queued' ? 'Available when the analysis has finished' : undefined}
                              aria-label={`Delete ${jobName(job)}`}
                            >
                              <Icon name="trash" /> Delete
                            </button>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </Panel>

      {toDelete && (
        <ConfirmDialog
          title="Delete this analysis?"
          confirmLabel={deleting ? 'Deleting…' : 'Delete'}
          busy={deleting}
          error={deleteError}
          onConfirm={confirmDelete}
          onCancel={() => setToDelete(null)}
        >
          <p className="rs-analyses-delete__name">{jobName(toDelete)}</p>
          <p>This deletes the uploaded video, its vehicle counts, and any risk score and alerts made from it. It cannot be undone.</p>
          {Array.isArray(toDelete.signal_lanes) && toDelete.signal_lanes.length > 0 && (
            <Notice tone="warn" title="The Signals page uses this video">
              {joinParts(toDelete.signal_lanes.map((l) => `${locationLabel(l.location_id, locationById)}, ${l.lane} lane`))}.
              {' '}The lane will use an older video uploaded for it, or have no video.
            </Notice>
          )}
        </ConfirmDialog>
      )}
    </>
  )
}
