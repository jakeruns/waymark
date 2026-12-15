"""Winter data for one city: where the lights are, which parks shut at dusk, running tracks and hill-rep spots.

    CITY=london GRAPH_DIR=<build_network output> python3 scripts/build_winter.py

Reads public/data/green[-city].json (spines, parks) and the graph.npz/graph_meta.json written by build_network.py.
Downloads (and caches in ./winter-cache):
  - Overture Maps base land_use (parks' opening_hours, running tracks) and infrastructure (street lamps); OpenStreetMap-derived, ODbL
  - AWS Terrain Tiles (terrarium, zoom 14) for elevation
Writes public/data/winter[-city].json.
"""
import os, sys, json, math, collections, io, concurrent.futures as cf, urllib.request
import numpy as np

sys.path.insert(0, os.path.dirname(__file__))
from cities import B, CITY

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SUFFIX = '' if CITY == 'london' else '-' + CITY
GREEN = json.load(open(f'{ROOT}/public/data/green{SUFFIX}.json'))
GRAPH_DIR = os.environ.get('GRAPH_DIR', '.')
CACHE = os.environ.get('CACHE', 'winter-cache'); os.makedirs(CACHE, exist_ok=True)
RELEASE = os.environ.get('OVERTURE_RELEASE', '2026-11-18.0')
LAMP_CELL = (0.0003, 0.00045)  # about 33 m x 31 m at these latitudes; the app uses the same numbers


def overture(kind, cols, out):
    path = f'{CACHE}/{CITY}-{kind}.parquet'
    if not os.path.exists(path):
        import pyarrow.dataset as ds, pyarrow.fs as pfs, pyarrow.parquet as pq
        proxy = os.environ.get('HTTPS_PROXY')
        fs = pfs.S3FileSystem(anonymous=True, region='us-west-2', **({'proxy_options': proxy} if proxy else {}))
        d = ds.dataset(f'overturemaps-us-west-2/release/{RELEASE}/theme=base/type={kind}/', filesystem=fs, format='parquet')
        f = (ds.field('bbox', 'xmin') < B['xmax']) & (ds.field('bbox', 'xmax') > B['xmin']) & (ds.field('bbox', 'ymin') < B['ymax']) & (ds.field('bbox', 'ymax') > B['ymin'])
        pq.write_table(d.to_table(columns=cols, filter=f), path)
    import pyarrow.parquet as pq
    return pq.read_table(path).to_pylist()


import shapely.wkb as W
from shapely.geometry import Point, Polygon, LineString
from shapely.strtree import STRtree

hav = lambda a, b: 6371000 * 2 * math.asin(math.sqrt(math.sin(math.radians(b[1] - a[1]) / 2) ** 2 + math.cos(math.radians(a[1])) * math.cos(math.radians(b[1])) * math.sin(math.radians(b[0] - a[0]) / 2) ** 2))

# ---------- street lamps ----------
infra = overture('infrastructure', ['class', 'geometry'], None)
lamps = [W.loads(r['geometry']) for r in infra if r['class'] in ('street_lamp', 'lighting')]
lamps = [p for p in lamps if p.geom_type == 'Point']
cells = sorted({(round(p.y / LAMP_CELL[0]), round(p.x / LAMP_CELL[1])) for p in lamps})
print('lamps', len(lamps), 'cells', len(cells))
lampset = set(cells)
def lit_at(lon, lat):
    a, b = round(lat / LAMP_CELL[0]), round(lon / LAMP_CELL[1])
    return any((a + i, b + j) in lampset for i in (-1, 0, 1) for j in (-1, 0, 1))

# ---------- spines: share of each with a mapped lamp nearby ----------
spine_lit = []
for sp in GREEN['spines']:
    pts = sp['pts']; n = lit = 0
    for i in range(1, len(pts)):
        a, b = pts[i - 1], pts[i]; L = hav(a, b); k = max(1, int(L // 25))
        for s in range(k):
            t = (s + .5) / k; n += 1; lit += lit_at(a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]))
    spine_lit.append(round(lit / n, 2) if n else 0)
print('spines mostly lit (>=60%):', sum(x >= .6 for x in spine_lit), 'of', len(spine_lit))

# ---------- parks: opening hours, and how much of the park has lamps ----------
land = overture('land_use', ['names', 'subtype', 'class', 'source_tags', 'geometry'], None)
def tags(r): return dict(r['source_tags'] or [])
def closes(oh):
    """'dusk' if the park shuts around sunset (or before 6 pm in winter), 'open' if open late, None if unknown."""
    s = oh.lower()
    if '24/7' in s or '00:00-24:00' in s: return 'open'
    winter = s
    for part in s.replace(',', ';').split(';'):
        if any(m in part for m in ('nov', 'dec', 'jan', 'oct-mar')): winter = part; break
    if any(w in winter for w in ('dusk', 'sunset')): return 'dusk'
    import re
    ends = [int(h) * 60 + int(m) for h, m in re.findall(r'-\s*(\d{1,2}):(\d{2})', winter)]
    if ends: return 'dusk' if max(ends) <= 18 * 60 else 'open'
    return None
named_oh = []
for r in land:
    if r['subtype'] not in ('park', 'recreation', 'protected'): continue
    t = tags(r)
    if 'opening_hours' not in t: continue
    c = closes(t['opening_hours'])
    if c and r['names']: named_oh.append((r['names'].get('primary', ''), W.loads(r['geometry']).representative_point(), c))
park_hours = {}
for i, p in enumerate(GREEN['parks']):
    c = Point(p['c'])
    for nm, pt, cl in named_oh:
        if nm == p['name'] and hav((pt.x, pt.y), (c.x, c.y)) < 1200: park_hours[i] = cl; break
park_lit = []
for p in GREEN['parks']:
    ring = p['ring']; poly = Polygon(ring); minx, miny, maxx, maxy = poly.bounds; n = lit = 0
    for la in np.arange(miny, maxy, LAMP_CELL[0] * 2):
        for lo in np.arange(minx, maxx, LAMP_CELL[1] * 2):
            if poly.contains(Point(lo, la)): n += 1; lit += lit_at(lo, la)
    park_lit.append(round(lit / n, 2) if n else 0)
print('parks with hours', len(park_hours), collections.Counter(park_hours.values()), 'parks mostly lit', sum(x >= .5 for x in park_lit))

# ---------- running tracks ----------
schools = [W.loads(r['geometry']) for r in land if r['subtype'] == 'education']
school_tree = STRtree(schools)
parks_named = [(Polygon(p['ring']), p['name']) for p in GREEN['parks']]
tracks = []
for r in land:
    if r['class'] != 'track': continue
    t = tags(r)
    if t.get('sport', '') not in ('athletics', 'running') or t.get('access') in ('private', 'no'): continue
    g = W.loads(r['geometry']); c = g.representative_point()
    name = (r['names'] or {}).get('primary')
    if not name and len(school_tree.query(c, predicate='intersects')): continue  # unnamed school tracks aren't open to the public
    if name and 'school' in name.lower(): continue
    lap = g.exterior.length if g.geom_type == 'Polygon' else g.length
    lap_m = lap * 111320 * math.cos(math.radians(c.y)) * 0.85 + lap * 110540 * 0.15  # rough, it's mostly an oval
    if not name:
        inside = [n for poly, n in parks_named if poly.contains(c)]
        if not inside: continue
        name = f'{inside[0]} track'
        if 'school' in name.lower(): continue
    tracks.append({'name': name[:60], 'c': [round(c.x, 5), round(c.y, 5)], **({'surface': t['surface']} if t.get('surface') else {}), **({'fee': True} if t.get('fee') == 'yes' else {})})
# one per place (a track can be mapped as an area and as lanes)
uniq = []
for tr in sorted(tracks, key=lambda x: x['name'].endswith(' track')):
    if not any(hav(tr['c'], u['c']) < 500 for u in uniq): uniq.append(tr)
tracks = uniq
print('tracks', len(tracks))

# ---------- hills: steady climbs of 150-700 m on quiet streets and paths ----------
G = np.load(f'{GRAPH_DIR}/graph.npz'); meta = json.load(open(f'{GRAPH_DIR}/graph_meta.json'))
CLS = meta['classes']; NAMES = meta['names']
u, v, L, cls, name, nodes, green = G['u'], G['v'], G['length'], G['cls'], G['name'], G['nodes'], G['green']
ok_cls = np.array([c in ('residential', 'unclassified', 'tertiary', 'living_street', 'footway', 'path', 'pedestrian', 'cycleway', 'track', 'bridleway', 'service', 'secondary') for c in CLS])
Z = 14
def tile_xy(lon, lat):
    n = 2 ** Z; x = (lon + 180) / 360 * n
    y = (1 - math.log(math.tan(math.radians(lat)) + 1 / math.cos(math.radians(lat))) / math.pi) / 2 * n
    return x, y
x0, y0 = tile_xy(B['xmin'], B['ymax']); x1, y1 = tile_xy(B['xmax'], B['ymin'])
need = [(x, y) for x in range(int(x0), int(x1) + 1) for y in range(int(y0), int(y1) + 1)]
def fetch(xy):
    x, y = xy; p = f'{CACHE}/t{Z}-{x}-{y}.png'
    if not os.path.exists(p):
        for k in range(4):
            try:
                with urllib.request.urlopen(f'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{Z}/{x}/{y}.png', timeout=60) as r: open(p, 'wb').write(r.read()); break
            except Exception as e:
                if k == 3: raise
    return p
with cf.ThreadPoolExecutor(8) as ex: list(ex.map(fetch, need))
from PIL import Image
tiles = {}
def elev(lon, lat):
    x, y = tile_xy(lon, lat); tx, ty = int(x), int(y)
    if (tx, ty) not in tiles:
        a = np.asarray(Image.open(fetch((tx, ty))).convert('RGB')).astype(np.float32)
        tiles[(tx, ty)] = a[..., 0] * 256 + a[..., 1] + a[..., 2] / 256 - 32768
    px, py = min(255, int((x - tx) * 256)), min(255, int((y - ty) * 256))
    return float(tiles[(tx, ty)][py, px])
print('tiles', len(need))
H = np.array([elev(lo, la) for lo, la in nodes], dtype=np.float32)
print('elevations done, range', float(H.min()), float(H.max()))
adj = collections.defaultdict(list)
for e in np.nonzero(ok_cls[cls])[0]:
    adj[int(u[e])].append((int(v[e]), int(e))); adj[int(v[e])].append((int(u[e]), int(e)))
def bearing(a, b):
    return math.atan2((nodes[b][0] - nodes[a][0]) * math.cos(math.radians(nodes[a][1])), nodes[b][1] - nodes[a][1])
cands = []
for s in list(adj.keys()):
    # greedy: always take the steepest way up that doesn't turn sharply, until it stops climbing
    path, dist, cur, prev_b, edges = [s], 0.0, s, None, []
    while dist < 700:
        best = None
        for nb, e in adj[cur]:
            if nb in path or L[e] < 5: continue
            g = (H[nb] - H[cur]) / L[e]
            b = bearing(cur, nb)
            if prev_b is not None and abs((b - prev_b + math.pi) % (2 * math.pi) - math.pi) > 1.0: continue
            if g > -0.01 and (best is None or g > best[0]): best = (g, nb, e, b)
        if not best: break
        g, nb, e, b = best; dist += float(L[e]); path.append(nb); edges.append(e); cur, prev_b = nb, b
    climb = float(H[cur] - H[s])
    if dist >= 150 and climb >= 12:
        grade = climb / dist
        if 0.035 <= grade <= 0.15: cands.append((climb * min(1, grade / 0.06), s, cur, dist, climb, edges))
cands.sort(key=lambda c: -c[0])
hills = []
for sc, s, t, dist, climb, edges in cands:
    top = nodes[t]
    if any(hav(top, h['b']) < 600 for h in hills): continue
    nm = collections.Counter(NAMES[name[e]] for e in edges if name[e] >= 0 and NAMES[name[e]]).most_common(1)
    nm = nm[0][0] if nm else None
    if not nm:
        inside = [n for poly, n in parks_named if poly.contains(Point(top))]
        nm = inside[0] if inside else None
    if not nm: continue  # a spot a runner can find by name
    hills.append({'name': nm[:60], 'a': [round(float(nodes[s][0]), 5), round(float(nodes[s][1]), 5)], 'b': [round(float(top[0]), 5), round(float(top[1]), 5)],
                  'm': int(round(dist / 10) * 10), 'climb': int(round(climb)), 'grade': round(100 * climb / dist, 1), 'green': bool((green[edges] > 0).mean() > .5)})
    if len(hills) >= (300 if CITY == 'london' else 150): break
print('hills', len(hills), hills[:5])

# ---------- write ----------
deltas = []; prev = None
flat = [a * 1000000 + (b + 500000) for a, b in cells]
flat.sort(); prev = 0
for f in flat: deltas.append(f - prev); prev = f
out = {'source': 'Overture Maps (OpenStreetMap, ODbL); AWS Terrain Tiles', 'lampCell': LAMP_CELL, 'lamps': deltas,
       'spineLit': spine_lit, 'parkLit': park_lit, 'parkHours': {str(k): v for k, v in park_hours.items()}, 'tracks': tracks, 'hills': hills}
path = f'{ROOT}/public/data/winter{SUFFIX}.json'
json.dump(out, open(path, 'w'), separators=(',', ':'))
print('wrote', path, os.path.getsize(path) // 1024, 'KB')
