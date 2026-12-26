// D97: accident history (H) from the Footpath Initiative ward study.
const fs = require('fs');
const os = require('os');
const path = require('path');
const svc = require('../services/areaHistoryService');
const assessmentService = require('../services/assessmentService');

const ref = svc.loadReference();

function writeTemp(mutate) {
  const data = JSON.parse(fs.readFileSync(svc.DEFAULT_FILE, 'utf8'));
  mutate(data);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ah-')), 'ref.json');
  fs.writeFileSync(file, JSON.stringify(data));
  return file;
}

describe('area history reference file (D97)', () => {
  test('loads 15 wards and links all five active locations (D98)', () => {
    expect(ref.wards.size).toBe(15);
    expect([...ref.links.keys()].sort()).toEqual(['hitec-city', 'khairatabad', 'kphb-colony', 'miyapur', 'secunderabad']);
    // Every linked ward has a published count, so no active location is missing H.
    for (const link of ref.links.values()) expect(ref.wards.has(link.ward_no)).toBe(true);
    expect(ref.max).toBe(33);
  });

  test('rejects a ward whose years do not add up', () => {
    const file = writeTemp((d) => { d.wards[1].total = 24; });
    expect(() => svc.loadReference(file)).toThrow(/do not add up/);
  });

  test('rejects a scale maximum that is not the highest ward', () => {
    const file = writeTemp((d) => { d.scale.max_ward_total = 40; });
    expect(() => svc.loadReference(file)).toThrow(/scale maximum/);
  });

  test('rejects a source link that is not https', () => {
    const file = writeTemp((d) => { d.source_url = 'http://example.org'; });
    expect(() => svc.loadReference(file)).toThrow(/https/);
  });
});

describe('getHistoryForLocation (D97)', () => {
  test('HITEC City: Ward 104 Kondapur, 23 of 33 = 69.7', () => {
    const h = svc.getHistoryForLocation('hitec-city', ref);
    expect(h.value).toBe(69.7);
    expect(h.wards).toEqual([{ ward_no: 104, name: 'Ward 104 Kondapur', exact: true, count_min: 23, count_max: 23 }]);
    expect(h.method).toBe('ward-fpc-2');
  });

  test('Secunderabad: Ward 150 Monda Market, 10 of 33 = 30.3', () => {
    expect(svc.getHistoryForLocation('secunderabad', ref).value).toBe(30.3);
  });

  test.each([
    ['miyapur', 108, 'Ward 108 Miyapur', 11, 33.3],
    ['kphb-colony', 114, 'Ward 114 KPHB Colony', 10, 30.3],
    ['khairatabad', 91, 'Ward 91 Khairatabad', 11, 33.3]
  ])('%s: Ward %i, published count, H from the table (D98)', (id, wardNo, name, count, value) => {
    const h = svc.getHistoryForLocation(id, ref);
    expect(h.value).toBe(value);
    expect(h.wards).toEqual([{ ward_no: wardNo, name, exact: true, count_min: count, count_max: count }]);
  });

  test.each(['gachibowli', 'kukatpally', 'punjagutta'])('retired %s has no link, so no history (D98)', (id) => {
    expect(svc.getHistoryForLocation(id, ref)).toBeNull();
  });

  test('a linked ward with no published count gives H missing with a reason, never 0', () => {
    const custom = { ...ref, links: new Map([['test-loc', { location_id: 'test-loc', ward_no: 999, ward_name: 'Test Ward' }]]) };
    const h = svc.getHistoryForLocation('test-loc', custom);
    expect(h.value).toBeNull();
    expect(h.reason).toBe('ward_count_not_published');
  });

  test('unknown or empty location gives null', () => {
    expect(svc.getHistoryForLocation('nowhere', ref)).toBeNull();
    expect(svc.getHistoryForLocation(null, ref)).toBeNull();
  });
});

describe('history in the risk score (D97)', () => {
  const job = {
    id: 'job-ah', status: 'succeeded', video: { id: 'v1', location_id: 'hitec-city' },
    result: null
  };

  test('a missing ward count is listed as a missing input with its reason', () => {
    const custom = { ...ref, links: new Map([['test-loc', { location_id: 'test-loc', ward_no: 999, ward_name: 'Test Ward' }]]) };
    const rec = assessmentService.buildAssessment({ job, history: svc.getHistoryForLocation('test-loc', custom), now: new Date('2026-12-21T00:00:00Z') });
    const missing = (rec.missing_inputs || rec.missingInputs || []).find((m) => m.input === 'H');
    expect(missing).toBeDefined();
    expect(missing.reasons).toEqual(['ward_count_not_published']);
  });
});
