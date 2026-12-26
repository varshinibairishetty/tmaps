// backend/__tests__/realDataOnly.test.js
//
// D87: the running server serves no invented data. The demo, sample-video, notification and incident routes
// have been removed (404) and save nothing, and assumed speed limits are reported as missing.

const fs = require('fs');
const path = require('path');
const request = require('supertest');

const { app, server } = require('../server');

function dataDirEntries() {
  return fs.existsSync(process.env.DATA_DIR) ? fs.readdirSync(process.env.DATA_DIR).sort() : [];
}

afterAll((done) => {
  if (server && server.listening) server.close(done);
  else done();
});

test.each([
  ['get', '/api/demo/scenarios'],
  ['post', '/api/demo/scenario'],
  ['post', '/api/video/stream-sample'],
  ['post', '/api/videos/select'],
  ['post', '/api/notifications/test'],
  ['post', '/api/notifications/mock-webhook'],
  ['get', '/api/incidents'],
  ['get', '/api/notifications']
])('%s %s has been removed (404) and saves nothing', async (method, url) => {
  const before = dataDirEntries();
  const res = await request(app)[method](url).send({});
  expect(res.status).toBe(404);
  expect(dataDirEntries()).toEqual(before);
  expect(fs.existsSync(path.join(process.env.DATA_DIR, 'incidents.json'))).toBe(false);
});

test('assumed speed limits are reported as missing', async () => {
  const res = await request(app).get('/api/locations');
  expect(res.body.locations).toHaveLength(5);
  for (const loc of res.body.locations) {
    expect(loc.speed_limit_kmh).toBeNull();
    expect(loc.speed_limit_provenance).toBeNull();
  }
});

test('the server no longer loads the demo scenarios', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../server.js'), 'utf8');
  expect(source).not.toMatch(/demoScenarios|trigger_scenario|activeScenario/);
  expect(fs.existsSync(path.resolve(__dirname, '../utils/demoScenarios.js'))).toBe(false);
});
