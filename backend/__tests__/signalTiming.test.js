// backend/__tests__/signalTiming.test.js
//
// SG1 (D71-D73), D100: Webster's method from IRC:93-1985 for the virtual signal. No database, no HTTP, no real clock.
// Time is passed in explicitly, so every boundary below is exact. Lane counts are synthetic test inputs.

const { LANES, SIGNAL_CONSTANTS, METHOD, signalPlan, SignalController } = require('../utils/signalTiming');

// Builds a controller that starts at t=0. `counts` maps lane -> vehicles (or null for no data).
// `reads` records every lane read with the controller's current time, so tests can see WHEN a count is read.
function makeController(counts, { start = 0 } = {}) {
  const reads = [];
  let clockNow = start;
  const controller = new SignalController({
    now: start,
    readLaneCount: (lane) => {
      reads.push({ lane, at: clockNow });
      const vehicles = counts[lane] === undefined ? null : counts[lane];
      return {
        vehicles,
        count_source: vehicles === null ? null : { job_id: `job-${lane}-${reads.length}`, original_filename: `${lane}.mp4` }
      };
    }
  });
  // Advances the controller and returns its state at that time. The read clock follows the call.
  const at = (t) => {
    clockNow = t;
    controller.advance(t);
    return controller.snapshot(t);
  };
  return { controller, reads, at };
}

const EXAMPLE_COUNTS = { North: 18, East: 25, South: 4, West: 10 };
// Webster: L = 4 x (3 + 2 + 4) = 36; C = 1.5*36 + 5 + 2*57 = 173 -> capped at 120; C - L = 84.
// Greens: North 84*18/57 + 4 = 30.5 -> 31; East 84*25/57 + 4 = 40.8 -> 41; South 9.9 -> minimum 16; West 18.7 -> 19.
// Timeline: North 0-31, yellow 31-34, all-red 34-36; East 36-77, 77-80, 80-82; South 82-98, 98-101, 101-103;
// West 103-122, 122-125, 125-127; North again at 127.

describe('signalPlan (Webster, IRC:93-1985 Appendix 3)', () => {
  test('constants are the IRC:93 values (headway 2 s, reaction 4 s, minimum green 16 s, cycle in 5 s steps up to 120 s)', () => {
    expect(SIGNAL_CONSTANTS).toEqual({
      HEADWAY_S: 2,
      REACTION_LOST_S: 4,
      MIN_GREEN_S: 16,
      CYCLE_ROUND_S: 5,
      MAX_CYCLE_S: 120,
      YELLOW_S: 3,
      ALL_RED_S: 2,
      ALL_RED_HIGH_RISK_S: 4
    });
    expect(METHOD).toBe("Webster's method (IRC:93-1985 Appendix 3)");
  });

  test('Webster cycle C = 1.5 L + 5 + 2·Σn, rounded up to a multiple of 5', () => {
    const plan = signalPlan({ North: 5, East: 8, South: 6, West: 3 });
    expect(plan.lost_time_s).toBe(36);
    expect(plan.webster_cycle_s).toBe(103); // 54 + 5 + 44
    expect(plan.cycle_s).toBe(105);
    expect(plan.capped).toBe(false);
    expect(plan.total_vehicles).toBe(22);
    // C - L = 69. North 69*5/22 + 4 = 19.7 -> 20; East 29.1 -> 29; South 22.8 -> 23; West 13.4 -> minimum 16.
    expect(plan.green_s).toEqual({ North: 20, East: 29, South: 23, West: 16 });
  });

  test('the formula is Webster solved for C: (1.5 L + 5) / (1 - Y) with y = 2n / C gives the same cycle', () => {
    const plan = signalPlan({ North: 5, East: 8, South: 6, West: 3 });
    const C = plan.webster_cycle_s;
    const Y = (2 * 22) / C;
    expect((1.5 * plan.lost_time_s + 5) / (1 - Y)).toBeCloseTo(C, 9);
  });

  test('the cycle is capped at 120 s (IRC:93 §22.2)', () => {
    const plan = signalPlan(EXAMPLE_COUNTS);
    expect(plan.webster_cycle_s).toBe(173);
    expect(plan.cycle_s).toBe(120);
    expect(plan.capped).toBe(true);
    expect(plan.green_s).toEqual({ North: 31, East: 41, South: 16, West: 19 });
  });

  test('more vehicles give a larger share of the cycle', () => {
    const plan = signalPlan(EXAMPLE_COUNTS);
    expect(plan.green_s.East).toBeGreaterThan(plan.green_s.North);
    expect(plan.green_s.North).toBeGreaterThan(plan.green_s.West);
  });

  test('no green is below 16 s; no traffic gives a 60 s cycle with 16 s each', () => {
    const plan = signalPlan({ North: 0, East: 0, South: 0, West: 0 });
    expect(plan.webster_cycle_s).toBe(59);
    expect(plan.cycle_s).toBe(60);
    expect(plan.green_s).toEqual({ North: 16, East: 16, South: 16, West: 16 });
  });

  test('a lane with no count is not used in Σn, gets 16 s, and stays null (never a measured 0)', () => {
    const plan = signalPlan({ North: 10, East: null, South: undefined, West: 'x' });
    expect(plan.vehicles).toEqual({ North: 10, East: null, South: null, West: null });
    expect(plan.total_vehicles).toBe(10);
    expect(plan.cycle_s).toBe(80); // 54 + 5 + 20 = 79 -> 80
    expect(plan.green_s).toEqual({ North: 48, East: 16, South: 16, West: 16 }); // 44 + 4
  });

  test('High risk lengthens the all-red, so the lost time is 4 x (3 + 4 + 4) = 44', () => {
    const plan = signalPlan({ North: 0, East: 0, South: 0, West: 0 }, { highRisk: true });
    expect(plan.lost_time_s).toBe(44);
    expect(plan.cycle_s).toBe(75); // 66 + 5 = 71 -> 75
  });
});

describe('full cycle example (North 18, East 25, South 4, West 10)', () => {
  test('every boundary in the timeline', () => {
    const { at } = makeController(EXAMPLE_COUNTS);
    expect(at(0)).toMatchObject({ phase: 'green', current_lane: 'North', seconds_left: 31 });
    expect(at(30).phase).toBe('green');
    expect(at(31)).toMatchObject({ phase: 'yellow', current_lane: 'North', seconds_left: 3 });
    expect(at(34)).toMatchObject({ phase: 'all_red', current_lane: 'North', seconds_left: 2 });
    expect(at(36)).toMatchObject({ phase: 'green', current_lane: 'East', seconds_left: 41 });
    expect(at(77)).toMatchObject({ phase: 'yellow', current_lane: 'East' });
    expect(at(80)).toMatchObject({ phase: 'all_red', current_lane: 'East' });
    expect(at(82)).toMatchObject({ phase: 'green', current_lane: 'South', seconds_left: 16 });
    expect(at(98)).toMatchObject({ phase: 'yellow', current_lane: 'South' });
    expect(at(101)).toMatchObject({ phase: 'all_red', current_lane: 'South' });
    expect(at(103)).toMatchObject({ phase: 'green', current_lane: 'West', seconds_left: 19 });
    expect(at(122)).toMatchObject({ phase: 'yellow', current_lane: 'West' });
    expect(at(125)).toMatchObject({ phase: 'all_red', current_lane: 'West' });
    expect(at(127)).toMatchObject({ phase: 'green', current_lane: 'North', seconds_left: 31 });
  });

  test('the state carries the Webster plan used for the current turn', () => {
    const { at } = makeController(EXAMPLE_COUNTS);
    expect(at(0).timing).toMatchObject({
      method: METHOD, cycle_s: 120, webster_cycle_s: 173, capped: true, lost_time_s: 36, total_vehicles: 57,
      vehicles: EXAMPLE_COUNTS
    });
  });

  test('lamps: only the lane in green or yellow is lit; all-red shows red everywhere', () => {
    const { at } = makeController(EXAMPLE_COUNTS);
    const greenNow = at(10);
    expect(greenNow.lanes.North.light).toBe('green');
    expect(greenNow.lanes.East.light).toBe('red');
    expect(at(32).lanes.North.light).toBe('yellow');
    const allRedNow = at(34);
    for (const lane of LANES) expect(allRedNow.lanes[lane].light).toBe('red');
  });

  test('all four counts are read when a green turn starts (current lane first), and not in between', () => {
    const { at, reads } = makeController(EXAMPLE_COUNTS);
    expect(reads).toEqual([
      { lane: 'North', at: 0 }, { lane: 'East', at: 0 }, { lane: 'South', at: 0 }, { lane: 'West', at: 0 }
    ]);
    at(35.5);
    expect(reads).toHaveLength(4);
    at(36);
    expect(reads.slice(4).map((r) => r.lane)).toEqual(['East', 'North', 'South', 'West']);
    expect(reads.slice(4).every((r) => r.at === 36)).toBe(true);
  });

  test('the next North green uses fresh counts', () => {
    const counts = { ...EXAMPLE_COUNTS };
    const { at } = makeController(counts);
    at(126);
    counts.North = 2;
    const state = at(127);
    // Σn = 41, C capped at 120: North 84*2/41 + 4 = 8.1 -> minimum 16.
    expect(state.lanes.North).toMatchObject({ light: 'green', green_seconds: 16, vehicles: 2 });
    expect(state.seconds_left).toBe(16);
  });

  test('lanes report their count, count source and green time', () => {
    const { at } = makeController(EXAMPLE_COUNTS);
    const state = at(50);
    expect(state.lanes.North).toEqual({
      light: 'red',
      green_seconds: 31,
      vehicles: 18,
      count_source: { job_id: 'job-North-1', original_filename: 'North.mp4' }
    });
    expect(state.lanes.East).toMatchObject({ light: 'green', green_seconds: 41 });
    expect(state.lanes.South.green_seconds).toBeNull();
  });
});

describe('no data for a lane', () => {
  test('no count -> 16 s, vehicles null and count_source null (never a measured 0)', () => {
    const { at } = makeController({ North: null, East: 25, South: null, West: 10 });
    const first = at(0);
    expect(first.lanes.North).toEqual({ light: 'green', green_seconds: 16, vehicles: null, count_source: null });
    // Σn = 35, C = 129 -> 120, C - L = 84: East 84*25/35 + 4 = 64; West 84*10/35 + 4 = 28.
    // North 0-16, yellow 16-19, all-red 19-21; East 21-85; yellow 85-88, all-red 88-90; South at 90.
    const east = at(21);
    expect(east).toMatchObject({ current_lane: 'East', seconds_left: 64 });
    const south = at(90);
    expect(south.current_lane).toBe('South');
    expect(south.lanes.South).toMatchObject({ green_seconds: 16, vehicles: null, count_source: null });
  });
});

describe('override', () => {
  test('override of a different lane: current green goes yellow now, all-red, then the chosen lane', () => {
    const { controller, at } = makeController(EXAMPLE_COUNTS);
    at(10);
    expect(controller.override('East', 10)).toEqual({ changed: true });
    expect(controller.snapshot(10)).toMatchObject({ phase: 'yellow', current_lane: 'North', seconds_left: 3, override_lane: 'East' });
    expect(at(13)).toMatchObject({ phase: 'all_red', current_lane: 'North' });
    expect(at(15)).toMatchObject({ phase: 'green', current_lane: 'East', seconds_left: 41, override_lane: null });
    // East 15-56, yellow 56-59, all-red 59-61, South at 61.
    expect(at(56)).toMatchObject({ phase: 'yellow', current_lane: 'East' });
    expect(at(59)).toMatchObject({ phase: 'all_red', current_lane: 'East' });
    expect(at(61)).toMatchObject({ phase: 'green', current_lane: 'South' });
  });

  test('choosing the lane that is already green changes nothing', () => {
    const { controller, at } = makeController(EXAMPLE_COUNTS);
    at(20);
    expect(controller.override('North', 20)).toEqual({ changed: false });
    expect(controller.snapshot(20)).toMatchObject({ phase: 'green', current_lane: 'North', seconds_left: 11, override_lane: null });
  });

  test('during yellow the chosen lane is simply next (after all-red)', () => {
    const { controller, at } = makeController(EXAMPLE_COUNTS);
    at(32);
    expect(controller.override('West', 32)).toEqual({ changed: true });
    expect(controller.snapshot(32)).toMatchObject({ phase: 'yellow', current_lane: 'North', override_lane: 'West' });
    expect(at(36)).toMatchObject({ phase: 'green', current_lane: 'West', seconds_left: 19 });
    // West 36-55, yellow 55-58, all-red 58-60, then North (order continues from West).
    expect(at(55)).toMatchObject({ phase: 'yellow', current_lane: 'West' });
    expect(at(58)).toMatchObject({ phase: 'all_red', current_lane: 'West' });
    expect(at(60)).toMatchObject({ phase: 'green', current_lane: 'North' });
  });

  test('during all-red the chosen lane is simply next', () => {
    const { controller, at } = makeController(EXAMPLE_COUNTS);
    at(35);
    expect(controller.override('South', 35)).toEqual({ changed: true });
    expect(at(36)).toMatchObject({ phase: 'green', current_lane: 'South', seconds_left: 16 });
  });

  test('override of the lane that is ending (yellow) is allowed and returns after all-red', () => {
    const { controller, at } = makeController(EXAMPLE_COUNTS);
    at(32);
    expect(controller.override('North', 32)).toEqual({ changed: true });
    expect(at(36)).toMatchObject({ phase: 'green', current_lane: 'North' });
  });

  test('an unknown lane is refused', () => {
    const { controller, at } = makeController(EXAMPLE_COUNTS);
    at(0);
    expect(() => controller.override('Centre', 0)).toThrow(TypeError);
    expect(controller.snapshot(0)).toMatchObject({ phase: 'green', current_lane: 'North', override_lane: null });
  });
});

describe('all-red and High risk', () => {
  test('High risk gives 4 s all-red, read when the all-red starts; otherwise 2 s', () => {
    let high = false;
    const controller = new SignalController({
      now: 0, readLaneCount: () => ({ vehicles: 0, count_source: null }), isHighRisk: () => high
    });
    const at = (t) => { controller.advance(t); return controller.snapshot(t); };
    expect(at(19)).toMatchObject({ phase: 'all_red', seconds_left: 2 }); // North 0-16, yellow 16-19
    expect(at(21)).toMatchObject({ phase: 'green', current_lane: 'East' });
    high = true;
    expect(at(40)).toMatchObject({ phase: 'all_red', current_lane: 'East', seconds_left: 4 }); // East 21-37, yellow 37-40
    high = false;
    expect(at(43.9).phase).toBe('all_red');
    expect(at(44)).toMatchObject({ phase: 'green', current_lane: 'South' });
  });

  test('High risk at the start of a turn raises the lost time in the plan', () => {
    const controller = new SignalController({
      now: 0, readLaneCount: () => ({ vehicles: 0, count_source: null }), isHighRisk: () => true
    });
    expect(controller.snapshot(0).timing).toMatchObject({ lost_time_s: 44, cycle_s: 75 });
  });
});

describe('playedSeconds (the lane video moves only on green and yellow)', () => {
  test('grows on green and yellow, stops on red, and continues on the next turn', () => {
    const asked = [];
    const controller = new SignalController({
      now: 0,
      readLaneCount: (lane, played) => { asked.push([lane, played]); return { vehicles: 0, count_source: null }; }
    });
    const played = (t) => { controller.advance(t); return controller.playedSeconds('North', t); };
    expect(played(10)).toBe(10);
    expect(played(18)).toBe(18); // yellow 16-19
    expect(played(20)).toBe(19); // all-red: stopped after 16 green + 3 yellow
    expect(played(83)).toBe(19); // each turn is 16 + 3 + 2 = 21 s, so North is green again at 84
    expect(played(89)).toBe(24);
    expect([...new Set(asked.filter(([lane]) => lane === 'North').map(([, s]) => s))]).toEqual([0, 19]);
  });

  test('an override that cuts the green short cuts the played time too', () => {
    const controller = new SignalController({ now: 0, readLaneCount: () => ({ vehicles: 0, count_source: null }) });
    controller.override('South', 4);
    controller.advance(30);
    expect(controller.playedSeconds('North', 30)).toBe(7); // 4 green + 3 yellow
  });
});

describe('late updates', () => {
  test('one late advance across several phases matches stepping through every boundary', () => {
    const stepped = makeController(EXAMPLE_COUNTS);
    for (let t = 0; t <= 130; t += 1) stepped.at(t);
    const steppedState = stepped.at(130);
    const jumped = makeController(EXAMPLE_COUNTS);
    const jumpedState = jumped.at(130);
    expect(jumpedState).toEqual(steppedState);
    expect(jumped.reads.map((r) => r.lane)).toEqual(stepped.reads.map((r) => r.lane));
    expect(jumped.reads.filter((_, i) => i % 4 === 0).map((r) => r.lane)).toEqual(['North', 'East', 'South', 'West', 'North']);
  });

  test('a late update that lands in the middle of a yellow stays in that yellow', () => {
    const { at } = makeController(EXAMPLE_COUNTS);
    expect(at(78)).toMatchObject({ phase: 'yellow', current_lane: 'East', seconds_left: 2 });
  });

  test('the phase sequence never skips a phase: green, yellow and all-red follow in order', () => {
    const { at } = makeController(EXAMPLE_COUNTS);
    const seen = [];
    for (let t = 0; t <= 130; t += 1) {
      const s = at(t);
      const last = seen[seen.length - 1];
      if (!last || last.phase !== s.phase || last.lane !== s.current_lane) seen.push({ phase: s.phase, lane: s.current_lane, t });
    }
    expect(seen.map((x) => `${x.lane}:${x.phase}@${x.t}`)).toEqual([
      'North:green@0', 'North:yellow@31', 'North:all_red@34',
      'East:green@36', 'East:yellow@77', 'East:all_red@80',
      'South:green@82', 'South:yellow@98', 'South:all_red@101',
      'West:green@103', 'West:yellow@122', 'West:all_red@125',
      'North:green@127'
    ]);
  });

  test('a controller created with a non-finite time is refused', () => {
    expect(() => new SignalController({ now: NaN, readLaneCount: () => ({ vehicles: 0, count_source: null }) })).toThrow(TypeError);
  });
});
