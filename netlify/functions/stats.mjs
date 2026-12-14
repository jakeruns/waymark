// Owner-only usage totals for /stats.html. Set OWNER_EMAIL in Netlify to the email you sign in with.
import { json, getUser, accountsOn } from '../lib/common.mjs';
import { EVENTS } from './hit.mjs';

export default async (req) => {
  const owner = (process.env.OWNER_EMAIL || '').trim().toLowerCase();
  if (!owner || !accountsOn()) return json({ error: 'Stats are not set up yet: add OWNER_EMAIL in Netlify.' }, 503);
  const user = await getUser(req);
  if (!user) return json({ error: 'signin' }, 401);
  if (user.email.toLowerCase() !== owner) return json({ error: 'Only the owner can see stats.' }, 403);
  const getStore = globalThis.__testGetStore || (await import('@netlify/blobs')).getStore; // tests pass a fake store
  const hits = getStore('hits'), usage = getStore('usage'), days = [];
  const all = async (store, prefix) => { const out = []; let cursor; do { const r = await store.list({ prefix, cursor }); out.push(...r.blobs.map(x => x.key)); cursor = r.cursor; } while (cursor && out.length < 20000); return out; };
  for (let k = 0; k < 14; k++) {
    const day = new Date(Date.now() - k * 864e5).toISOString().slice(0, 10);
    const h = await all(hits, day + '/'), u = await all(usage, day + '/');
    const devices = new Set(h.map(x => x.split('/')[2])), counts = Object.fromEntries(EVENTS.map(e => [e, 0]));
    for (const x of h) counts[x.split('/')[1]] = (counts[x.split('/')[1]] || 0) + 1;
    const people = new Set(u.map(x => x.split('/')[2])), claude = {};
    for (const x of u) claude[x.split('/')[1]] = (claude[x.split('/')[1]] || 0) + 1;
    days.push({ day, devices: devices.size, events: counts, signedIn: people.size, claude });
  }
  return json({ days });
};

export const config = { path: '/api/stats' };
