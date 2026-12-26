// backend/utils/laneVideo.js
//
// Turns one stored analysis result into what a signal lane needs: boxes over time and vehicle counts.
// Pure logic. Four different numbers are kept apart:
//   countAt(t)     vehicles in view in ONE sampled frame (shown as "vehicles in view now");
//   demandAt(t)    average vehicles in view over DEMAND_WINDOW_S seconds, rounded (used for the green time);
//   mean           average vehicles in view over the analysed part;
//   uniqueEstimate different vehicles in the analysed part; null when the AI service found it unreliable.
// Results stored before the improved counting have no traffic_counting block. They use their saved average,
// and their saved boxes are shown. Nothing is recalculated or invented for them.

// Seconds of video averaged for the green time, so one odd frame cannot set a whole turn. In six test videos,
// starting half a second later changed the green by up to 20 s with one frame and up to 6 s with this average.
const DEMAND_WINDOW_S = 2;

const isNumber = (x) => typeof x === 'number' && Number.isFinite(x);

/** Index of the last frame at or before t (frames are in time order). */
function frameIndexAt(frames, t) {
  let low = 0;
  let high = frames.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (frames[mid].t <= t) low = mid;
    else high = mid - 1;
  }
  return low;
}

/**
 * Average vehicles in view over the DEMAND_WINDOW_S seconds that end at t, rounded to a whole number.
 * Near the start of the video, where there is less to look back on, the first DEMAND_WINDOW_S seconds are used.
 * If no sampled frame falls inside the window, the last frame at or before t is used.
 */
function demandAt(frames, t) {
  const start = Math.max(0, t - DEMAND_WINDOW_S);
  const inWindow = frames.filter((f) => f.t >= start && f.t <= start + DEMAND_WINDOW_S);
  const used = inWindow.length > 0 ? inWindow : [frames[frameIndexAt(frames, t)]];
  return Math.round(used.reduce((sum, f) => sum + f.boxes.length, 0) / used.length);
}

function oldFrames(result) {
  return (Array.isArray(result.frames) ? result.frames : [])
    .filter((f) => f && isNumber(f.timestamp_sec))
    .map((f) => ({
      t: f.timestamp_sec,
      boxes: (Array.isArray(f.vehicles) ? f.vehicles : [])
        .filter((v) => v && v.bbox && ['x1', 'y1', 'x2', 'y2'].every((k) => isNumber(v.bbox[k])))
        .map((v) => [v.bbox.x1, v.bbox.y1, v.bbox.x2, v.bbox.y2])
    }));
}

/**
 * @param {object|null} result The job's stored result.
 * @returns {{improved: boolean, frames: object[], duration: number, mean: number|null,
 *   uniqueEstimate: number|null, confidence: number|null, countAt: (t: number) => number|null,
 *   demandAt: (t: number) => number|null}}
 */
function laneVideoFromResult(result) {
  const safe = result && typeof result === 'object' ? result : {};
  const counting = safe.traffic_counting;
  const improved = !!counting && typeof counting === 'object' && Array.isArray(counting.frames)
    && counting.frames.length > 0 && isNumber(counting.analysed_seconds) && counting.analysed_seconds > 0;

  if (improved) {
    const { frames } = counting;
    return {
      improved: true,
      frames,
      duration: counting.analysed_seconds,
      mean: isNumber(counting.mean_vehicles_in_view) ? counting.mean_vehicles_in_view : null,
      uniqueEstimate: isNumber(counting.unique_vehicles_estimate) ? counting.unique_vehicles_estimate : null,
      confidence: isNumber(counting.confidence) ? counting.confidence : null,
      countAt: (t) => frames[frameIndexAt(frames, t)].boxes.length,
      demandAt: (t) => demandAt(frames, t)
    };
  }

  const frames = oldFrames(safe);
  const indicator = safe.indicators && safe.indicators.mean_vehicles_per_sampled_frame;
  const mean = indicator && isNumber(indicator.value) && indicator.value >= 0 ? indicator.value : null;
  const last = frames.length;
  const step = last > 1 ? frames[last - 1].t - frames[last - 2].t : 0;
  const average = () => (mean === null ? null : Math.round(mean));
  return {
    improved: false,
    frames,
    duration: last > 0 ? Math.max(0, frames[last - 1].t + step) : 0,
    mean,
    uniqueEstimate: null,
    confidence: null,
    countAt: average,
    demandAt: average
  };
}

module.exports = { DEMAND_WINDOW_S, laneVideoFromResult, frameIndexAt };
