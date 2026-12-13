// Shared helpers for Waymark's Netlify Functions.
import { timingSafeEqual, createHash } from 'node:crypto';

export const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

// Optional shared passcode. Set WAYMARK_PASSCODE in Netlify to stop strangers using your API keys.
// Leave it unset to let anyone with the link use the app.
export function checkPass(req) {
  const want = process.env.WAYMARK_PASSCODE;
  if (!want) return null;
  const got = req.headers.get('x-waymark-pass') || '';
  const h = s => createHash('sha256').update(String(s)).digest();
  return timingSafeEqual(h(got), h(want)) ? null : json({ error: 'passcode' }, 401);
}

// Read a JSON request body with a size cap.
export async function readJSON(req, maxBytes) {
  const raw = await req.text();
  if (raw.length > maxBytes) throw Object.assign(new Error('Request too large'), { status: 413 });
  try { return JSON.parse(raw); } catch { throw Object.assign(new Error('Bad JSON'), { status: 400 }); }
}

// Waymark only plans runs in and around London, so the server keys only route there.
// Roughly the South East: Reading to Southend, Luton to Gatwick.
export const AREA = { minLat: 51.0, maxLat: 52.0, minLng: -1.2, maxLng: 0.9 };
export const inArea = ([lng, lat]) =>
  Number.isFinite(lng) && Number.isFinite(lat) && lat >= AREA.minLat && lat <= AREA.maxLat && lng >= AREA.minLng && lng <= AREA.maxLng;
