// D85: scripts/verifyLocations.js on the isolated test database.
const { closeDb } = require('../db');
const repo = require('../repositories/locationRepository');
const { POINTS, verifyLocations } = require('../scripts/verifyLocations');
const { snapshotRepoDb } = require('./setup/repoDbGuard');

const repoDbBefore = snapshotRepoDb();
const all = () => repo.listLocations({ status: 'active' });
// D98: retired points stay in the script's list but are skipped.
const RETIRED = ['gachibowli', 'kukatpally', 'punjagutta'];
const ACTIVE_POINTS = POINTS.filter((p) => !RETIRED.includes(p.id));
const activeResults = (report) => report.filter((r) => !RETIRED.includes(r.id));

afterAll(() => closeDb());

describe('verifyLocations (D85)', () => {
  test('covers exactly the active locations', () => {
    const active = all().map((l) => l.id);
    expect(ACTIVE_POINTS.map((p) => p.id).sort()).toEqual(active.filter((id) => id !== 'madhapur').sort());
    expect(active).toEqual(expect.arrayContaining(['miyapur', 'kphb-colony', 'khairatabad']));
  });

  test('a dry run writes nothing', () => {
    const before = all();
    const report = verifyLocations();
    expect(activeResults(report).every((r) => r.result === 'would be verified')).toBe(true);
    expect(report.filter((r) => RETIRED.includes(r.id)).every((r) => r.result === 'retired, skipped')).toBe(true);
    expect(all()).toEqual(before);
  });

  test('a commit without a person writes nothing at all', () => {
    const before = all();
    expect(() => verifyLocations({ commit: true })).toThrow(/verified_by/);
    expect(all()).toEqual(before);
  });

  test('a commit saves the point, its source, the person and the evidence; other fields stay', () => {
    const before = new Map(all().map((l) => [l.id, l]));
    const madhapur = repo.getLocation('madhapur');
    const retiredBefore = RETIRED.map((id) => repo.getLocation(id));
    verifyLocations({ commit: true, verifiedBy: 'USR-TEST' });
    for (const point of ACTIVE_POINTS) {
      const now = repo.getLocation(point.id);
      expect(now).toMatchObject({
        latitude: point.latitude, longitude: point.longitude, verified: true, verified_by: 'USR-TEST',
        coordinate_source: `OpenStreetMap ${point.object}`, coordinate_precision: point.precision,
        name: before.get(point.id).name, status: 'active', speed_limit_kmh: before.get(point.id).speed_limit_kmh
      });
      expect(now.verification_note).toContain(String(before.get(point.id).latitude));
    }
    expect(RETIRED.map((id) => repo.getLocation(id))).toEqual(retiredBefore);
    expect(repo.getLocation('madhapur')).toEqual(madhapur);
  });

  test('running it again changes nothing', () => {
    const before = all();
    expect(activeResults(verifyLocations({ commit: true, verifiedBy: 'USR-OTHER' })).every((r) => r.result === 'already verified')).toBe(true);
    expect(all()).toEqual(before);
  });

  test('a point without a named source, or outside the valid range, is refused', () => {
    const good = {
      latitude: 17, longitude: 78, coordinate_source: 'OpenStreetMap node/1', coordinate_provenance: 'OpenStreetMap',
      coordinate_precision: 'approximate', verified_by: 'USR-TEST', verification_note: 'checked'
    };
    expect(() => repo.setVerifiedPoint('madhapur', { ...good, coordinate_source: '' })).toThrow(/coordinate_source/);
    expect(() => repo.setVerifiedPoint('madhapur', { ...good, latitude: 91 })).toThrow(/latitude/);
    expect(() => repo.setVerifiedPoint('no-such-place', good)).toThrow(/Unknown/);
  });

  test('the real database is unchanged', () => {
    expect(snapshotRepoDb()).toEqual(repoDbBefore);
  });
});
