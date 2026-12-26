// backend/__tests__/riskIndex.test.js
//
// T5.1 — Provisional Risk Index module (backend/utils/riskIndex.js).
// Covers tier boundaries, half-up rounding, T-required rule, W/H renormalisation,
// invalid-input handling, label on every path, demo propagation, the Rt-based
// trafficSubindexT, and JS/Python parity on five shared fixtures.

const { trafficSubindexT, computeRiskIndex } = require('../utils/riskIndex');
const { calculateRisk, getRiskCategory } = require('../utils/riskCalculator');
const { TIERS, WEIGHTS, W_ADDON, MAX_POINTS } = require('../config/riskConfig');

const LABEL = 'Provisional Risk Index — not a validated accident probability';

// ---------------------------------------------------------------------------
// Parity fixtures (identical literals are in ai-service/tests/test_risk_calculator.py).
// Expected scores were produced by running the real calculateRisk from
// backend/utils/riskCalculator.js under node. Pre-T5.1 Python values are noted in comments.
// ---------------------------------------------------------------------------
const PARITY_FIXTURES = {
  // F1 zero-average fallback. Old Python: 4.
  F1_zero_avg_cars: {
    data: {
      summary: { avg_vehicles_per_frame: 0, by_class: {} },
      frames: [{ vehicle_count: 2, vehicles: [] }],
    },
    expected: 6,
  },
  // F2 intermediate rounding. Old Python: 18.
  F2_intermediate_rounding: {
    data: {
      summary: { avg_vehicles_per_frame: 1.625, by_class: { truck: 1 } },
      frames: [{ vehicle_count: 1, vehicles: [{ vehicle_class: 'truck' }] }],
    },
    expected: 19,
  },
  // F3 heavy congestion, density 80%.
  F3_heavy_congestion: {
    data: {
      summary: { avg_vehicles_per_frame: 20, by_class: { truck: 4, car: 16 } },
      frames: [{
        vehicle_count: 20,
        vehicles: [
          ...Array.from({ length: 4 }, () => ({ vehicle_class: 'truck' })),
          ...Array.from({ length: 16 }, () => ({ vehicle_class: 'car' })),
        ],
      }],
    },
    expected: 69,
  },
  // F4 empty input.
  F4_empty_ish: {
    data: {
      summary: { avg_vehicles_per_frame: 0, by_class: {} },
      frames: [{ vehicle_count: 0, vehicles: [] }],
    },
    expected: 0,
  },
  // F5 mixed fleet.
  F5_mixed_fleet: {
    data: {
      summary: { avg_vehicles_per_frame: 11.5, by_class: { truck: 2, bus: 1, motorcycle: 3, car: 6 } },
      frames: [{
        vehicle_count: 12,
        vehicles: [
          { vehicle_class: 'truck' }, { vehicle_class: 'truck' }, { vehicle_class: 'bus' },
          { vehicle_class: 'motorcycle' }, { vehicle_class: 'motorcycle' }, { vehicle_class: 'motorcycle' },
          { vehicle_class: 'car' }, { vehicle_class: 'car' }, { vehicle_class: 'car' },
          { vehicle_class: 'car' }, { vehicle_class: 'car' }, { vehicle_class: 'car' },
        ],
      }],
    },
    expected: 47,
  },
};

describe('Provisional Risk Index (T5.1)', () => {
  describe('config', () => {
    test('pri-2 (D99): base weights T 0.60 / H 0.40, weather add-on 0.25, tier bounds 35 / 67 / 85', () => {
      expect(WEIGHTS).toEqual({ T: 0.60, H: 0.40 });
      expect(W_ADDON).toBe(0.25);
      expect(MAX_POINTS).toEqual({ T: 60, H: 40, W: 25 });
      expect(TIERS.map((t) => [t.category, t.below])).toEqual([
        ['Low', 35], ['Medium', 67], ['High', 85], ['Critical', null],
      ]);
    });
  });

  describe('tier boundaries on R (T only, so R = T exactly)', () => {
    test('34 is Low and 35 is Medium', () => {
      expect(computeRiskIndex({ T: 34 }).category).toBe('Low');
      expect(computeRiskIndex({ T: 35 }).category).toBe('Medium');
    });

    test('66 is Medium and 67 is High', () => {
      expect(computeRiskIndex({ T: 66 }).category).toBe('Medium');
      expect(computeRiskIndex({ T: 67 }).category).toBe('High');
    });

    test('84 is High and 85 is Critical', () => {
      expect(computeRiskIndex({ T: 84 }).category).toBe('High');
      expect(computeRiskIndex({ T: 85 }).category).toBe('Critical');
    });

    test('getRiskCategory uses the same boundaries', () => {
      expect([34, 35, 66, 67, 84, 85].map(getRiskCategory))
        .toEqual(['Low', 'Medium', 'Medium', 'High', 'High', 'Critical']);
    });
  });

  describe('half-up rounding before tiering', () => {
    test('R = 34.5 rounds to 35 and is Medium', () => {
      const r = computeRiskIndex({ T: 34.5 });
      expect(r.score).toBe(35);
      expect(r.category).toBe('Medium');
    });

    test('R just below 34.5 stays 34 and is Low', () => {
      const r = computeRiskIndex({ T: 34.49 });
      expect(r.score).toBe(34);
      expect(r.category).toBe('Low');
    });

    test('R = 66.5 rounds to 67 and is High', () => {
      expect(computeRiskIndex({ T: 66.5 })).toMatchObject({ score: 67, category: 'High' });
    });
  });

  describe('half-up rounding at exact midpoints (floating-point safe)', () => {
    // Each case is exactly on, just below or just above a tier boundary (x.5 or x.49 / x.51).
    // Mixed cases use pri-2: R = 0.60·T + 0.40·H + 0.25·W; their exact R is written in the comment.
    test.each([
      // T only: R = T
      [{ T: 34.5 }, 35, 'Medium'],
      [{ T: 66.5 }, 67, 'High'],
      [{ T: 84.5 }, 85, 'Critical'],
      // Mixed inputs, exactly on the midpoint mathematically
      [{ T: 50, H: 11.25 }, 35, 'Medium'], // R = 30 + 4.5 = 34.5
      [{ T: 60, W: 2, H: 75 }, 67, 'High'], // R = 36 + 30 + 0.5 = 66.5
      [{ T: 100, W: 2, H: 60 }, 85, 'Critical'], // R = 60 + 24 + 0.5 = 84.5
      // Just below the midpoint
      [{ T: 34.49 }, 34, 'Low'],
      [{ T: 66.49 }, 66, 'Medium'],
      [{ T: 84.49 }, 84, 'High'],
      // Just above the midpoint
      [{ T: 34.51 }, 35, 'Medium'],
      [{ T: 66.51 }, 67, 'High'],
      [{ T: 84.51 }, 85, 'Critical'],
      // T = 1, W = 2, H = 1: R = 0.6 + 0.4 + 0.5 = 1.5 exactly
      [{ T: 1, W: 2, H: 1 }, 2, 'Low'],
    ])('%j scores %i and is %s', (components, score, category) => {
      const r = computeRiskIndex(components);
      expect(r.score).toBe(score);
      expect(r.category).toBe(category);
    });

    test('mixed midpoint case keeps weights_used, factors and label in shape and value', () => {
      const r = computeRiskIndex({ T: 60, W: 2, H: 75 });
      expect(r.score).toBe(67);
      expect(r.label).toBe(LABEL);
      expect(r.completeness_pct).toBe(100);
      expect(r.missing_inputs).toEqual([]);
      expect(r.weights_used.T).toBeCloseTo(0.60, 10);
      expect(r.weights_used.W).toBeCloseTo(0.25, 10);
      expect(r.weights_used.H).toBeCloseTo(0.40, 10);
      expect(r.factors).toHaveLength(3);
      expect(r.factors.map((f) => f.input)).toEqual(['T', 'W', 'H']);
      expect(r.factors[0]).toMatchObject({ input: 'T', value: 60 });
      expect(r.factors[0].weight).toBeCloseTo(0.60, 10);
      expect(r.factors[0].contribution).toBeCloseTo(36, 10);
      expect(r.factors[1]).toMatchObject({ input: 'W', value: 2 });
      expect(r.factors[1].contribution).toBeCloseTo(0.5, 10);
      expect(r.factors[2]).toMatchObject({ input: 'H', value: 75 });
      expect(r.factors[2].contribution).toBeCloseTo(30, 10);
    });
  });

  describe('T is required', () => {
    test('T missing gives score null, Insufficient data, label, and T in missing_inputs', () => {
      const r = computeRiskIndex({ W: 60, H: 40 });
      expect(r.score).toBeNull();
      expect(r.category).toBe('Insufficient data');
      expect(r.label).toBe(LABEL);
      expect(r.missing_inputs).toEqual(['T']);
      expect(r.inputs.T).toBeNull();
      expect(r.inputs.W).toBe(60);
      expect(r.inputs.H).toBe(40);
      expect(r.completeness_pct).toBe(52); // (W 25 + H 40) of 125 maximum points
    });

    test('T missing with no other inputs', () => {
      const r = computeRiskIndex({});
      expect(r.score).toBeNull();
      expect(r.category).toBe('Insufficient data');
      expect(r.missing_inputs).toEqual(['T', 'W', 'H']);
      expect(r.completeness_pct).toBe(0);
    });

    test('invalid T (NaN, string, negative, >100, boolean) is missing, not 0', () => {
      for (const bad of [NaN, '50', -1, 101, true, undefined, null]) {
        const r = computeRiskIndex({ T: bad, W: 50, H: 50 });
        expect(r.score).toBeNull();
        expect(r.missing_inputs).toContain('T');
      }
    });
  });

  describe('W and H availability (pri-2: base renormalised over T and H, weather added on top)', () => {
    test('T only: completeness 48, base weight T = 1', () => {
      const r = computeRiskIndex({ T: 40 });
      expect(r.completeness_pct).toBe(48);
      expect(r.missing_inputs).toEqual(['W', 'H']);
      expect(r.weights_used).toEqual({ T: 1 });
      expect(r.score).toBe(40);
    });

    test('T and W (H missing): completeness 68, base T = 1, weather adds 0.25·W', () => {
      const r = computeRiskIndex({ T: 40, W: 100 });
      expect(r.completeness_pct).toBe(68);
      expect(r.missing_inputs).toEqual(['H']);
      expect(r.weights_used.T).toBeCloseTo(1, 10);
      expect(r.weights_used.W).toBeCloseTo(0.25, 10);
      expect(r.score).toBe(65); // 40 + 25 = 65
      expect(r.category).toBe('Medium');
    });

    test('T and H (W missing): completeness 80, weights 0.60 and 0.40, nothing added', () => {
      const r = computeRiskIndex({ T: 40, H: 100 });
      expect(r.completeness_pct).toBe(80);
      expect(r.missing_inputs).toEqual(['W']);
      expect(r.weights_used.T).toBeCloseTo(0.60, 10);
      expect(r.weights_used.H).toBeCloseTo(0.40, 10);
      expect(r.score).toBe(64); // 0.6*40 + 0.4*100 = 64
    });

    test('T, W and H: completeness 100', () => {
      const r = computeRiskIndex({ T: 40, W: 100, H: 100 });
      expect(r.completeness_pct).toBe(100);
      expect(r.missing_inputs).toEqual([]);
      expect(r.score).toBe(89); // 24 + 40 + 25 = 89
      expect(r.category).toBe('Critical');
    });

    test('the base weights (T and H) sum to 1 for every combination; W is always the 0.25 add-on', () => {
      for (const c of [{ T: 10 }, { T: 10, W: 20 }, { T: 10, H: 20 }, { T: 10, W: 20, H: 30 }]) {
        const r = computeRiskIndex(c);
        const base = (r.weights_used.T || 0) + (r.weights_used.H || 0);
        expect(base).toBeCloseTo(1, 10);
        if ('W' in c) expect(r.weights_used.W).toBe(0.25);
      }
    });

    test('the score is capped at 100', () => {
      const r = computeRiskIndex({ T: 100, W: 100, H: 100 });
      expect(r.score).toBe(100);
      expect(r.category).toBe('Critical');
    });

    test('clear weather (W = 0) does not hold the score down (D99): busy video at HITEC City is High', () => {
      // The owner's real case: T 83, W 0, H 69.7 scored 58 Medium under pri-1.
      expect(computeRiskIndex({ T: 83, W: 0, H: 69.7 })).toMatchObject({ score: 78, category: 'High' });
      expect(computeRiskIndex({ T: 85, W: 0, H: 30.3 })).toMatchObject({ score: 63, category: 'Medium' });
    });

    test('bad weather only raises the score', () => {
      const dry = computeRiskIndex({ T: 60, W: 0, H: 30 }).score;
      const wet = computeRiskIndex({ T: 60, W: 50, H: 30 }).score;
      expect(dry).toBe(48);
      expect(wet).toBe(61); // + 12.5
    });

    test('a zero W is a valid observed value (available, not missing)', () => {
      const r = computeRiskIndex({ T: 40, W: 0 });
      expect(r.missing_inputs).toEqual(['H']);
      expect(r.completeness_pct).toBe(68);
      expect(r.factors.find((f) => f.input === 'W').value).toBe(0);
    });
  });

  describe('invalid values are missing, never coerced to 0', () => {
    test.each([
      ['NaN', NaN],
      ['string "50"', '50'],
      ['negative', -1],
      ['above 100', 101],
      ['boolean true', true],
      ['undefined', undefined],
      ['null', null],
      ['Infinity', Infinity],
      ['wrapper with string value', { value: '50', source: 'demo' }],
    ])('W = %s is missing', (_label, bad) => {
      const r = computeRiskIndex({ T: 40, W: bad, H: 100 });
      expect(r.missing_inputs).toEqual(['W']);
      expect(r.inputs.W).toBeNull();
      expect(r.score).toBe(64);
    });

    test('H = NaN is missing and the score is not pulled toward 0', () => {
      const r = computeRiskIndex({ T: 80, H: NaN });
      expect(r.missing_inputs).toEqual(['W', 'H']);
      expect(r.score).toBe(80);
      expect(r.inputs.H).toBeNull();
    });
  });

  describe('label on every return path', () => {
    test('insufficient data path', () => {
      expect(computeRiskIndex({}).label).toBe(LABEL);
      expect(computeRiskIndex({ W: 10 }).label).toBe(LABEL);
    });

    test('scored path', () => {
      expect(computeRiskIndex({ T: 50 }).label).toBe(LABEL);
      expect(computeRiskIndex({ T: 50, W: 10, H: 90 }).label).toBe(LABEL);
    });
  });

  describe('demo flag and source', () => {
    test('demo H marks the result as demo', () => {
      const r = computeRiskIndex({ T: 60, H: { value: 50, source: 'demo' } });
      expect(r.demo).toBe(true);
      expect(r.source).toBe('demo');
    });

    test('demo W marks the result as demo', () => {
      const r = computeRiskIndex({ T: 60, W: { value: 20, source: 'demo' } });
      expect(r.demo).toBe(true);
      expect(r.source).toBe('demo');
    });

    test('non-demo sources (plain numbers, other labels) are not demo', () => {
      expect(computeRiskIndex({ T: 60, H: 50 })).toMatchObject({ demo: false, source: 'observed_or_derived' });
      expect(computeRiskIndex({ T: 60, H: { value: 50, source: 'observed' } })).toMatchObject({ demo: false });
    });

    test('a demo H that is missing (invalid value) does not set the demo flag', () => {
      const r = computeRiskIndex({ T: 60, H: { value: NaN, source: 'demo' } });
      expect(r.missing_inputs).toEqual(['W', 'H']);
      expect(r.demo).toBe(false);
    });
  });

  describe('factors and inputs', () => {
    test('factors contributions sum to the unrounded R', () => {
      const r = computeRiskIndex({ T: 40, W: 100, H: 100 });
      const total = r.factors.reduce((s, f) => s + f.contribution, 0);
      expect(total).toBeCloseTo(89, 10);
      expect(r.factors.map((f) => f.input)).toEqual(['T', 'W', 'H']);
    });

    test('inputs carry the value or null for each component', () => {
      const r = computeRiskIndex({ T: { value: 12, source: 'observed' }, W: null, H: 30 });
      expect(r.inputs).toEqual({ T: 12, W: null, H: 30 });
    });

    test('method_version is recorded', () => {
      expect(computeRiskIndex({ T: 10 }).method_version).toBe('pri-2');
    });
  });

  describe('trafficSubindexT (Rt from the latest frame)', () => {
    test('no frames gives null with reason no_frames', () => {
      const r = trafficSubindexT({ summary: { avg_vehicles_per_frame: 5 }, frames: [] });
      expect(r.value).toBeNull();
      expect(r.missing_reason).toBe('no_frames');
    });

    test('latest frame without a numeric vehicle_count gives null', () => {
      const missing = trafficSubindexT({ summary: {}, frames: [{ vehicles: [] }] });
      expect(missing.value).toBeNull();
      expect(missing.missing_reason).toBe('latest_frame_vehicle_count_not_numeric');

      const stringCount = trafficSubindexT({ summary: {}, frames: [{ vehicle_count: '5' }] });
      expect(stringCount.value).toBeNull();
      expect(stringCount.missing_reason).toBe('latest_frame_vehicle_count_not_numeric');
    });

    test('negative latest vehicle_count gives null', () => {
      const r = trafficSubindexT({ summary: {}, frames: [{ vehicle_count: -3 }] });
      expect(r.value).toBeNull();
      expect(r.missing_reason).toBe('latest_frame_vehicle_count_negative');
    });

    test('empty object gives null, never 0', () => {
      const r = trafficSubindexT({});
      expect(r.value).toBeNull();
      expect(r.missing_reason).toBe('no_frames');
    });

    test('undefined and non-object inputs give null', () => {
      expect(trafficSubindexT(undefined).value).toBeNull();
      expect(trafficSubindexT(null).value).toBeNull();
      expect(trafficSubindexT('frames').value).toBeNull();
    });

    test('normal data equals the calculateRisk score', () => {
      const data = {
        summary: { avg_vehicles_per_frame: 18, by_class: { car: 12, bus: 3, motorcycle: 3 } },
        frames: [{ vehicle_count: 18 }],
      };
      const r = trafficSubindexT(data);
      expect(r.missing_reason).toBeNull();
      expect(r.value).toBe(calculateRisk(data).score);
      expect(r.details).toBeDefined();
    });
  });

  describe('JS/Python parity on five shared fixtures', () => {
    test.each(Object.keys(PARITY_FIXTURES))('%s calculateRisk score is the hard-coded expected value', (name) => {
      const { data, expected } = PARITY_FIXTURES[name];
      expect(calculateRisk(data).score).toBe(expected);
    });

    test.each(Object.keys(PARITY_FIXTURES))('%s trafficSubindexT equals the expected value', (name) => {
      const { data, expected } = PARITY_FIXTURES[name];
      expect(trafficSubindexT(data).value).toBe(expected);
    });
  });
});
