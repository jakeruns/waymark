// Private, cookie-free usage counts: which features were used each day, by how many devices.
// The browser sends an event name and a random device id it made up (no IP, location or account is
// stored). Only the owner can read the totals, on /stats.html.
import { json } from '../lib/common.mjs';

export const EVENTS = ['visit', 'plan_visit', 'search', 'route_found', 'fav', 'share', 'plan_built', 'coach', 'signin', 'welcome_near', 'welcome_plan', 'mine', 'plan_card', 'near_hill', 'near_track', 'dark_search', 'garmin_connect', 'garmin_workout', 'garmin_course', 'garmin_promo', 'race_practice', 'mode_meet', 'mode_parks', 'mode_dark', 'mode_race', 'mode_hills'];

export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  let b; try { b = await req.json(); } catch (e) { return json({ ok: false }, 400); }
  const e = String(b && b.e || ''), d = String(b && b.d || '');
  if (!EVENTS.includes(e) || !/^[a-z0-9]{8,24}$/.test(d)) return json({ ok: false }, 400);
  try {
    const getStore = globalThis.__testGetStore || (await import('@netlify/blobs')).getStore; // tests pass a fake store
    const store = getStore('hits'), key = `${new Date().toISOString().slice(0, 10)}/${e}/${d}`;
    const n = (await store.get(key, { type: 'json' })) || 0;
    await store.setJSON(key, Math.min(n + 1, 9999));
  } catch (err) { /* no store locally */ }
  return json({ ok: true });
};

export const config = { path: '/api/hit', rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ['ip', 'domain'] } };
