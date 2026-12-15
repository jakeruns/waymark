// Waymark "spine first" route planner.
// Builds loops the way London runners do: a short street link to a green spine (towpath, river path,
// old railway walk, park path), a long stretch along it, then back by another spine, a park lap or a
// direct link. The routing service only fills in the short links; spine stretches are pinned with
// closely spaced waypoints so the route stays on the path instead of the road beside it.
// Pure functions, no DOM: used by app.js in the browser and by the offline test bench in Node.
(function (root) {
  'use strict';
  const R = 6371000, rad = d => d * Math.PI / 180;
  const hav = (a, b) => { // [lng,lat]
    const dLat = rad(b[1] - a[1]), dLng = rad(b[0] - a[0]);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  };
  const KY = 111320;
  const LINK = 1.3;          // streets are ~30% longer than a straight line
  const SPINE_PIN = 35;      // metres a spine waypoint may move to find the path
  const MAX_WAYPOINTS = 48;  // ORS allows 50

  // ---------- spines ----------
  function prepare(green) {
    const spines = (green.spines || []).map((s, id) => {
      const cum = [0];
      for (let i = 1; i < s.pts.length; i++) cum.push(cum[i - 1] + hav(s.pts[i - 1], s.pts[i]));
      return { id, name: s.name, kind: s.kind, pts: s.pts, cum, len: cum[cum.length - 1] };
    });
    const parks = (green.parks || []).map(p => {
      if (!p.lap || /cemetery|churchyard|crematorium|abney park/i.test(p.name)) return { ...p, per: 0 };  // not places to do laps
      // a park lap is a closed path: treat it like a spine that ends where it starts
      const pts = trimSpurs(p.lap.pts, 80, 25); if (hav(pts[0], pts[pts.length - 1]) > 1) pts.push(pts[0]);  // drop little U-bends
      const cum = [0]; for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + hav(pts[i - 1], pts[i]));
      // two laps, so the join counts too: no hairpins, and no more corners than a park circuit has
      const twice = pts.concat(pts.slice(1)), km = 2 * cum[cum.length - 1] / 1000;
      if (turns(twice, 40, rad(150)) > 0 || turns(twice, 100, rad(60)) / km > 3) return { ...p, per: 0 };
      return { ...p, per: cum[cum.length - 1], loop: { name: p.name, pts, cum, len: cum[cum.length - 1] } };
    });
    // grid over spine points and park rings for fast "is this green?" checks
    const CELL = 0.0008, grid = new Map();
    const add = (p, v) => { const k = Math.floor(p[0] / CELL) + ',' + Math.floor(p[1] / CELL); let a = grid.get(k); if (!a) grid.set(k, a = []); a.push(v); };
    spines.forEach(s => { for (let i = 1; i < s.pts.length; i++) { const a = s.pts[i - 1], b = s.pts[i], n = Math.max(1, Math.ceil(hav(a, b) / 40)); for (let k = 0; k <= n; k++) add([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n], 1); } });
    return { spines, parks, grid, CELL };
  }
  function nearest(sp, p) { // closest point on a spine: distance, and how far along it
    let best = { d: Infinity, s: 0, q: sp.pts[0] };
    for (let i = 1; i < sp.pts.length; i++) {
      const a = sp.pts[i - 1], b = sp.pts[i];
      const KX = 111320 * Math.cos(rad(p[1])), ax = (a[0] - p[0]) * KX, ay = (a[1] - p[1]) * KY, bx = (b[0] - p[0]) * KX, by = (b[1] - p[1]) * KY;
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
      const t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < best.d) best = { d, s: sp.cum[i - 1] + t * (sp.cum[i] - sp.cum[i - 1]), q: [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])] };
    }
    return best;
  }
  function pointAt(sp, s) {
    s = Math.max(0, Math.min(sp.len, s));
    let i = 1; while (i < sp.cum.length - 1 && sp.cum[i] < s) i++;
    const a = sp.pts[i - 1], b = sp.pts[i], seg = sp.cum[i] - sp.cum[i - 1] || 1, t = (s - sp.cum[i - 1]) / seg;
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  }
  function stretch(sp, s0, s1, step) { // points along a spine from s0 to s1 (either direction), every `step` metres
    const n = Math.max(1, Math.round(Math.abs(s1 - s0) / step)), out = [];
    for (let k = 0; k <= n; k++) out.push(pointAt(sp, s0 + (s1 - s0) * k / n));
    return out;
  }
  const steps = (from, to, by) => { const a = []; for (let x = from; x < to; x += by) a.push(x); if (to >= from) a.push(to); return a; }; // always include the very end
  const bearing = (a, b) => Math.atan2((b[0] - a[0]) * Math.cos(rad(a[1])), b[1] - a[1]);
  const angleGap = (x, y) => { let d = Math.abs(x - y) % (2 * Math.PI); return d > Math.PI ? 2 * Math.PI - d : d; };

  // ---------- plans ----------
  // Each plan is a list of legs: { spine, s0, s1 } stretches and { park, laps } laps, joined by street links.
  function plan(G, start, target, opts) {
    opts = opts || {};
    const tol = opts.tolerance || Math.min(0.2, Math.max(0.1, 1500 / target)), reach = Math.min(target * 0.4, 5000);
    const near = G.spines.map(sp => ({ sp, n: nearest(sp, start) })).filter(x => x.n.d < reach && x.sp.len > 800)
      .sort((a, b) => a.n.d - b.n.d).slice(0, 14);
    const out = [];
    const push = p => { p.err = Math.abs(p.est - target) / target; if (p.err <= tol) out.push(p); };
    for (const { sp, n } of near) {
      const linkIn = n.d * LINK;
      for (const dir of [1, -1]) {
        const avail = dir > 0 ? sp.len - n.s : n.s;
        // A) along the spine, then back by streets
        let best = null;
        for (const x of steps(800, avail, 200)) {
          const q = pointAt(sp, n.s + dir * x), back = hav(q, start) * LINK, est = linkIn + x + back;
          if (hav(q, start) < 500) continue; // that's an out and back, handled below
          // the way home should leave in a different direction from the way out, or it retraces the link
          if (n.d > 300 && angleGap(bearing(start, n.q), bearing(start, q)) < 0.5) continue;
          const e = Math.abs(est - target);
          if (!best || e < best.e) best = { e, x, est };
        }
        if (best) push({ kind: 'spine-loop', est: best.est, green: best.x, legs: [{ spine: sp, s0: n.s, s1: n.s + dir * best.x }], names: [sp.name] });
        // B) out and back along the spine
        const x = target / 2 - linkIn;
        if (x >= 1000 && x <= avail) push({ kind: 'out-back', est: 2 * (linkIn + x), green: 2 * x, legs: [{ spine: sp, s0: n.s, s1: n.s + dir * x }, { spine: sp, s0: n.s + dir * x, s1: n.s }], names: [sp.name] });
        // C) along this spine, across to a second spine, along that and home
        for (const { sp: sb } of near) {
          if (sb === sp) continue;
          let bestC = null;
          for (const x1 of steps(800, avail, 400)) {
            const q = pointAt(sp, n.s + dir * x1), nb = nearest(sb, q);
            if (nb.d > 1200) continue;
            for (const dirB of [1, -1]) {
              const availB = dirB > 0 ? sb.len - nb.s : nb.s;
              for (const y of steps(800, availB, 400)) {
                const u = pointAt(sb, nb.s + dirB * y), home = hav(u, start);
                if (home > hav(q, start) * 1.05) continue; // second spine must bring you back towards home
                const est = linkIn + x1 + nb.d * LINK + y + home * LINK, e = Math.abs(est - target);
                if (!bestC || e < bestC.e) bestC = { e, est, x1, y, nb, dirB };
              }
            }
          }
          if (bestC) push({ kind: 'two-spines', est: bestC.est, green: bestC.x1 + bestC.y,
            legs: [{ spine: sp, s0: n.s, s1: n.s + dir * bestC.x1 }, { spine: sb, s0: bestC.nb.s, s1: bestC.nb.s + bestC.dirB * bestC.y }], names: [sp.name, sb.name] });
        }
      }
    }
    // E) along a spine to a park, a lap or two, then back the same way or home by streets
    //    (e.g. Parkland Walk up to Highgate Wood, a lap, and back down)
    const lapParks = G.parks.filter(pk => pk.loop && hav(start, pk.c) < reach + 4000);
    for (const { sp, n } of near.slice(0, 8)) {
      const linkIn = n.d * LINK;
      for (const dir of [1, -1]) {
        const avail = dir > 0 ? sp.len - n.s : n.s;
        const best = new Map();
        for (const x of steps(600, avail, 200)) {
          const q = pointAt(sp, n.s + dir * x);
          for (const pk of lapParks) {
            if (hav(q, pk.c) > 3000) continue;
            const e = nearest(pk.loop, q); if (e.d > 700) continue;
            for (let laps = 1; laps <= 2; laps++) {
              const core = linkIn + x + e.d * LINK + laps * pk.per;
              for (const back of [true, false]) {
                const home = hav(e.q, start);
                if (!back && home < 600) continue;
                const est = back ? core + e.d * LINK + x + linkIn : core + home * LINK, err = Math.abs(est - target);
                const k = pk.name + back, cur = best.get(k);
                if (!cur || err < cur.err) best.set(k, { err, est, x, laps, back, pk, e });
              }
            }
          }
        }
        for (const b of best.values()) {
          if (sp.name.replace(/ (towpath|path)$/i, '') === b.pk.name) continue; // a path inside the park itself is just a lap
          const legs = [{ spine: sp, s0: n.s, s1: n.s + dir * b.x }, { park: b.pk, laps: b.laps, s0: b.e.s }];
          if (b.back) legs.push({ spine: sp, s0: n.s + dir * b.x, s1: n.s });
          push({ kind: b.back ? 'spine-park-back' : 'spine-park', est: b.est, green: (b.back ? 2 : 1) * b.x + b.laps * b.pk.per, legs, names: [sp.name, b.pk.name] });
        }
      }
    }
    // D) laps of a big park nearby
    for (const pk of G.parks) {
      if (!pk.loop || pk.per < 1200) continue;
      if (hav(start, pk.c) > reach + 1500) continue;
      const n = nearest(pk.loop, start); if (n.d > reach) continue;
      const link = n.d * LINK;
      for (let laps = 1; laps <= 3; laps++) {
        const est = 2 * link + laps * pk.per;
        if (Math.abs(est - target) / target <= tol) { push({ kind: 'park-laps', est, green: laps * pk.per, legs: [{ park: pk, laps, s0: n.s }], names: [pk.name] }); break; }
      }
    }
    // rank by how much of it is green, how close to the distance, and how loop-like
    const base = nm => nm.replace(/ (towpath|path)$/i, '');
    out.forEach(p => { const seen = new Set(); p.names = p.names.filter(nm => !seen.has(base(nm)) && seen.add(base(nm))); });
    const rank = p => p.green / target - 1.5 * p.err - (p.kind === 'out-back' ? 0.35 : p.kind === 'spine-park-back' ? 0.15 : 0) - (p.legs.some(l => l.park) ? 0.05 * (p.legs.find(l => l.park).laps - 1) : 0);
    out.sort((a, b) => rank(b) - rank(a));
    const picked = [];
    for (const p of out) { // keep them different from each other
      const key = p.names.map(base).sort().join('+') + p.kind;
      if (picked.some(q => q.names.map(base).sort().join('+') + q.kind === key)) continue;
      picked.push(p); if (picked.length >= (opts.max || 6)) break;
    }
    return picked;
  }

  // Waypoints for the router: start, pinned points along each spine stretch / park ring, start.
  function waypoints(p, start) {
    const spineLen = p.legs.reduce((a, l) => a + (l.spine ? Math.abs(l.s1 - l.s0) : l.park.per * l.laps), 0);
    const step = Math.max(220, spineLen / (MAX_WAYPOINTS - 4));
    const pts = [start], rad = [-1];
    for (const l of p.legs) {
      if (l.spine) {
        // Leave the ends of a stretch to the router: pinning the exact join point makes it run past the
        // real access path and double back. A turnaround in an out-and-back is kept on purpose.
        const dir = Math.sign(l.s1 - l.s0) || 1, len = Math.abs(l.s1 - l.s0), trim = Math.min(150, len / 4);
        const turnIn = p.kind === 'out-back' && l === p.legs[1], turnOut = p.kind === 'out-back' && l === p.legs[0];
        const a = turnIn ? l.s0 + dir * step : l.s0 + dir * trim, b = turnOut ? l.s1 : l.s1 - dir * trim;
        if (Math.abs(b - a) < 1) continue;
        for (const q of stretch(l.spine, a, b, step)) { pts.push(q); rad.push(SPINE_PIN); }
      } else {
        const lp = l.park.loop, n = Math.max(6, Math.round(lp.len / step));
        const at = f => pointAt(lp, (l.s0 + f * lp.len) % lp.len);
        for (let lap = 0; lap < l.laps; lap++) for (let k = 0; k < n; k++) { pts.push(at(k / n)); rad.push(SPINE_PIN); }
        pts.push(at(0)); rad.push(SPINE_PIN);
      }
    }
    pts.push(start); rad.push(-1);
    while (pts.length > MAX_WAYPOINTS) { // thin the pins evenly, never the start or finish
      for (let i = pts.length - 3; i > 1 && pts.length > MAX_WAYPOINTS; i -= 2) { pts.splice(i, 1); rad.splice(i, 1); }
    }
    return { pts: pts.map(q => [+q[0].toFixed(6), +q[1].toFixed(6)]), radiuses: rad.map(r => r < 0 ? 350 : r) };
  }
  // Cut short there-and-back spurs (the router running past a path entrance to touch a waypoint and
  // coming back). Longer ones are kept: an out-and-back turnaround is meant to be there.
  function trimSpurs(c, maxSpur, near) {
    maxSpur = maxSpur || 300; near = near || 12;
    const out = c.slice();
    for (let i = 0; i < out.length - 2; i++) {
      let len = 0, cut = -1;
      for (let j = i + 1; j < out.length; j++) {
        len += hav(out[j - 1], out[j]); if (len > 2 * maxSpur) break;
        if (len > 20 && hav(out[i], out[j]) < near) cut = j;
      }
      if (cut > 0) { out.splice(i + 1, cut - i); i = Math.max(-1, i - 2); }
    }
    return out;
  }

  // ---------- "would someone run this?" ----------
  function resample(c, step) {
    const out = [c[0]]; let acc = 0;
    for (let i = 1; i < c.length; i++) { acc += hav(c[i - 1], c[i]); if (acc >= step) { out.push(c[i]); acc = 0; } }
    return out;
  }
  function turns(c, step, minAngle) {
    const r = resample(c, step); let n = 0;
    for (let i = 2; i < r.length; i++) if (angleGap(bearing(r[i - 1], r[i]), bearing(r[i - 2], r[i - 1])) > minAngle) n++;
    return n;
  }
  function metrics(G, coords, kind) {
    let L = 0; for (let i = 1; i < coords.length; i++) L += hav(coords[i - 1], coords[i]);
    const km = L / 1000 || 1;
    const r100 = resample(coords, 100), seen = new Map(); let rep = 0;
    r100.forEach((p, i) => { const k = Math.round(p[1] / 0.0006) + ',' + Math.round(p[0] / 0.0009); if (seen.has(k) && i - seen.get(k) > 20) rep++; else if (!seen.has(k)) seen.set(k, i); });
    const r50 = resample(coords, 50); let g = 0;
    for (const p of r50) {
      const cx = Math.floor(p[0] / G.CELL), cy = Math.floor(p[1] / G.CELL); let hit = false;
      for (let dx = -1; dx <= 1 && !hit; dx++) for (let dy = -1; dy <= 1 && !hit; dy++) if (G.grid.has((cx + dx) + ',' + (cy + dy))) hit = true;
      if (!hit) hit = G.parks.some(pk => Math.abs(pk.c[1] - p[1]) < 0.03 && Math.abs(pk.c[0] - p[0]) < 0.05 && inRing(p, pk.ring));
      if (hit) g++;
    }
    return {
      km, sharpPerKm: turns(coords, 100, rad(60)) / km,
      turnbacks: Math.max(0, turns(coords, 40, rad(150)) - (kind === 'out-back' ? 1 : 0)),
      repeat: r100.length ? rep / r100.length : 0, green: r50.length ? g / r50.length : 0
    };
  }
  function inRing(p, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i], b = ring[j];
      if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
    }
    return inside;
  }
  // Lower is better. Calibrated on real London runs: about 1 sharp turn per km, under 10% repeated ground.
  // Out-and-backs and park laps repeat ground on purpose; only the extra beyond that counts.
  const repeatAllowed = (kind, laps) => kind === 'out-back' || kind === 'spine-park-back' ? 0.6 : kind === 'park-laps' ? 0.2 + (laps - 1) / laps : kind === 'spine-park' ? 0.15 + 0.4 * (laps - 1) / laps : 0.15;
  function naturalPenalty(m, kind, laps) {
    const turnsOk = /park/.test(kind) ? 2 : 1.2;
    return 30 * Math.max(0, m.sharpPerKm - turnsOk) + 40 * m.turnbacks + 120 * Math.max(0, m.repeat - repeatAllowed(kind, laps || 1));
  }
  const isNatural = (m, kind, laps) => m.turnbacks <= 2 && m.sharpPerKm <= 3 && m.repeat <= repeatAllowed(kind, laps || 1) + 0.15;

  // When the router can't use one of our pins (no path within reach, or no way between two pins),
  // drop that pin and try again. Returns new waypoints, or null if there's nothing sensible to drop.
  function dropFailedPin(w, message) {
    const m = String(message || '');
    const a = /coordinate (\d+)/.exec(m), b = /between points (\d+)\D*?\(.*?\)\D*?(\d+)/.exec(m);
    // no way between two pins: one of them is on a bit of path the router sees as cut off, so drop both
    const drop = (a ? [+a[1]] : b ? [+b[1], +b[2]] : []).filter(k => k > 0 && k < w.pts.length - 1); // never the start or finish
    if (!drop.length || w.pts.length - drop.length < 3) return null;
    return { pts: w.pts.filter((_, i) => !drop.includes(i)), radiuses: w.radiuses.filter((_, i) => !drop.includes(i)) };
  }
  function describe(p) { // one line for the route card
    const lap = p.legs.find(l => l.park), laps = lap ? (lap.laps > 1 ? lap.laps + ' laps of ' : 'a lap of ') + lap.park.name : '';
    const on = nm => (/(path|towpath|walk|way|trail|greenway|canal|river|brook)$/i.test(nm) ? 'along ' : 'through ') + nm, sp = p.names[0];
    switch (p.kind) {
      case 'out-back': return 'out and back ' + on(sp);
      case 'spine-loop': return on(sp) + ', back by streets';
      case 'two-spines': return p.names.length > 1 ? 'out ' + on(sp) + ', back ' + on(p.names[1]) : 'a loop on the paths of ' + sp;
      case 'spine-park-back': return on(sp) + ' to ' + laps + ', and back the same way';
      case 'spine-park': return on(sp) + ', ' + laps + ', back by streets';
      case 'park-laps': return laps;
    }
    return p.names.join(', ');
  }
  root.WaymarkPlanner = { inRing, describe, dropFailedPin, prepare, plan, waypoints, trimSpurs, metrics, naturalPenalty, isNatural, nearest, hav };
})(typeof globalThis !== 'undefined' ? globalThis : this);
