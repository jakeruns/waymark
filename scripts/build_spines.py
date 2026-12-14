"""Find London's green "spines" (towpaths, riverside paths, old railway walks, long park paths) and named parks.

Reads graph.npz / graph_meta.json / landuse.parquet from DATA_DIR, writes public/data/green.json:
  spines: [{name, kind: 'water'|'trail', km, pts: [[lng,lat], ...]}]   ordered polylines a runner can follow end to end
  parks:  [{name, ha, c: [lng,lat], ring: [[lng,lat], ...]}]         named parks big enough for laps
Run:  python3 scripts/build_spines.py /path/to/data public/data/green.json
"""
import sys, json, math, collections
import numpy as np
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components, dijkstra
import pyarrow.parquet as pq
import shapely
from shapely import wkb

DATA, OUT = sys.argv[1], sys.argv[2]
sys.path.insert(0, __import__('os').path.dirname(__file__))
from cities import B
LAT0 = B['lat0']
KX, KY = 111320 * math.cos(math.radians(LAT0)), 111320.0
G = np.load(f'{DATA}/graph.npz')
meta = json.load(open(f'{DATA}/graph_meta.json'))
u, v, L, green, offs, ll = G['u'], G['v'], G['length'].astype(float), G['green'], G['offs'], G['ll']
name, wname, cls = G['name'], G['wname'], G['cls']
N = len(G['nodes'])
names = meta['names']
MIN_SPINE = 1500  # metres

# Green edges, plus short street links between them (a towpath is broken by every road crossing)
touch = np.zeros(N, bool); g = green > 0
touch[u[g]] = True; touch[v[g]] = True
bridge = (~g) & (L < 60) & touch[u] & touch[v]
use = g | bridge
idx = np.nonzero(use)[0]
print('green edges', int(g.sum()), 'bridges', int(bridge.sum()))

W = L.copy(); W[bridge] *= 3  # prefer staying on the green
A = coo_matrix((W[idx], (u[idx], v[idx])), shape=(N, N)).tocsr()
A = A.minimum(A.T) + (A - A.minimum(A.T)) if False else (A + A.T)  # undirected
# duplicate parallel edges add up in a sparse sum; rebuild with min weight instead
A = coo_matrix((np.r_[W[idx], W[idx]], (np.r_[u[idx], v[idx]], np.r_[v[idx], u[idx]])), shape=(N, N))
A.sum_duplicates()  # sums parallels: rare, acceptable for path finding
A = A.tocsr()
edge_of = {}
for e in idx:
    a, b = int(u[e]), int(v[e])
    k = (min(a, b), max(a, b))
    if k not in edge_of or L[e] < L[edge_of[k]]: edge_of[k] = e

ncomp, lab = connected_components(A, directed=False)
comp_len = collections.Counter()
for e in np.nonzero(g)[0]: comp_len[lab[u[e]]] += L[e]
big = [c for c, x in comp_len.items() if x >= MIN_SPINE]
print('components', ncomp, 'with >= 1.5 km of green', len(big))


def path_edges(pred, a, b):
    out, x = [], b
    while x != a and x >= 0:
        p = pred[x]
        if p < 0: return None
        out.append(edge_of[(min(p, x), max(p, x))]); x = p
    return out[::-1]


def edge_coords(e, frm):
    c = ll[offs[e]:offs[e + 1]]
    return c if u[e] == frm else c[::-1]


spines = []
A = A.tolil()
for c in big:
    members = np.nonzero(lab == c)[0]
    for rep in range(6):
        start = members[0]
        d0 = dijkstra(A, indices=start, limit=np.inf, directed=False)
        reach = np.isfinite(d0)
        if reach.sum() < 2: break
        a = int(np.argmax(np.where(reach, d0, -1)))
        d1, pred = dijkstra(A, indices=a, directed=False, return_predecessors=True)
        reach = np.isfinite(d1)
        b = int(np.argmax(np.where(reach, d1, -1)))
        es = path_edges(pred, a, b)
        if not es: break
        glen = sum(L[e] for e in es if green[e] > 0)
        if glen < MIN_SPINE: break
        pts, cur = [], a
        for e in es:
            seg = edge_coords(e, cur)
            pts.extend(seg.tolist() if not pts else seg[1:].tolist())
            cur = int(v[e]) if u[e] == cur else int(u[e])
        water = sum(L[e] for e in es if green[e] == 2)
        wn = collections.Counter(); sn = collections.Counter()
        for e in es:
            if green[e] == 2 and names[wname[e]]: wn[names[wname[e]]] += L[e]
            if names[name[e]] and green[e] > 0: sn[names[name[e]]] += L[e]
        spines.append({'kind': 'water' if water > 0.5 * glen else 'trail', 'len': float(sum(L[e] for e in es)), 'green': float(glen),
                       'wn': wn.most_common(1)[0][0] if wn else '', 'sn': sn.most_common(1)[0][0] if sn else '', 'pts': pts, 'edges': es})
        # take this path out and look for the next-longest one in the same network
        for e in es:
            A[int(u[e]), int(v[e])] = 0; A[int(v[e]), int(u[e])] = 0
        members = members[np.isfinite(d0[members])] if False else members
print('raw spines', len(spines))

# ---- parks: named green areas big enough for a lap ----
lu = pq.read_table(f'{DATA}/landuse.parquet').to_pylist()
parks = []
for r in lu:
    if (r['subtype'], r['class']) not in {('park', 'park'), ('recreation', 'recreation_ground'), ('protected', 'nature_reserve'), ('park', 'village_green')}: continue
    nm = (r['names'] or {}).get('primary')
    if not nm: continue
    gm = wkb.loads(r['geometry'])
    if gm.geom_type == 'MultiPolygon': gm = max(gm.geoms, key=lambda p: p.area)
    if gm.geom_type != 'Polygon': continue
    pm = shapely.transform(gm, lambda q: np.column_stack([q[:, 0] * KX, q[:, 1] * KY]))
    ha = pm.area / 1e4
    if ha < 6: continue
    ring = pm.exterior.simplify(12)
    parks.append({'name': nm, 'ha': round(ha, 1), 'c': [round(pm.centroid.x / KX, 5), round(pm.centroid.y / KY, 5)],
                  'ring': [[round(x / KX, 5), round(y / KY, 5)] for x, y in ring.coords], '_poly': pm})
# drop duplicates (same name, overlapping)
parks.sort(key=lambda p: -p['ha'])
kept = []
for p in parks:
    if any(k['name'] == p['name'] and k['_poly'].intersects(p['_poly']) for k in kept): continue
    kept.append(p)
parks = kept
print('parks', len(parks))
park_tree = shapely.STRtree([p['_poly'] for p in parks])

# ---- park laps: a real circuit on the park's own paths, close to its edge ----
from scipy.spatial import cKDTree
from scipy.sparse.csgraph import connected_components as ccomp
nodes_ll = G['nodes']
gi = np.nonzero(green == 1)[0]
mid = ll[offs[gi] + (offs[gi + 1] - offs[gi]) // 2]
mid_tree = shapely.STRtree(shapely.points(mid[:, 0] * KX, mid[:, 1] * KY))


def lap_for(p):
    poly = p['_poly']
    es = gi[mid_tree.query(poly.buffer(25), predicate='contains')]
    if L[es].sum() < 1500: return None
    loc = {}
    for n in np.r_[u[es], v[es]]: loc.setdefault(int(n), len(loc))
    a = np.array([loc[int(x)] for x in u[es]]); b = np.array([loc[int(x)] for x in v[es]])
    M = coo_matrix((np.r_[L[es], L[es]], (np.r_[a, b], np.r_[b, a])), shape=(len(loc), len(loc))).tocsr()
    nc, lb = ccomp(M, directed=False)
    big = np.argmax(np.bincount(lb))
    ids = np.array(list(loc.keys()))
    keep = np.nonzero(lb == big)[0]
    xy = np.column_stack([nodes_ll[ids[keep], 0] * KX, nodes_ll[ids[keep], 1] * KY])
    tree = cKDTree(xy)
    inner = poly.buffer(-30)
    if inner.is_empty: return None
    if inner.geom_type == 'MultiPolygon': inner = max(inner.geoms, key=lambda q: q.area)
    ring = inner.exterior
    n = max(8, int(ring.length / 120))
    seq = []
    for k in range(n):
        q = ring.interpolate(k / n, normalized=True)
        d, j = tree.query([q.x, q.y])
        if d < 90 and (not seq or seq[-1] != keep[j]): seq.append(int(keep[j]))
    if len(seq) > 1 and seq[0] == seq[-1]: seq.pop()
    if len(seq) < 5: return None
    eid = {}
    for k, e in enumerate(es):
        key = (min(a[k], b[k]), max(a[k], b[k]))
        if key not in eid or L[e] < L[es[eid[key]]]: eid[key] = k
    cache = {}

    def leg(x, y):
        if (x, y) not in cache:
            _, pr = dijkstra(M, indices=x, return_predecessors=True)
            out, z = [], y
            while z != x:
                pz = pr[z]
                if pz < 0: cache[(x, y)] = None; return None
                out.append((pz, z)); z = pz
            cache[(x, y)] = out[::-1]
        return cache[(x, y)]

    def loop(sq):
        steps = []
        for i in range(len(sq)):
            lg = leg(sq[i], sq[(i + 1) % len(sq)])
            if lg is None: return None, 1e9, 1
            steps += lg
        # cancel dead-end spurs (a -> b straight back to a), which a runner would never do
        st = []
        for x, y in steps:
            if st and st[-1] == (y, x): st.pop()
            else: st.append((x, y))
        while len(st) > 1 and st[0] == (st[-1][1], st[-1][0]): st = st[1:-1]
        steps = st
        if not steps: return None, 1e9, 1
        cnt = collections.Counter((min(x, y), max(x, y)) for x, y in steps)
        tot = sum(L[es[eid[k]]] * c for k, c in cnt.items())
        rep = sum(L[es[eid[k]]] * (c - 1) for k, c in cnt.items() if c > 1)
        return steps, tot, rep / max(tot, 1)

    def hairpins(steps):
        pts = []
        for x, y in steps:
            e = es[eid[(min(x, y), max(x, y))]]
            c = ll[offs[e]:offs[e + 1]]
            if u[e] != ids[x]: c = c[::-1]
            pts.extend(c.tolist() if not pts else c[1:].tolist())
        pts = pts + pts[1:]
        r = [pts[0]]; acc = 0
        for i in range(1, len(pts)):
            acc += math.hypot((pts[i][0] - pts[i - 1][0]) * KX, (pts[i][1] - pts[i - 1][1]) * KY)
            if acc >= 40: r.append(pts[i]); acc = 0
        n = 0
        for i in range(2, len(r)):
            b1 = math.atan2((r[i - 1][0] - r[i - 2][0]) * KX, (r[i - 1][1] - r[i - 2][1]) * KY)
            b2 = math.atan2((r[i][0] - r[i - 1][0]) * KX, (r[i][1] - r[i - 1][1]) * KY)
            d = abs(b1 - b2) % (2 * math.pi); d = min(d, 2 * math.pi - d)
            if d > math.radians(150): n += 1
        return n

    def score(sq):
        st, t, r = loop(sq)
        if st is None: return None, 1e9, 1, 99, 1e9
        h = hairpins(st)
        return st, t, r, h, r + 0.04 * h

    steps, tot, rep, hp, sc = score(seq)
    improved = True
    while improved and sc > 0.02 and len(seq) > 5:
        improved = False
        for i in range(len(seq)):
            s2 = seq[:i] + seq[i + 1:]
            st, t2, r2, h2, c2 = score(s2)
            if st is not None and c2 < sc - 0.005 and t2 >= 1200:
                seq, steps, tot, rep, hp, sc, improved = s2, st, t2, r2, h2, c2, True
                break
    if steps is None or rep > 0.08 or hp > 0 or tot < 1200: return None
    pts = []
    for x, y in steps:
        e = es[eid[(min(x, y), max(x, y))]]
        c = ll[offs[e]:offs[e + 1]]
        if u[e] != ids[x]: c = c[::-1]
        pts.extend(c.tolist() if not pts else c[1:].tolist())
    lap = shapely.LineString([(x * KX, y * KY) for x, y in pts]).simplify(6)
    return {'km': round(tot / 1000, 2), 'pts': [[round(x / KX, 5), round(y / KY, 5)] for x, y in lap.coords]}


nl = 0
for p in parks:
    try: lp = lap_for(p)
    except Exception as ex: lp = None
    if lp: p['lap'] = lp; nl += 1
print('park laps', nl, 'of', len(parks))


# ---- name each spine and simplify it ----
# water-area names that are really stretches of a better-known path
ALIAS = {'Pool of London': 'Thames Path', 'Chiswick Quay Marina': 'Thames Path', 'River Thames': 'Thames Path', 'Tideway': 'Thames Path'}
out = []
for s in sorted(spines, key=lambda s: -s['green']):
    line = shapely.LineString([(x * KX, y * KY) for x, y in s['pts']])
    sn = s['sn']
    path_like = any(w in sn for w in ('Path', 'Walk', 'Trail', 'Greenway', 'Towpath', 'towpath', 'Parkland', 'Canal', 'River', 'Navigation', 'Brook'))
    nm = s['wn'] if s['kind'] == 'water' else (sn if path_like else '')
    if not nm:
        hits = park_tree.query(line, predicate='intersects')
        if len(hits):
            pk = max((parks[i] for i in hits), key=lambda p: p['_poly'].intersection(line).length)
            nm = pk['name']
    nm = ALIAS.get(nm, nm)
    if not nm: nm = s['wn'] or sn
    if nm and nm != 'Thames Path' and any(w in nm for w in ('Canal', 'Navigation', 'River', 'Brook', 'Creek', 'Cut')) and not any(w in nm.lower() for w in ('path', 'towpath', 'walk', 'way')):
        nm = nm + (' towpath' if 'Canal' in nm or 'Navigation' in nm else ' path')
    simp = line.simplify(6)
    out.append({'name': nm or 'Green path', 'kind': s['kind'], 'km': round(s['len'] / 1000, 2), 'greenShare': round(s['green'] / s['len'], 2),
                'pts': [[round(x / KX, 5), round(y / KY, 5)] for x, y in simp.coords]})
for p in parks: del p['_poly']
json.dump({'source': 'Overture Maps (OpenStreetMap contributors, ODbL)', 'spines': out, 'parks': parks}, open(OUT, 'w'), separators=(',', ':'))
print('spines', len(out), 'total km', round(sum(s['km'] for s in out)), 'file KB', round(len(open(OUT).read()) / 1024))
for s in out[:40]: print(f"{s['km']:6.1f} km  {s['kind']:5}  {s['greenShare']:.2f}  {s['name']}")
