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
// The cities Waymark plans routes in (generous boxes, so suburbs and long runs out of town still work).
export const AREAS = [
  { name: 'London', minLat: 51.0, maxLat: 52.0, minLng: -1.2, maxLng: 0.9, focus: [51.5072, -0.1276] },
  { name: 'Manchester', minLat: 53.2, maxLat: 53.75, minLng: -2.75, maxLng: -1.8, focus: [53.4808, -2.2426] }
];
export const AREA = AREAS[0];
export const areaOf = ([lng, lat]) => AREAS.find(A => lat >= A.minLat && lat <= A.maxLat && lng >= A.minLng && lng <= A.maxLng) || null;
export const inArea = ([lng, lat]) => Number.isFinite(lng) && Number.isFinite(lat) && !!areaOf([lng, lat]);

// ---------- accounts (Supabase) ----------
// Set SUPABASE_URL and SUPABASE_ANON_KEY in Netlify to turn accounts on. Then Claude features need
// sign-in, and each person gets a daily allowance so nobody can run up the bill by accident.
export const accountsOn = () => !!(process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY);
const userCache = new Map(); // token -> { user, until }
export async function getUser(req) {
  const m = /^Bearer\s+(\S{20,4000})$/.exec(req.headers.get('authorization') || '');
  if (!m) return null;
  const hit = userCache.get(m[1]);
  if (hit && hit.until > Date.now()) return hit.user;
  let res;
  try {
    res = await fetch(process.env.SUPABASE_URL.replace(/\/$/, '') + '/auth/v1/user', { headers: { apikey: process.env.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + m[1] } });
  } catch (e) { console.error('Supabase unreachable', e.message); return null; }
  if (!res.ok) return null;
  const u = await res.json().catch(() => null);
  if (!u || !u.id) return null;
  const user = { id: u.id, email: u.email || '' };
  // Restrict an account that misuses Waymark: list its email or user id in Netlify env WAYMARK_BLOCKED (comma-separated).
  const blocked = (process.env.WAYMARK_BLOCKED || '').toLowerCase().split(',').map(x => x.trim()).filter(Boolean);
  if (blocked.includes(user.id.toLowerCase()) || (user.email && blocked.includes(user.email.toLowerCase()))) return null;
  if (userCache.size > 500) userCache.clear();
  userCache.set(m[1], { user, until: Date.now() + 5 * 60_000 });
  return user;
}
// Returns a Response to send back (sign-in needed, or allowance used up), or null to carry on.
export async function checkAccount(req, kind, perDay) {
  if (!accountsOn()) return null;
  const user = await getUser(req);
  if (!user) return json({ error: 'signin' }, 401);
  try {
    const { getStore } = await import('@netlify/blobs');
    const store = getStore('usage'), key = `${new Date().toISOString().slice(0, 10)}/${kind}/${user.id}`;
    const used = (await store.get(key, { type: 'json' })) || 0;
    if (used >= perDay) return json({ error: `You have used today's Claude allowance (${perDay}). It resets at midnight.` }, 429);
    await store.setJSON(key, used + 1);
  } catch (e) { /* no usage store (local tests): allow */ }
  return null;
}
