"""Cities Waymark covers. Pick one with CITY=london|manchester (default london)."""
import os

CITIES = {
    'london': dict(xmin=-0.42, xmax=0.12, ymin=51.38, ymax=51.69, lat0=51.5),        # Greater London, roughly
    'manchester': dict(xmin=-2.45, xmax=-2.05, ymin=53.34, ymax=53.58, lat0=53.46,
                       # traffic-free old railways and greenways that aren't inside a park or beside water
                       trails=('Fallowfield Loop', 'Loopline', 'Greenway', 'Trail', 'Middlewood Way', 'Bridgewater Way')),  # Manchester, Salford, Trafford, Stockport
}
CITY = os.environ.get('CITY', 'london')
B = CITIES[CITY]
