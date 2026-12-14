"""Download the London slice of Overture Maps (OpenStreetMap-derived, ODbL) that the green network is built from.

Writes segments.parquet (walkable ways), landuse.parquet (parks, commons, nature reserves) and water.parquet
(canals, rivers) into the current directory. Then run build_network.py and build_spines.py.
Needs pyarrow. Set HTTPS_PROXY if you are behind a proxy; otherwise it connects directly.
"""
import os, sys, time
import pyarrow.dataset as ds, pyarrow.fs as pfs, pyarrow.parquet as pq

RELEASE = os.environ.get('OVERTURE_RELEASE', '2026-11-18.0')
proxy = os.environ.get('HTTPS_PROXY')
fs = pfs.S3FileSystem(anonymous=True, region='us-west-2', **({'proxy_options': proxy} if proxy else {}))
sys.path.insert(0, os.path.dirname(__file__))
from cities import B, CITY  # CITY=london|manchester


def get(kind, cols, extra, out):
    t = time.time()
    d = ds.dataset(f'overturemaps-us-west-2/release/{RELEASE}/{kind}/', filesystem=fs, format='parquet')
    f = (ds.field('bbox', 'xmin') < B['xmax']) & (ds.field('bbox', 'xmax') > B['xmin']) & (ds.field('bbox', 'ymin') < B['ymax']) & (ds.field('bbox', 'ymax') > B['ymin'])
    if extra is not None: f = f & extra
    tbl = d.to_table(columns=cols, filter=f)
    pq.write_table(tbl, out); print(kind, tbl.num_rows, 'rows', round(time.time() - t), 's')


get('theme=transportation/type=segment', ['id', 'names', 'subtype', 'class', 'subclass', 'connectors', 'routes', 'geometry', 'access_restrictions', 'road_surface'],
    ds.field('subtype') == 'road', 'segments.parquet')
get('theme=base/type=land_use', ['id', 'names', 'subtype', 'class', 'geometry'],
    ds.field('subtype').isin(['park', 'recreation', 'protected', 'golf', 'horticulture']), 'landuse.parquet')
get('theme=base/type=water', ['id', 'names', 'subtype', 'class', 'geometry'], None, 'water.parquet')
