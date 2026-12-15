// Street links with few turns. The way from your door to a towpath or park (and home again) is where
// a plain shortest-path router zigzags through back streets. This plans those links on a walking graph
// with a cost for every sharp turn, and returns a few steering pins along it for the main router.
//   POST /api/links { city: 'london'|'manchester', pairs: [[[lng,lat],[lng,lat]], ...] }
//   -> { links: [ { pins: [[lng,lat], ...], m, turns } | null, ... ] }
// Graphs: netlify/data/links-<city>.bin.gz, built by scripts/build_links.mjs from OpenStreetMap data (ODbL).
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { json, checkPass, readJSON, inArea } from '../lib/common.mjs';

const TURN_COST = 150;                       // metres a sharp turn is "worth" avoiding
const TURN_Q = Math.round(50 / 180 * 128);  // sharper than 50 degrees counts as a turn
const PIN_EVERY = 150, PIN_SKIP = 80, MAX_PAIRS = 40, MAX_PAIR_M = 8000, SNAP_M = 250;

const graphs = new Map();
function dataDir() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const d of [path.join(here, '../data'), path.join(process.cwd(), 'netlify/data'), path.join(here, 'netlify/data')]) if (fs.existsSync(path.join(d, 'links-london.bin.gz'))) return d;
  return path.join(process.cwd(), 'netlify/data');
}
export function loadGraph(city) {
  if (graphs.has(city)) return graphs.get(city);
  const buf = zlib.gunzipSync(fs.readFileSync(path.join(dataDir(), `links-${city}.bin.gz`)));
  const h = JSON.parse(buf.subarray(0, 256).toString().trim()), { N, E, A } = h;
  let o = 256;
  const take = (T, n) => { const a = new T(buf.buffer.slice(buf.byteOffset + o, buf.byteOffset + o + n * T.BYTES_PER_ELEMENT)); o += n * T.BYTES_PER_ELEMENT; return a; };
  const g = { N, E, A, box: h.box, rowptr: take(Int32Array, N + 1), nbr: take(Int32Array, A), nedge: take(Int32Array, A), cost: take(Float32Array, E),
    lon: take(Uint16Array, N), lat: take(Uint16Array, N), mlon: take(Uint16Array, E), mlat: take(Uint16Array, E), sb: take(Int8Array, A), eb: take(Int8Array, A) };
  const [x0, y0, x1, y1] = g.box;
  g.X = q => x0 + q / 65535 * (x1 - x0); g.Y = q => y0 + q / 65535 * (y1 - y0);
  g.KX = 111320 * Math.cos((y0 + y1) / 2 * Math.PI / 180);
  g.cell = 0.003; g.grid = new Map();
  for (let i = 0; i < N; i++) {
    if (g.rowptr[i + 1] === g.rowptr[i]) continue;
    const k = Math.floor(g.X(g.lon[i]) / g.cell) + ',' + Math.floor(g.Y(g.lat[i]) / g.cell);
    let a = g.grid.get(k); if (!a) g.grid.set(k, a = []); a.push(i);
  }
  g.dist = new Float64Array(N).fill(Infinity); g.prevA = new Int32Array(N).fill(-1); g.stamp = new Int32Array(N); g.run = 0;
  graphs.set(city, g);
  return g;
}
const dm = (g, i, p) => Math.hypot((g.X(g.lon[i]) - p[0]) * g.KX, (g.Y(g.lat[i]) - p[1]) * 111320);
function snap(g, p) {
  const cx = Math.floor(p[0] / g.cell), cy = Math.floor(p[1] / g.cell); let best = -1, bd = SNAP_M;
  for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) for (const i of g.grid.get((cx + dx) + ',' + (cy + dy)) || []) { const d = dm(g, i, p); if (d < bd) { bd = d; best = i; } }
  return best;
}
// A* over nodes, remembering the street we arrived on, with a cost for each sharp turn.
export function linkPath(g, s, t, inB = null, outB = null) {
  const run = ++g.run, { rowptr, nbr, nedge, cost, sb, eb, dist, prevA, stamp } = g;
  const tx = g.X(g.lon[t]), ty = g.Y(g.lat[t]);
  const h = i => Math.hypot((g.X(g.lon[i]) - tx) * g.KX, (g.Y(g.lat[i]) - ty) * 111320);
  const D = i => stamp[i] === run ? dist[i] : Infinity;
  const hn = [], hf = [];
  const push = (n, f) => { hn.push(n); hf.push(f); let i = hn.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (hf[p] <= hf[i]) break; [hn[p], hn[i]] = [hn[i], hn[p]]; [hf[p], hf[i]] = [hf[i], hf[p]]; i = p; } };
  const pop = () => { const n = hn[0], ln = hn.pop(), lf = hf.pop(); if (hn.length) { hn[0] = ln; hf[0] = lf; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < hn.length && hf[l] < hf[m]) m = l; if (r < hn.length && hf[r] < hf[m]) m = r; if (m === i) break; [hn[m], hn[i]] = [hn[i], hn[m]]; [hf[m], hf[i]] = [hf[i], hf[m]]; i = m; } } return n; };
  stamp[s] = run; dist[s] = 0; prevA[s] = -1; push(s, h(s));
  let pops = 0;
  while (hn.length) {
    const x = pop(); if (x === t) break;
    if (++pops > 300000) return null;
    const pa = prevA[x], dx = dist[x];
    for (let k = rowptr[x]; k < rowptr[x + 1]; k++) {
      if (pa >= 0 && nedge[k] === nedge[pa]) continue; // no turning back on the same street
      let c = dx + cost[nedge[k]];
      if (pa >= 0) { let d = Math.abs(sb[k] - eb[pa]); if (d > 128) d = 256 - d; if (d > TURN_Q) c += TURN_COST; }
      else if (inB !== null && angle(sb[k], inB) > 100) c += 3 * TURN_COST; // don't double back on the way you came
      const y = nbr[k];
      if (y === t && outB !== null && angle(eb[k], outB) > 100) c += 3 * TURN_COST; // arrive facing the way you go on
      if (c < D(y)) { stamp[y] = run; dist[y] = c; prevA[y] = k; push(y, c + h(y)); }
    }
  }
  if (D(t) === Infinity) return null;
  const adj = []; for (let x = t; prevA[x] >= 0 && x !== s; ) { const k = prevA[x]; adj.push(k); let u = -1; for (let lo = 0, hi = g.N; lo < hi;) { const m = (lo + hi) >> 1; if (rowptr[m] <= k) { u = m; lo = m + 1; } else hi = m; } x = u; }
  return adj.reverse();
}
const angle = (a, b) => { let d = Math.abs(a - b); if (d > 128) d = 256 - d; return d / 128 * 180; };
const qbear = (g, p, q) => { const b = Math.atan2((q[0] - p[0]) * g.KX, (q[1] - p[1]) * 111320); return (Math.round(b / Math.PI * 128) + 256) % 256 - 128; };
export function pinsFor(g, adj) {
  const pins = []; let along = 0, next = PIN_SKIP, turns = 0, total = 0;
  for (let i = 0; i < adj.length; i++) total += g.cost[g.nedge[adj[i]]];
  for (let i = 0; i < adj.length; i++) {
    const k = adj[i], e = g.nedge[k], L = g.cost[e];
    if (i > 0) { let d = Math.abs(g.sb[k] - g.eb[adj[i - 1]]); if (d > 128) d = 256 - d; if (d > TURN_Q) turns++; }
    if (along + L / 2 >= next && along + L / 2 <= total - PIN_SKIP) { pins.push([+g.X(g.mlon[e]).toFixed(6), +g.Y(g.mlat[e]).toFixed(6)]); next = along + L / 2 + PIN_EVERY; }
    along += L;
  }
  return { pins, m: Math.round(total), turns };
}

export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  const denied = checkPass(req); if (denied) return denied;
  let b; try { b = await readJSON(req, 20000); } catch (e) { return json({ error: e.message }, e.status || 400); }
  const city = b && b.city === 'manchester' ? 'manchester' : 'london';
  const ok = p => Array.isArray(p) && p.length === 2 && inArea(p.map(Number));
  const pairs = Array.isArray(b && b.pairs) ? b.pairs.slice(0, MAX_PAIRS) : [];
  let g; try { g = loadGraph(city); } catch (e) { console.error('links graph', e.message); return json({ error: 'Link planner unavailable' }, 503); }
  const links = pairs.map(pr => {
    if (!Array.isArray(pr) || !ok(pr[0]) || !ok(pr[1])) return null;
    const a = pr[0].map(Number), c = pr[1].map(Number);
    if (Math.hypot((a[0] - c[0]) * g.KX, (a[1] - c[1]) * 111320) > MAX_PAIR_M) return null;
    const s = snap(g, a), t = snap(g, c); if (s < 0 || t < 0 || s === t) return null;
    const prev = ok(pr[2]) ? pr[2].map(Number) : null, next = ok(pr[3]) ? pr[3].map(Number) : null;
    const adj = linkPath(g, s, t, prev ? qbear(g, prev, a) : null, next ? qbear(g, c, next) : null); return adj ? pinsFor(g, adj) : null;
  });
  return json({ links });
};

export const config = { path: '/api/links' };
