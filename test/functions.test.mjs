import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { installMockFetch } from './mock-upstream.mjs';

const log = [];
const restore = installMockFetch(log);
after(restore);
process.env.ORS_API_KEY = 'ors-test-key';
process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
const ors = (await import('../netlify/functions/ors.mjs')).default;
const claude = (await import('../netlify/functions/claude.mjs')).default;
beforeEach(() => { log.length = 0; delete process.env.WAYMARK_PASSCODE; });

const post = (path, body, headers = {}) => new Request('https://waymark.test' + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const route = { path: '/v2/directions/foot-walking/geojson', body: { coordinates: [[-0.1276, 51.5072], [-0.1246, 51.5007]], elevation: true, extra_info: ['waytype', 'surface', 'osmid'], options: { avoid_features: ['ferries', 'highways'] } } };

test('ors: routes in London with the server key, and drops unknown options', async () => {
  const res = await ors(post('/api/ors', route));
  assert.equal(res.status, 200);
  const sent = log.find(l => l.url.includes('openrouteservice'));
  assert.equal(sent.headers.get('authorization'), 'ors-test-key');
  assert.deepEqual(sent.body.extra_info, ['waytype', 'surface']);
  assert.deepEqual(sent.body.options.avoid_features, ['ferries']);
});

test('ors: refuses routes outside the cities and other API paths', async () => {
  assert.equal((await ors(post('/api/ors', { ...route, body: { coordinates: [[2.35, 48.85], [2.36, 48.86]] } }))).status, 400);
  assert.equal((await ors(post('/api/ors', { ...route, path: '/v2/matrix/driving-car' }))).status, 400);
  assert.equal(log.length, 0);
});

test('ors: routes in Manchester too', async () => {
  const res = await ors(post('/api/ors', { ...route, body: { ...route.body, coordinates: [[-2.231, 53.416], [-2.24, 53.42]] } }));
  assert.equal(res.status, 200);
});

test('ors: geocode passes the key server-side only', async () => {
  const res = await ors(new Request('https://waymark.test/api/geocode?text=E8%204QJ'));
  assert.equal(res.status, 200);
  assert.match(log[0].url, /api_key=ors-test-key/);
  assert.equal((await res.json()).features.length, 1);
});

test('passcode: required when set, accepted when right', async () => {
  process.env.WAYMARK_PASSCODE = 'parkrun';
  const no = await ors(post('/api/ors', route));
  assert.equal(no.status, 401);
  assert.equal((await no.json()).error, 'passcode');
  assert.equal((await ors(post('/api/ors', route, { 'x-waymark-pass': 'wrong' }))).status, 401);
  assert.equal((await ors(post('/api/ors', route, { 'x-waymark-pass': 'parkrun' }))).status, 200);
});

test('claude: sends server prompt and tool, returns only the tool input', async () => {
  const res = await claude(post('/api/claude', { model: 'sonnet', messages: [{ role: 'user', content: 'Make it greener please' }] }));
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.input.greener, true);
  const sent = log.find(l => l.url.startsWith('https://api.anthropic.com/'));
  assert.equal(sent.body.model, 'claude-sonnet-5-5');
  assert.deepEqual(sent.body.tool_choice, { type: 'auto' });
  assert.equal(sent.body.tools[0].strict, true);
  assert.equal(sent.body.fallbacks, 'default');
  assert.match(sent.headers.get('x-api-key') || sent.headers.get('authorization'), /sk-ant-test/);
  assert.match(sent.body.system, /update_route/);
});

test('claude: haiku by default, no fallback beta', async () => {
  await claude(post('/api/claude', { model: 'opus-please', messages: [{ role: 'user', content: 'hi' }] }));
  const sent = log.find(l => l.url.startsWith('https://api.anthropic.com/'));
  assert.equal(sent.body.model, 'claude-haiku-5-5');
  assert.equal(sent.body.fallbacks, undefined);
});

test('claude: rejects malformed or oversized conversations', async () => {
  for (const messages of [[], [{ role: 'system', content: 'x' }], [{ role: 'assistant', content: 'x' }], Array(20).fill({ role: 'user', content: 'x' }), [{ role: 'user', content: 'x'.repeat(50000) }]]) {
    assert.equal((await claude(post('/api/claude', { messages }))).status, 400);
  }
  assert.equal(log.length, 0);
});
