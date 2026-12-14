// Proxy for OpenRouteService (routing and place search). The ORS key stays here, never in the browser.
// Env: ORS_API_KEY (required), WAYMARK_PASSCODE (optional).
import { json, checkPass, readJSON, inArea, AREAS } from '../lib/common.mjs';

const ORS = 'https://api.heigit.org/openrouteservice';
const PELIAS = 'https://api.heigit.org/pelias/v1/search';
const ALLOWED_PATHS = new Set(['/v2/directions/foot-walking/geojson']);
const MAX_WAYPOINTS = 50;

// Only the fields the app sends are passed on, so the key can't be used for anything else.
function cleanBody(b) {
  if (!b || typeof b !== 'object' || !Array.isArray(b.coordinates)) return null;
  const coords = b.coordinates;
  if (coords.length < 1 || coords.length > MAX_WAYPOINTS) return null;
  if (!coords.every(c => Array.isArray(c) && c.length === 2 && inArea(c.map(Number)))) return null;
  const out = { coordinates: coords.map(c => [Number(c[0]), Number(c[1])]) };
  for (const k of ['elevation', 'instructions']) if (typeof b[k] === 'boolean') out[k] = b[k];
  if (b.instructions_format === 'text') out.instructions_format = 'text';
  if (Array.isArray(b.extra_info)) out.extra_info = b.extra_info.filter(x => x === 'waytype' || x === 'surface');
  if (Array.isArray(b.radiuses) && b.radiuses.length === coords.length) out.radiuses = b.radiuses.map(r => Math.min(2000, Math.max(-1, Number(r) || 350)));
  if (b.alternative_routes && typeof b.alternative_routes === 'object') {
    const a = b.alternative_routes;
    out.alternative_routes = { target_count: Math.min(3, Math.max(1, Number(a.target_count) || 3)), share_factor: Number(a.share_factor) || 0.6, weight_factor: Number(a.weight_factor) || 1.6 };
  }
  if (b.options && typeof b.options === 'object') {
    const o = b.options, opt = {};
    if (Array.isArray(o.avoid_features)) opt.avoid_features = o.avoid_features.filter(x => ['ferries', 'fords', 'steps'].includes(x));
    if (o.avoid_polygons && o.avoid_polygons.type === 'MultiPolygon' && Array.isArray(o.avoid_polygons.coordinates) && o.avoid_polygons.coordinates.length <= 600) opt.avoid_polygons = o.avoid_polygons;
    if (o.round_trip && typeof o.round_trip === 'object') {
      const r = o.round_trip;
      opt.round_trip = { length: Math.min(60000, Math.max(500, Number(r.length) || 5000)), points: Math.min(10, Math.max(2, Number(r.points) || 3)), seed: Math.abs(Math.round(Number(r.seed) || 0)) % 100000 };
    }
    out.options = opt;
  }
  return out;
}

async function relay(upstream) {
  const text = await upstream.text();
  if (upstream.status === 401 || upstream.status === 403) {
    console.error('ORS rejected the server key', upstream.status);
    return json({ error: 'The routing service key on the server was not accepted. The site owner needs to check ORS_API_KEY.' }, 502);
  }
  return new Response(text, { status: upstream.status, headers: { 'Content-Type': upstream.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store' } });
}

export default async (req) => {
  const key = process.env.ORS_API_KEY;
  if (!key) return json({ error: 'Routing is not set up on the server yet (ORS_API_KEY is missing).' }, 503);
  const denied = checkPass(req); if (denied) return denied;
  const url = new URL(req.url);

  if (url.pathname.endsWith('/geocode')) {
    const text = (url.searchParams.get('text') || '').trim().slice(0, 200);
    if (!text) return json({ error: 'Missing search text' }, 400);
    const city = AREAS.find(A => A.name.toLowerCase() === (url.searchParams.get('city') || '').toLowerCase()) || AREAS[0];
    const u = `${PELIAS}?api_key=${encodeURIComponent(key)}&text=${encodeURIComponent(text)}&boundary.country=GB&focus.point.lat=${city.focus[0]}&focus.point.lon=${city.focus[1]}&size=1`;
    try { return await relay(await fetch(u)); } catch { return json({ error: 'Place search is unreachable' }, 502); }
  }

  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  let msg; try { msg = await readJSON(req, 400_000); } catch (e) { return json({ error: e.message }, e.status || 400); }
  if (!ALLOWED_PATHS.has(msg.path)) return json({ error: 'Unsupported routing request' }, 400);
  const body = cleanBody(msg.body);
  if (!body) return json({ error: 'Waymark only plans routes in and around London and Manchester.' }, 400);
  try {
    return await relay(await fetch(ORS + msg.path, {
      method: 'POST',
      headers: { Authorization: key, 'Content-Type': 'application/json', Accept: 'application/geo+json, application/json' },
      body: JSON.stringify(body)
    }));
  } catch { return json({ error: 'The routing service is unreachable' }, 502); }
};

// One Find routes can send 10 to 20 routing requests, so allow bursts but stop abuse.
export const config = {
  path: ['/api/ors', '/api/geocode'],
  rateLimit: { windowLimit: 90, windowSize: 60, aggregateBy: ['ip', 'domain'] }
};
