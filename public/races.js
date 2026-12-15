// Race courses Waymark can match training routes to: rough terrain profiles, not the courses themselves.
// climb: metres of climb per km, roughly, from public course profiles. surface: road | park | mixed. turns: few | some.
// Approximate, and courses change: these steer route choice, they are not exact.
(function (root) {
  const RACES = {
    'london-marathon': { name: 'London Marathon', city: 'London', km: 42.2, climb: 2.5, surface: 'road', turns: 'few', note: 'flat roads and long straights' },
    'big-half': { name: 'The Big Half', city: 'London', km: 21.1, climb: 3, surface: 'road', turns: 'few', note: 'flat city roads' },
    'hackney-half': { name: 'Hackney Half', city: 'London', km: 21.1, climb: 4.5, surface: 'mixed', turns: 'some', note: 'gently rolling roads and paths by the marshes' },
    'royal-parks-half': { name: 'Royal Parks Half', city: 'London', km: 21.1, climb: 2.5, surface: 'park', turns: 'few', note: 'flat park paths and roads' },
    'ealing-half': { name: 'Ealing Half', city: 'London', km: 21.1, climb: 5, surface: 'road', turns: 'some', note: 'rolling suburban roads' },
    'london-10k': { name: 'London 10K', city: 'London', km: 10, climb: 2.5, surface: 'road', turns: 'few', note: 'flat central roads' },
    'manchester-marathon': { name: 'Manchester Marathon', city: 'Manchester', km: 42.2, climb: 1.5, surface: 'road', turns: 'few', note: 'very flat roads' },
    'manchester-half': { name: 'Manchester Half', city: 'Manchester', km: 21.1, climb: 2, surface: 'road', turns: 'few', note: 'flat roads' },
    'great-manchester-run': { name: 'Great Manchester Run 10K', city: 'Manchester', km: 10, climb: 2.5, surface: 'road', turns: 'few', note: 'flat city roads' },
    'flat-road': { name: 'A flat road race', city: '', km: 0, climb: 2, surface: 'road', turns: 'few', note: 'flat roads' },
    'rolling-road': { name: 'A rolling road race', city: '', km: 0, climb: 6, surface: 'road', turns: 'some', note: 'rolling roads' },
    'flat-parkrun': { name: 'A flat parkrun', city: '', km: 5, climb: 2, surface: 'park', turns: 'some', note: 'flat park paths' },
    'hilly-trail': { name: 'A hilly trail race', city: '', km: 0, climb: 12, surface: 'park', turns: 'some', note: 'hills and paths' }
  };
  const words = c => c < 3 ? 'flat' : c < 5.5 ? 'gently rolling' : c < 9 ? 'rolling' : 'hilly';
  // Extra penalty (lower is better) for how unlike the race a route is. r: { climb (m/km), green 0..1, rough 0..1, sharp (turns/km) }
  function mismatch(key, r) {
    const R = RACES[key]; if (!R) return 0;
    let p = 6 * Math.abs(r.climb - R.climb);
    if (R.surface === 'road') p += 35 * r.green + 60 * r.rough;
    else if (R.surface === 'park') p -= 35 * r.green;
    if (R.turns === 'few') p += 4 * r.sharp;
    return p;
  }
  function why(key, r) {
    const R = RACES[key]; if (!R) return '';
    const close = Math.abs(r.climb - R.climb) <= Math.max(1.2, R.climb * 0.35);
    return `${close ? 'like' : 'practice for'} the ${R.name.replace(/^An? /, '').replace(/^The /, '')}: ${Math.round(r.climb * 10)} m climb per 10 km${close ? '' : ` (race is about ${Math.round(R.climb * 10)})`}`;
  }
  const forDistance = km => Object.entries(RACES).filter(([, R]) => !R.km || Math.abs(R.km - km) < 0.6);
  root.WaymarkRaces = { RACES, mismatch, why, words, forDistance };
})(typeof window !== 'undefined' ? window : globalThis);
