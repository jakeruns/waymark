{
const $ = s => document.querySelector(s);
const API = '/api'; // Netlify Functions hold the API keys (netlify/functions)
const LONDON = [51.5072, -0.1276];
const store = {
  get(k, d) { try { const v = localStorage.getItem('rf_' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('rf_' + k, JSON.stringify(v)); } catch (e) {} }
};

// Run types: pace offset (s/km vs easy) and scoring weights (lower penalty = better)
const TYPES = {
  recovery: { name: 'Recovery', desc: 'Flattest and quietest. Favours parks and paths, avoids main roads.', pace: 45,
    w: { climb: 4, main: 70, off: -45, overlap: 25, dist: 180, turns: 0, rough: 50 } },
  easy: { name: 'Easy', desc: 'Relaxed. Gentle hills are fine, greener routes preferred.', pace: 0,
    w: { climb: 1.5, main: 45, off: -30, overlap: 30, dist: 200, turns: 0, rough: 50 } },
  long: { name: 'Long', desc: 'Hits the distance with few repeated sections. Some hills are OK.', pace: 15,
    w: { climb: 0.8, main: 30, off: -15, overlap: 45, dist: 320, turns: 0.5, rough: 50 } },
  tempo: { name: 'Tempo', desc: 'Flat and flowing, with fewer turns and junctions to break your rhythm.', pace: -60,
    w: { climb: 3, main: 35, off: -20, overlap: 20, dist: 250, turns: 6, rough: 60 } },
  hills: { name: 'Hills', desc: 'Looks for the most climbing it can find.', pace: 20,
    w: { climb: -6, main: 30, off: -10, overlap: 15, dist: 180, turns: 0, rough: 50 } }
};
const SHAPES = { loop: 'Loop', outback: 'Out & back', oneway: 'One-way', parks: 'Park loops', meet: 'Meet a friend' };
const SHAPE_DESC = { meet: 'Find a green spot that is fair for both of you to get to, then a run together from there and back. Distance is the run together; getting there is shown separately (jog it as a warm-up, or take the bus).', parks: 'Laps of the longest loop round a park. For 15 km and over it picks bigger parks further out, with a green route there, like a long run out to Victoria Park.' };
const CANDIDATES = 6;

const state = {
  type: store.get('type', 'easy'), shape: store.get('shape', 'loop'), dist: store.get('dist', 10),
  start: store.get('start', null), busy: false, greenPref: store.get('green', 'high'), parkEnd: store.get('parkEnd', 'home'), scenic: store.get('scenic', 'on'), friend: store.get('friend', null), meetEnd: store.get('meetEnd', 'me'), meetMode: store.get('meetMode', 'suggest'), meetFinish: store.get('meetFinish', null), meetAt: null, avoid: store.get('avoid', []), vias: [], chat: [], workout: store.get('workout', null), course: store.get('course', ''), tweak: { climb: 0, green: 0, simple: 0 }, bias: null, history: [], finish: null, picking: 'start', results: [], favs: [], view: 'find', sel: 0
};
const list = () => state.view === 'favs' ? state.favs.concat(mine()) : state.results;
// "Your routes": runs this person repeats, spotted on this device from their Garmin/Strava export (public/routes.js)
let mineCache = null;
function mine() {
  if (!mineCache) mineCache = (window.WaymarkRoutes ? WaymarkRoutes.load() : []).map(r => {
    try { const f = cleanFav({ ...r, type: 'easy' }); return f && Object.assign(f, { mine: true, runs: r.runs, last: r.last }); } catch (e) { return null; }
  }).filter(Boolean);
  return mineCache;
}
const mineChanged = () => { mineCache = null; };

// ---------- geometry helpers ----------
const R = 6371000, rad = d => d * Math.PI / 180, deg = r => r * 180 / Math.PI;
function hav(a, b) { // [lng,lat]
  const dLat = rad(b[1] - a[1]), dLng = rad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function destPoint(lat, lng, bearing, dist) {
  const d = dist / R, b = rad(bearing), p1 = rad(lat), l1 = rad(lng);
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [deg(l2), deg(p2)];
}
function overlapShare(coords) { // share of distance re-running ground already covered
  const seen = new Map(); let rep = 0, tot = 0;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1], b = coords[i], len = hav(a, b);
    const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const k = Math.round(m[1] / 0.00015) + ',' + Math.round(m[0] / 0.00024);
    tot += len;
    if (seen.has(k) && i - seen.get(k) > 15) rep += len; else if (!seen.has(k)) seen.set(k, i);
  }
  return tot ? rep / tot : 0;
}
// Parks and green corridors of the current city (public/cities.js); switched when the start moves city.
const { CITIES, cityOf } = window.WaymarkCities;
let city = cityOf(store.get('start', null)) || 'london', PARKS = CITIES[city].parks, CORRIDORS = CITIES[city].corridors;

// ---------- green metrics ----------
const GREEN_W = { low: 20, med: 55, high: 100 };
const GREEN_LBL = { low: 'Low', med: 'Medium', high: 'High' };
function segDist(p, a, b) { // metres from p to segment a-b, all [lng,lat]
  const k = Math.cos(rad(p[1])), ax = (a[0] - p[0]) * k, ay = a[1] - p[1], bx = (b[0] - p[0]) * k, by = b[1] - p[1];
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  const t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy) * 111320;
}
function greenShare(coords) { // share of distance inside a park or beside a canal/river path
  if (!coords || coords.length < 2) return 0;
  const lats = coords.map(c => c[1]), lngs = coords.map(c => c[0]);
  const box = [Math.min(...lngs) - .02, Math.min(...lats) - .015, Math.max(...lngs) + .02, Math.max(...lats) + .015];
  const inBox = (la, ln) => ln > box[0] && ln < box[2] && la > box[1] && la < box[3];
  const parks = PARKS.filter(p => inBox(p[1], p[2]));
  const segs = []; CORRIDORS.forEach(c => c.pts.forEach((q, i) => { if (i && (inBox(q[0], q[1]) || inBox(c.pts[i - 1][0], c.pts[i - 1][1]))) segs.push([[c.pts[i - 1][1], c.pts[i - 1][0]], [q[1], q[0]]]); }));
  let g = 0, tot = 0;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1], b = coords[i], len = hav(a, b), m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    tot += len;
    if (parks.some(p => hav(m, [p[2], p[1]]) < p[3] * 1.1) || segs.some(sg => segDist(m, sg[0], sg[1]) < 70)) g += len;
  }
  return tot ? g / tot : 0;
}
function cells(coords) { const s = new Set(); for (const c of coords) s.add(Math.round(c[1] / 0.0005) + ',' + Math.round(c[0] / 0.0008)); return s; }
function similarTo(r) { // closest saved route by shared ground
  const mine = cells(r.coords); let best = null;
  for (const f of state.favs) {
    if (f.id === r.id) continue;
    const fc = f._cells || (f._cells = cells(f.coords)); let n = 0;
    for (const k of mine) if (fc.has(k)) n++;
    const share = n / mine.size;
    if (share > 0.3 && (!best || share > best.share)) best = { name: f.name, share };
  }
  return best;
}

// ---------- green anchor routes: chain parks and canal/river stretches like a local runner would ----------
function anchorElements(S, maxR) {
  const o = [S[1], S[0]], els = [];
  PARKS.forEach(p => { if (hav(o, [p[2], p[1]]) < maxR) els.push({ name: p[0], pts: [[p[1], p[2]]], len: 0, credit: Math.min(p[3] * 2, 1600) }); });
  CORRIDORS.forEach(c => {
    for (let i = 0; i < c.pts.length; i++) for (let j = i + 1; j < Math.min(c.pts.length, i + 5); j++) {
      const seg = c.pts.slice(i, j + 1);
      if (!seg.some(q => hav(o, [q[1], q[0]]) < maxR)) continue;
      let len = 0; for (let k = 1; k < seg.length; k++) len += hav([seg[k - 1][1], seg[k - 1][0]], [seg[k][1], seg[k][0]]);
      els.push({ name: c.name, pts: seg, len, credit: len });
    }
  });
  return els;
}
function anchorPlans(S, target, want, required) {
  required = required || [];
  const els = anchorElements(S, target * 0.45); if (!els.length && !required.length) return [];
  const o = [S[1], S[0]], ang = q => Math.atan2(q[0] - S[0], (q[1] - S[1]) * Math.cos(rad(S[0])));
  const plans = [], seen = new Set(); let fallback = null;
  for (let t = 0; t < 900 && plans.length < 60; t++) {
    const extra = state.tweak.simple ? 1 : 3;
    const k = required.length ? required.length + Math.floor(Math.random() * extra) : 1 + Math.floor(Math.random() * Math.min(state.tweak.simple ? 2 : 3, 1 + target / 6000));
    const pick = required.slice();
    for (let n = 0; n < k * 3 && pick.length < k && els.length; n++) {
      const e = els[Math.floor(Math.random() * els.length)];
      if (!pick.some(x => x.name === e.name)) pick.push(e);
    }
    const mid = e => e.pts[Math.floor(e.pts.length / 2)];
    const dir = Math.random() < .5 ? 1 : -1;
    pick.sort((a, b) => dir * (ang(mid(a)) - ang(mid(b))));
    let prev = o, est = 0, credit = 0; const way = [];
    for (const e of pick) {
      let pts = e.pts.map(q => [q[1], q[0]]);
      if (pts.length > 1 && hav(prev, pts[pts.length - 1]) < hav(prev, pts[0])) pts = pts.reverse();
      est += hav(prev, pts[0]) * 1.3 + e.len * 1.05; credit += e.credit;
      way.push(...pts); prev = pts[pts.length - 1];
    }
    est += hav(prev, o) * 1.3;
    const back = reversals([o, ...way, o]);
    if (back && !required.length) continue; // would run out and straight back the same way
    if (Math.abs(est - target) / target > (required.length ? 0.16 : 0.13)) { if (required.length && pick.length === required.length) fallback = fallback || { way, credit: 0, names: [...new Set(pick.map(e => e.name))] }; continue; }
    const key = pick.map(e => e.name + e.pts.length).sort().join('|');
    if (seen.has(key)) continue; seen.add(key);
    plans.push({ way, credit: credit / target + Math.random() * 0.15 - back * 0.5, names: [...new Set(pick.map(e => e.name))] });
  }
  if (!plans.length && fallback) return [fallback];
  return plans.sort((a, b) => b.credit - a.credit).slice(0, want);
}
function viaOptions() { // nearest canal/river stretches and parks to offer as "add a stretch"
  const o = [state.start[1], state.start[0]], out = [];
  CORRIDORS.forEach(c => {
    let best = 0; c.pts.forEach((q, i) => { if (hav(o, [q[1], q[0]]) < hav(o, [c.pts[best][1], c.pts[best][0]])) best = i; });
    const a = Math.max(0, best - 1), b = Math.min(c.pts.length, a + 3), pts = c.pts.slice(a, b);
    let len = 0; for (let k = 1; k < pts.length; k++) len += hav([pts[k - 1][1], pts[k - 1][0]], [pts[k][1], pts[k][0]]);
    out.push({ name: c.name, pts, len, credit: len, away: hav(o, [c.pts[best][1], c.pts[best][0]]), kind: 'stretch' });
  });
  PARKS.forEach(p => out.push({ name: p[0], pts: [[p[1], p[2]]], len: 0, credit: Math.min(p[3] * 2, 1600), away: hav(o, [p[2], p[1]]), kind: 'park' }));
  const max = Math.max(3000, state.dist * 1000 * 0.4);
  return out.filter(x => x.away < max && !state.vias.some(v => v.name === x.name))
    .sort((a, b) => (a.kind === 'stretch' ? a.away * 0.6 : a.away) - (b.kind === 'stretch' ? b.away * 0.6 : b.away)).slice(0, 6);
}
// ---------- spine-first loops (public/planner.js + public/data/green.json) ----------
let greenNet = null, greenG = null;
function useCity(p) { // switch parks, corridors and green data when the start is in another city
  const k = cityOf(p); if (!k || k === city) return k;
  city = k; PARKS = CITIES[k].parks; CORRIDORS = CITIES[k].corridors; greenNet = null; greenG = null; winterNet = null; winterW = null;
  return k;
}
async function greenData() { // the city's towpaths, river paths and park laps, traced from OpenStreetMap
  if (!greenNet) greenNet = fetch(CITIES[city].data).then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(g => (greenG = window.WaymarkPlanner.prepare(g))).catch(e => { greenNet = null; throw e; });
  return greenNet;
}
// ---------- after dark: lit streets, parks that shut at dusk (public/winter.js + data/winter.json) ----------
let winterNet = null, winterW = null;
async function winterData() {
  if (!winterNet) winterNet = fetch(CITIES[city].winter).then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(w => (winterW = WaymarkWinter.prepare(w))).catch(e => { winterNet = null; throw e; });
  return winterNet;
}
const hhmm = d => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
function renderDark() {
  const p = state.start || CITIES[city].centre, now = new Date(), t = WaymarkWinter.sunTimes(now, p[0], p[1]);
  if (!state.darkSet) state.dark = WaymarkWinter.isDark(now, p[0], p[1]);
  $('#darkBtn').setAttribute('aria-pressed', String(!!state.dark));
  const sun = t ? (now < t.sunset ? `Sunset ${hhmm(t.sunset)}` : now < new Date(t.sunrise.getTime() + 864e5) && now.getHours() >= 12 ? `Sunrise ${hhmm(new Date(t.sunrise.getTime() + 864e5))}` : `Sunrise ${hhmm(t.sunrise)}`) : '';
  $('#sunTxt').textContent = state.dark ? `Lit streets, no dark parks or towpaths. ${sun}.` : sun ? `${sun}.` : '';
}
$('#darkBtn').onclick = () => { state.dark = !state.dark; state.darkSet = true; renderDark(); if (state.dark) winterData().catch(() => {}); };
// Parks to steer round after dark: ones that shut at dusk, and big ones with no mapped lights.
function darkAvoid() {
  if (!state.dark || !greenG || !winterW || !state.start || !['loop', 'outback', 'oneway'].includes(state.shape)) return [];
  const s = [state.start[1], state.start[0]], R = Math.max(3000, state.dist * 500) + 1500;
  const keep = [s, ...state.vias.flatMap(v => v.pts.map(q => [q[1], q[0]]))];
  const out = [];
  greenG.parks.forEach((p, i) => {
    const shut = winterW.parkHours[i] === 'dusk', lit = (winterW.parkLit || [])[i] || 0;
    if (!(shut || (p.ha >= 4 && lit < 0.5)) || !p.ring || WaymarkWinter.hav(s, p.c) > R) return;
    if (keep.some(q => WaymarkPlanner.inRing(q, p.ring))) return; // you can't avoid the park you start in, or a track you asked for
    const step = Math.max(1, Math.ceil(p.ring.length / 24)), ring = p.ring.filter((_, k) => k % step === 0).map(q => [+q[0].toFixed(5), +q[1].toFixed(5)]);
    if (ring.length < 3) return;
    ring.push(ring[0]); out.push(ring);
  });
  return out.slice(0, 40);
}
// Share of the route on unlit park or towpath paths, and any park on it that shuts at dusk.
function darkness(r) {
  if (!greenG || !winterW || !r.pathCells) return null;
  let n = 0, dark = 0, shut = null;
  const G = greenG;
  for (let i = 1; i < r.coords.length; i++) {
    const a = r.coords[i - 1], b = r.coords[i], k = Math.max(1, Math.round(hav(a, b) / 40));
    for (let j = 0; j < k; j++) {
      const t = (j + .5) / k, p = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
      n++;
      if (!r.pathCells.has(pathCell(p))) continue; // streets and pavements: lit in UK towns
      const cx = Math.floor(p[0] / G.CELL), cy = Math.floor(p[1] / G.CELL); let water = false;
      for (let dx = -1; dx <= 1 && !water; dx++) for (let dy = -1; dy <= 1 && !water; dy++) if (G.grid.has((cx + dx) + ',' + (cy + dy))) water = true;
      const pi = G.parks.findIndex(pk => pk.ring && Math.abs(pk.c[1] - p[1]) < 0.03 && Math.abs(pk.c[0] - p[0]) < 0.05 && WaymarkPlanner.inRing(p, pk.ring));
      if (pi >= 0 && winterW.parkHours[pi] === 'dusk') shut = shut || G.parks[pi].name;
      if ((water || pi >= 0) && !WaymarkWinter.litAt(winterW, p[0], p[1])) dark++;
    }
  }
  return { dark: n ? dark / n : 0, shut };
}
const pathCell = p => Math.round(p[1] / 0.0003) + ',' + Math.round(p[0] / 0.00045);
function spineLitOK(plan) { // spine-first plans after dark only along stretches with mapped lights
  return plan.legs.every(l => l.spine ? (winterW.spineLit[l.spine.id] || 0) >= 0.6 : l.park ? (winterW.parkLit[greenG.parks.indexOf(l.park)] || 0) >= 0.5 && winterW.parkHours[greenG.parks.indexOf(l.park)] !== 'dusk' : true);
}

// ---------- tracks and hills near the start ----------
async function renderNearby() {
  const box = $('#near');
  if (!state.start || !cityOf(state.start)) { box.hidden = true; return; }
  let W; try { W = await winterData(); } catch (e) { box.hidden = true; return; }
  const nb = WaymarkWinter.nearby(W, [state.start[1], state.start[0]]);
  box.hidden = !nb.tracks.length && !nb.hills.length;
  $('#nearSum').textContent = [nb.tracks.length && `${nb.tracks.length} track${nb.tracks.length > 1 ? 's' : ''}`, nb.hills.length && `${nb.hills.length} hill${nb.hills.length > 1 ? 's' : ''}`].filter(Boolean).join(', ');
  const km = m => m < 1000 ? `${Math.round(m / 50) * 50} m away` : `${(m / 1000).toFixed(1)} km away`;
  const hills = nb.hills.map((h, i) => `<button type="button" class="nearitem" data-h="${i}"><span><b>${esc(h.name)}</b><small>${h.m} m up at ${h.grade}%, ${h.climb} m climb · ${km(h.away)}</small></span><span class="ngo">Add to route</span></button>`).join('');
  const tracks = nb.tracks.map((t, i) => `<button type="button" class="nearitem" data-t="${i}"><span><b>${esc(t.name)}</b><small>${km(t.away)}${t.fee ? ' · may charge' : ''}${state.dark ? ' · check it’s open' : ''}</small></span><span class="ngo">Run there</span></button>`).join('');
  const hillFirst = state.type === 'hills';
  const H = hills ? `<p class="nearh">Hills for reps</p>${hills}` : '', T = tracks ? `<p class="nearh">Running tracks</p>${tracks}` : '';
  $('#nearList').innerHTML = (hillFirst ? H + T : T + H) + '<p class="sub">Hills are worked out from height data, so check them on the map.</p>';
  if (hillFirst && hills) box.open = true;
  $('#nearList').querySelectorAll('[data-h]').forEach(b => b.onclick = () => {
    const h = nb.hills[+b.dataset.h]; window.waymarkHit && waymarkHit('near_hill');
    if (!state.start) return;
    addVia({ name: h.name + ' (hill)', pts: [[h.a[1], h.a[0]], [h.b[1], h.b[0]]], len: h.m, credit: h.m, kind: 'stretch' });
  });
  $('#nearList').querySelectorAll('[data-t]').forEach(b => b.onclick = () => {
    const t = nb.tracks[+b.dataset.t]; window.waymarkHit && waymarkHit('near_track');
    addVia({ name: t.name, pts: [[t.c[1], t.c[0]]], len: 0, credit: 0, kind: 'point' });
  });
}
// Street links with few turns: the stretches between your door and the green bits (and between green
// bits) are planned on our own walking graph with a cost for each sharp turn, then pinned so the
// router follows them, instead of zigzagging through back streets on the shortest path.
const LINK_PIN = 45;
async function steer(w) {
  const gaps = [];
  for (let i = 0; i < w.pts.length - 1; i++) if (hav(w.pts[i], w.pts[i + 1]) > 450) gaps.push(i);
  if (!gaps.length) return w;
  let links;
  try { links = (await api('/links', { method: 'POST', body: JSON.stringify({ city, pairs: gaps.map(i => [w.pts[i], w.pts[i + 1], i > 0 ? w.pts[i - 1] : null, i + 2 < w.pts.length ? w.pts[i + 2] : null]) }) }, 'the link planner')).links; }
  catch (e) { if (e.name === 'AbortError') throw e; return w; } // no link planner: the router's own way is fine
  const pts = [], radiuses = [];
  w.pts.forEach((p, i) => {
    pts.push(p); radiuses.push(w.radiuses[i]);
    const k = gaps.indexOf(i), l = k >= 0 && links && links[k];
    if (l && l.pins) for (const q of l.pins) { pts.push(q); radiuses.push(LINK_PIN); }
  });
  while (pts.length > 50) { // ORS takes 50 waypoints: thin the green-path pins first, then link pins
    let cut = false;
    for (let i = pts.length - 3; i > 1 && pts.length > 50; i -= 2) if (radiuses[i] !== LINK_PIN && radiuses[i] > 0 && i < pts.length - 1) { pts.splice(i, 1); radiuses.splice(i, 1); cut = true; }
    if (!cut) for (let i = pts.length - 3; i > 1 && pts.length > 50; i -= 2) { pts.splice(i, 1); radiuses.splice(i, 1); }
  }
  return { pts, radiuses, steered: true };
}
async function spineCandidate(plan, origin) {
  const o = Array.isArray(origin) ? origin : [state.start[1], state.start[0]];
  let w = await steer(WaymarkPlanner.waypoints(plan, o)), f = null;
  for (let tries = 0; !f; tries++) { // a pin the router can't reach is dropped, up to 6 times
    const body = baseBody(w.pts); body.radiuses = w.radiuses;
    try { f = (await ors('/v2/directions/foot-walking/geojson', body)).features[0]; }
    catch (e) { const next = e.name !== 'AbortError' && tries < 6 && WaymarkPlanner.dropFailedPin(w, e.message); if (!next) throw e; w = next; }
  }
  const r = toRoute(f, false);
  r.via = plan.names; r.plan = { kind: plan.kind, laps: (plan.legs.find(l => l.park) || {}).laps || 0, text: WaymarkPlanner.describe(plan) };
  return tidy(r, 300); // only short spurs: an out-and-back is meant to come back
}
async function anchorCandidate(plan) {
  const o = [state.start[1], state.start[0]], pts = [o, ...plan.way, o];
  const body = baseBody(pts); body.radiuses = pts.map(() => 350);
  const r = toRoute((await ors('/v2/directions/foot-walking/geojson', body)).features[0], false);
  r.via = plan.names; return tidy(r);
}
// Known good laps (traced from real runs) – used as the lap shape when available
const KNOWN_LAPS = { 'Victoria Park': [[-0.04178, 51.53722], [-0.04266, 51.53686], [-0.04335, 51.53645], [-0.04381, 51.53626], [-0.04463, 51.53563], [-0.04638, 51.53524], [-0.04728, 51.53502], [-0.04777, 51.53518], [-0.04947, 51.53588], [-0.05014, 51.536], [-0.05062, 51.53599], [-0.05107, 51.53587], [-0.05135, 51.53569], [-0.05156, 51.53529], [-0.05143, 51.53495], [-0.0512, 51.5348], [-0.05039, 51.5345], [-0.04511, 51.5327], [-0.0444, 51.53265], [-0.04385, 51.53275], [-0.0432, 51.53296], [-0.0423, 51.53333], [-0.04222, 51.53346], [-0.04236, 51.53388], [-0.0421, 51.53402], [-0.04179, 51.53407], [-0.04153, 51.53406], [-0.04101, 51.53388], [-0.04082, 51.53388], [-0.03852, 51.53453], [-0.03623, 51.53539], [-0.03447, 51.53641], [-0.033, 51.53694], [-0.03148, 51.53765], [-0.03079, 51.53807], [-0.02976, 51.53895], [-0.02927, 51.53974], [-0.02894, 51.54049], [-0.02906, 51.54098], [-0.02939, 51.54148], [-0.03017, 51.54242], [-0.03054, 51.54277], [-0.03113, 51.54317], [-0.03203, 51.54367], [-0.03261, 51.54395], [-0.03283, 51.54401], [-0.03299, 51.54399], [-0.0353, 51.54255], [-0.03742, 51.54114], [-0.04123, 51.53757], [-0.04152, 51.53737], [-0.04368, 51.5363]] };
function knownLap(p) { // a lap traced on the park's own paths: hand-traced first, then from the green data
  if (KNOWN_LAPS[p.name]) return KNOWN_LAPS[p.name];
  const g = greenG && greenG.parks.find(q => q.loop && q.name === p.name && (!p.c || hav(q.c, p.c) < 2000));
  return g ? g.loop.pts : null;
}
function anchorParks(S, radius, long) {
  const o = [S[1], S[0]];
  return PARKS.filter(p => p[3] >= (long ? 350 : 180) && hav(o, [p[2], p[1]]) < radius).map(p => ({
    name: p[0], c: [p[2], p[1]], r: p[3], size: p[3] * 2, away: hav(o, [p[2], p[1]])
  })).sort((a, b) => long ? (knownLap(b) ? 1 : 0) - (knownLap(a) ? 1 : 0) || b.size - a.size : (a.away - Math.min(a.size, 2000) * 0.5) - (b.away - Math.min(b.size, 2000) * 0.5));
}
const ringLen = R => { let L = 0; for (let i = 1; i < R.length; i++) L += hav(R[i - 1], R[i]); return L; };
function resample(R, n) { // n points evenly spaced along a ring of [lng,lat]
  const L = ringLen(R), out = []; let acc = 0, i = 1;
  for (let k = 0; k < n; k++) {
    const t = k * L / n;
    while (i < R.length - 1 && acc + hav(R[i - 1], R[i]) < t) { acc += hav(R[i - 1], R[i]); i++; }
    const seg = hav(R[i - 1], R[i]) || 1, f = Math.min(1, (t - acc) / seg);
    out.push([R[i - 1][0] + (R[i][0] - R[i - 1][0]) * f, R[i - 1][1] + (R[i][1] - R[i - 1][1]) * f]);
  }
  return out;
}
async function parkOutline(p) { // real park boundary from OpenStreetMap (Nominatim), cached per browser
  const k = 'outline_' + p.name, cached = store.get(k, null);
  if (cached) return cached;
  try {
    const d = await getJSON(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=3&polygon_geojson=1&polygon_threshold=0.00002&countrycodes=gb&q=${encodeURIComponent(p.name + ', ' + CITIES[city].name)}`);
    for (const x of d) {
      const g = x.geojson; if (!g || !/Polygon/.test(g.type)) continue;
      const rings = g.type === 'Polygon' ? [g.coordinates[0]] : g.coordinates.map(pl => pl[0]);
      const R = rings.sort((r1, r2) => ringLen(r2) - ringLen(r1))[0];
      if (hav(R[0], p.c) < p.r * 4 + 500) { store.set(k, R); return R; }
    }
  } catch (e) {}
  return null;
}
function lapPlan(p, outline) { // waypoints just inside the boundary, in order round the park
  const K = knownLap(p);
  if (K) { const step = Math.max(1, Math.round(K.length / 14)); return { wps: K.filter((_, i) => i % step === 0), radius: 60 }; }
  if (outline && outline.length > 4) {
    const c = [outline.reduce((a, q) => a + q[0], 0) / outline.length, outline.reduce((a, q) => a + q[1], 0) / outline.length];
    const n = Math.max(8, Math.min(16, Math.round(ringLen(outline) / 250)));
    return { wps: resample(outline, n).map(q => [c[0] + (q[0] - c[0]) * 0.93, c[1] + (q[1] - c[1]) * 0.93]), radius: 120 };
  }
  if (p.wps && p.wps.length >= 4) return { wps: p.wps, radius: 150 }; // traced from the park's own outline
  const wps = []; for (let k = 0; k < 10; k++) wps.push(destPoint(p.c[1], p.c[0], k * 36, p.r * 0.75));
  return { wps, radius: 200 };
}
function tidy(r, maxSpur) { // strip in-and-back spurs from a finished route and keep its numbers in step
  const before = ringLen(r.coords); if (before < 50) return r;
  const c = maxSpur ? WaymarkPlanner.trimSpurs(r.coords, maxSpur) : removeSpurs(r.coords.slice()), after = ringLen(c);
  if (after < before * 0.995) {
    const k = after / before;
    Object.assign(r, { coords: c, distance: r.distance * k, ascent: r.ascent * k, descent: r.descent * k, turns: Math.round(r.turns * k), trimmed: before - after });
    r.overlap = overlapShare(c);
  }
  return r;
}
function reversals(chain) { // sharp U-turns in a chain of [lng,lat] points, ignoring legs under 200 m
  const pts = [chain[0]]; for (const q of chain.slice(1)) if (hav(pts[pts.length - 1], q) > 200) pts.push(q);
  const brg = (a, b) => Math.atan2((b[0] - a[0]) * Math.cos(rad(a[1])), b[1] - a[1]);
  let n = 0;
  for (let i = 2; i < pts.length; i++) { let d = Math.abs(brg(pts[i - 1], pts[i]) - brg(pts[i - 2], pts[i - 1])); if (d > Math.PI) d = 2 * Math.PI - d; if (d > 2.5) n++; }
  return n;
}
function removeSpurs(c) { // cut "in and back out" detours so the lap is one continuous loop
  const total = ringLen(c), maxSpur = Math.min(900, total * 0.35);
  let changed = true, guard = 0;
  while (changed && guard++ < 60) {
    changed = false;
    outer: for (let i = 0; i < c.length - 2; i++) {
      let len = 0;
      for (let j = i + 1; j < c.length; j++) {
        len += hav(c[j - 1], c[j]);
        if (len > maxSpur) break;
        if (j > i + 1 && len > 15 && hav(c[i], c[j]) < 10) { c.splice(i + 1, j - i); changed = true; break outer; }
      }
    }
  }
  return c;
}
function greenWaypoints(from, to) { // parks and path points roughly on the way, in order
  const dx = to[0] - from[0], dy = to[1] - from[1], L2 = dx * dx + dy * dy || 1e-12, pts = [];
  const consider = q => {
    const t = ((q[0] - from[0]) * dx + (q[1] - from[1]) * dy) / L2;
    if (t < 0.08 || t > 0.92) return;
    if (segDist(q, from, to) < Math.max(300, hav(from, to) * 0.06)) pts.push({ q, t });
  };
  PARKS.forEach(p => consider([p[2], p[1]]));
  CORRIDORS.forEach(c => c.pts.forEach(q => consider([q[1], q[0]])));
  pts.sort((a, b) => a.t - b.t);
  let out = []; for (const x of pts) if (!out.length || hav(out[out.length - 1], x.q) > 600) out.push(x.q);
  out = out.slice(0, 4);
  // keep it natural: drop the furthest-off points until the detour is under 12%
  const est = o => { let p = from, L = 0; for (const q of o) { L += hav(p, q); p = q; } return L + hav(p, to); }, direct = hav(from, to) || 1;
  while (out.length && est(out) / direct > 1.12) { let k = 0; out.forEach((q, i) => { if (segDist(q, from, to) > segDist(out[k], from, to)) k = i; }); out.splice(k, 1); }
  return out;
}

function cumDist(coords) { const out = [0]; for (let i = 1; i < coords.length; i++) out.push(out[i - 1] + hav(coords[i - 1], coords[i])); return out; }

// ---------- formatting ----------
const fmtKm = m => (m / 1000).toFixed(m < 10000 ? 2 : 1);
function parsePace(s) { const m = /^(\d{1,2}):(\d{2})$/.exec((s || '').trim()); return m ? (+m[1]) * 60 + (+m[2]) : 345; }
function fmtTime(sec) { sec = Math.round(sec); const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60); return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m} min`; }
const pct = x => x == null || isNaN(x) ? '–' : Math.round(x * 100) + '%';
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- API (keys live on the server) ----------
const pass = () => String(store.get('pass', '') || '');
let runCtl = null; // AbortController for the search in progress
function apiHeaders() { const h = { 'Content-Type': 'application/json' }; if (pass()) h['X-Waymark-Pass'] = pass(); return h; }
function needPass() { $('#passBox').hidden = false; $('#settings').open = true; renderPass(); return new Error('This Waymark needs a passcode. Enter it in Settings.'); }
async function api(path, opts, what) { // fetch from our own functions, with friendly errors
  let res;
  const headers = apiHeaders();
  if (path === '/claude' && window.WaymarkAccount) { const t = await window.WaymarkAccount.token(); if (t) headers.Authorization = 'Bearer ' + t; }
  try { res = await fetch(API + path, { headers, ...opts, signal: runCtl ? runCtl.signal : undefined }); }
  catch (e) { if (e.name === 'AbortError') throw e; throw new Error(`Could not reach ${what}. Check your connection.`); }
  let data = null; try { data = await res.json(); } catch (e) {}
  if (!res.ok) {
    if (res.status === 401 && data && data.error === 'passcode') throw needPass();
    if (res.status === 401 && data && data.error === 'signin') throw new Error('Sign in to use Ask Claude: open Training plan, then Sign in at the top.');
    if (res.status === 429 && path === '/claude' && data && typeof data.error === 'string') throw new Error(data.error);
    const msg = data && data.error ? (data.error.message || data.error) : 'error ' + res.status;
    const err = new Error(res.status === 429 ? `Too many requests to ${what} just now. Wait a minute and try again.` : `${what[0].toUpperCase() + what.slice(1)}: ${msg}`);
    err.status = res.status; throw err;
  }
  return data;
}
const ors = (path, body) => api('/ors', { method: 'POST', body: JSON.stringify({ path, body }) }, 'the routing service');
function octagon(c, r) { const ring = []; for (let k = 0; k <= 8; k++) { const q = destPoint(c[1], c[0], k * 45, r); ring.push([+q[0].toFixed(6), +q[1].toFixed(6)]); } return ring; }
function baseBody(coords, extra) {
  const options = { avoid_features: ['ferries', 'fords', 'steps'] };
  const polys = state.avoid.flatMap(a => a.polys).concat(darkAvoid());
  if (polys.length) options.avoid_polygons = { type: 'MultiPolygon', coordinates: polys.map(ring => [ring]) };
  return Object.assign({
    coordinates: coords, elevation: true, instructions: true, instructions_format: 'text',
    extra_info: ['waytype', 'surface'], options
  }, extra || {});
}
// Normalise one GeoJSON feature to our route object
function toRoute(f, outback) {
  const p = f.properties;
  let coords = f.geometry.coordinates;
  let distance = p.summary.distance, ascent = p.ascent || 0, descent = p.descent || 0;
  const steps = (p.segments || []).flatMap(s => s.steps || []);
  let turns = steps.filter(s => [0, 1, 2, 3, 7, 9].includes(s.type)).length;
  if (outback) {
    coords = coords.concat(coords.slice(0, -1).reverse());
    distance *= 2; ascent = ascent + descent; descent = ascent; turns *= 2;
  }
  const sum = (name, vals) => {
    const s = (p.extras && p.extras[name] && p.extras[name].summary) || [];
    return s.filter(x => vals.includes(x.value)).reduce((a, x) => a + (x.amount || 0), 0) / 100;
  };
  const roads = [];
  for (const st of steps) {
    const nm = (st.name || '').trim();
    if (!nm || nm === '-' || !st.way_points || st.distance < 40) continue;
    roads.push({ name: nm, dist: st.distance * (outback ? 2 : 1), pts: f.geometry.coordinates.slice(st.way_points[0], st.way_points[1] + 1).map(c => [c[0], c[1]]) });
  }
  // where the route is on paths, cycleways and footways (not roads), for the after-dark check
  const pathCells = new Set(), gc = f.geometry.coordinates, wt = (p.extras && p.extras.waytype && p.extras.waytype.values) || [];
  for (const [i0, i1, v] of wt) if ([4, 5, 6, 7].includes(v)) for (let i = i0 + 1; i <= i1 && i < gc.length; i++) {
    const a = gc[i - 1], b = gc[i], k = Math.max(1, Math.round(hav(a, b) / 15));
    for (let j = 0; j <= k; j++) pathCells.add(pathCell([a[0] + j / k * (b[0] - a[0]), a[1] + j / k * (b[1] - a[1])]));
  }
  return {
    coords, distance, ascent, descent, turns, roads, pathCells,
    main: sum('waytype', [1]),                  // state / main roads
    off: sum('waytype', [4, 6, 7]),             // paths, cycleways, footways (parks, towpaths)
    rough: sum('surface', [10, 11, 12, 15, 16, 17]), // gravel, dirt, ground, sand, woodchips, grass
    overlap: outback ? 0 : overlapShare(coords)
  };
}
async function requestRoute(shape, len, i, seed, bearing0) {
  const s = state.start; // [lat,lng]
  const origin = [s[1], s[0]];
  if (shape === 'loop') {
    const body = baseBody([origin]);
    body.options.round_trip = { length: Math.round(len), points: [3, 4, 5][i % 3] + (len > 20000 ? 1 : 0), seed: seed + i * 7 };
    return tidy(toRoute((await ors('/v2/directions/foot-walking/geojson', body)).features[0], false));
  }
  const bearing = (bearing0 + i * 360 / CANDIDATES) % 360;
  const reach = shape === 'outback' ? len / 2 / 1.3 : len / 1.3;
  const dest = destPoint(s[0], s[1], bearing, reach);
  const data = await ors('/v2/directions/foot-walking/geojson', baseBody([origin, dest]));
  const r = toRoute(data.features[0], shape === 'outback');
  return shape === 'outback' ? r : tidy(r);
}
async function candidate(i, target, seed, bearing0) {
  let len = target, r = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    r = await requestRoute(state.shape, len, i, seed, bearing0);
    const err = (r.distance - target) / target;
    if (Math.abs(err) < 0.06) break;
    len = len * target / r.distance;
  }
  return r;
}
async function fixedFinish() {
  const s = state.start, f = state.finish;
  const body = baseBody([[s[1], s[0]], [f[1], f[0]]]);
  body.alternative_routes = { target_count: 3, share_factor: 0.6, weight_factor: 1.6 };
  const data = await ors('/v2/directions/foot-walking/geojson', body);
  return data.features.map(f => tidy(toRoute(f, false)));
}

// ---------- park loops ----------
async function overpass(q) {
  const hosts = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
  let why = '';
  for (const h of hosts) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 10000);
    try {
      const r = await fetch(h, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ctl.signal });
      if (r.ok) { clearTimeout(t); return await r.json(); }
      why = r.status === 429 ? 'busy' : 'error ' + r.status;
    } catch (e) { why = e.name === 'AbortError' ? 'timed out' : 'unreachable'; }
    clearTimeout(t);
    setStatus('Park finder ' + why + ', trying a backup server…');
  }
  throw new Error(`Park finder (OpenStreetMap) is ${why} right now. Wait a minute and try again, or use a Loop.`);
}
// Park outlines: Nominatim first (same service as place search), Overpass as backup
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function parksFromNominatim(lat, lng, radius) {
  const dLat = radius / 111320, dLng = radius / (111320 * Math.cos(rad(lat)));
  const box = [lng - dLng, lat + dLat, lng + dLng, lat - dLat].map(v => v.toFixed(5)).join(',');
  const out = [];
  for (const term of ['park', 'common']) {
    const u = `https://nominatim.openstreetmap.org/search?format=jsonv2&q=${term}&viewbox=${box}&bounded=1&limit=40&polygon_geojson=1&polygon_threshold=0.00005&countrycodes=gb`;
    const d = await getJSON(u);
    for (const x of d) {
      const g = x.geojson; if (!g || !/Polygon/.test(g.type)) continue;
      if (x.category !== 'leisure' && !/park|common/i.test(x.name || '')) continue;
      const rings = g.type === 'Polygon' ? [g.coordinates[0]] : g.coordinates.map(pl => pl[0]);
      const span = r => Math.hypot(Math.max(...r.map(q => q[0])) - Math.min(...r.map(q => q[0])), Math.max(...r.map(q => q[1])) - Math.min(...r.map(q => q[1])));
      const P = rings.sort((r1, r2) => span(r2) - span(r1))[0];
      out.push({ name: x.name || 'Park', P });
    }
    await sleep(1100); // Nominatim allows one request per second
  }
  return out;
}
async function parksFromOverpass(lat, lng, radius) {
  const q = `[out:json][timeout:15];(way["leisure"~"^(park|common)$"]["name"](around:${Math.round(radius)},${lat},${lng});relation["leisure"~"^(park|common)$"]["name"](around:${Math.round(radius)},${lat},${lng}););out geom;`;
  const data = await overpass(q), out = [];
  for (const el of data.elements || []) {
    let pts = [];
    if (el.type === 'way' && el.geometry) pts = el.geometry;
    else if (el.members) el.members.filter(m => m.role === 'outer' && m.geometry).forEach(m => pts = pts.concat(m.geometry));
    out.push({ name: (el.tags && el.tags.name) || 'Park', P: pts.map(p => [p.lon, p.lat]) });
  }
  return out;
}
async function findParks(lat, lng, radius) {
  let raw = [];
  try { raw = await parksFromNominatim(lat, lng, radius); } catch (e) { raw = []; }
  if (!raw.length) { setStatus('Trying a backup park finder…'); raw = await parksFromOverpass(lat, lng, radius); }
  const parks = [];
  for (const { name, P } of raw) {
    if (!P || P.length < 4) continue;
    const c = [P.reduce((a, p) => a + p[0], 0) / P.length, P.reduce((a, p) => a + p[1], 0) / P.length];
    const lats = P.map(p => p[1]), lngs = P.map(p => p[0]);
    const w = hav([Math.min(...lngs), c[1]], [Math.max(...lngs), c[1]]), h = hav([c[0], Math.min(...lats)], [c[0], Math.max(...lats)]);
    if (Math.hypot(w, h) < 450) continue; // too small for a useful lap
    // 8 waypoints: furthest outline point in each 45° sector, pulled 15% towards the middle
    const bins = Array(8).fill(null);
    for (const p of P) {
      const ang = (Math.atan2(p[1] - c[1], (p[0] - c[0]) * Math.cos(rad(c[1]))) + 2 * Math.PI) % (2 * Math.PI);
      const b = Math.floor(ang / (Math.PI / 4)) % 8, d = hav(c, p);
      if (!bins[b] || d > bins[b].d) bins[b] = { p, d };
    }
    const wps = bins.filter(Boolean).map(({ p }) => [c[0] + (p[0] - c[0]) * 0.85, c[1] + (p[1] - c[1]) * 0.85]);
    if (wps.length < 4 || parks.some(x => x.name === name)) continue;
    parks.push({ name, wps, c, size: Math.hypot(w, h), away: hav([lng, lat], c) });
  }
  if (!parks.length && !raw.length) throw new Error('Could not find any parks nearby. Try again in a minute, or use a Loop.');
  // nearest first, but favour parks big enough for a proper lap
  return parks.sort((a, b) => (a.away - Math.min(a.size, 2000) * 0.5) - (b.away - Math.min(b.size, 2000) * 0.5));
}
function scenicWay(o, d, want, exclude, maxK) { // chain of parks and canal/river stretches from o to d totalling about `want` metres
  const els = anchorElements([o[1], o[0]], Math.max(want * 0.8, hav(o, d) + 2000)).filter(e => e.name !== exclude);
  if (!els.length) return null;
  const dx = d[0] - o[0], dy = d[1] - o[1], L2 = dx * dx + dy * dy || 1e-12, tOf = q => ((q[0] - o[0]) * dx + (q[1] - o[1]) * dy) / L2;
  const conv = e => e.pts.map(q => [q[1], q[0]]);
  let best = null;
  for (let t = 0; t < 800; t++) {
    const k = 1 + Math.floor(Math.random() * (maxK || 3)), pick = [];
    for (let n = 0; n < k * 3 && pick.length < k; n++) { const e = els[Math.floor(Math.random() * els.length)]; if (!pick.some(x => x.name === e.name)) pick.push(e); }
    pick.sort((a, b) => tOf(conv(a)[0]) - tOf(conv(b)[0]));
    let prev = o, est = 0, credit = 0; const way = [];
    for (const e of pick) {
      let pts = conv(e); if (pts.length > 1 && hav(prev, pts[pts.length - 1]) < hav(prev, pts[0])) pts = pts.reverse();
      est += hav(prev, pts[0]) * 1.3 + e.len * 1.05; credit += e.credit; way.push(...pts); prev = pts[pts.length - 1];
    }
    est += hav(prev, d) * 1.3;
    const err = Math.abs(est - want) / want; if (err > 0.15) continue;
    const sc = credit / want - err * 2;
    if (!best || sc > best.sc) best = { way, sc, names: [...new Set(pick.map(e => e.name))] };
  }
  return best;
}
async function greenLeg(a, b, scenicWant, exclude, maxK) { // walking route a->b ([lng,lat]) through green places on the way
  const path = '/v2/directions/foot-walking/geojson';
  let pts = null, names = null;
  if (scenicWant) { const sw = scenicWay(a, b, scenicWant, exclude, maxK); if (sw) { pts = [a, ...sw.way, b]; names = sw.names; } }
  if (!pts) pts = [a, ...greenWaypoints(a, b), b];
  const body = baseBody(pts); body.radiuses = pts.map(() => 350);
  let r;
  try { r = toRoute((await ors(path, body)).features[0], false); }
  catch (e) { r = toRoute((await ors(path, baseBody([a, b]))).features[0], false); names = null; }
  r.coords = removeSpurs(r.coords); r.via = names;
  return r;
}
const reverseLeg = r => ({ ...r, coords: r.coords.slice().reverse(), ascent: r.descent, descent: r.ascent });
async function parkCandidate(p, target, finishAtPark, outline, scenic) {
  const path = '/v2/directions/foot-walking/geojson', plan = lapPlan(p, outline);
  let wps = plan.wps.slice(), lapF = null;
  for (let tries = 0; tries < 3 && !lapF; tries++) {
    const pts = [...wps, wps[0]], body = baseBody(pts);
    body.radiuses = pts.map(() => plan.radius);
    try { lapF = (await ors(path, body)).features[0]; }
    catch (e) {
      const m = /coordinate (\d+)/.exec(e.message || '');
      if (e.name === 'AbortError') throw e;
      if (!m || wps.length <= 5) throw new Error(`${p.name}: could not map a lap (${e.message.replace(/^The routing service: /, '')})`);
      wps.splice(+m[1] % wps.length, 1);
    }
  }
  if (!lapF) throw new Error(`${p.name}: could not map a lap`);
  const lap = toRoute(lapF, false), raw = ringLen(lap.coords);
  let lc = removeSpurs(lap.coords.slice());
  // start the lap at the point nearest your start, so you join it directly
  const origin = [state.start[1], state.start[0]];
  let k = 0; lc.forEach((q, i) => { if (hav(q, origin) < hav(lc[k], origin)) k = i; });
  lc = lc.slice(k).concat(lc.slice(1, k + 1));
  const ratio = ringLen(lc) / (raw || 1);
  Object.assign(lap, { coords: lc, distance: lap.distance * ratio, ascent: lap.ascent * ratio, descent: lap.descent * ratio, turns: Math.round(lap.turns * ratio) });
  const ls = lc[0], empty = { coords: [ls], distance: 0, ascent: 0, descent: 0, main: 0, off: 0, rough: 0, turns: 0, roads: [] };
  const lsP = [ls[0], ls[1]], far = hav(origin, ls) > 60;
  // scenic: about 40% of the run spent getting there via canals, rivers and parks (long runs only)
  const want = scenic && target >= 15000 ? target * 0.4 : 0;
  const ap = far ? await greenLeg(origin, lsP, want > hav(origin, ls) * 1.5 ? want : 0, p.name) : empty;
  let back = empty;
  if (!finishAtPark && far) back = ap.via ? await greenLeg(lsP, origin, 0, p.name) : reverseLeg(ap); // scenic way there, direct way back
  if (!(lap.distance > 200)) throw new Error(`${p.name}: the lap came out too short to use`);
  const laps = Math.min(40, Math.max(1, Math.round((target - ap.distance - back.distance) / lap.distance)));
  let coords = ap.coords.slice();
  for (let n = 0; n < laps; n++) coords = coords.concat(lap.coords.slice(1));
  if (!finishAtPark) coords = coords.concat(back.coords.slice(1));
  const distance = ap.distance + back.distance + laps * lap.distance;
  const mix = key => (ap.distance * ap[key] + back.distance * back[key] + laps * lap.distance * lap[key]) / distance;
  return {
    coords, distance, ascent: ap.ascent + back.ascent + laps * lap.ascent, descent: ap.descent + back.descent + laps * lap.descent,
    turns: ap.turns + back.turns + laps * lap.turns, main: mix('main'), off: mix('off'), rough: mix('rough'), overlap: 0, via: ap.via,
    roads: [...(ap.roads || []), ...(back.roads || []), ...(lap.roads || []).map(x => ({ ...x, dist: x.dist * laps }))],
    park: { name: p.name, lap: lap.distance, laps, approach: ap.distance, back: back.distance, finish: finishAtPark, scenic: !!ap.via, traced: !!knownLap(p) || !!outline }
  };
}

// ---------- meet a friend ----------
function meetEnds() { // [lng,lat] of you, friend and the shared finish
  const A = [state.start[1], state.start[0]], B = [state.friend[1], state.friend[0]];
  const F = state.meetEnd === 'friend' ? B : state.meetEnd === 'custom' && state.meetFinish ? [state.meetFinish[1], state.meetFinish[0]] : A;
  return { A, B, F };
}
// Fair green meeting spots: points along towpaths, river paths and park laps that are about the same
// distance from both of you and not far for either, each with a good run starting there.
function meetSpots(n) {
  const { A, B } = meetEnds(), gap = hav(A, B), T = state.dist * 1000;
  const mid = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2], maxR = Math.max(1500, gap * 0.7);
  const cands = [];
  const sample = (pts, name, kind) => {
    let acc = 250;
    for (let i = 1; i < pts.length; i++) {
      acc += hav(pts[i - 1], pts[i]); if (acc < 250) continue; acc = 0;
      const q = pts[i]; if (hav(q, mid) > maxR) continue;
      const da = hav(A, q), db = hav(B, q);
      cands.push({ name, pt: q, kind, da, db, score: Math.max(da, db) + 0.8 * Math.abs(da - db) });
    }
  };
  greenG.spines.forEach(s => { if (s.len > 800) sample(s.pts, s.name, 'path'); });
  greenG.parks.forEach(p => { if (p.loop && hav(p.c, mid) < maxR + 2000) sample(p.loop.pts, p.name, 'park'); });
  cands.sort((x, y) => x.score - y.score);
  const base = nm => nm.replace(/ (towpath|path)$/i, ''), out = [];
  for (const c of cands) {
    if (out.some(o => base(o.name) === base(c.name) || hav(o.pt, c.pt) < 1000)) continue;
    const plans = WaymarkPlanner.plan(greenG, c.pt, T, { max: 2 });
    if (!plans.length) continue; // no good run from here
    out.push({ ...c, plan: plans[0] });
    if (out.length >= n) break;
  }
  return { spots: out, gap };
}
async function meetCandidate(spot) {
  const { A, B } = meetEnds(), T = state.dist * 1000, P = spot.pt;
  const plan = spot.plan || (greenG && WaymarkPlanner.plan(greenG, P, T, { max: 1 })[0]);
  const legTo = from => ors('/v2/directions/foot-walking/geojson', baseBody([from, P])).then(d => toRoute(d.features[0], false));
  const loop = plan ? spineCandidate(plan, P) : (async () => { // no green plan from a tapped spot: a round trip from there
    const body = baseBody([P]); body.options.round_trip = { length: Math.round(T), points: 4, seed: Math.floor(Math.random() * 1000) };
    return tidy(toRoute((await ors('/v2/directions/foot-walking/geojson', body)).features[0], false));
  })();
  const [la, lb, run] = await Promise.all([legTo(A), legTo(B), loop]);
  const atSpot = (/(path|towpath|walk|way|trail|greenway|canal|river)$/i.test(spot.name) ? 'on ' : 'at ') + spot.name;
  return Object.assign(run, {
    legs: { you: la.coords, friend: lb.coords, together: run.coords },
    meet: { name: spot.name, where: atSpot, you: la.distance, friend: lb.distance, together: run.distance, finishName: 'the meeting point', mode: state.meetMode }
  });
}
let spotCache = { key: '', spots: [] };
function meetSpotsCached() {
  if (!greenG || !state.start || !state.friend) return [];
  const key = [state.start, state.friend, state.dist].join('|');
  if (spotCache.key !== key) spotCache = { key, spots: meetSpots(5).spots };
  return spotCache.spots;
}
const MEET_MODES = { suggest: 'Suggest a spot', tap: 'Tap the map' };
function renderMeet() {
  if (!MEET_MODES[state.meetMode]) state.meetMode = 'suggest'; // older saved choices
  $('#friendTxt').textContent = state.friend ? `Friend's start set (${state.friend[0].toFixed(3)}, ${state.friend[1].toFixed(3)})` : "No friend's start yet.";
  renderSeg($('#meetModes'), MEET_MODES, state.meetMode, k => {
    state.meetMode = k; store.set('meetMode', k); state.meetAt = null;
    if (k === 'tap') { state.picking = 'meet'; setStatus('Tap the map where you want to meet.'); }
    renderMeet(); drawMarkers();
  });
  const opts = {};
  if (state.meetMode === 'suggest' && state.start && state.friend && greenG) { opts.any = 'Best for both'; meetSpotsCached().forEach(x => { opts['p:' + x.name] = x.name; }); }
  if (state.meetAt) opts['p:' + state.meetAt.name] = state.meetAt.name;
  renderSeg($('#meetOpts'), opts, state.meetAt ? 'p:' + state.meetAt.name : 'any', k => {
    if (k === 'any') state.meetAt = null;
    else { const x = meetSpotsCached().find(o => o.name === k.slice(2)); if (x) state.meetAt = x; }
    renderMeet(); drawMarkers();
  });
  if (state.meetMode === 'suggest' && state.start && state.friend && greenG && Object.keys(opts).length <= 1) $('#meetOpts').innerHTML = '<p class="sub" style="margin:0">No green spots between you. Tap the map instead.</p>';
  if (state.meetMode === 'suggest' && !greenG && state.friend) greenData().then(renderMeet).catch(() => {});
  const bits = [];
  if (state.meetAt) bits.push(`Meeting ${/(path|towpath|walk|way|trail|greenway|canal|river)$/i.test(state.meetAt.name) ? 'on' : 'at'} ${state.meetAt.name}.`);
  else if (state.meetMode === 'suggest') bits.push('Suggests green spots that are fair for both of you, each with a good run from there.');
  $('#meetTxt').textContent = bits.join(' ');
}
function setFriend(p, label) { state.friend = p; store.set('friend', p); state.meetAt = null; renderMeet(); drawMarkers(); setStatus(`Friend's start: ${label}`); }
function setMeetFinish(p, label) { state.meetFinish = p; store.set('meetFinish', p); state.meetEnd = 'custom'; store.set('meetEnd', 'custom'); renderMeet(); drawMarkers(); setStatus(`Finish: ${label}`); }

// ---------- workouts ----------
const WK_PACE = { mp: { name: 'Marathon', off: -45 }, thr: { name: 'Threshold', off: -70 }, k10: { name: '10K', off: -85 }, k5: { name: '5K', off: -100 } };
const WK_PRESETS = {
  mp: { name: 'Marathon pace 3×2 km', warm: 2, reps: 3, rep: 2, rec: 0.5, cool: 2, pace: 'mp' },
  tempo: { name: 'Tempo 6 km', warm: 2, reps: 1, rep: 6, rec: 0, cool: 2, pace: 'thr' },
  ints: { name: 'Intervals 6×1 km', warm: 2, reps: 6, rep: 1, rec: 0.4, cool: 2, pace: 'k10' },
  lrmp: { name: 'Long run, MP finish', warm: 14, reps: 1, rep: 8, rec: 0, cool: 1, pace: 'mp' }
};
const wkOn = () => !!(state.workout && state.workout.on);
const r1 = x => Math.round(x * 10) / 10;
const wkTotal = w => r1(w.warm + w.reps * w.rep + Math.max(0, w.reps - 1) * w.rec + w.cool);
const wkPaceSec = w => parsePace(store.get('pace', '5:45')) + WK_PACE[w.pace || 'mp'].off;
const fmtPace = sec => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}/km`;
function wkSections(w) { // the session as distance bands along the route, in metres
  const out = []; let x = 0;
  const push = (len, kind, label) => { if (len > 0) out.push({ from: x, to: x + len * 1000, kind, label }); x += len * 1000; };
  push(w.warm, 'easy', 'Warm-up');
  for (let i = 0; i < w.reps; i++) { push(w.rep, 'effort', w.reps > 1 ? `Rep ${i + 1}` : 'Effort'); if (i < w.reps - 1) push(w.rec, 'easy', 'Recovery'); }
  push(w.cool, 'easy', 'Cool-down');
  return out;
}
function wkText(w) { // returns HTML: every value is a number or escaped
  w = cleanWorkout(w); const bits = [];
  if (w.warm) bits.push(`${w.warm} km warm-up`);
  bits.push(`<b>${w.reps > 1 ? w.reps + ' × ' : ''}${w.rep} km at ${esc(fmtPace(wkPaceSec(w)))}</b> (${esc(WK_PACE[w.pace].name)})`);
  if (w.reps > 1 && w.rec) bits.push(`${w.rec} km jogs`);
  if (w.cool) bits.push(`${w.cool} km cool-down`);
  return bits.join(' · ');
}
function fitWorkout() { // when the distance changes, warm-up and cool-down absorb the difference
  const w = state.workout; if (!wkOn()) return;
  let diff = state.dist - wkTotal(w);
  w.warm = r1(Math.max(0.5, w.warm + diff / 2)); diff = state.dist - wkTotal(w);
  w.cool = r1(Math.max(0.5, w.cool + diff));
  store.set('workout', w); renderWorkout();
}
function setWorkout(w) { state.workout = w; store.set('workout', w); if (wkOn()) setDist(wkTotal(w)); renderWorkout(); }
function renderWorkout() {
  const w = state.workout;
  renderSeg($('#wkOn'), { off: 'No workout', on: 'Add a workout' }, wkOn() ? 'on' : 'off', k => {
    if (k === 'on') setWorkout({ ...(state.workout || WK_PRESETS.mp), on: true }); else setWorkout({ ...(state.workout || WK_PRESETS.mp), on: false });
  });
  $('#wkBox').hidden = !wkOn(); if (!wkOn()) return;
  renderSeg($('#wkPresets'), Object.fromEntries(Object.entries(WK_PRESETS).map(([k, v]) => [k, v.name])), '', k => setWorkout({ ...WK_PRESETS[k], on: true }));
  [['#wkWarm', 'warm'], ['#wkReps', 'reps'], ['#wkRep', 'rep'], ['#wkRec', 'rec'], ['#wkCool', 'cool']].forEach(([id, f]) => { if (document.activeElement !== $(id)) $(id).value = w[f]; });
  renderSeg($('#wkPace'), Object.fromEntries(Object.entries(WK_PACE).map(([k, v]) => [k, `${v.name} ${fmtPace(parsePace(store.get('pace', '5:45')) + v.off)}`])), w.pace, k => setWorkout({ ...w, pace: k }));
  const effort = w.reps * w.rep;
  $('#wkSum').innerHTML = `Total <b>${wkTotal(w)} km</b> (sets your distance) · ${effort} km of effort. The hard parts go on the flattest stretches with the fewest turns.`;
}
function readWorkoutInputs() {
  const n = (id, min, max, dp) => { let v = parseFloat($(id).value); if (isNaN(v)) v = min; v = Math.min(max, Math.max(min, v)); return dp ? r1(v) : Math.round(v); };
  setWorkout({ ...state.workout, warm: n('#wkWarm', 0, 30, 1), reps: n('#wkReps', 1, 20, 0), rep: n('#wkRep', 0.2, 30, 1), rec: n('#wkRec', 0, 5, 1), cool: n('#wkCool', 0, 30, 1), on: true });
}
function sliceDist(coords, total, from, to) { // part of a route between two distances (metres)
  const cd = cumDist(coords), scale = total / (cd[cd.length - 1] || 1), out = [];
  for (let i = 0; i < coords.length; i++) { const d = cd[i] * scale; if (d >= from && d <= to) out.push(coords[i]); }
  return out;
}
function effortStats(r, w) { // climb and sharp turns inside the hard parts of the session
  const brg = (a, b) => Math.atan2((b[0] - a[0]) * Math.cos(rad(a[1])), b[1] - a[1]);
  let climb = 0, turns = 0, len = 0;
  for (const sct of wkSections(w).filter(x => x.kind === 'effort')) {
    const seg = sliceDist(r.coords, r.distance, sct.from, sct.to); if (seg.length < 2) continue;
    len += sct.to - sct.from;
    for (let k = 1; k < seg.length; k++) if (seg[k][2] != null && seg[k - 1][2] != null && seg[k][2] > seg[k - 1][2]) climb += seg[k][2] - seg[k - 1][2];
    const pts = [seg[0]]; let acc = 0;
    for (let k = 1; k < seg.length; k++) { acc += hav(seg[k - 1], seg[k]); if (acc >= 40) { pts.push(seg[k]); acc = 0; } }
    for (let k = 2; k < pts.length; k++) { let d = Math.abs(brg(pts[k - 1], pts[k]) - brg(pts[k - 2], pts[k - 1])); if (d > Math.PI) d = 2 * Math.PI - d; if (d > 1.0) turns++; }
  }
  const km = len / 1000 || 1;
  return { climb, turns, climbKm: climb / km, turnsKm: turns / km };
}
function routeTime(r, easy) {
  const t = TYPES[r.type] || TYPES.easy;
  if (!r.workout || !r.workout.on) return r.distance / 1000 * (easy + t.pace);
  const w = r.workout, eff = w.reps * w.rep, rest = Math.max(0, r.distance / 1000 - eff);
  return rest * (easy + 20) + eff * wkPaceSec(w);
}

// ---------- scoring ----------
function zigzags(coords) { // sharp turn-backs per km, sampled every ~60 m
  if (!coords || coords.length < 3) return 0;
  const pts = [coords[0]]; let acc = 0;
  for (let i = 1; i < coords.length; i++) { acc += hav(coords[i - 1], coords[i]); if (acc >= 60) { pts.push(coords[i]); acc = 0; } }
  const brg = (a, b) => Math.atan2((b[0] - a[0]) * Math.cos(rad(a[1])), b[1] - a[1]);
  let n = 0;
  for (let i = 2; i < pts.length; i++) { let d = Math.abs(brg(pts[i - 1], pts[i]) - brg(pts[i - 2], pts[i - 1])); if (d > Math.PI) d = 2 * Math.PI - d; if (d > 2.4) n++; }
  const km = ringLen(coords) / 1000; return km ? n / km : 0;
}
function score(r, target) {
  const t = TYPES[state.type], w = t.w, km = r.distance / 1000;
  const climb = r.ascent / km, turnsKm = r.turns / km, distErr = Math.abs(r.distance - target) / target;
  const fixed = state.shape === 'oneway' && state.finish;
  r.penalty = w.climb * climb + w.main * r.main + w.off * r.off + w.overlap * r.overlap * (r.plan && /park|out-back/.test(r.plan.kind) ? 0.3 : 1) +
    (fixed ? 0 : w.dist * distErr) + w.turns * turnsKm + w.rough * r.rough;
  r.green = greenShare(r.coords);
  if (greenG && (state.shape === 'loop' || state.shape === 'outback' || state.shape === 'meet')) { // "would someone run this?"
    const kind = r.plan ? r.plan.kind : state.shape === 'outback' ? 'out-back' : 'loop', laps = r.plan && r.plan.laps;
    r.nat = WaymarkPlanner.metrics(greenG, r.coords, kind); r.green = r.nat.green; // traced green data beats the hand list
    r.natural = WaymarkPlanner.isNatural(r.nat, kind, laps);
    r.penalty += 0.25 * WaymarkPlanner.naturalPenalty(r.nat, kind, laps) + (r.natural ? 0 : 40);
  }
  if (r.park && r.park.laps > 5) r.penalty += (r.park.laps - 5) * 10; // too many laps gets dull
  r.penalty += state.tweak.climb * climb - state.tweak.green * r.green;
  if (state.bias) { // when adjusting, stay close to the route being adjusted
    const mine = cells(r.coords); let n = 0; for (const k of mine) if (state.bias.cells.has(k)) n++;
    r.penalty -= state.bias.w * (n / (mine.size || 1));
  }
  if (r.park && r.park.traced === false) r.penalty += 15;
  if (r.meet) r.penalty += 150 * Math.abs(r.meet.you - r.meet.friend) / target + 60 * Math.max(r.meet.you, r.meet.friend) / target; // fair, and not far for either
  if (state.dark) {
    const d = darkness(r);
    if (d) { r.darkShare = d.dark; r.shut = d.shut; r.penalty += 160 * d.dark + (d.shut ? 300 : 0); }
    r.penalty -= 0.5 * w.main * r.main; // busy, lit main roads are fine after dark
  } else r.penalty -= GREEN_W[state.greenPref] * r.green;
  r.zig = zigzags(r.coords);
  r.penalty += 3 * (r.nat ? 4 * r.nat.sharpPerKm : turnsKm); // fewer turns reads as a more natural route (geometric turns when known: router steps count every path junction)
  const race = raceOn() ? state.course : '';
  if (race) r.penalty += WaymarkRaces.mismatch(race, { climb, green: r.green, rough: r.rough, sharp: r.nat ? r.nat.sharpPerKm : turnsKm / 2 });
  if (wkOn()) { r.wk = effortStats(r, state.workout); r.penalty += 8 * r.wk.climbKm + 6 * r.wk.turnsKm; }
  r.penalty += (12 + 10 * state.tweak.simple) * r.zig + state.tweak.simple * 3 * turnsKm;

  r.climb = climb; r.distErr = distErr;
  const why = [];
  if (race) why.push(WaymarkRaces.why(race, { climb }));
  if (r.wk) why.push(`hard parts: ${Math.round(r.wk.climb)} m climb, ${r.wk.turnsKm.toFixed(1)} sharp turns per km`);
  if (r.meet) { const d = Math.abs(r.meet.you - r.meet.friend); why.push(d < 400 ? 'about the same distance for you both to get there' : `${fmtKm(d)} km further for ${r.meet.you > r.meet.friend ? 'you' : 'your friend'} to get there`); }
  const sim = similarTo(r); if (sim) why.push(`like your “${sim.name}” (${pct(sim.share)} shared)`);
  if (r.plan) why.push(r.plan.text); else if (r.via && r.via.length) why.push('via ' + r.via.join(', '));
  if (state.dark && r.darkShare != null) { why.push(r.darkShare < 0.03 ? '☾ lit streets all the way' : `☾ ${pct(1 - r.darkShare)} on lit streets or paths`); if (r.shut) why.push(`goes through ${r.shut}, which shuts at dusk`); }
  else if (r.green >= 0.2) why.push(`${pct(r.green)} in parks or by water`);
  if (r.off >= 0.25 && r.green < 0.2) why.push(`${pct(r.off)} on footpaths`);
  if (state.type === 'hills') why.push(`${Math.round(r.ascent)} m of climbing`);
  else if (race) {} // the race note already says how hilly it is
  else if (climb < 3) why.push('very flat'); else if (climb > 8) why.push('hilly for ' + CITIES[city].name);
  if (r.main < 0.1) why.push('few main roads'); else if (r.main > 0.3) why.push(`${pct(r.main)} on main roads`);
  if (r.nat) { if (state.type === 'tempo' || r.nat.sharpPerKm > 2) why.push(`${r.nat.sharpPerKm.toFixed(1)} sharp turns per km`); } // path junctions aren't turns
  else if (state.type === 'tempo' || turnsKm > 4.5) why.push(`${turnsKm.toFixed(1)} turns per km`);
  if (r.overlap > 0.15 && !(r.plan && /park|out-back/.test(r.plan.kind))) why.push(`${pct(r.overlap)} repeated ground`); // laps and out-and-backs repeat on purpose
  if (r.zig * km >= 3 && !r.park) why.push(`${Math.round(r.zig * km)} sharp turn-backs`);
  if (r.rough > 0.1) why.push(`${pct(r.rough)} unpaved`);
  if (!fixed && distErr > 0.06) why.push(`${fmtKm(Math.abs(r.distance - target))} km ${r.distance > target ? 'over' : 'under'}`);
  r.why = why;
  return r;
}

// ---------- map ----------
let map = null, startMk = null, finishMk = null, friendMk = null, lines = [], avoidLayers = [];
function initMap() {
  if (!window.L) { setStatus('Map library failed to load. Check your connection.', true); return; }
  map = L.map('map', { zoomControl: true }).setView(state.start || LONDON, state.start ? 14 : 11);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' }).addTo(map);
  map.on('click', e => {
    const p = [e.latlng.lat, e.latlng.lng];
    if (state.picking === 'finish') { state.finish = p; state.picking = 'start'; drawMarkers(); renderFinish(); }
    else if (state.picking === 'friend') { state.picking = 'start'; setFriend(p, 'map point'); }
    else if (state.picking === 'meet') { state.picking = 'start'; state.meetAt = { name: 'your chosen spot', pt: [p[1], p[0]], kind: 'park' }; renderMeet(); drawMarkers(); setStatus('Meeting point set. Press Find routes.'); }
    else if (state.picking === 'mfinish') { state.picking = 'start'; setMeetFinish(p, 'map point'); }
    else if (state.picking === 'via') { state.picking = 'start'; addVia({ name: 'Your point ' + (state.vias.filter(v => v.kind === 'point').length + 1), pts: [p], len: 0, credit: 0, kind: 'point' }); }
    else if (state.picking === 'avoid') { state.picking = 'start'; addAvoid({ label: 'Spot you tapped', show: [p], polys: [octagon([p[1], p[0]], 70)] }, 'Avoiding the spot you tapped'); }
    else setStart(p, 'Map point');
  });
  drawMarkers();
}
function drawMarkers() {
  if (!map) return;
  if (startMk) startMk.remove(); if (finishMk) finishMk.remove();
  if (state.start) startMk = L.circleMarker(state.start, { radius: 9, color: '#fff', weight: 3, fillColor: '#163d7a', fillOpacity: 1 }).addTo(map).bindTooltip('Start');
  if (friendMk) friendMk.remove(); friendMk = null;
  if (state.friend && state.shape === 'meet') friendMk = L.circleMarker(state.friend, { radius: 9, color: '#fff', weight: 3, fillColor: '#8e44ad', fillOpacity: 1 }).addTo(map).bindTooltip("Friend's start");
  if (state.finish) finishMk = L.circleMarker(state.finish, { radius: 9, color: '#fff', weight: 3, fillColor: '#2f80ed', fillOpacity: 1 }).addTo(map).bindTooltip('Finish');
  avoidLayers.forEach(l => l.remove()); avoidLayers = [];
  state.avoid.forEach(a => a.show.length > 1
    ? avoidLayers.push(L.polyline(a.show, { color: '#d64550', weight: 7, opacity: .55, dashArray: '6 8' }).addTo(map))
    : avoidLayers.push(L.circle(a.show[0], { radius: 70, color: '#d64550', weight: 2, fillOpacity: .2 }).addTo(map)));
  if (false) avoidLayers.push(L.circleMarker(state.meetFinish, { radius: 9, color: '#fff', weight: 3, fillColor: '#2f80ed', fillOpacity: 1 }).addTo(map).bindTooltip('Finish together'));
  if (state.meetAt && state.shape === 'meet') avoidLayers.push(L.circleMarker([state.meetAt.pt[1], state.meetAt.pt[0]], { radius: 10, color: '#fff', weight: 3, fillColor: '#f2b705', fillOpacity: 1 }).addTo(map).bindTooltip('Meet here'));
  state.vias.forEach(v => v.pts.length > 1
    ? avoidLayers.push(L.polyline(v.pts, { color: '#2f80ed', weight: 8, opacity: .5, dashArray: '2 10' }).addTo(map))
    : avoidLayers.push(L.circleMarker(v.pts[0], { radius: 8, color: '#fff', weight: 3, fillColor: '#2f80ed', fillOpacity: 1 }).addTo(map)));
  $('#maphint').textContent = state.picking === 'friend' ? "Tap your friend's start" : state.picking === 'meet' ? 'Tap where you want to meet' : state.picking === 'mfinish' ? 'Tap where you finish together' : state.picking === 'via' ? 'Tap the spot to run through' : state.picking === 'avoid' ? 'Tap the spot to avoid' : state.picking === 'finish' ? 'Tap the map to set your finish' : state.start ? 'Tap the map to move your start' : 'Tap the map to set your start';
}
function setStart(p, label) {
  setStatus('');
  if (!useCity(p)) setStatus('Waymark covers London and Manchester. Routes elsewhere will be refused, sorry.', true);
  state.start = p; store.set('start', p);
  $('#startTxt').textContent = `Start: ${label} (${p[0].toFixed(4)}, ${p[1].toFixed(4)})`;
  drawMarkers(); if (map) map.setView(p, Math.max(map.getZoom(), 14));
  renderDark(); renderNearby();
}
const ll0 = c => [c[1], c[0]];
function drawRoutes() {
  lines.forEach(l => l.remove()); lines = [];
  if (!map) return;
  const L0 = list();
  if (state.view === 'find') L0.forEach((r, i) => {
    if (i === state.sel) return;
    lines.push(L.polyline(r.coords.map(c => [c[1], c[0]]), { color: '#163d7a', weight: 4, opacity: .45 }).addTo(map).on('click', () => select(i)));
  });
  const r = L0[state.sel];
  if (r && r.legs) { // meet-up: your leg, friend's leg, then together
    const all = [];
    [['friend', '#8e44ad'], ['you', '#2f80ed'], ['together', '#163d7a']].forEach(([k, col]) => {
      const ll = r.legs[k].map(c => [c[1], c[0]]); all.push(...ll);
      lines.push(L.polyline(ll, { color: '#fff', weight: 9, opacity: .9 }).addTo(map));
      lines.push(L.polyline(ll, { color: col, weight: 5, dashArray: k === 'together' || !(r.meet && r.meet.where) ? null : '2 9' }).addTo(map)); // getting there is dotted
    });
    lines.push(L.circleMarker(ll0(r.legs.together[0]), { radius: 9, color: '#fff', weight: 3, fillColor: '#f2b705', fillOpacity: 1 }).addTo(map).bindTooltip('Meet here: ' + r.meet.name));
    map.fitBounds(L.latLngBounds(all), { padding: [24, 24] });
  } else if (r) {
    const ll = r.coords.map(c => [c[1], c[0]]);
    lines.push(L.polyline(ll, { color: '#fff', weight: 9, opacity: .9 }).addTo(map));
    lines.push(L.polyline(ll, { color: '#2f80ed', weight: 5 }).addTo(map));
    if (r.workout && r.workout.on) wkSections(r.workout).filter(x => x.kind === 'effort').forEach(sct => {
      const seg = sliceDist(r.coords, r.distance, sct.from, sct.to).map(ll0); if (seg.length < 2) return;
      lines.push(L.polyline(seg, { color: '#f2b705', weight: 7 }).addTo(map).bindTooltip(sct.label));
      lines.push(L.circleMarker(seg[0], { radius: 6, color: '#fff', weight: 2, fillColor: '#f2b705', fillOpacity: 1 }).addTo(map).bindTooltip(sct.label + ' starts'));
    });
    map.fitBounds(L.latLngBounds(ll), { padding: [24, 24] });
  }
  drawMarkers();
}

// ---------- UI ----------
function setStatus(t, err) { const s = $('#status'); s.textContent = t; s.classList.toggle('err', !!err); }
function renderSeg(el, opts, cur, onPick) {
  el.innerHTML = Object.entries(opts).map(([k, v]) => `<button type="button" data-k="${k}" aria-pressed="${k === cur}">${esc(typeof v === 'string' ? v : v.name)}</button>`).join('');
  el.querySelectorAll('button').forEach(b => b.onclick = () => onPick(b.dataset.k));
}
function renderTypes() { renderSeg($('#types'), TYPES, state.type, k => { state.type = k; store.set('type', k); renderTypes(); renderCourse(); if (k === 'hills') renderNearby(); }); $('#typeDesc').textContent = TYPES[state.type].desc; }
// Race practice: steer routes towards the terrain of the runner's race (not for hill or recovery runs).
const raceOn = () => !!(state.course && window.WaymarkRaces && WaymarkRaces.RACES[state.course] && !['hills', 'recovery'].includes(state.type));
function renderCourse() {
  const R = window.WaymarkRaces; if (!R) return;
  const sel = $('#course'), groups = { London: [], Manchester: [], '': [] };
  for (const [k, r] of Object.entries(R.RACES)) groups[r.city].push(`<option value="${k}"${k === state.course ? ' selected' : ''}>${esc(r.name)}</option>`);
  sel.innerHTML = `<option value="">No race</option><optgroup label="London">${groups.London.join('')}</optgroup><optgroup label="Manchester">${groups.Manchester.join('')}</optgroup><optgroup label="Any race">${groups[''].join('')}</optgroup>`;
  const r = R.RACES[state.course];
  $('#courseTxt').textContent = r ? `Looking for ${R.words(r.climb)} routes${r.surface === 'road' ? ' on roads and paved paths' : r.surface === 'park' ? ' through parks' : ''}${r.turns === 'few' ? ' with few sharp turns' : ''}, like the ${r.name.replace(/^An? |^The /, '')} (${r.note}).${['hills', 'recovery'].includes(state.type) ? ' Not used for ' + TYPES[state.type].name.toLowerCase() + ' runs.' : ''}` : "Routes near you with hills and surfaces like your race's course.";
}
$('#course').onchange = e => { state.course = e.target.value; store.set('course', state.course); renderCourse(); window.waymarkHit && state.course && waymarkHit('race_practice'); };
function renderGreens() { renderSeg($('#greens'), GREEN_LBL, state.greenPref, k => { state.greenPref = k; store.set('green', k); renderGreens(); }); }
function renderShapes() {
  renderSeg($('#shapes'), SHAPES, state.shape, k => { state.shape = k; store.set('shape', k); renderShapes(); const m = document.querySelector('.app').dataset.mode; if ((m === 'meet' || m === 'parks') && k !== m) setMode(k === 'meet' || k === 'parks' ? k : ''); else if (k === 'meet' || k === 'parks') setMode(k); });
  $('#finishRow').hidden = state.shape !== 'oneway'; renderFinish();
  $('#shapeDesc').textContent = SHAPE_DESC[state.shape] || '';
  $('#parkRow').hidden = state.shape !== 'parks';
  renderSeg($('#parkEnds'), { home: 'Back to start', park: 'Finish at the park' }, state.parkEnd, k => { state.parkEnd = k; store.set('parkEnd', k); renderShapes(); });
  renderSeg($('#scenics'), { on: 'Scenic way there (15 km+)', off: 'Direct way there' }, state.scenic, k => { state.scenic = k; store.set('scenic', k); renderShapes(); });
  $('#meetRow').hidden = state.shape !== 'meet';
  if (state.shape === 'meet') renderMeet();
}
function renderFinish() {
  $('#finishTxt').textContent = state.finish ? `Finish set (${state.finish[0].toFixed(4)}, ${state.finish[1].toFixed(4)}). Distance follows the route there.` : 'Finish: picked automatically to match your distance. Or set your own.';
  $('#clearFinish').hidden = !state.finish; drawMarkers();
}
const MIN_KM = 5, MAX_KM = 50;
function setDist(v) {
  v = Math.min(MAX_KM, Math.max(MIN_KM, Math.round((+v || 10) * 10) / 10)); state.dist = v; store.set('dist', v);
  $('#dist').value = v; $('#distN').value = v; $('#distOut').textContent = v + ' km';
}
// ---------- favourites ----------
// Saved, imported and shared routes are untrusted data: rebuild each one from known fields and numbers only.
const numIn = (v, lo, hi) => { const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN; return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : null; };
const strIn = (v, max) => typeof v === 'string' ? v.slice(0, max) : null;
const shareIn = v => v == null ? null : numIn(v, 0, 1);
function cleanWorkout(w) {
  if (!w || typeof w !== 'object') return null;
  return { warm: numIn(w.warm, 0, 30) ?? 0, reps: Math.round(numIn(w.reps, 1, 20) ?? 1), rep: numIn(w.rep, 0.2, 30) ?? 1,
    rec: numIn(w.rec, 0, 5) ?? 0, cool: numIn(w.cool, 0, 30) ?? 0, pace: Object.hasOwn(WK_PACE, w.pace) ? w.pace : 'mp', on: w.on === true };
}
function cleanFav(f) {
  if (!f || typeof f !== 'object' || !Array.isArray(f.coords)) return null;
  const coords = [];
  for (const c of f.coords.slice(0, 30000)) {
    if (!Array.isArray(c)) continue;
    const lng = numIn(c[0], -180, 180), lat = numIn(c[1], -90, 90);
    if (lng != null && lat != null) coords.push([lng, lat, numIn(c[2], -500, 9000)]);
  }
  if (coords.length < 2) return null;
  const id = (typeof f.id === 'string' || typeof f.id === 'number') && String(f.id).trim() ? String(f.id).slice(0, 60) : 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const out = {
    id, coords, name: strIn(f.name, 120) || undefined,
    distance: numIn(f.distance, 0, 500000) ?? ringLen(coords), ascent: numIn(f.ascent, 0, 50000) ?? 0, descent: numIn(f.descent, 0, 50000) ?? 0,
    turns: numIn(f.turns, 0, 1e5) ?? 0, main: shareIn(f.main), off: shareIn(f.off), rough: shareIn(f.rough), overlap: shareIn(f.overlap) ?? 0, green: shareIn(f.green),
    type: Object.hasOwn(TYPES, f.type) ? f.type : 'easy', shape: Object.hasOwn(SHAPES, f.shape) ? f.shape : 'loop',
    saved: typeof f.saved === 'string' && !isNaN(Date.parse(f.saved)) ? f.saved.slice(0, 40) : undefined,
    start: Array.isArray(f.start) && numIn(f.start[0], -90, 90) != null && numIn(f.start[1], -180, 180) != null ? [numIn(f.start[0], -90, 90), numIn(f.start[1], -180, 180)] : null,
    via: Array.isArray(f.via) ? f.via.map(x => strIn(x, 80)).filter(Boolean).slice(0, 20) : undefined,
    why: Array.isArray(f.why) ? f.why.map(x => strIn(x, 200)).filter(Boolean).slice(0, 20) : undefined,
    workout: cleanWorkout(f.workout) || undefined, shared: f.shared === true || undefined
  };
  if (f.source === 'strava') out.source = 'strava';
  if (f.park && typeof f.park === 'object') {
    const k = f.park;
    out.park = { name: strIn(k.name, 80) || 'Park', lap: numIn(k.lap, 1, 1e5) ?? 1000, laps: Math.round(numIn(k.laps, 1, 100) ?? 1), approach: numIn(k.approach, 0, 1e5) ?? 0,
      back: k.back == null ? null : numIn(k.back, 0, 1e5), finish: k.finish === true, scenic: k.scenic === true, traced: k.traced !== false };
  }
  if (f.meet && typeof f.meet === 'object') {
    const m = f.meet;
    out.meet = { name: strIn(m.name, 80) || 'meeting point', you: numIn(m.you, 0, 1e6) ?? 0, friend: numIn(m.friend, 0, 1e6) ?? 0, together: numIn(m.together, 0, 1e6) ?? 0,
      finishName: strIn(m.finishName, 80) || 'the finish', finish: strIn(m.finish, 10), mode: strIn(m.mode, 10) };
    if (m.where) out.meet.where = strIn(m.where, 90);
  }
  return out;
}
const cleanFavs = a => (Array.isArray(a) ? a : []).map(f => { try { return cleanFav(f); } catch (e) { return null; } }).filter(Boolean);
function saveFavs() {
  try { localStorage.setItem('rf_favs', JSON.stringify(state.favs, (k, v) => k === '_cells' ? undefined : v)); return true; }
  catch (e) { setStatus('Could not save: browser storage is full. Delete or export some favourites.', true); return false; }
}
const favIdx = r => state.favs.findIndex(f => f.id === r.id);
function routeName(r) {
  const t = TYPES[r.type] || TYPES.easy;
  return r.meet ? `Meet-up at ${r.meet.name} ${fmtKm(r.distance)} km` : r.park ? `${r.park.name} ${fmtKm(r.distance)} km ${t.name.toLowerCase()}` : `${t.name} ${fmtKm(r.distance)} km ${SHAPES[r.shape].toLowerCase()}`;
}
function toggleFav(i) {
  const r = list()[i], k = favIdx(r);
  if (r.mine && state.view === 'favs') { WaymarkRoutes.remove(r.id); mineChanged(); setStatus('Removed from your routes. It won\'t come back from the same export.'); renderViews(); renderResults(); drawRoutes(); return; }
  if (k >= 0) { state.favs.splice(k, 1); saveFavs(); setStatus('Removed from favourites.'); }
  else {
    const f = Object.assign({}, r, {
      coords: r.coords.map(c => [+c[0].toFixed(5), +c[1].toFixed(5), c[2] != null ? Math.round(c[2] * 10) / 10 : null]),
      name: r.name || routeName(r), saved: new Date().toISOString(), start: r.start || state.start, shared: false
    });
    state.favs.unshift(cleanFav(f));
    if (saveFavs()) { setStatus('Saved to favourites. You can rename it there.'); window.waymarkHit && waymarkHit('fav'); signNudge(true); } else state.favs.shift();
  }
  if (state.view === 'favs' && state.sel >= state.favs.length) state.sel = Math.max(0, state.favs.length - 1);
  renderViews(); renderResults(); if (state.view === 'favs') drawRoutes();
}
function renderViews() {
  renderSeg($('#views'), { find: `Results (${state.results.length})`, favs: `Favourites & my routes (${state.favs.length + mine().length})` }, state.view,
    k => { state.view = k; state.sel = 0; renderViews(); renderResults(); drawRoutes(); });
  $('#favTools').hidden = state.view !== 'favs'; $('#mineHint').hidden = state.view !== 'favs' || mine().length > 0;
}
function exportFavs() {
  if (!state.favs.length) { setStatus('No favourites to export yet.', true); return; }
  download(JSON.stringify({ app: 'waymark-run-co', version: 1, favs: state.favs }), 'waymark-favourites.json', 'application/json');
}
function importFavs(file) {
  const fr = new FileReader();
  fr.onload = () => {
    try {
      const d = JSON.parse(fr.result), incoming = cleanFavs(d && d.favs);
      if (!incoming.length) throw new Error('empty');
      let added = 0;
      for (const f of incoming) if (favIdx(f) < 0) { state.favs.push(f); added++; }
      if (saveFavs()) setStatus(`Imported ${added} favourite${added === 1 ? '' : 's'}.`);
      renderViews(); renderResults(); drawRoutes();
    } catch (e) { setStatus('That file is not a Waymark favourites export, or it has no routes in it.', true); }
  };
  fr.readAsText(file);
}

// ---------- route cards ----------
function renderResults() {
  const easy = parsePace(store.get('pace', '5:45')), L0 = list(), favView = state.view === 'favs';
  if (!L0.length) {
    $('#results').innerHTML = `<p class="empty">${favView ? 'No saved routes yet. Tap Save on any route, or Import a Waymark favourites file.' : 'Routes will appear here.'}</p>`;
    $('#profileWrap').hidden = true; renderAdjust(); return;
  }
  $('#results').innerHTML = L0.map((r, i) => { try { return card(r, i); } catch (e) { console.error(e); return `<div class="card" data-i="${i}"><p class="why">This route could not be shown.</p><div class="acts"><button type="button" data-fav="${i}">Delete</button></div></div>`; } }).join('');
  function card(r, i) {
    const t = TYPES[r.type] || TYPES.easy, time = fmtTime(routeTime(r, easy));
    const other = Math.max(0, 1 - (r.main || 0) - (r.off || 0)), saved = favIdx(r) >= 0;
    if (r.green == null) r.green = greenShare(r.coords);
    const label = r.mine ? 'Your usual: ' + esc(r.name || routeName(r)) : r.shared ? 'Shared route: ' + esc(r.name || routeName(r)) : r.park ? esc(r.park.name) : (i === 0 ? 'Best match' : 'Option ' + (i + 1));
    const head = favView
      ? `<input type="text" class="fname" data-name="${i}" value="${esc(r.name || routeName(r))}" aria-label="Route name">`
      : `<span class="rank">${label}${i === state.sel ? ' <span class="sel-tag">· on map</span>' : ''}</span>`;
    let meta = `${esc(t.name)} · ${esc(SHAPES[r.shape] || '')}`;
    if (r.park) {
      const pk = r.park, back = pk.back == null ? (pk.finish ? 0 : pk.approach) : pk.back;
      meta += ` · ${Math.round(+pk.laps)} × ${fmtKm(pk.lap)} km lap${pk.laps > 1 ? 's' : ''}`;
      if (pk.approach > 50) meta += pk.finish ? ` + ${fmtKm(pk.approach)} km ${pk.scenic ? 'scenic ' : ''}there, finish at the park`
        : Math.abs(back - pk.approach) > 300 ? ` + ${fmtKm(pk.approach)} km ${pk.scenic ? 'scenic ' : ''}there, ${fmtKm(back)} km back` : ` + ${fmtKm(pk.approach)} km each way`;
      if (pk.traced === false) meta += ' · approximate lap';
    }
    if (r.meet) meta += r.meet.where ? ` · meet ${esc(r.meet.where)} · getting there: you ${fmtKm(r.meet.you)} km, friend ${fmtKm(r.meet.friend)} km` : ` · meet at ${esc(r.meet.name)} · you ${fmtKm(r.meet.you)} km, friend ${fmtKm(r.meet.friend)} km, ${fmtKm(r.meet.together)} km together to ${esc(r.meet.finishName || 'the finish')}`;
    if (r.source === 'strava') meta += ' · from Strava';
    if (r.mine) meta = `${favView ? '' : esc(t.name) + ' · '}${esc(SHAPES[r.shape] || '')} · run ${r.runs} times${r.last ? ', last ' + new Date(r.last).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : ''}`;
    if (favView && r.saved && r.source !== 'strava') meta += ` · saved ${new Date(r.saved).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}`;
    return `<div class="card${i === state.sel ? ' sel' : ''}" data-i="${i}">
      <div class="top">${head}<span class="meta">${meta}</span></div>
      <div class="stats">
        <div><span class="num">${fmtKm(r.distance)}</span><small>km</small></div>
        <div><span class="num">${Math.round(r.ascent)}</span><small>m climb</small></div>
        <div><span class="num">${time}</span><small>est. time</small></div>
        <div><span class="num">${pct(r.green)}</span><small>green</small></div>
      </div>
      ${r.main == null ? '' : `<div class="bars" aria-hidden="true"><i style="width:${r.off * 100}%;background:#2e9e6a"></i><i style="width:${other * 100}%;background:#a7b3c4"></i><i style="width:${r.main * 100}%;background:#d64550"></i></div>
      <div><span class="key"><b style="background:#2e9e6a"></b>Paths & parks</span><span class="key"><b style="background:#a7b3c4"></b>Streets</span><span class="key"><b style="background:#d64550"></b>Main roads</span></div>`}
      ${r.workout && r.workout.on ? `<p class="wk">${wkText(r.workout)}</p>` : ''}
      <p class="why">${esc((r.why || []).join(' · ') || 'Balanced route')}</p>
      <div class="acts"><button type="button" class="primary" data-gpx="${i}">${r.legs ? 'Your GPX' : 'Download GPX'}</button>${r.legs ? `<button type="button" data-fgpx="${i}">Friend's GPX</button>` : ''}<button type="button" data-share="${i}">Share</button>${garminReady() ? `<button type="button" data-gcourse="${i}">To my Garmin</button>` : ''}${favView
        ? `<button type="button" data-fav="${i}">Delete</button>`
        : `<button type="button" data-fav="${i}" class="${saved ? 'btn-on' : ''}" aria-pressed="${saved}">${saved ? '★ Saved' : '☆ Save'}</button>`}</div>
    </div>`;
  }
  const R0 = $('#results');
  R0.querySelectorAll('.card').forEach(c => c.onclick = e => { if (!e.target.closest('button,input')) select(+c.dataset.i); });
  R0.querySelectorAll('[data-gpx]').forEach(b => b.onclick = () => gpx(+b.dataset.gpx));
  R0.querySelectorAll('[data-fgpx]').forEach(b => b.onclick = () => gpx(+b.dataset.fgpx, 'friend'));
  R0.querySelectorAll('[data-fav]').forEach(b => b.onclick = () => toggleFav(+b.dataset.fav));
  R0.querySelectorAll('[data-share]').forEach(b => b.onclick = () => shareRoute(+b.dataset.share));
  R0.querySelectorAll('[data-gcourse]').forEach(b => b.onclick = () => sendCourse(+b.dataset.gcourse, b));
  R0.querySelectorAll('[data-name]').forEach(inp => inp.onchange = () => { const f = L0[+inp.dataset.name]; if (f && f.mine) { WaymarkRoutes.rename(f.id, inp.value.trim() || f.name); mineChanged(); return; } state.favs[+inp.dataset.name].name = inp.value.trim() || routeName(state.favs[+inp.dataset.name]); saveFavs(); });
  $('#profileWrap').hidden = false;
  drawProfile(); renderAdjust();
}
function select(i) { state.sel = i; renderResults(); drawRoutes(); }

// elevation profile
const prof = $('#prof');
function drawProfile() {
  const r = list()[state.sel]; if (!r) { prof.innerHTML = ''; return; }
  if (!r.coords.some(c => c[2] != null)) { prof.innerHTML = ''; $('#profTxt').textContent = 'No elevation data for this route'; return; }
  const W = prof.clientWidth, H = prof.clientHeight; if (!W || !H) return;
  const d = cumDist(r.coords), z = r.coords.map(c => c[2] || 0);
  const zMin = Math.min(...z), zMax = Math.max(...z), span = Math.max(20, zMax - zMin);
  const pl = 34, pb = 20, x = v => pl + v / d[d.length - 1] * (W - pl - 6), y = v => 8 + (1 - (v - zMin) / span) * (H - 8 - pb);
  const step = Math.max(1, Math.floor(r.coords.length / 400));
  let path = ''; for (let i = 0; i < z.length; i += step) path += (path ? 'L' : 'M') + x(d[i]).toFixed(1) + ',' + y(z[i]).toFixed(1);
  path += 'L' + x(d[d.length - 1]).toFixed(1) + ',' + y(z[z.length - 1]).toFixed(1);
  const area = path + `L${x(d[d.length - 1]).toFixed(1)},${H - pb}L${pl},${H - pb}Z`;
  const km = d[d.length - 1] / 1000, tick = km > 25 ? 10 : km > 10 ? 5 : km > 4 ? 2 : 1;
  let ticks = ''; if (W > 300) for (let k = tick; k < km; k += tick) ticks += `<text x="${x(k * 1000)}" y="${H - 4}" text-anchor="middle" font-size="12" fill="currentColor" opacity=".6">${k}</text>`;
  prof.innerHTML = `<path d="${area}" fill="#2f80ed" opacity=".15"/><path d="${path}" fill="none" stroke="#2f80ed" stroke-width="2"/>
    <text x="0" y="14" font-size="12" fill="currentColor" opacity=".6">${Math.round(zMin + span)}m</text><text x="0" y="${H - pb}" font-size="12" fill="currentColor" opacity=".6">${Math.round(zMin)}m</text>${ticks}`;
  $('#profTxt').textContent = `${Math.round(r.ascent)} m up · ${Math.round(r.descent)} m down`;
}
const profRO = new ResizeObserver(drawProfile); profRO.observe(prof);

// ---------- send a route to Garmin Connect as a course (Courses API), to follow on the watch ----------
const garminReady = () => !!(store.get('garminOn', false) && window.WaymarkAccount && window.WaymarkAccount.current());
async function sendCourse(i, btn) {
  const r0 = list()[i]; if (!r0) return;
  const r = r0.legs && r0.meet && r0.meet.where ? { ...r0, coords: r0.legs.you.concat(r0.legs.together.slice(1)) } : r0;
  const t = await window.WaymarkAccount.token(); if (!t) { setStatus('Sign in first, then try again.', true); return; }
  btn.disabled = true; btn.textContent = 'Sending…';
  try {
    const res = await fetch('/api/garmin/course', { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: r0.name || routeName(r0), description: 'From Waymark Run Club', km: r.distance / 1000, ascent: r.ascent, descent: r.descent,
        coords: r.coords.map(c => [+(+c[0]).toFixed(6), +(+c[1]).toFixed(6), c[2] != null ? +(+c[2]).toFixed(1) : null]) }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || 'Garmin didn’t take it (' + res.status + ').');
    btn.textContent = 'Sent ✓';
    setStatus('Sent to Garmin Connect ✓ Sync your watch, then find it under Navigation › Courses.');
    window.waymarkHit && waymarkHit('garmin_course');
  } catch (e) { btn.textContent = 'To my Garmin'; setStatus(e.message, true); }
  btn.disabled = false;
}

// downloads
function download(text, filename, mime) {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement('a'); a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000);
}
function gpx(i, who) {
  const r0 = list()[i], friend = who === 'friend' && r0.legs, mine = !friend && r0.legs && r0.meet && r0.meet.where;
  const r = friend ? { ...r0, coords: r0.legs.friend.concat(r0.legs.together.slice(1)) } : mine ? { ...r0, coords: r0.legs.you.concat(r0.legs.together.slice(1)) } : r0, name = (r0.name || routeName(r0)) + (friend ? ' (friend)' : '');
  const pts = r.coords.map(c => `<trkpt lat="${(+c[1]).toFixed(6)}" lon="${(+c[0]).toFixed(6)}">${c[2] != null ? `<ele>${(+c[2]).toFixed(1)}</ele>` : ''}</trkpt>`).join('\n');
  let wpts = '';
  if (r0.workout && r0.workout.on && !friend) wkSections(r0.workout).filter(x => x.kind === 'effort').forEach(sct => {
    const seg = sliceDist(r0.coords, r0.distance, sct.from, sct.to); if (seg.length < 2) return;
    [[seg[0], sct.label + ' start'], [seg[seg.length - 1], sct.label + ' end']].forEach(([c, nm]) => { wpts += `<wpt lat="${(+c[1]).toFixed(6)}" lon="${(+c[0]).toFixed(6)}"><name>${esc(nm)}</name><sym>Flag</sym></wpt>\n`; });
  });
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Waymark Run Club" xmlns="http://www.topografix.com/GPX/1/1">\n<metadata><name>${esc(name)}</name></metadata>\n${wpts}<trk><name>${esc(name)}</name><type>running</type><trkseg>\n${pts}\n</trkseg></trk>\n</gpx>`;
  download(xml, name.replace(/[^\w.-]+/g, '-').replace(/-+/g, '-') + '.gpx', 'application/gpx+xml');
}

// ---------- share links: the route travels in the link itself, nothing is stored on a server ----------
function encodePoly(pts, dims) { // Google polyline algorithm, n values per point
  let out = ''; const prev = new Array(dims).fill(0);
  const enc = v => { v = v < 0 ? ~(v << 1) : v << 1; let t = ''; while (v >= 0x20) { t += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; } return t + String.fromCharCode(v + 63); };
  for (const q of pts) for (let d = 0; d < dims; d++) { const v = Math.round(q[d]); out += enc(v - prev[d]); prev[d] = v; }
  return out;
}
function decodePoly(str, dims) {
  const out = [], prev = new Array(dims).fill(0); let i = 0, cur = [];
  while (i < str.length && out.length < 30000) {
    let shift = 0, res = 0, b;
    do { b = str.charCodeAt(i++) - 63; res |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20 && i < str.length && shift < 35);
    const d = cur.length; prev[d] += (res & 1) ? ~(res >> 1) : (res >> 1); cur.push(prev[d]);
    if (cur.length === dims) { out.push(cur); cur = []; }
  }
  return out;
}
function simplify(c, tol) { // Douglas-Peucker, keeps the shape within tol metres
  if (c.length < 3) return c.slice();
  const keep = new Uint8Array(c.length); keep[0] = keep[c.length - 1] = 1; const stack = [[0, c.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop(); let md = 0, mi = -1;
    for (let i = a + 1; i < b; i++) { const d = segDist(c[i], c[a], c[b]); if (d > md) { md = d; mi = i; } }
    if (md > tol) { keep[mi] = 1; stack.push([a, mi], [mi, b]); }
  }
  return c.filter((_, i) => keep[i]);
}
function shareLink(r) {
  const pts = simplify(r.coords, 4), z = pts.every(c => c[2] != null);
  const p = new URLSearchParams({ v: '1', n: (r.name || routeName(r)).slice(0, 80), t: r.type || 'easy', s: r.shape || 'loop',
    d: Math.round(r.distance), a: Math.round(r.ascent || 0), e: Math.round(r.descent || 0), z: z ? '1' : '0',
    p: encodePoly(pts.map(c => z ? [c[1] * 1e5, c[0] * 1e5, c[2]] : [c[1] * 1e5, c[0] * 1e5]), z ? 3 : 2) });
  if (r.green != null) p.set('g', Math.round(r.green * 100));
  if (r.workout && r.workout.on) { const w = r.workout; p.set('w', [w.warm, w.reps, w.rep, w.rec, w.cool, w.pace].join(',')); }
  return location.origin + location.pathname + '#' + p.toString();
}
async function shareRoute(i) {
  const r = list()[i]; if (!r) return; window.waymarkHit && waymarkHit('share');
  const url = shareLink(r), title = r.name || routeName(r);
  try {
    if (navigator.share) { await navigator.share({ title: 'Waymark: ' + title, url }); return; }
    await navigator.clipboard.writeText(url); setStatus('Link copied. Anyone with it can see this route.');
  } catch (e) { if (e.name !== 'AbortError') window.prompt('Copy this link:', url); }
}
function routeFromLink(hash) {
  const p = new URLSearchParams(hash.replace(/^#/, ''));
  if (p.get('v') !== '1' || !p.get('p')) return null;
  const z = p.get('z') === '1', raw = decodePoly(p.get('p'), z ? 3 : 2);
  const w = (p.get('w') || '').split(',');
  const r = cleanFav({
    id: 'shared-' + Date.now().toString(36), name: p.get('n'), type: p.get('t'), shape: p.get('s'), shared: true,
    distance: p.get('d'), ascent: p.get('a'), descent: p.get('e'), green: p.get('g') == null ? null : +p.get('g') / 100,
    coords: raw.map(q => [q[1] / 1e5, q[0] / 1e5, z ? q[2] : null]),
    workout: w.length === 6 ? { warm: w[0], reps: w[1], rep: w[2], rec: w[3], cool: w[4], pace: w[5], on: true } : null
  });
  if (r) r.start = [r.coords[0][1], r.coords[0][0]];
  return r;
}

// ---------- adjusting a route ----------
function snapshot() { return { results: state.results, sel: state.sel, dist: state.dist, avoid: state.avoid.slice(), vias: state.vias.slice(), tweak: { ...state.tweak }, workout: state.workout ? { ...state.workout } : null, chat: state.chat.slice() }; }
function pushHistory() { state.history.push(snapshot()); if (state.history.length > 15) state.history.shift(); }
function saveAvoid() { store.set('avoid', state.avoid); renderAvoid(); drawMarkers(); }
function renderAvoid() {
  $('#avoidBox').hidden = !state.avoid.length;
  $('#avoidList').innerHTML = state.avoid.map((a, i) => `<button type="button" class="chip-x" data-a="${i}">${esc(a.label)}<b aria-label="remove">✕</b></button>`).join('');
  $('#avoidList').querySelectorAll('[data-a]').forEach(b => b.onclick = () => { if (isBusy()) return; state.avoid.splice(+b.dataset.a, 1); saveAvoid(); setStatus('Removed. Press Find routes or adjust to re-plan.'); });
}
function renderAdjust() {
  const r = state.view === 'find' && state.results[state.sel] && !state.results[state.sel].shared ? state.results[state.sel] : null;
  $('#adjust').hidden = !r; $('#undo').disabled = !state.history.length; $('#undo2').hidden = !!r || !state.history.length;
  if (!r) return;
  const by = {}; (r.roads || []).forEach(x => { by[x.name] = by[x.name] || { name: x.name, dist: 0, pts: [] }; by[x.name].dist += x.dist; by[x.name].pts.push(x.pts); });
  const top = Object.values(by).filter(x => x.dist > 150).sort((a, b) => b.dist - a.dist).slice(0, 8);
  state._roads = top;
  const opts = viaOptions(); state._vias = opts;
  $('#viaOpts').innerHTML = opts.map((x, i) => `<button type="button" class="chip-x" data-via="${i}"><i>+</i>${esc(x.name)} · ${x.away < 1000 ? Math.round(x.away / 10) * 10 + ' m' : fmtKm(x.away) + ' km'} away</button>`).join('');
  $('#viaOpts').querySelectorAll('[data-via]').forEach(b => b.onclick = () => { const x = state._vias[+b.dataset.via]; addVia({ ...x }); });
  $('#roads').innerHTML = top.length ? top.map((x, i) => `<button type="button" class="chip-x" data-road="${i}">${esc(x.name)} · ${fmtKm(x.dist)} km<b>✕</b></button>`).join('') : '<p class="sub" style="margin:0">No named roads over 150 m on this route.</p>';
  $('#roads').querySelectorAll('[data-road]').forEach(b => b.onclick = () => avoidRoad(state._roads[+b.dataset.road]));
}
function roadAvoid(x) {
  const start = [state.start[1], state.start[0]], polys = [], show = [];
  for (const seg of x.pts) {
    let acc = 1e9;
    seg.forEach((q, i) => {
      if (i) acc += hav(seg[i - 1], q);
      if (acc >= 70 && hav(q, start) > 120) { polys.push(octagon(q, 35)); acc = 0; }
    });
    show.push(...seg.map(q => [q[1], q[0]]));
  }
  return polys.length ? { label: x.name, show, polys: polys.slice(0, 60) } : null;
}
function avoidRoad(x) {
  const a = roadAvoid(x);
  if (!a) { setStatus('That road is right by your start, so it cannot be avoided.', true); return; }
  addAvoid(a, `Avoiding ${x.name}`);
}
function renderVias() {
  $('#viaBox').hidden = !state.vias.length;
  $('#viaList').innerHTML = state.vias.map((v, i) => `<button type="button" class="chip-x" data-v="${i}">${esc(v.name)}<b aria-label="remove">✕</b></button>`).join('');
  $('#viaList').querySelectorAll('[data-v]').forEach(b => b.onclick = () => { if (isBusy()) return; pushHistory(); state.vias.splice(+b.dataset.v, 1); renderVias(); drawMarkers(); adjust('Removed that point', 40); });
}
function addVia(v) {
  if (isBusy()) return;
  pushHistory();
  let note = '';
  if (state.shape !== 'loop' && !(state.shape === 'oneway' && state.finish)) { note = ` (switched to a Loop, since ${SHAPES[state.shape]} can't pass extra points)`; state.shape = 'loop'; store.set('shape', 'loop'); renderShapes(); }
  state.vias.push(v); renderVias(); drawMarkers();
  adjust(`Re-planned to pass ${v.name}${note}`, 30);
}
function addAvoid(a, msg) { if (isBusy()) return; pushHistory(); state.avoid.push(a); saveAvoid(); adjust(msg, 45); }
async function adjust(msg, stay) {
  const r = state.results[state.sel];
  state.bias = r ? { cells: cells(r.coords), w: stay } : null;
  await go(msg);
  state.bias = null;
}
function tweak(t) {
  if (isBusy()) return;
  const step = state.dist < 15 ? 2 : 5;
  if (t === 'shorter' && state.dist <= MIN_KM) { setStatus(`${MIN_KM} km is the shortest Waymark plans.`, true); return; }
  pushHistory();
  if (t === 'longer') { setDist(state.dist + step); fitWorkout(); adjust(`Making it about ${step} km longer`, 50); }
  if (t === 'shorter') { setDist(state.dist - step); fitWorkout(); adjust(`Making it about ${step} km shorter`, 50); }
  if (t === 'greener') { state.tweak.green += 60; adjust('Favouring parks and paths more', 20); }
  if (t === 'flatter') { state.tweak.climb += 4; adjust('Favouring flatter options', 20); }
}
function undo() {
  if (isBusy()) return;
  const h = state.history.pop(); if (!h) return;
  Object.assign(state, { results: h.results, sel: h.sel, avoid: h.avoid, vias: h.vias, tweak: h.tweak, view: 'find', workout: h.workout, chat: h.chat || state.chat }); store.set('workout', h.workout); renderVias(); renderWorkout(); renderChat();
  setDist(h.dist); saveAvoid(); renderViews(); renderResults(); drawRoutes(); setStatus('Undone.');
}

// ---------- Ask Claude ----------
const CLAUDE_MODELS = { haiku: 'Haiku · fast', sonnet: 'Sonnet · smarter' };
const cmodel = () => CLAUDE_MODELS[store.get('cmodel', '')] ? store.get('cmodel') : 'haiku';
const compass = (from, to) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((deg(Math.atan2((to[0] - from[0]) * Math.cos(rad(from[1])), to[1] - from[1])) + 360) % 360) / 45) % 8];
function placeCatalogue() { // every park and canal/river stretch Claude may add, with distance and direction from the start
  const o = [state.start[1], state.start[0]], out = [];
  CORRIDORS.forEach(c => {
    let best = 0; c.pts.forEach((q, i) => { if (hav(o, [q[1], q[0]]) < hav(o, [c.pts[best][1], c.pts[best][0]])) best = i; });
    const a = Math.max(0, best - 1), pts = c.pts.slice(a, a + 3), q = c.pts[best];
    let len = 0; for (let k = 1; k < pts.length; k++) len += hav([pts[k - 1][1], pts[k - 1][0]], [pts[k][1], pts[k][0]]);
    out.push({ name: c.name, kind: 'canal/river path', pts, len, credit: len, away: hav(o, [q[1], q[0]]), dir: compass(o, [q[1], q[0]]) });
  });
  PARKS.forEach(p => out.push({ name: p[0], kind: 'park', pts: [[p[1], p[2]]], len: 0, credit: Math.min(p[3] * 2, 1600), away: hav(o, [p[2], p[1]]), dir: compass(o, [p[2], p[1]]) }));
  return out.filter(x => x.away < 15000).sort((a, b) => a.away - b.away);
}
function describeRoute(r) {
  const km = r.distance / 1000, bits = [`${fmtKm(r.distance)} km`, `${Math.round(r.ascent)} m climb`, `${pct(r.green)} in parks or by water`];
  if (r.off != null) bits.push(`${pct(r.off)} on footpaths`, `${pct(r.main)} on main roads`);
  bits.push(`${(r.turns / km).toFixed(1)} turns per km`, `${pct(r.overlap)} repeated ground`, `${Math.round((r.zig || 0) * km)} sharp turn-backs`);
  if (r.via && r.via.length) bits.push('goes via ' + r.via.join(', '));
  if (r.meet) bits.push(r.meet.where ? `meet-up ${r.meet.where}: runner ${fmtKm(r.meet.you)} km and friend ${fmtKm(r.meet.friend)} km to get there, then ${fmtKm(r.meet.together)} km together from there` : `meet-up at ${r.meet.name}: runner ${fmtKm(r.meet.you)} km, friend ${fmtKm(r.meet.friend)} km, ${fmtKm(r.meet.together)} km together to ${r.meet.finishName || 'the finish'}`);
  if (r.park) bits.push(`${r.park.laps} laps of ${r.park.name} (${fmtKm(r.park.lap)} km each) plus ${fmtKm(r.park.approach)} km ${r.park.finish ? 'there' : 'each way'}`);
  return bits.join('; ');
}
function routeBrief() {
  const L = [];
  L.push(`Settings: run type ${TYPES[state.type].name}; target ${state.dist} km; shape ${SHAPES[state.shape]}${state.shape === 'parks' ? ` (${state.parkEnd === 'park' ? 'finish at the park' : 'back to start'})` : ''}; green preference ${GREEN_LBL[state.greenPref]}. The runner is in London.`);
  const R = state.results;
  if (R.length) {
    L.push(`Selected route (option ${state.sel + 1} of ${R.length}): ${describeRoute(R[state.sel])}.`);
    const roads = state._roads || [];
    if (roads.length) L.push('Named roads on the selected route, longest first: ' + roads.map(x => `${x.name} ${fmtKm(x.dist)} km`).join('; ') + '.');
    R.forEach((r, i) => { if (i !== state.sel) L.push(`Other option ${i + 1}: ${describeRoute(r)}.`); });
  } else L.push('No route has been planned yet.');
  if (wkOn()) {
    const w = state.workout;
    L.push(`Workout: ${w.warm} km warm-up, ${w.reps} × ${w.rep} km at ${WK_PACE[w.pace].name} pace (${fmtPace(wkPaceSec(w))}), ${w.rec} km recovery jogs, ${w.cool} km cool-down; total ${wkTotal(w)} km.`);
    const sr = state.results[state.sel];
    if (sr && sr.wk) L.push(`On the selected route the hard parts have ${Math.round(sr.wk.climb)} m of climb and ${sr.wk.turnsKm.toFixed(1)} sharp turns per km.`);
  } else L.push('Workout: none (steady run).');
  L.push(`Runner's easy pace: ${fmtPace(parsePace(store.get('pace', '5:45')))}.`);
  L.push('Must pass: ' + (state.vias.length ? state.vias.map(v => v.kind === 'point' ? 'a point the runner tapped' : v.name).join(', ') : 'nothing') + '.');
  L.push('Avoiding: ' + (state.avoid.length ? state.avoid.map(a => a.label).join(', ') : 'nothing') + '.');
  L.push('Places that can be added (name | type | distance and direction from start):\n' + placeCatalogue().slice(0, 30).map(x => `${x.name} | ${x.kind} | ${fmtKm(x.away)} km ${x.dir}`).join('\n'));
  return L.join('\n');
}
// The system prompt and the update_route tool live in netlify/functions/claude.mjs.
const claude = messages => api('/claude', { method: 'POST', body: JSON.stringify({ model: cmodel(), messages }) }, 'Claude');
function renderChat() {
  $('#chat').innerHTML = state.chat.map(m => `<div class="msg ${m.role === 'user' ? 'me' : m.err ? 'ai err' : 'ai'}">${esc(m.text)}${m.note ? `<small>${esc(m.note)}</small>` : ''}</div>`).join('');
}
async function applyClaude(e) {
  if (state.busy) return { missing: [], replanned: false, busy: true };
  pushHistory(); let changed = false; const missing = [];
  if (e.run_type && TYPES[e.run_type] && e.run_type !== state.type) { state.type = e.run_type; store.set('type', e.run_type); renderTypes(); changed = true; }
  if (e.shape && SHAPES[e.shape] && e.shape !== state.shape) { state.shape = e.shape; store.set('shape', e.shape); renderShapes(); changed = true; }
  if (e.clear_workout && wkOn()) { setWorkout({ ...state.workout, on: false }); changed = true; }
  if (e.workout && typeof e.workout === 'object') {
    const cur = state.workout || WK_PRESETS.mp, x = e.workout, num = (v, d, lo, hi) => v == null || isNaN(+v) ? d : Math.min(hi, Math.max(lo, +v));
    setWorkout({ warm: r1(num(x.warmup_km, cur.warm, 0, 30)), reps: Math.round(num(x.reps, cur.reps, 1, 20)), rep: r1(num(x.rep_km, cur.rep, 0.2, 30)),
      rec: r1(num(x.recovery_km, cur.rec, 0, 5)), cool: r1(num(x.cooldown_km, cur.cool, 0, 30)), pace: WK_PACE[x.effort] ? x.effort : cur.pace || 'mp', on: true });
    changed = true;
  } else if (e.distance_km && Math.abs(e.distance_km - state.dist) >= 0.25) { setDist(e.distance_km); fitWorkout(); changed = true; }
  const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
  if (e.clear_places && state.vias.length) { state.vias = []; changed = true; }
  if (e.remove_places && e.remove_places.length) { const n = state.vias.length; state.vias = state.vias.filter(v => !e.remove_places.some(x => same(x, v.name))); changed = changed || n !== state.vias.length; }
  const cat = placeCatalogue();
  (e.add_places || []).forEach(nm => { const x = cat.find(c => same(c.name, nm)); if (!x) { missing.push(nm); return; } if (!state.vias.some(v => v.name === x.name)) { state.vias.push({ ...x }); changed = true; } });
  if (state.vias.length && state.shape !== 'loop' && !(state.shape === 'oneway' && state.finish)) { state.shape = 'loop'; store.set('shape', 'loop'); renderShapes(); }
  if (e.clear_avoids && state.avoid.length) { state.avoid = []; changed = true; }
  (e.avoid_roads || []).forEach(nm => { const x = (state._roads || []).find(r => same(r.name, nm)); const a = x && roadAvoid(x); if (a) { state.avoid.push(a); changed = true; } else missing.push(nm); });
  if (e.greener) { state.tweak.green += 60; changed = true; }
  if (e.flatter) { state.tweak.climb += 4; changed = true; }
  if (e.simpler) { state.tweak.simple += 1; changed = true; }
  saveAvoid(); renderVias(); drawMarkers();
  if (e.action === 'none' || !changed) { state.history.pop(); return { missing, replanned: false }; }
  await adjust('Updated as Claude suggested', e.keep_close === false ? 0 : 30);
  return { missing, replanned: true };
}
async function ask(text) {
  if (isBusy()) return;
  if (!state.start) { setStatus('Set a start point first.', true); return; }
  const btn = $('#askBtn'); btn.disabled = true; btn.textContent = '…';
  state.chat.push({ role: 'user', text }); renderChat();
  try {
    const history = state.chat.slice(0, -1).filter(m => !m.err).slice(-6).map(m => ({ role: m.role, content: m.text }));
    while (history.length && history[0].role !== 'user') history.shift();
    const data = await claude([...history, { role: 'user', content: `${routeBrief()}\n\nRunner's request: ${text}` }]);
    const e = (data && data.input) || {};
    const msg = { role: 'assistant', text: e.reply || 'Done.' };
    state.chat.push(msg); renderChat();
    const out = await applyClaude(e);
    if (out.busy) msg.note = 'A search was already running, so nothing changed. Try again when it finishes.';
    else if (out.missing.length) msg.note = `Couldn't find: ${out.missing.join(', ')}`;
    else if (!out.replanned && e.action !== 'none') msg.note = 'Nothing needed changing.';
    renderChat();
  } catch (err) {
    state.chat.push({ role: 'assistant', text: err.message, err: true }); renderChat();
  } finally { btn.disabled = false; btn.textContent = 'Send'; }
}
function renderModels() { renderSeg($('#cmodels'), CLAUDE_MODELS, cmodel(), k => { store.set('cmodel', k); renderModels(); }); }
function renderPass() { $('#passState').textContent = $('#passBox').hidden ? '' : pass() ? 'Passcode saved in this browser.' : 'No passcode saved yet.'; }

// main action
function isBusy() { if (state.busy) setStatus('Still planning. Wait for it to finish, or press Cancel.', true); return state.busy; }
function setBusy(on, adjusting) {
  state.busy = on; const btn = $('#go');
  btn.disabled = on; btn.textContent = on ? (adjusting ? 'Adjusting…' : 'Finding routes…') : 'Find routes';
  $('#cancel').hidden = !on; $('#reset').hidden = on;
  document.querySelectorAll('#adjust button, #viaBox button, #avoidBox button, #askBtn, #undo2').forEach(b => b.disabled = on);
}
const checkAbort = () => { if (runCtl && runCtl.signal.aborted) throw new DOMException('Cancelled', 'AbortError'); };
async function go(adjusting) {
  if (isBusy()) return false;
  if (!state.start) { setStatus('Set a start point first.', true); return false; }
  runCtl = new AbortController(); setBusy(true, adjusting);
  if (!adjusting) { state.tweak = { climb: 0, green: 0, simple: 0 }; window.waymarkHit && waymarkHit('search'); if (state.dark && window.waymarkHit) waymarkHit('dark_search'); }
  const target = state.dist * 1000;
  try {
    let routes;
    if (state.shape === 'parks') {
      const long = target >= 15000, finish = state.parkEnd === 'park';
      const radius = long ? Math.min(9000, target * 0.35) : Math.min(3000, Math.max(1500, target * 0.25));
      setStatus('Finding parks near your start…');
      await greenData().catch(() => {}); // traced park laps, if available
      if (state.dark) await winterData().catch(() => {});
      let parks = anchorParks(state.start, radius, long).filter(p => !state.dark || !winterW || !greenG || winterW.parkHours[greenG.parks.findIndex(g => g.name === p.name)] !== 'dusk').slice(0, 4), outlines = [];
      if (!parks.length) { parks = (await findParks(state.start[0], state.start[1], radius)).slice(0, 4).map(x => ({ ...x, r: x.size / 2 })); }
      for (const p of parks) { // one at a time: the outline service allows one request per second
        checkAbort();
        setStatus(`Tracing the outline of ${p.name}…`);
        const cached = store.get('outline_' + p.name, null);
        outlines.push(knownLap(p) ? null : await parkOutline(p));
        if (!cached && !knownLap(p)) await sleep(1100);
      }
      setStatus(`Mapping laps of ${parks.map(p => p.name).join(', ')}…`);
      const res = await Promise.allSettled(parks.map((p, i) => parkCandidate(p, target, finish, outlines[i], state.scenic === 'on')));
      routes = res.filter(x => x.status === 'fulfilled' && x.value).map(x => x.value);
      const failed = res.filter(x => x.status === 'rejected').map(x => x.reason && x.reason.message).filter(Boolean);
      if (!routes.length) throw new Error(failed[0] || 'Could not route laps of nearby parks.');
    } else if (state.shape === 'meet') {
      if (!state.friend) throw new Error("Set your friend's start first (postcode or tap the map).");
      if (state.meetMode === 'tap' && !state.meetAt) throw new Error('Tap the map where you want to meet.');
      setStatus('Looking for green spots between you…');
      await greenData();
      checkAbort();
      const use = state.meetAt ? [{ ...state.meetAt }] : meetSpotsCached().slice(0, 3);
      if (!use.length) throw new Error('No green spots between you with a good run from them. Tap the map to pick a spot.');
      setStatus(`Planning runs from ${use.map(x => x.name).join(', ')}…`);
      const res = await Promise.allSettled(use.map(meetCandidate));
      routes = res.filter(x => x.status === 'fulfilled' && x.value).map(x => x.value);
      if (!routes.length) { const e = res.find(x => x.status === 'rejected'); throw e ? e.reason : new Error('Could not plan a meet-up.'); }
    } else if (state.shape === 'oneway' && state.finish && state.vias.length) {
      setStatus('Routing through your points to your finish…');
      const s0 = [state.start[1], state.start[0]], f0 = [state.finish[1], state.finish[0]];
      const pts = [s0, ...state.vias.flatMap(v => v.pts.map(q => [q[1], q[0]])), f0], body = baseBody(pts);
      body.radiuses = pts.map(() => 350);
      const r = tidy(toRoute((await ors('/v2/directions/foot-walking/geojson', body)).features[0], false)); r.via = state.vias.map(v => v.name);
      routes = [r];
    } else if (state.shape === 'oneway' && state.finish) {
      setStatus('Routing to your finish…'); routes = await fixedFinish();
    } else {
      const seed = Math.floor(Math.random() * 1000), b0 = Math.random() * 360;
      // Loops start from London's green spines: towpaths, river paths, old railway walks and park laps.
      let spines = [];
      if (state.shape === 'loop' && !state.vias.length) {
        try {
          spines = WaymarkPlanner.plan(await greenData(), [state.start[1], state.start[0]], target, { max: state.dark ? 12 : state.greenPref === 'low' ? 3 : 5 });
          if (state.dark) { await winterData().catch(() => {}); spines = winterW ? spines.filter(spineLitOK).slice(0, 3) : []; }
        }
        catch (e) { spines = []; } // no green data: fall back to the older planners below
        checkAbort();
      }
      if (state.dark) { await greenData().catch(() => {}); await winterData().catch(() => {}); }
      const plans = state.shape === 'loop' && spines.length < 3 && !state.dark ? anchorPlans(state.start, target, state.vias.length ? 5 : state.greenPref === 'low' ? 2 : 4, state.vias) : [];
      // random round trips are a last resort: they're the back-street staircases
      const nRand = state.vias.length ? 0 : spines.length >= 3 ? (state.greenPref === 'low' ? 2 : 1) : plans.length ? (state.greenPref === 'high' ? 3 : 4) : CANDIDATES;
      setStatus(spines.length ? `Building ${spines.length} routes along ${[...new Set(spines.flatMap(p => p.names))].slice(0, 3).join(', ')}…`
        : plans.length ? `Building ${plans.length} green routes via nearby parks and paths, plus ${nRand} others…` : `Trying ${CANDIDATES} routes and checking distance, climb and surfaces…`);
      const res = await Promise.allSettled([...spines.map(p => spineCandidate(p)), ...plans.map(anchorCandidate), ...Array.from({ length: nRand }, (_, i) => candidate(i, target, seed, b0))]);
      routes = res.filter(x => x.status === 'fulfilled' && x.value).map(x => x.value);
      if (!routes.length) { const e = res.find(x => x.status === 'rejected'); throw e ? e.reason : new Error('No routes found'); }
    }
    checkAbort();
    const stamp = Date.now().toString(36);
    routes.forEach((r, i) => { score(r, target); r.type = state.type; r.shape = state.shape; r.id = stamp + '-' + i; if (wkOn()) r.workout = { ...state.workout }; });
    routes.sort((a, b) => a.penalty - b.penalty);
    if (state.dark && routes.some(r => !r.shut)) routes = routes.filter(r => !r.shut); // never suggest a park that's locked by now
    const uniq = []; for (const r of routes) if (!uniq.some(u => r.meet ? u.meet && u.meet.name === r.meet.name && Math.abs(u.distance - r.distance) < 30 : r.park ? u.park && u.park.name === r.park.name : Math.abs(u.distance - r.distance) < 30 && Math.abs(u.ascent - r.ascent) < 3)) uniq.push(r);
    state.results = uniq.slice(0, state.shape === 'parks' ? 4 : 3); state.sel = 0; state.view = 'find';
    // A route they already run at this distance goes first, then two fresh ones that don't just repeat it.
    const u = !adjusting && ['loop', 'outback'].includes(state.shape) && window.WaymarkRoutes ? mine().find(m => m.id === (WaymarkRoutes.usual(state.start, state.dist, state.shape) || {}).id) : null;
    if (u) {
      const fresh = uniq.filter(r => WaymarkRoutes.overlap(u.coords, r.coords) < 0.5);
      const card = Object.assign({}, u, { type: state.type, why: [`You've run this ${u.runs} times`, 'from your own runs'] });
      if (wkOn()) card.workout = { ...state.workout };
      state.results = [card, ...(fresh.length >= 2 ? fresh : uniq).slice(0, 2)];
    }
    setStatus(adjusting ? `${adjusting}. Undo to go back.` : `Found ${state.results.length} route${state.results.length > 1 ? 's' : ''}. Tap a card to see it on the map${state.shape === 'parks' ? '' : '. Press again for different options'}.`);
    renderViews(); renderResults(); drawRoutes();
    if (!adjusting) { window.waymarkHit && waymarkHit('route_found'); signNudge(); }
  } catch (e) {
    const cancelled = e.name === 'AbortError' || (runCtl && runCtl.signal.aborted);
    setStatus(cancelled ? (adjusting ? 'Cancelled. Your route is unchanged.' : 'Cancelled.') : e.message || 'Something went wrong.', !cancelled);
    if (adjusting && state.history.length) { // put back what the adjustment changed
      const h = state.history.pop(); state.avoid = h.avoid; state.vias = h.vias; state.tweak = h.tweak; setDist(h.dist);
      state.workout = h.workout; store.set('workout', h.workout); renderWorkout(); saveAvoid(); renderVias();
    }
  }
  finally { runCtl = null; setBusy(false); renderAdjust(); }
  return true;
}

// geocode: UK postcodes via postcodes.io, places via OpenStreetMap Nominatim (no key needed), ORS as a last resort
async function getJSON(u) { const r = await fetch(u, { signal: runCtl ? runCtl.signal : undefined }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }
async function search(q, set) {
  set = set || setStart;
  setStatus('Searching…');
  const pc = q.replace(/\s+/g, '').toUpperCase();
  try {
    if (/^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/.test(pc)) {
      const d = await getJSON('https://api.postcodes.io/postcodes/' + encodeURIComponent(pc));
      set([d.result.latitude, d.result.longitude], d.result.postcode); return;
    }
    if (/^[A-Z]{1,2}\d[A-Z\d]?$/.test(pc)) {
      const d = await getJSON('https://api.postcodes.io/outcodes/' + encodeURIComponent(pc));
      set([d.result.latitude, d.result.longitude], d.result.outcode + ' (area centre)'); return;
    }
  } catch (e) { /* fall through to place search */ }
  try {
    const b = CITIES[city].box, u = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=gb&viewbox=${b[0]},${b[3]},${b[2]},${b[1]}&q=` + encodeURIComponent(q);
    const d = await getJSON(u);
    if (d[0]) { set([+d[0].lat, +d[0].lon], d[0].display_name.split(',').slice(0, 2).join(',')); return; }
  } catch (e) { /* try ORS */ }
  try {
    const d = await api('/geocode?city=' + city + '&text=' + encodeURIComponent(q), { method: 'GET' }, 'place search'); const f = d.features && d.features[0];
    if (f) { set([f.geometry.coordinates[1], f.geometry.coordinates[0]], f.properties.label || q); return; }
  } catch (e) {}
  setStatus('No match found. Try a full postcode (e.g. SW11 1AA) or tap the map.', true);
}

// wire up
localStorage.removeItem('rf_key'); localStorage.removeItem('rf_ckey'); // keys now live on the server
$('#pace').value = store.get('pace', '5:45');
$('#passBox').hidden = !pass(); renderPass();
$('#passForm').onsubmit = e => { e.preventDefault(); store.set('pass', $('#pass').value.trim()); $('#pass').value = ''; renderPass(); setStatus(pass() ? 'Passcode saved. Try again.' : 'Passcode cleared.'); };
$('#cancel').onclick = () => { if (runCtl) { runCtl.abort(); setStatus('Cancelling…'); } };
$('#pace').onchange = () => {
  const sec = window.WaymarkPlan ? WaymarkPlan.parsePace($('#pace').value) : null, v = sec ? `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}` : $('#pace').value.trim();
  if (!/^\d{1,2}:[0-5]\d$/.test(v)) { setStatus('Pace should look like 5:45 or 5.45 (minutes and seconds per km).', true); $('#pace').value = store.get('pace', '5:45'); return; }
  $('#pace').value = v;
  store.set('pace', v); setStatus('Pace saved.'); renderWorkout(); if (list().length) renderResults();
};
$('#searchForm').onsubmit = e => { e.preventDefault(); const q = $('#q').value.trim(); if (q) search(q); };
$('#locate').onclick = () => {
  if (!navigator.geolocation) { setStatus('Location is not available in this browser.', true); return; }
  setStatus('Finding you…');
  navigator.geolocation.getCurrentPosition(p => { setStart([p.coords.latitude, p.coords.longitude], 'My location'); setStatus(''); },
    () => setStatus('Could not get your location. Search or tap the map instead.', true), { enableHighAccuracy: true, timeout: 10000 });
};
$('#dist').oninput = e => { setDist(e.target.value); fitWorkout(); };
$('#distN').onchange = e => { setDist(e.target.value); fitWorkout(); };
$('#setFinish').onclick = () => { state.picking = 'finish'; drawMarkers(); setStatus('Tap the map where you want to finish.'); };
$('#clearFinish').onclick = () => { state.finish = null; renderFinish(); };
$('#go').onclick = () => go();
$('#tweaks').querySelectorAll('[data-t]').forEach(b => b.onclick = () => tweak(b.dataset.t));
$('#avoidSpot').onclick = () => { state.picking = 'avoid'; drawMarkers(); setStatus('Tap the map on the spot to avoid.'); };
$('#undo').onclick = undo;
// ---------- installable app ----------
if ('serviceWorker' in navigator && window.isSecureContext && location.protocol !== 'file:') navigator.serviceWorker.register('/sw.js').catch(() => {});
{
  const standalone = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone;
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent), box = $('#install');
  const show = txt => { if (standalone || store.get('installDismissed', false)) return; $('#installTxt').textContent = txt; box.classList.add('show'); };
  let deferred = null;
  addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferred = e; $('#installBtn').hidden = false; show('Install Waymark as an app on this device.'); });
  $('#installBtn').onclick = async () => { if (!deferred) return; deferred.prompt(); await deferred.userChoice.catch(() => {}); deferred = null; box.classList.remove('show'); };
  $('#installX').onclick = () => { store.set('installDismissed', true); box.classList.remove('show'); };
  if (ios && !standalone && window.isSecureContext) show('Install: tap Share, then "Add to Home Screen".');
}
$('#undo2').onclick = undo;
$('#reset').onclick = () => {
  if (isBusy()) return;
  pushHistory();
  Object.assign(state, { results: [], sel: 0, chat: [], vias: [], avoid: [], tweak: { climb: 0, green: 0, simple: 0 }, meetAt: null, picking: 'start', view: 'find' });
  saveAvoid(); renderVias(); renderChat(); renderViews(); renderResults(); renderShapes(); drawRoutes(); drawMarkers();
  setStatus('Cleared routes, chat, added points and avoids. Undo brings them back.');
};
['#wkWarm', '#wkReps', '#wkRep', '#wkRec', '#wkCool'].forEach(id => $(id).onchange = readWorkoutInputs);
$('#friendForm').onsubmit = e => { e.preventDefault(); const q = $('#fq').value.trim(); if (q) search(q, setFriend); };
$('#mfForm').onsubmit = e => { e.preventDefault(); const q = $('#mfq').value.trim(); if (q) search(q, setMeetFinish); };
$('#mfTap').onclick = () => { state.picking = 'mfinish'; drawMarkers(); setStatus('Tap the map where you finish together.'); };
$('#friendTap').onclick = () => { state.picking = 'friend'; drawMarkers(); setStatus("Tap the map at your friend's start."); };
$('#askForm').onsubmit = e => { e.preventDefault(); const t = $('#ask').value.trim(); if (t) { $('#ask').value = ''; ask(t); } };
$('#ask').onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#askForm').requestSubmit(); } };
renderModels();
$('#addPoint').onclick = () => { state.picking = 'via'; drawMarkers(); setStatus('Tap the map where you want the route to go.'); };
$('#clearVias').onclick = () => { if (isBusy()) return; pushHistory(); state.vias = []; renderVias(); drawMarkers(); adjust('Cleared your points', 30); };
$('#clearAvoid').onclick = () => { if (isBusy()) return; pushHistory(); state.avoid = []; saveAvoid(); setStatus('Cleared. Press Find routes to re-plan.'); };
renderAvoid();

$('#exportFavs').onclick = exportFavs;
$('#importBtn').onclick = () => $('#importFavs').click();
$('#mineBtn').onclick = () => $('#mineFiles').click();
$('#mineBtn').onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#mineFiles').click(); } };
$('#mineFiles').onchange = async e => {
  const files = [...e.target.files]; e.target.value = ''; if (!files.length) return;
  try {
    setStatus('Reading your runs on this device…');
    const tracks = await WaymarkFitness.readTracks(files, Date.now() - 183 * 864e5, (i, n) => setStatus(`Reading your runs… ${i} of ${n}`));
    const found = WaymarkRoutes.learn(tracks); WaymarkRoutes.merge(found); mineChanged(); window.waymarkHit && waymarkHit('mine');
    setStatus(found.length ? `Found ${found.length} route${found.length > 1 ? 's' : ''} you run regularly, from ${tracks.length} runs. They'll be suggested first when they fit.`
      : tracks.length ? `Read ${tracks.length} runs from the last 6 months, but none repeat often enough yet.` : 'No runs with GPS from the last 6 months in that file.', !tracks.length);
    state.view = 'favs'; renderViews(); renderResults(); drawRoutes();
  } catch (err) { setStatus('Could not read that file: ' + err.message, true); }
};
$('#importBtn').onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#importFavs').click(); } };
$('#importFavs').onchange = e => { const f = e.target.files[0]; if (f) importFavs(f); e.target.value = ''; };
state.favs = cleanFavs(store.get('favs', []));
if (location.hash.length > 3) {
  try {
    const r = routeFromLink(location.hash);
    if (r) { useCity(r.start); state.results = [r]; state.sel = 0; state.view = 'find'; setStatus('Someone shared this route with you. Save it to keep it.'); }
  } catch (e) { setStatus('That share link is damaged. Ask for it again.', true); }
  history.replaceState(null, '', location.pathname + location.search);
}
// A run from the training plan (plan.html): set the run type, distance and workout from it.
let planSession = null;
try {
  const raw = new URLSearchParams(location.search).get('session');
  if (raw) {
    const s = JSON.parse(raw);
    if (s && TYPES[s.t]) {
      planSession = { title: strIn(s.title, 60) || 'Plan session' };
      state.type = s.t; store.set('type', s.t);
      const w = s.w && cleanWorkout(s.w);
      state.workout = w ? { ...w, on: true } : { ...(state.workout || WK_PRESETS.mp), on: false }; store.set('workout', state.workout);
      state.dist = numIn(s.km, MIN_KM, MAX_KM) || state.dist;
      if (w) state.dist = Math.min(MAX_KM, Math.max(MIN_KM, wkTotal(state.workout)));
      store.set('dist', state.dist);
      if (s.rc && window.WaymarkRaces && WaymarkRaces.RACES[s.rc]) { state.course = s.rc; store.set('course', s.rc); }
      if (!['loop', 'outback', 'parks'].includes(state.shape)) { state.shape = 'loop'; store.set('shape', 'loop'); }
    }
    history.replaceState(null, '', location.pathname);
  }
} catch (e) { history.replaceState(null, '', location.pathname); }
setDist(state.dist); renderWorkout(); renderTypes(); renderGreens(); renderCourse(); renderShapes(); renderViews(); renderResults(); renderDark(); renderNearby();
if (state.start) $('#startTxt').textContent = `Start: saved point (${state.start[0].toFixed(4)}, ${state.start[1].toFixed(4)})`;
initMap();
if (state.results.length) drawRoutes();
// A shared route on a wide screen: bring its card into view beside the map (on a phone the map above already shows it).
if (state.results[0] && state.results[0].shared && matchMedia('(min-width:900px)').matches) $('#results').scrollIntoView({ block: 'start' });
if (window.WaymarkAccount) window.WaymarkAccount.autoSync(() => { mineChanged(); state.favs = cleanFavs(store.get('favs', [])); $('#pace').value = store.get('pace', '5:45'); renderViews(); renderResults(); });
// ---------- first visit and sign-in nudge ----------
window.waymarkHit && waymarkHit('visit', true);
async function signNudge(strong) { // after a route or a save: suggest an account, unless signed in or dismissed
  const A = window.WaymarkAccount; if (!A || store.get('nudgeOff', false) || A.current()) return;
  try { if (!(await A.config()).accounts) return; } catch (e) { return; }
  if (strong || store.get('routesSeen', 0) >= 1) $('#signNudge').hidden = false;
  store.set('routesSeen', store.get('routesSeen', 0) + 1);
}
$('#nudgeX').onclick = () => { store.set('nudgeOff', true); $('#signNudge').hidden = true; };
const welcomeDone = () => { store.set('welcomed', true); $('#wNear').disabled = false; $('#wNear').innerHTML = 'Find a run near me <span aria-hidden="true">→</span>'; };
$('#wSkip').onclick = () => { welcomeDone(); $('#q').focus(); };
$('#wNear').onclick = () => {
  window.waymarkHit && waymarkHit('welcome_near'); setMode('door');
  if (!navigator.geolocation) { welcomeDone(); setStatus('Location is not available here. Type a postcode instead.', true); $('#q').focus(); return; }
  $('#wNear').disabled = true; $('#wNear').textContent = 'Finding you…';
  navigator.geolocation.getCurrentPosition(p => {
    welcomeDone(); setStart([p.coords.latitude, p.coords.longitude], 'My location');
    if (cityOf(state.start)) go(); // sensible defaults: 10 km easy loop, greenest
  }, () => { welcomeDone(); setStatus('Could not get your location. Type a postcode or tap the map instead.', true); $('#q').focus(); }, { enableHighAccuracy: true, timeout: 10000 });
};
// ---------- colour blocks: each kind of run sets up the form and gives it its colour ----------
const MODES = { door: 'Run from my door', meet: 'Meet a friend', parks: 'Park laps', dark: 'After dark', race: 'Race practice', hills: 'Hills and tracks' };
function setMode(m, act) {
  if (!MODES[m]) m = '';
  document.querySelector('.app').dataset.mode = m; store.set('mode', m);
  document.querySelectorAll('#modes [data-mode]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === m)));
  $('#modebar').hidden = !m || m === 'door'; $('#modeName').textContent = MODES[m] || '';
  if (!act) return;
  const shape = k => { state.shape = k; store.set('shape', k); renderShapes(); };
  if (m !== 'dark' && state.dark && state.darkSet) { state.dark = false; renderDark(); }
  if (m === 'meet') shape('meet');
  else if (m === 'parks') shape('parks');
  else if (['meet', 'parks'].includes(state.shape)) shape('loop');
  if (m === 'dark' && !state.dark) { state.dark = true; state.darkSet = true; renderDark(); winterData().catch(() => {}); }
  if (m === 'hills') { state.type = 'hills'; store.set('type', 'hills'); renderTypes(); renderNearby(); $('#near').open = true; }
  else if (state.type === 'hills') { state.type = 'easy'; store.set('type', 'easy'); renderTypes(); }
  if (m === 'race') { $('#more').open = true; }
  if (m && m !== 'door') { $('#modebar').scrollIntoView({ behavior: 'smooth', block: 'start' }); window.waymarkHit && waymarkHit('mode_' + m); }
  if (m === 'race') setTimeout(() => $('#course').focus({ preventScroll: true }), 400);
}
document.querySelectorAll('#modes [data-mode]').forEach(b => b.onclick = () => setMode(b.dataset.mode === document.querySelector('.app').dataset.mode ? '' : b.dataset.mode, true));
$('#modeX').onclick = () => { setMode('', true); };
setMode(state.shape === 'meet' ? 'meet' : state.shape === 'parks' ? 'parks' : store.get('mode', ''));
// Training plan card: an invitation before a plan exists, then "today" from the saved plan.
function planCard() {
  const card = $('#planCard'), plan = store.get('plan', null), done = store.get('planDone', {});
  const pad = n => String(n).padStart(2, '0'), iso = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const day = s => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  const now = new Date(), today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const L = ['M', 'T', 'W', 'T', 'F', 'S', 'S'], NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const bars = days => days.map((d, i) => `<i class="${d.cls}" data-d="${L[i]}" style="height:${d.h}px"></i>`).join('');
  const ok = plan && plan.weeks && plan.fw && plan.fw.weeks && plan.weeks.length;
  if (!ok || today > plan.fw.raceDate) {
    // Sample week: easy, tempo, easy, long, with rest days.
    const sample = [8, 26, 12, 40, 8, 22, 54];
    $('#pcWeek').innerHTML = bars(sample.map((h, i) => ({ h, cls: h < 10 ? 'rest' : i === 6 || i === 1 ? 'k' : '' })));
    if (ok) { $('#pcEye').textContent = 'Plan complete'; $('#pcTitle').textContent = 'What’s next?'; $('#pcText').textContent = 'Build a fresh plan for your next race.'; }
    $('#pcSrc').hidden = true;
    card.href = '/plan.html' + (ok ? '#setup' : '');
    card.hidden = false;
    return;
  }
  const wi = Math.min(plan.weeks.length - 1, Math.max(0, Math.floor((day(today) - day(plan.fw.start)) / 864e5 / 7)));
  const wk = plan.weeks[wi], mon = plan.fw.weeks[wi].monday, dateOf = d => iso(new Date(day(mon) + d * 864e5));
  const byDay = Array.from({ length: 7 }, (_, i) => wk.days.find(d => d.day === i) || { type: 'rest', km: 0 });
  const maxKm = Math.max(1, ...byDay.map(d => d.km || 0));
  $('#pcWeek').innerHTML = bars(byDay.map((d, i) => {
    const dt = dateOf(i), h = d.km ? 14 + Math.round(44 * d.km / maxKm) : 8;
    return { h, cls: [d.km ? (done[dt] ? 'done' : 'k') : 'rest', dt === today ? 'now' : ''].join(' ') };
  }));
  const g = byDay.map((d, i) => done[dateOf(i)]).find(e => e && e.src === 'garmin'); // Garmin attribution
  $('#pcSrc').hidden = !g; if (g) $('#pcSrc').textContent = 'Runs from Garmin' + (g.dev ? ' ' + String(g.dev).replace(/^garmin\s*/i, '').replace(/([a-z])(\d)/gi, '$1 $2').replace(/^\w/, c => c.toUpperCase()) : '');
  const started = today >= plan.fw.start;
  const next = byDay.map((d, i) => ({ d, i, dt: dateOf(i) })).find(x => x.dt >= today && x.d.km && !done[x.dt]);
  const t = byDay.find((d, i) => dateOf(i) === today);
  $('#pcEye').textContent = `${started ? `Week ${wi + 1} of ${plan.weeks.length}` : 'Starts ' + NAMES[(new Date(day(plan.fw.start)).getUTCDay() + 6) % 7] + ' ' + new Date(day(plan.fw.start)).getUTCDate()} · ${plan.fw.raceName || 'Your plan'}`;
  if (t && t.km && !done[today]) {
    $('#pcTitle').textContent = `Today: ${t.title || 'Run'}`; $('#pcText').textContent = t.detail || `${t.km} km`;
    $('#pcCta').innerHTML = 'Find today’s route <span aria-hidden="true">→</span>'; card.href = '/plan.html#s' + today;
  } else if (next) {
    $('#pcTitle').textContent = done[today] ? 'Nice work today ✓' : 'Rest day today';
    $('#pcText').textContent = `Next: ${NAMES[next.i]}, ${next.d.title || next.d.km + ' km'}.`;
    $('#pcCta').innerHTML = 'Open my plan <span aria-hidden="true">→</span>'; card.href = '/plan.html#s' + next.dt;
  } else {
    $('#pcTitle').textContent = 'Week done'; $('#pcText').textContent = 'See what’s coming next week, or chat with your coach.';
    $('#pcCta').innerHTML = 'Open my plan <span aria-hidden="true">→</span>'; card.href = '/plan.html';
  }
  card.hidden = false;
}
planCard();
$('#planCard').addEventListener('click', () => { store.set('welcomed', true); window.waymarkHit && waymarkHit('plan_card'); });
addEventListener('storage', e => { if (e.key === 'rf_plan' || e.key === 'rf_planDone') planCard(); });
if (wkOn()) $('#more').open = true;
if (planSession) {
  if (state.start) { setStatus(`From your plan: ${planSession.title}.`); go(); }
  else setStatus(`From your plan: ${planSession.title}. Set your start, then press Find routes.`);
}
}
