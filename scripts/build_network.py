"""Build Waymark's walking network and green classification from Overture Maps (OpenStreetMap-based) data.

Inputs (from scripts/fetch_overture.py): segments.parquet, landuse.parquet, water.parquet in DATA_DIR.
Outputs in DATA_DIR:
  graph.npz      every walkable edge, split at junctions, with length, class and green type
                 (used by the offline test bench and by build_spines.py)
Run:  python3 scripts/build_network.py /path/to/data
"""
import sys, math, json
import numpy as np
import pyarrow.parquet as pq
import shapely
from shapely import wkb
from shapely.geometry import LineString
from shapely.ops import substring

DATA = sys.argv[1]
sys.path.insert(0, __import__('os').path.dirname(__file__))
from cities import B
LAT0 = B['lat0']
KX, KY = 111320 * math.cos(math.radians(LAT0)), 111320.0


def proj(coords):  # lng/lat -> local metres
    a = np.asarray(coords, dtype=float)
    return np.column_stack([a[:, 0] * KX, a[:, 1] * KY])


# Classes a runner can use. Motorways are out; big roads are allowed (they have pavements) but cost more later.
WALKABLE = {'footway', 'path', 'cycleway', 'pedestrian', 'track', 'bridleway', 'steps', 'living_street', 'residential',
            'service', 'unclassified', 'tertiary', 'secondary', 'primary', 'trunk'}
PATHLIKE = {'footway', 'path', 'cycleway', 'pedestrian', 'track', 'bridleway'}
GREEN_LANDUSE = {('park', 'park'), ('park', 'village_green'), ('recreation', 'recreation_ground'), ('protected', 'nature_reserve'),
                 ('park', 'dog_park')}
WATER_LINES = {('canal', 'canal'), ('river', 'river')}
BURIED = ('Fleet', 'Tyburn', 'Westbourne', 'Effra', 'Walbrook', 'Neckinger', 'Peck', 'Falcon Brook', 'Counter')  # rivers now in sewers

# ---- green areas and water, in metres ----
lu = pq.read_table(f'{DATA}/landuse.parquet').to_pylist()
greens = []
for r in lu:
    if (r['subtype'], r['class']) not in GREEN_LANDUSE: continue
    g = wkb.loads(r['geometry'])
    if g.geom_type not in ('Polygon', 'MultiPolygon'): continue
    g = shapely.transform(g, lambda c: proj(c))
    if g.area < 4000: continue  # pocket parks don't make running routes
    greens.append(g.buffer(8))  # paths along the edge count as in the park
green_tree = shapely.STRtree(greens)
wat = pq.read_table(f'{DATA}/water.parquet').to_pylist()
waters, water_names = [], []
for r in wat:
    if (r['subtype'], r['class']) not in WATER_LINES: continue
    nm = ((r['names'] or {}).get('primary')) or ''
    if any(b in nm for b in BURIED): continue
    g = wkb.loads(r['geometry'])
    g = shapely.transform(g, lambda c: proj(c))
    if g.geom_type in ('Polygon', 'MultiPolygon'): g = g.boundary  # river banks
    waters.append(g); water_names.append(((r['names'] or {}).get('primary')) or '')
water_tree = shapely.STRtree(waters)
print('green areas', len(greens), 'water lines', len(waters))

# ---- split segments into junction-to-junction edges ----
seg = pq.read_table(f'{DATA}/segments.parquet', columns=['id', 'names', 'class', 'subclass', 'connectors', 'geometry']).to_pylist()
node_id, nodes = {}, []
E_u, E_v, E_len, E_cls, E_side, E_name, E_geo = [], [], [], [], [], [], []
CLS = sorted(WALKABLE)
for r in seg:
    c = r['class']
    if c not in WALKABLE or not r['connectors'] or len(r['connectors']) < 2: continue
    line = wkb.loads(r['geometry'])
    if line.geom_type != 'LineString': continue
    pl = LineString(proj(line.coords))
    conns = sorted(r['connectors'], key=lambda x: x['at'])
    name = ((r['names'] or {}).get('primary')) or ''
    side = r['subclass'] in ('sidewalk', 'crosswalk')
    for a, b in zip(conns, conns[1:]):
        if b['at'] - a['at'] <= 0: continue
        part = substring(pl, a['at'], b['at'], normalized=True)
        if part.length < 0.5: continue
        for cid in (a['connector_id'], b['connector_id']):
            if cid not in node_id:
                node_id[cid] = len(node_id)
        u, v = node_id[a['connector_id']], node_id[b['connector_id']]
        E_u.append(u); E_v.append(v); E_len.append(part.length); E_cls.append(CLS.index(c)); E_side.append(side)
        E_name.append(name); E_geo.append(part)
    # node coordinates: first time seen, from the split points
nodes = [None] * len(node_id)
for i, (u, v, g) in enumerate(zip(E_u, E_v, E_geo)):
    if nodes[u] is None: nodes[u] = g.coords[0]
    if nodes[v] is None: nodes[v] = g.coords[-1]
print('nodes without edges', sum(n is None for n in nodes))
nodes = [n if n is not None else (0.0, 0.0) for n in nodes]
print('nodes', len(nodes), 'edges', len(E_u))

# ---- green type per edge: 1 = park, 2 = by water (towpath / riverside), 0 = streets ----
mids = shapely.points([g.interpolate(0.5, normalized=True).coords[0] for g in E_geo])
green = np.zeros(len(E_u), dtype=np.int8)
pathlike = np.array([CLS[c] in PATHLIKE and not s for c, s in zip(E_cls, E_side)])
quiet_road = np.array([CLS[c] in ('service', 'unclassified', 'residential', 'living_street') for c in E_cls])
inside = green_tree.query(mids, predicate='intersects')
ingreen = np.zeros(len(E_u), dtype=bool); ingreen[inside[0]] = True
green[ingreen & (pathlike | quiet_road)] = 1
near = water_tree.query(mids, predicate='dwithin', distance=30)
bywater = np.zeros(len(E_u), dtype=bool); bywater[near[0]] = True
footway_side = np.array([CLS[c] == 'footway' and s for c, s in zip(E_cls, E_side)])  # e.g. the Embankment pavement
green[bywater & (pathlike | footway_side)] = 2
# named off-road trails (old railway lines, greenways) count as park-like green
if B.get('trails'):
    trail = np.array([any(t in n for t in B['trails']) for n in E_name])
    green[(green == 0) & trail & pathlike] = 1
    print('trail edges', int((trail & pathlike).sum()))
# the name of the water each towpath edge runs beside
wname = [''] * len(E_u)
for e, w in zip(near[0], near[1]):
    if water_names[w] and not wname[e]: wname[e] = water_names[w]
print('park edges', int((green == 1).sum()), 'water edges', int((green == 2).sum()))

# ---- save: geometry back to lng/lat, flattened ----
offs, xy = [0], []
for g in E_geo:
    a = np.asarray(g.coords); xy.append(a); offs.append(offs[-1] + len(a))
xy = np.vstack(xy)
ll = np.column_stack([xy[:, 0] / KX, xy[:, 1] / KY]).astype(np.float64)
nodes_ll = np.array([[p[0] / KX, p[1] / KY] for p in nodes])
names = sorted(set(E_name) | set(wname)); nidx = {n: i for i, n in enumerate(names)}
np.savez_compressed(f'{DATA}/graph.npz', u=np.array(E_u, np.int32), v=np.array(E_v, np.int32), length=np.array(E_len, np.float32),
                    cls=np.array(E_cls, np.int8), side=np.array(E_side), green=green, name=np.array([nidx[n] for n in E_name], np.int32),
                    wname=np.array([nidx[n] for n in wname], np.int32), offs=np.array(offs, np.int64), ll=ll, nodes=nodes_ll)
json.dump({'classes': CLS, 'names': names}, open(f'{DATA}/graph_meta.json', 'w'))
print('saved')
