// backend/services/signalService.js
//
// SG1 (D71-D73): the VIRTUAL signal. It controls no real traffic light; it only serves the dashboard.
//
// - One SignalController per active location, kept in memory. Created on first read (or first override).
// - Time: a monotonic clock in seconds (process.hrtime). Tests inject a fake clock with setClockForTests().
// - Lane video: the newest of "uploaded for this lane" and "chosen for this lane" (signalLaneRepository.js).
//   It plays only while the lane is green or yellow and waits on red, so each lane has a video position.
// - Lane count: average vehicles in view over 2 s of the video at that position (laneVideo.js, demandAt), read
//   once when the lane's green turn starts.
//   A result saved before the improved counting uses its average instead (laneVideo.js). Without a video, a
//   count typed by an operator is used and is always labelled as typed. Without any count the lane has count
//   null and minimum green. It is never reported as a measured 0.
// - All-red is 4 s instead of 2 s while the location's newest observed risk assessment is High or Critical.
//
// Memory: controllers, video positions and typed counts are not persisted. A backend restart restarts every virtual signal at North green.

const fs = require('fs');
const analysisRepository = require('../repositories/analysisRepository');
const assessmentRepository = require('../repositories/assessmentRepository');
const signalLaneRepository = require('../repositories/signalLaneRepository');
const locationRepository = require('../repositories/locationRepository');
const { LANES, SignalController } = require('../utils/signalTiming');
const { laneVideoFromResult } = require('../utils/laneVideo');
const { storedVideoPath } = require('./uploadRetentionService');
const logger = require('../utils/logger');

function defaultClock() {
  return Number(process.hrtime.bigint()) / 1e9;
}

let clock = defaultClock;
const controllers = new Map();

const MAX_TYPED_COUNT = 200;
const MAX_LOADED_VIDEOS = 16;
const loadedVideos = new Map(); // job id -> parsed lane video. A finished job's result never changes.
const lanePlays = new Map(); // "location|lane" -> { jobId, startedAt }: played seconds when this video took over
const typedCounts = new Map(); // "location|lane" -> whole number

const keyOf = (locationId, lane) => `${locationId}|${lane}`;

function loadVideo(jobId) {
  let video = loadedVideos.get(jobId);
  if (!video) {
    const job = analysisRepository.getJob(jobId);
    if (!job || job.status !== 'succeeded') return null;
    video = { ...laneVideoFromResult(job.result), jobId, filename: job.video ? job.video.original_filename : null,
      demo: !!job.config && job.config.source === 'demo' }; // D77: footage not filmed at the location
    if (loadedVideos.size >= MAX_LOADED_VIDEOS) loadedVideos.delete(loadedVideos.keys().next().value);
    loadedVideos.set(jobId, video);
  }
  return video;
}

/** The lane's video and its position in seconds, or null. A new video starts at 0. */
function laneVideoAt(locationId, lane, playedSeconds) {
  const jobId = signalLaneRepository.getLaneJobId(locationId, lane);
  const video = jobId ? loadVideo(jobId) : null;
  if (!video) return null;
  const key = keyOf(locationId, lane);
  let play = lanePlays.get(key);
  if (!play || play.jobId !== jobId) {
    play = { jobId, startedAt: playedSeconds };
    lanePlays.set(key, play);
  }
  const position = video.duration > 0 ? Math.max(0, playedSeconds - play.startedAt) % video.duration : 0;
  return { video, position };
}

/**
 * The count a green turn uses, and where it came from.
 * @returns {{vehicles: number|null, count_source: object|null}}
 */
function readLaneCount(locationId, lane, playedSeconds) {
  const current = laneVideoAt(locationId, lane, playedSeconds);
  if (current) {
    const vehicles = current.video.demandAt(current.position);
    if (vehicles === null) return { vehicles: null, count_source: null };
    return {
      vehicles,
      count_source: {
        type: current.video.improved ? 'video_window' : 'video_average',
        job_id: current.video.jobId,
        original_filename: current.video.filename
      }
    };
  }
  const typed = typedCounts.get(keyOf(locationId, lane));
  return typed === undefined
    ? { vehicles: null, count_source: null }
    : { vehicles: typed, count_source: { type: 'typed_by_hand' } };
}

/** True when the newest observed (never demo) assessment of the location is High or Critical. */
function isHighRisk(locationId) {
  const { items } = assessmentRepository.listAssessments({ limit: 1, offset: 0, location_id: locationId, demo: false });
  return items.length > 0 && ['High', 'Critical'].includes(items[0].category);
}

function controllerFor(locationId, now) {
  let controller = controllers.get(locationId);
  if (!controller) {
    controller = new SignalController({
      now,
      readLaneCount: (lane, playedSeconds) => readLaneCount(locationId, lane, playedSeconds),
      isHighRisk: () => isHighRisk(locationId)
    });
    controllers.set(locationId, controller);
    logger.info('SIGNAL', `Virtual signal started for location ${locationId}`);
  }
  return controller;
}

function videoView(current) {
  if (!current) return null;
  const { video, position } = current;
  return {
    job_id: video.jobId,
    original_filename: video.filename,
    demo: video.demo,
    file_available: fs.existsSync(storedVideoPath(analysisRepository.getJobStoragePath(video.jobId)) || ''),
    position_s: Math.round(position * 100) / 100,
    duration_s: video.duration,
    improved_counting: video.improved,
    vehicles_in_view: video.countAt(position),
    mean_vehicles_in_view: video.mean,
    unique_vehicles_estimate: video.uniqueEstimate
  };
}

function viewOf(locationId, controller, now) {
  const state = controller.snapshot(now);
  for (const lane of LANES) {
    const typed = typedCounts.get(keyOf(locationId, lane));
    const upload = signalLaneRepository.getNewestUpload(locationId, lane);
    state.lanes[lane].video = videoView(laneVideoAt(locationId, lane, controller.playedSeconds(lane, now)));
    state.lanes[lane].typed_count = typed === undefined ? null : typed;
    state.lanes[lane].pending_upload = upload && upload.status !== 'succeeded' ? upload : null;
  }
  return { location_id: locationId, virtual: true, high_risk: isHighRisk(locationId), ...state };
}

/**
 * GET state. Advances the signal to now.
 * @param {string} idOrName A location id (or short name) from the registry.
 * @returns {object|null} The state, or null when the location is unknown or inactive.
 */
function getSignalState(idOrName) {
  const location = locationRepository.findActiveLocation(idOrName);
  if (!location) return null;
  const now = clock();
  const controller = controllerFor(location.id, now);
  controller.advance(now);
  return viewOf(location.id, controller, now);
}

/**
 * POST override. Advances to now, then applies the override (see SignalController.override).
 * @param {string} idOrName
 * @param {string} lane
 * @returns {{status: 'not_found'}|{status: 'bad_lane'}|{status: 'ok', state: object}}
 */
function overrideLane(idOrName, lane) {
  const found = findLane(idOrName, lane);
  if (!found.location) return found;
  const { location } = found;
  const now = clock();
  const controller = controllerFor(location.id, now);
  const outcome = controller.override(lane, now);
  logger.info('SIGNAL', `Override for location ${location.id}: ${lane} (${outcome.changed ? 'applied' : 'no change'})`);
  return { status: 'ok', state: viewOf(location.id, controller, now) };
}

/** Finds the location and checks the lane. Returns { status } when one is wrong, otherwise { location }. */
function findLane(idOrName, lane) {
  const location = locationRepository.findActiveLocation(idOrName);
  if (!location) return { status: 'not_found' };
  if (typeof lane !== 'string' || !LANES.includes(lane)) return { status: 'bad_lane' };
  return { location };
}

/**
 * The signal lanes that use each job's video now (active locations only).
 * @returns {Map<string, {location_id: string, lane: string}[]>} job id -> lanes
 */
function lanesByJob() {
  const lanes = new Map();
  for (const location of locationRepository.listLocations()) {
    for (const lane of LANES) {
      const jobId = signalLaneRepository.getLaneJobId(location.id, lane);
      if (jobId) lanes.set(jobId, [...(lanes.get(jobId) || []), { location_id: location.id, lane }]);
    }
  }
  return lanes;
}

/** Forgets the loaded result of a deleted job. */
function forgetJob(jobId) {
  loadedVideos.delete(String(jobId));
}

/** Operator choice: use an already analysed video for a lane. */
function chooseLaneVideo(idOrName, lane, jobId, userId) {
  const found = findLane(idOrName, lane);
  if (!found.location) return found;
  const job = typeof jobId === 'string' ? analysisRepository.getJob(jobId) : null;
  if (!job || job.status !== 'succeeded') return { status: 'bad_video' };
  signalLaneRepository.chooseVideo({
    locationId: found.location.id, approach: lane, jobId, userId, now: new Date().toISOString()
  });
  logger.info('SIGNAL', `Video chosen for location ${found.location.id}: ${lane} uses job ${jobId}`);
  return { status: 'ok', state: getSignalState(found.location.id) };
}

/** Operator count for a lane without a video. null removes it. Kept in memory only, labelled as typed. */
function setTypedCount(idOrName, lane, vehicles) {
  const found = findLane(idOrName, lane);
  if (!found.location) return found;
  if (vehicles !== null && !(Number.isInteger(vehicles) && vehicles >= 0 && vehicles <= MAX_TYPED_COUNT)) {
    return { status: 'bad_count' };
  }
  const key = keyOf(found.location.id, lane);
  if (vehicles === null) typedCounts.delete(key);
  else typedCounts.set(key, vehicles);
  return { status: 'ok', state: getSignalState(found.location.id) };
}

/**
 * Boxes of one analysed job, for drawing over its video.
 * @returns {{job_id: string, duration_s: number, improved_counting: boolean, frames: object[]}|null}
 */
function getVideoBoxes(jobId) {
  const video = loadVideo(String(jobId));
  if (!video) return null;
  return { job_id: video.jobId, duration_s: video.duration, improved_counting: video.improved, frames: video.frames };
}

/** Tests only: replace the clock (seconds). Pass null to restore the monotonic clock. */
function setClockForTests(fn) {
  clock = typeof fn === 'function' ? fn : defaultClock;
}

/** Tests only: forget every in-memory controller. */
function resetControllersForTests() {
  controllers.clear();
  loadedVideos.clear();
  lanePlays.clear();
  typedCounts.clear();
}

module.exports = {
  getSignalState,
  overrideLane,
  chooseLaneVideo,
  setTypedCount,
  getVideoBoxes,
  lanesByJob,
  forgetJob,
  MAX_TYPED_COUNT,
  setClockForTests,
  resetControllersForTests
};
