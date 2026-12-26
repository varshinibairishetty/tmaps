// src/components/LaneVideo.jsx
//
// One lane's recorded video with the detected vehicles drawn over it (Signals page).
// The video plays while the lane is green or yellow and waits on red. Pausing is a demonstration effect:
// recorded traffic cannot react to the signal. The server owns the position; this component follows it.

import { useEffect, useRef, useState } from 'react'
import { fetchVideoBlob, fetchVideoBoxes } from '../services/api.js'

const MAX_DRIFT_S = 0.7

const TRACK_ID = 6 // place of the track id in a box: [x1, y1, x2, y2, class, confidence, track id]

// The boxes to draw at time t. Vehicles are detected only on some frames (about two a second), so a vehicle that
// was followed to the next sampled frame is drawn between its two detected places. This is drawing only:
// the number of boxes is always the number detected in the last sampled frame.
export function boxesAt(frames, t) {
  if (frames.length === 0) return []
  let i = 0
  while (i + 1 < frames.length && frames[i + 1].t <= t) i += 1
  const now = frames[i]
  const next = frames[i + 1]
  if (!next || t <= now.t) return now.boxes
  const part = (t - now.t) / (next.t - now.t)
  const later = new Map(next.boxes.filter((b) => b[TRACK_ID] !== undefined).map((b) => [b[TRACK_ID], b]))
  return now.boxes.map((box) => {
    const to = later.get(box[TRACK_ID])
    return to ? [0, 1, 2, 3].map((k) => box[k] + (to[k] - box[k]) * part) : box
  })
}

export default function LaneVideo({ lane, video, playing }) {
  const ref = useRef(null)
  const [src, setSrc] = useState(null)
  const [overlay, setOverlay] = useState(null)
  const [size, setSize] = useState(null)
  const [boxes, setBoxes] = useState([])
  const [error, setError] = useState(null)
  const { job_id: jobId, position_s: position, duration_s: duration, file_available: available } = video

  useEffect(() => {
    if (!available) return undefined
    const abort = new AbortController()
    let url = null
    setSrc(null)
    setOverlay(null)
    setSize(null)
    setBoxes([])
    setError(null)
    Promise.all([fetchVideoBlob(jobId, abort.signal), fetchVideoBoxes(jobId)])
      .then(([blob, data]) => {
        if (abort.signal.aborted) return
        url = URL.createObjectURL(blob)
        setSrc(url)
        setOverlay(data)
      })
      .catch(() => {
        if (!abort.signal.aborted) setError('The video could not be loaded.')
      })
    return () => {
      abort.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [jobId, available])

  // Follow the server's light and position.
  useEffect(() => {
    const el = ref.current
    if (!el || !size) return
    if (Math.abs(el.currentTime - position) > (playing ? MAX_DRIFT_S : 0.05)) el.currentTime = position
    if (playing && el.paused) {
      const started = el.play()
      if (started && started.catch) started.catch(() => {})
    } else if (!playing && !el.paused) el.pause()
  }, [playing, position, size])

  // Draw the boxes of the frame on screen, and loop inside the analysed part of the video.
  useEffect(() => {
    if (!overlay || !size) return undefined
    let id = 0
    let drawnAt = null
    const step = () => {
      const el = ref.current
      if (el) {
        if (duration > 0 && el.currentTime >= duration) el.currentTime = 0
        if (el.currentTime !== drawnAt) {
          drawnAt = el.currentTime
          setBoxes(boxesAt(overlay.frames, drawnAt))
        }
      }
      id = requestAnimationFrame(step)
    }
    id = requestAnimationFrame(step)
    return () => cancelAnimationFrame(id)
  }, [overlay, size, duration])

  if (!available) return <p className="rs-signals-novideo">The video file is no longer stored. Its saved count is still used.</p>
  if (error) return <p className="rs-signals-novideo" role="alert">{error}</p>

  return (
    <div className="rs-signals-video">
      {src ? (
        <video
          ref={ref}
          src={src}
          muted
          playsInline
          preload="auto"
          aria-label={`${lane} traffic video`}
          onLoadedMetadata={(e) => setSize({ w: e.currentTarget.videoWidth, h: e.currentTarget.videoHeight })}
          onError={() => setError('This browser cannot play the video file. Its count is still used.')}
        />
      ) : <p className="rs-signals-video__loading">Loading the video…</p>}
      {size && (
        <svg viewBox={`0 0 ${size.w} ${size.h}`} aria-hidden="true">
          {boxes.map(([x1, y1, x2, y2], i) => (
            <rect key={i} x={x1} y={y1} width={x2 - x1} height={y2 - y1} vectorEffect="non-scaling-stroke" />
          ))}
        </svg>
      )}
    </div>
  )
}
