// backend/utils/signalTiming.js
//
// VIRTUAL signal timing (SG1, D71-D73; method changed by D100 to Webster's method as given in IRC:93-1985).
// Pure logic: no database, no clock, no I/O. The signal controls no real traffic light.
//
// Source: IRC:93-1985 "Guidelines on Design and Installation of Road Traffic Signals" (Indian Roads Congress).
//   §22.2       cycle lengths in multiples of five, rounded up; maximum preferably 120 s.
//   §22.3       green is shared in proportion to the vehicles per lane of each approach.
//   §22.6(c)    first vehicle needs 6 s (reaction), following vehicles a uniform headway of 2 s.
//   Appendix 3  Webster's formula Co = (1.5 L + 5) / (1 - Y1 - Y2 ...), L = total lost time per cycle
//               (ambers plus 4 s reaction per phase), Y = volume / saturation flow of the critical approach;
//               the cycle is shared as green in proportion to Y; no vehicular phase below 16 s.
//
// How the project applies it (assumptions, written down in docs/SIGNAL_TIMING_NOTES.md):
//   - Demand n of a lane = vehicles in view in its video (2 s average), taken as the vehicles to clear per cycle.
//     The video gives no hourly flow, so with the IRC headway of 2 s: y = 2n / C, and Webster's formula becomes
//         C = 1.5 L + 5 + 2·Σn            (exactly equivalent, solved for C)
//   - L = 4 phases × (yellow + all-red + 4 s reaction).  Effective green g = (C - L)·n / Σn.
//     Shown green = g + 4 s (the reaction time is inside the shown green), so the shown cycle equals C.
//   - C is rounded up to a multiple of 5 and capped at 120 s. Every green is at least 16 s; a lane with no count
//     gets 16 s. Minimum greens can make the actual cycle a little longer than C.
//   - Order North -> East -> South -> West. All four counts are read when each green turn starts.

const LANES = Object.freeze(['North', 'East', 'South', 'West']);

const SIGNAL_CONSTANTS = Object.freeze({
  HEADWAY_S: 2, // IRC:93 §22.6(c)
  REACTION_LOST_S: 4, // IRC:93 Appendix 3 (lost time per phase besides the ambers)
  MIN_GREEN_S: 16, // IRC:93 Appendix 3
  CYCLE_ROUND_S: 5, // IRC:93 §22.2
  MAX_CYCLE_S: 120, // IRC:93 §22.2
  YELLOW_S: 3,
  ALL_RED_S: 2,
  ALL_RED_HIGH_RISK_S: 4
});

const {
  HEADWAY_S, REACTION_LOST_S, MIN_GREEN_S, CYCLE_ROUND_S, MAX_CYCLE_S, YELLOW_S, ALL_RED_S, ALL_RED_HIGH_RISK_S
} = SIGNAL_CONSTANTS;

const METHOD = "Webster's method (IRC:93-1985 Appendix 3)";

const isCount = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;

/**
 * Webster plan for one cycle.
 * @param {Object<string, number|null>} counts lane -> vehicles to clear (null = no count).
 * @param {{highRisk?: boolean}} [options] High risk lengthens the all-red, so the lost time grows.
 * @returns {{method: string, lost_time_s: number, webster_cycle_s: number, cycle_s: number, capped: boolean,
 *   total_vehicles: number, vehicles: Object<string, number|null>, green_s: Object<string, number>}}
 */
function signalPlan(counts, { highRisk = false } = {}) {
  const vehicles = {};
  for (const lane of LANES) vehicles[lane] = counts && isCount(counts[lane]) ? counts[lane] : null;
  const allRed = highRisk === true ? ALL_RED_HIGH_RISK_S : ALL_RED_S;
  const lost = LANES.length * (YELLOW_S + allRed + REACTION_LOST_S);
  const total = LANES.reduce((sum, lane) => sum + (vehicles[lane] || 0), 0);

  const webster = 1.5 * lost + 5 + HEADWAY_S * total;
  const rounded = Math.ceil(webster / CYCLE_ROUND_S) * CYCLE_ROUND_S;
  const cycle = Math.min(MAX_CYCLE_S, rounded);
  const effective = cycle - lost;

  const green = {};
  for (const lane of LANES) {
    const share = total > 0 && vehicles[lane] ? (effective * vehicles[lane]) / total : 0;
    green[lane] = Math.max(MIN_GREEN_S, Math.round(share + REACTION_LOST_S));
  }
  return {
    method: METHOD,
    lost_time_s: lost,
    webster_cycle_s: Math.round(webster * 10) / 10,
    cycle_s: cycle,
    capped: rounded > MAX_CYCLE_S,
    total_vehicles: total,
    vehicles,
    green_s: green
  };
}

/**
 * Virtual signal for one location. Phases: 'green' -> 'yellow' -> 'all_red' -> next lane's 'green'.
 *
 * @param {object} options
 * @param {number} options.now Current time in seconds (monotonic). Also the start of the first green.
 * @param {(lane: string, playedSeconds: number) => {vehicles: number|null, count_source: object|null}} options.readLaneCount
 *        Called for every lane each time a green turn starts (Webster needs all four). playedSeconds: see playedSeconds().
 * @param {() => boolean} [options.isHighRisk] Read when an all-red starts. True gives the longer all-red.
 */
class SignalController {
  constructor({ now, readLaneCount, isHighRisk = () => false }) {
    if (typeof now !== 'number' || !Number.isFinite(now)) throw new TypeError('now must be a finite number');
    if (typeof readLaneCount !== 'function') throw new TypeError('readLaneCount must be a function');
    this.readLaneCount = readLaneCount;
    this.isHighRisk = isHighRisk;
    this.played = Object.fromEntries(LANES.map((lane) => [lane, 0]));
    this.turnStart = now;
    this.phase = 'green';
    this.laneIndex = 0;
    this.phaseStart = now;
    this.phaseEnd = now;
    this.nextIndex = 0;
    this.overrideIndex = null;
    this.plan = null;
    this.lanes = {};
    for (const lane of LANES) {
      this.lanes[lane] = { vehicles: null, count_source: null, green_seconds: null };
    }
    this._startGreen(0, now);
  }

  /** Starts a green turn for lane `index` at `atTime`: reads all four counts now and makes a Webster plan. */
  _startGreen(index, atTime) {
    const lane = LANES[index];
    const order = [lane, ...LANES.filter((l) => l !== lane)];
    const readings = {};
    for (const l of order) readings[l] = this.readLaneCount(l, this.played[l]) || {};
    const counts = {};
    for (const l of LANES) counts[l] = isCount(readings[l].vehicles) ? readings[l].vehicles : null;
    this.plan = signalPlan(counts, { highRisk: this.isHighRisk() === true });

    const reading = readings[lane];
    const hasCount = counts[lane] !== null;
    const vehicles = counts[lane];
    const green = this.plan.green_s[lane];

    this.phase = 'green';
    this.turnStart = atTime;
    this.laneIndex = index;
    this.phaseStart = atTime;
    this.phaseEnd = atTime + green;
    this.nextIndex = (index + 1) % LANES.length;
    this.lanes[lane] = {
      vehicles,
      count_source: hasCount && reading.count_source ? reading.count_source : null,
      green_seconds: green
    };
    if (this.overrideIndex === index) this.overrideIndex = null;
  }

  /**
   * Moves the signal forward to `now`, passing every phase boundary in order (a late call catches up).
   * A phase ends at phaseEnd exactly (now >= phaseEnd moves on).
   * @param {number} now
   */
  advance(now) {
    if (typeof now !== 'number' || !Number.isFinite(now)) throw new TypeError('now must be a finite number');
    while (now >= this.phaseEnd) {
      if (this.phase === 'green') {
        this.phase = 'yellow';
        this.phaseStart = this.phaseEnd;
        this.phaseEnd = this.phaseStart + YELLOW_S;
      } else if (this.phase === 'yellow') {
        this.phase = 'all_red';
        this.phaseStart = this.phaseEnd;
        this.phaseEnd = this.phaseStart + (this.isHighRisk() === true ? ALL_RED_HIGH_RISK_S : ALL_RED_S);
        this.played[LANES[this.laneIndex]] += this.phaseStart - this.turnStart;
      } else {
        this._startGreen(this.nextIndex, this.phaseEnd);
      }
    }
  }

  /**
   * Seconds a lane has spent on green or yellow so far. Its video plays only then, so this is also how far
   * the video has been played (before looping).
   */
  playedSeconds(lane, now) {
    const moving = LANES[this.laneIndex] === lane && this.phase !== 'all_red';
    return this.played[lane] + (moving ? Math.max(0, now - this.turnStart) : 0);
  }

  /**
   * Operator override: `lane` becomes the next lane to go green.
   * - If `lane` is already green: nothing changes.
   * - If another lane is green: it goes yellow now, then all-red, then `lane` with its normal time.
   * - If yellow or all-red: `lane` is simply next.
   * Order continues from `lane`.
   * @param {string} lane One of LANES.
   * @param {number} now
   * @returns {{changed: boolean}}
   */
  override(lane, now) {
    const index = LANES.indexOf(lane);
    if (index < 0) throw new TypeError(`lane must be one of ${LANES.join(', ')}`);
    this.advance(now);

    if (this.phase === 'green') {
      if (this.laneIndex === index) return { changed: false };
      this.overrideIndex = index;
      this.nextIndex = index;
      this.phase = 'yellow';
      this.phaseStart = now;
      this.phaseEnd = now + YELLOW_S;
      return { changed: true };
    }

    this.overrideIndex = index;
    this.nextIndex = index;
    return { changed: true };
  }

  /**
   * The state at `now` (call advance(now) first). Times are whole seconds, rounded up.
   * current_lane is the lane whose green or yellow is running, or whose all-red is running.
   * green_seconds is null for a lane whose green has not started yet (its count is read at that time).
   * @param {number} now
   */
  snapshot(now) {
    const lanes = {};
    for (const lane of LANES) {
      const state = this.lanes[lane];
      const current = LANES[this.laneIndex] === lane;
      let light = 'red';
      if (current && this.phase === 'green') light = 'green';
      if (current && this.phase === 'yellow') light = 'yellow';
      lanes[lane] = {
        light,
        green_seconds: state.green_seconds,
        vehicles: state.vehicles,
        count_source: state.count_source
      };
    }
    return {
      phase: this.phase,
      current_lane: LANES[this.laneIndex],
      seconds_left: Math.max(0, Math.ceil(this.phaseEnd - now)),
      override_lane: this.overrideIndex === null ? null : LANES[this.overrideIndex],
      timing: this.plan,
      lanes
    };
  }
}

module.exports = { LANES, SIGNAL_CONSTANTS, METHOD, signalPlan, SignalController };
