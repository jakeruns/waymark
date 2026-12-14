// "Your routes": the runs someone does again and again, spotted from the GPS tracks in their Garmin or
// Strava export. Everything here stays on the device (localStorage rf_myRoutes). Nothing is sent to
// Claude or the server, and the routes only join account sync if the runner turns that on.
(function (root) {
  const KEY = 'rf_myRoutes', SYNC_KEY = 'rf_syncMyRoutes';
  const R = 6371000, rad = d => d * Math.PI / 180;
  const hav = (a, b) => { // [lng,lat]
    const dLat = rad(b[1] - a[1]), dLng = rad(b[0] - a[0]);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  };
  const cells = coords => { const s = new Set(); for (const c of coords) s.add(Math.round(c[1] / 0.0005) + ',' + Math.round(c[0] / 0.0008)); return s; };
  const jaccard = (a, b) => { let n = 0; for (const x of a) if (b.has(x)) n++; return n / (a.size + b.size - n || 1); };
  const len = c => { let L = 0; for (let i = 1; i < c.length; i++) L += hav(c[i - 1], c[i]); return L; };

  function shapeOf(pts) { // loop, out-and-back, or one-way (one-way runs can't be suggested from home)
    const L = len(pts), back = hav(pts[0], pts[pts.length - 1]);
    if (back > Math.max(400, L * 0.08)) return 'oneway';
    const n = pts.length, first = cells(pts.slice(0, n >> 1)), second = cells(pts.slice(n >> 1));
    return jaccard(first, second) > 0.45 ? 'outback' : 'loop';
  }

  // Name a route after the green place it spends most time beside: "River Mersey path loop".
  function nameOf(pts, shape) {
    const C = root.WaymarkCities, km = (len(pts) / 1000).toFixed(1);
    const kind = shape === 'outback' ? 'out & back' : 'loop';
    if (!C) return `Your ${km} km ${kind}`;
    const city = C.cityOf([pts[0][1], pts[0][0]]); if (!city) return `Your ${km} km ${kind}`;
    const { parks, corridors } = C.CITIES[city], score = new Map();
    const step = Math.max(1, Math.floor(pts.length / 150));
    for (let i = 0; i < pts.length; i += step) {
      const p = pts[i];
      for (const k of parks) if (hav(p, [k[2], k[1]]) < k[3]) score.set(k[0], (score.get(k[0]) || 0) + 1);
      for (const c of corridors) if (c.pts.some(q => hav(p, [q[1], q[0]]) < 120)) score.set(c.name, (score.get(c.name) || 0) + 1);
    }
    const best = [...score].sort((a, b) => b[1] - a[1])[0];
    if (!best || best[1] < 8) return `Your ${km} km ${kind}`;
    return `${best[0].replace(/ towpath$/, '')} ${kind}`;
  }

  // tracks: [{ t, km, pts: [[lng,lat,ele], ...] }] newest first. Groups runs with the same start, similar
  // length and mostly the same ground; a group run at least twice becomes one of "your routes".
  function learn(tracks) {
    const groups = [];
    for (const tr of tracks) {
      if (!tr.pts || tr.pts.length < 20 || tr.km < 2 || tr.km > 45) continue;
      const shape = shapeOf(tr.pts); if (shape === 'oneway') continue;
      const c = cells(tr.pts);
      const g = groups.find(g => hav(g.rep.pts[0], tr.pts[0]) < 350 && Math.abs(g.rep.km - tr.km) / g.rep.km < 0.12 && jaccard(g.cells, c) > 0.55);
      if (g) { g.n++; g.first = Math.min(g.first, tr.t); } else groups.push({ rep: tr, cells: c, n: 1, last: tr.t, first: tr.t, shape });
    }
    return groups.filter(g => g.n >= 2).sort((a, b) => b.n - a.n).slice(0, 40).map(g => {
      const pts = g.rep.pts, coords = pts.map(p => [p[0], p[1], p[2]]);
      let up = 0, down = 0; for (let i = 1; i < pts.length; i++) { const d = (pts[i][2] ?? 0) - (pts[i - 1][2] ?? 0); if (pts[i][2] != null && pts[i - 1][2] != null && Math.abs(d) < 15) { if (d > 0) up += d; else down -= d; } }
      return {
        id: 'mine-' + Math.round(g.rep.t / 1000).toString(36), name: nameOf(pts, g.shape), shape: g.shape, runs: g.n, last: g.last,
        distance: Math.round(len(coords)), ascent: Math.round(up), descent: Math.round(down), start: [pts[0][1], pts[0][0]], coords
      };
    });
  }

  const load = () => { try { const v = JSON.parse(localStorage.getItem(KEY) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; } };
  function save(list) {
    try { localStorage.setItem(KEY, JSON.stringify(list)); return true; } catch (e) { return false; }
  }
  // Keep names the runner changed and routes they deleted when an export is read again.
  function merge(found) {
    const old = load(), out = [];
    const same = (o, r) => hav(o.coords[0], r.coords[0]) < 350 && Math.abs(o.distance - r.distance) / r.distance < 0.12 && jaccard(cells(o.coords), cells(r.coords)) > 0.55;
    const gone = gone_();
    for (const r of found) {
      const rc = cells(r.coords), within = g => { const gc = cells(g.coords); let n = 0; for (const x of gc) if (rc.has(x)) n++; return n / (gc.size || 1); };
      if (gone.some(g => hav(g.coords[0], r.coords[0]) < 350 && Math.abs(g.distance - r.distance) / r.distance < 0.12 && within(g) > 0.7)) continue; // the runner deleted this one
      const prev = old.find(o => same(o, r));
      out.push(prev ? { ...r, id: prev.id, name: prev.renamed ? prev.name : r.name, renamed: prev.renamed } : r);
    }
    for (const o of old) if (!out.some(r => r.id === o.id)) out.push(o); // routes from earlier uploads stay
    save(out); return out;
  }
  function gone_() { try { const v = JSON.parse(localStorage.getItem(KEY + 'Gone') || '[]'); return Array.isArray(v) ? v.filter(g => g && Array.isArray(g.coords)) : []; } catch (e) { return []; } }
  function remove(id) { // remember its shape, so reading the export again doesn't bring it back
    const r = load().find(x => x.id === id); if (!r) return;
    const step = Math.max(1, Math.floor(r.coords.length / 80)), gone = gone_();
    gone.push({ distance: r.distance, coords: r.coords.filter((_, i) => i % step === 0) });
    localStorage.setItem(KEY + 'Gone', JSON.stringify(gone.slice(-100)));
    save(load().filter(x => x.id !== id));
  }
  function rename(id, name) { save(load().map(r => r.id === id ? { ...r, name: String(name).slice(0, 80), renamed: true } : r)); }

  // The usual route for a run from `start` ([lat,lng]) of about `km`: the most-run one that fits.
  function usual(start, km, shape) {
    if (!start) return null;
    const want = km * 1000, tol = Math.max(1500, want * 0.15);
    return load().filter(r => hav([r.start[1], r.start[0]], [start[1], start[0]]) < 600 && Math.abs(r.distance - want) <= tol && (!shape || shape === 'loop' || r.shape === shape))
      .sort((a, b) => b.runs - a.runs || Math.abs(a.distance - want) - Math.abs(b.distance - want))[0] || null;
  }
  // How much of route b runs on the same ground as a (0 to 1), to keep fresh suggestions fresh.
  const overlap = (a, b) => jaccard(cells(a), cells(b));

  root.WaymarkRoutes = { learn, merge, load, remove, rename, usual, overlap, shapeOf, syncOn: () => localStorage.getItem(SYNC_KEY) === 'true', setSync: on => localStorage.setItem(SYNC_KEY, on ? 'true' : 'false') };
})(typeof globalThis !== 'undefined' ? globalThis : this);
