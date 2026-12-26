// src/components/LaneControls.jsx
//
// Operator controls of one signal lane: upload a video, choose an analysed one, or type a count.
// A typed count is used only while the lane has no video, and it is always shown as typed by hand.

import { useRef, useState } from 'react'
import { analyseLibraryVideo, chooseSignalVideo, createAnalysisWithProgress, setSignalCount } from '../services/api.js'

const MAX_COUNT = 200

function describe(err) {
  if (err instanceof TypeError) return 'Could not reach the server. Check that the backend is running.'
  if (err.status === 403) return 'Only operators and admins can change a lane.'
  return err.message || 'That did not work.'
}

// The video's name only, e.g. "Video 1" (owner request, D106: no location or date in the list).
function videoName(job) {
  const name = job && job.video && typeof job.video.original_filename === 'string' ? job.video.original_filename : 'Video'
  return name.replace(/\.(mp4|avi|mov)$/i, '')
}

const stripExt = (name) => name.replace(/\.(mp4|avi|mov)$/i, '')
const naturalCompare = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })

// D107: one entry per video name, from the analysed videos and the project's video folder together.
// An analysed name uses its newest analysis (the list arrives newest first): value "job:<id>".
// A folder video not analysed yet is analysed for this lane when chosen: value "lib:<file name>".
export function videoChoices(analyses, library) {
  const byName = new Map()
  for (const job of analyses) {
    const label = videoName(job)
    if (!byName.has(label)) byName.set(label, { label, value: `job:${job.id}` })
  }
  for (const file of library) {
    const label = stripExt(file.name)
    if (!byName.has(label)) byName.set(label, { label, value: `lib:${file.name}` })
  }
  return [...byName.values()].sort((a, b) => naturalCompare(a.label, b.label))
}

export default function LaneControls({ locationId, name, lane, analyses, library = [], onState }) {
  const fileRef = useRef(null)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState(null)
  const [message, setMessage] = useState(null)
  const [count, setCount] = useState('')
  const choices = videoChoices(analyses, library)

  async function run(action) {
    setBusy(true)
    setMessage(null)
    try {
      await action()
    } catch (err) {
      setMessage({ error: true, text: describe(err) })
    } finally {
      setBusy(false)
      setProgress(null)
    }
  }

  const upload = (file) => run(async () => {
    setProgress(0)
    await createAnalysisWithProgress({
      file,
      locationId,
      approach: name,
      onProgress: ({ loaded, total }) => setProgress(total ? Math.round((loaded / total) * 100) : 0),
    }).promise
    setMessage({ text: 'Uploaded. It is used here when the analysis has finished.' })
  })

  const saveCount = (value) => run(async () => {
    onState(await setSignalCount(locationId, name, value))
    setCount('')
  })

  function submitCount(e) {
    e.preventDefault()
    const value = Number(count)
    if (count.trim() === '' || !Number.isInteger(value) || value < 0 || value > MAX_COUNT) {
      setMessage({ error: true, text: `Type a whole number from 0 to ${MAX_COUNT}.` })
      return
    }
    saveCount(value)
  }

  return (
    <div className="rs-signals-controls">
      <input
        ref={fileRef}
        type="file"
        accept=".mp4,.avi,.mov"
        hidden
        aria-label={`Video file for ${name}`}
        onChange={(e) => {
          const file = e.target.files && e.target.files[0]
          e.target.value = ''
          if (file) upload(file)
        }}
      />
      <button type="button" className="rs-btn" disabled={busy} onClick={() => fileRef.current.click()}>
        {progress === null ? `Upload video for ${name}` : `Uploading… ${progress}%`}
      </button>
      <select
        className="rs-select"
        aria-label={`Choose a video for ${name}`}
        value=""
        disabled={busy || choices.length === 0}
        onChange={(e) => {
          const value = e.target.value
          if (value.startsWith('job:')) {
            run(async () => onState(await chooseSignalVideo(locationId, name, value.slice(4))))
          } else if (value.startsWith('lib:')) {
            run(async () => {
              await analyseLibraryVideo(locationId, name, value.slice(4))
              setMessage({ text: 'Analysing this video. It is used here when the analysis has finished.' })
            })
          }
        }}
      >
        <option value="" disabled>{choices.length ? 'Choose a video' : 'No videos yet'}</option>
        {choices.map((c) => (
          <option key={c.value} value={c.value}>{c.label}</option>
        ))}
      </select>
      {lane && !lane.video && (
        <form className="rs-signals-count" onSubmit={submitCount} noValidate>
          <input
            className="rs-input"
            type="number"
            min="0"
            max={MAX_COUNT}
            placeholder="Vehicles"
            aria-label={`Type a vehicle count for ${name}`}
            value={count}
            onChange={(e) => setCount(e.target.value)}
          />
          <button type="submit" className="rs-btn" disabled={busy}>{`Save count for ${name}`}</button>
          {typeof lane.typed_count === 'number' && (
            <button type="button" className="rs-btn" disabled={busy} onClick={() => saveCount(null)}>
              {`Remove typed count for ${name}`}
            </button>
          )}
        </form>
      )}
      {message && <p className={message.error ? 'rs-error-text' : 'rs-signals-line'} role="status">{message.text}</p>}
    </div>
  )
}
