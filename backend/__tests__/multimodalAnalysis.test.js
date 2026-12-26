// backend/__tests__/multimodalAnalysis.test.js
//
// Unit & Integration Tests for Multimodal Analysis Architecture
// Mode B (Location-Based Risk): accident-history provenance and the configured locations.
// (Mode A video-upload tests went with the retired utils/videoUploadProcessor.js.)

const { getLocationAccidentHistory } = require('../services/accidentHistoryService');
const { HYDERABAD_LOCATIONS, getLocationById } = require('../config/locations');

describe('Multimodal Traffic Analysis Architecture', () => {

  describe('Mode B: Location-Based Accident Risk & Historical Provenance', () => {
    test('no fixture is served and no hotspot score is returned', () => {
      const history = getLocationAccidentHistory('hitec-city');
      expect(history.verification_status).toBe('no_verified_data');
      expect(history.is_official_verified).toBe(false);
      expect(history.total_recorded_accidents).toBe(0);
      expect(history.accidents).toEqual([]);
      expect(history).not.toHaveProperty('hotspot_metrics');
      expect(history.note).toBe('no records in local store — not evidence of low risk');
    });

    test('all 6 Hyderabad configured locations have valid WGS84 coordinates and metadata', () => {
      expect(HYDERABAD_LOCATIONS.length).toBe(6);
      HYDERABAD_LOCATIONS.forEach(loc => {
        expect(loc.id).toBeDefined();
        expect(loc.name).toBeDefined();
        expect(loc.latitude).toBeGreaterThan(17.0);
        expect(loc.latitude).toBeLessThan(18.0);
        expect(loc.longitude).toBeGreaterThan(78.0);
        expect(loc.longitude).toBeLessThan(79.0);
        expect(loc.speed_limit_kmh).toBeGreaterThan(0);
      });
    });
  });

});
