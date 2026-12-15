// Pack a walking graph (bench export: nodes/rowptr/nbr/nedge/elen/ecls/eu/goffs/gll .bin + graph.json)
// into the compact file the /api/links function uses to plan street links with few turns.
// Usage: node scripts/build_links.mjs <graph dir> <out.bin.gz>
import fs from 'node:fs';
import zlib from 'node:zlib';
const [D, OUT] = process.argv.slice(2);
const meta = JSON.parse(fs.readFileSync(D + '/graph.json'));
const load = (n, T) => { const b = fs.readFileSync(D + '/' + n + '.bin'); return new T(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };
const nodes = load('nodes', Float64Array), rowptr = load('rowptr', Int32Array), nbr = load('nbr', Int32Array), nedge = load('nedge', Int32Array);
const elen = load('elen', Float32Array), ecls = load('ecls', Int8Array), eu = load('eu', Int32Array), goffs = load('goffs', Int32Array), gll = load('gll', Float64Array);
const N = meta.N, E = meta.E, A = rowptr[N], cl = meta.classes;
const KX = 111320 * Math.cos(rad(nodes[1])), KY = 111320;
function rad(d) { return d * Math.PI / 180; }
// What a runner would rather avoid on the way to the good bits: steps, big roads, service alleys.
const PEN = { steps: 2, trunk: 1.3, primary: 1.12, service: 1.3, track: 1.1 };
const cost = new Float32Array(E);
for (let e = 0; e < E; e++) cost[e] = elen[e] * (PEN[cl[ecls[e]]] || 1);
let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
for (let i = 0; i < N; i++) { x0 = Math.min(x0, nodes[2 * i]); x1 = Math.max(x1, nodes[2 * i]); y0 = Math.min(y0, nodes[2 * i + 1]); y1 = Math.max(y1, nodes[2 * i + 1]); }
const qx = x => Math.round((x - x0) / (x1 - x0) * 65535), qy = y => Math.round((y - y0) / (y1 - y0) * 65535);
const lon = new Uint16Array(N), lat = new Uint16Array(N);
for (let i = 0; i < N; i++) { lon[i] = qx(nodes[2 * i]); lat[i] = qy(nodes[2 * i + 1]); }
// bearing of an edge leaving node `from`, and as it arrives at the other end, from ~30 m of its shape
const B = (ax, ay, bx, by) => Math.atan2((bx - ax) * KX, (by - ay) * KY);
const qb = b => (Math.round(b / Math.PI * 128) + 256) % 256 - 128;
function ends(e, from) {
  const a = goffs[e], b = goffs[e + 1] - 1, fwd = eu[e] === from;
  const P = k => [gll[2 * k], gll[2 * k + 1]], d = (p, q) => Math.hypot((p[0] - q[0]) * KX, (p[1] - q[1]) * KY);
  const s0 = fwd ? a : b, st = fwd ? 1 : -1, e0 = fwd ? b : a;
  let k = s0 + st; while (k !== e0 && d(P(k), P(s0)) < 30) k += st; if (k < a || k > b) k = e0;
  const sb = B(...P(s0), ...P(k));
  let j = e0 - st; while (j !== s0 && d(P(j), P(e0)) < 30) j -= st; if (j < a || j > b) j = s0;
  const eb = B(...P(j), ...P(e0));
  return [sb, eb];
}
const sb = new Int8Array(A), eb = new Int8Array(A);
for (let x = 0; x < N; x++) for (let k = rowptr[x]; k < rowptr[x + 1]; k++) { const [s, t] = ends(nedge[k], x); sb[k] = qb(s); eb[k] = qb(t); }
// a point halfway along each edge, for steering pins that sit on the street rather than at a junction
const mlon = new Uint16Array(E), mlat = new Uint16Array(E);
for (let e = 0; e < E; e++) {
  const a = goffs[e], b = goffs[e + 1] - 1; let L = 0; for (let k = a; k < b; k++) L += Math.hypot((gll[2 * k + 2] - gll[2 * k]) * KX, (gll[2 * k + 3] - gll[2 * k + 1]) * KY);
  let acc = 0, mx = gll[2 * a], my = gll[2 * a + 1];
  for (let k = a; k < b; k++) { const s = Math.hypot((gll[2 * k + 2] - gll[2 * k]) * KX, (gll[2 * k + 3] - gll[2 * k + 1]) * KY); if (acc + s >= L / 2) { const t = s ? (L / 2 - acc) / s : 0; mx = gll[2 * k] + (gll[2 * k + 2] - gll[2 * k]) * t; my = gll[2 * k + 1] + (gll[2 * k + 3] - gll[2 * k + 1]) * t; break; } acc += s; }
  mlon[e] = qx(mx); mlat[e] = qy(my);
}
const head = Buffer.from(JSON.stringify({ N, E, A, box: [x0, y0, x1, y1] }).padEnd(256));
const parts = [head, rowptr, nbr, nedge, cost, lon, lat, mlon, mlat, sb, eb].map(a => Buffer.isBuffer(a) ? a : Buffer.from(a.buffer, a.byteOffset, a.byteLength));
const buf = Buffer.concat(parts);
fs.writeFileSync(OUT, zlib.gzipSync(buf, { level: 9 }));
console.log(OUT, (buf.length / 1e6).toFixed(1) + ' MB raw', (fs.statSync(OUT).size / 1e6).toFixed(1) + ' MB gz');
