// Spine-first planner: runs on the real green data, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
await import('../public/planner.js');
const P = globalThis.WaymarkPlanner;
const G = P.prepare(JSON.parse(fs.readFileSync(new URL('../public/data/green.json', import.meta.url))));
const FINSBURY_PARK = G.parks.find(p => p.name === 'Finsbury Park').c, HACKNEY = [-0.0553, 51.5345];

test('green data has spines and traced park laps', () => {
  assert.ok(G.spines.length > 100);
  assert.ok(G.parks.filter(p => p.loop).length > 50);
  assert.ok(G.spines.some(s => s.name === 'Parkland Walk'));
});

test('plans near Finsbury Park use the local green paths', () => {
  const plans = P.plan(G, FINSBURY_PARK, 10000);
  assert.ok(plans.length >= 3);
  assert.ok(plans.some(p => p.names.some(n => /Parkland Walk|New River|Finsbury|Highgate/.test(n))), plans.map(p => p.names).join(' | '));
  for (const p of plans) assert.ok(Math.abs(p.est - 10000) <= 1500, `${p.kind} est ${p.est}`);
});

test('every plan fits the routing service waypoint limit', () => {
  for (const [s, km] of [[FINSBURY_PARK, 30], [HACKNEY, 21], [HACKNEY, 8]]) for (const p of P.plan(G, s, km * 1000)) {
    const w = P.waypoints(p, s);
    assert.ok(w.pts.length <= 50 && w.pts.length === w.radiuses.length, `${p.kind}: ${w.pts.length}`);
    assert.deepEqual(w.pts[0], [+s[0].toFixed(6), +s[1].toFixed(6)]);
    assert.ok(P.describe(p).length > 5);
  }
});

test('short spurs are trimmed, an out-and-back is kept', () => {
  const line = [[0, 51.5], [0.002, 51.5], [0.002, 51.5009], [0.002, 51.5], [0.004, 51.5]]; // 100 m spur north
  assert.equal(P.trimSpurs(line).length, 3);
  const outback = [[0, 51.5], [0.02, 51.5], [0, 51.5]]; // 1.4 km each way
  assert.equal(P.trimSpurs(outback).length, 3);
});

test('naturalness: staircase streets score worse than a towpath', () => {
  const stair = []; for (let i = 0; i < 40; i++) stair.push([-0.1 + Math.floor((i + 1) / 2) * 0.0015, 51.55 + Math.floor(i / 2) * 0.001]);
  const straight = []; for (let i = 0; i < 40; i++) straight.push([-0.1 + i * 0.0015, 51.55 + i * 0.0002]);
  const a = P.metrics(G, stair, 'loop'), b = P.metrics(G, straight, 'loop');
  assert.ok(a.sharpPerKm > b.sharpPerKm + 1);
  assert.ok(P.naturalPenalty(a, 'loop') > P.naturalPenalty(b, 'loop'));
});

test('a pin the router cannot use is dropped, never the start or finish', () => {
  const w = { pts: Array.from({ length: 10 }, (_, i) => [i, 0]), radiuses: Array(10).fill(35) };
  assert.equal(P.dropFailedPin(w, 'Could not find routable point within a radius of 35.0 meters of specified coordinate 3: -0.2 51.4').pts.length, 9);
  assert.equal(P.dropFailedPin(w, 'Unable to find a route between points 6 (-0.0452880 51.5939930) and 7 (-0.0447460 51.5959260).').pts.length, 8);
  assert.equal(P.dropFailedPin(w, 'Could not find routable point within a radius of 350.0 meters of specified coordinate 0: -0.2 51.4'), null);
  assert.equal(P.dropFailedPin(w, 'something else'), null);
});
