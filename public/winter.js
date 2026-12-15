// Winter running helpers: sunset times, where the lights are, and running tracks and hills nearby.
// Data comes from public/data/winter[-city].json, built by scripts/build_winter.py.
(function (root) {
  const rad = d => d * Math.PI / 180, deg = r => r * 180 / Math.PI;
  const hav = (a, b) => { // [lng,lat] -> metres
    const dLat = rad(b[1] - a[1]), dLng = rad(b[0] - a[0]);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLng / 2) ** 2;
    return 6371000 * 2 * Math.asin(Math.sqrt(h));
  };

  // Sunrise and sunset (NOAA's simple formula, good to a minute or two). Returns Date objects.
  function sunTimes(date, lat, lng) {
    const day = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
    const n = Math.round(day / 864e5 - 10957.5) + 0.0008; // days since J2000
    const Js = n - lng / 360, M = (357.5291 + 0.98560028 * Js) % 360;
    const C = 1.9148 * Math.sin(rad(M)) + 0.02 * Math.sin(rad(2 * M)) + 0.0003 * Math.sin(rad(3 * M));
    const lam = (M + C + 180 + 102.9372) % 360;
    const Jt = 2451545 + Js + 0.0053 * Math.sin(rad(M)) - 0.0069 * Math.sin(rad(2 * lam));
    const dec = Math.asin(Math.sin(rad(lam)) * Math.sin(rad(23.4397)));
    const cosW = (Math.sin(rad(-0.833)) - Math.sin(rad(lat)) * Math.sin(dec)) / (Math.cos(rad(lat)) * Math.cos(dec));
    if (cosW < -1 || cosW > 1) return null;
    const w = deg(Math.acos(cosW)), toDate = J => new Date((J - 2440587.5) * 864e5);
    return { sunrise: toDate(Jt - w / 360), sunset: toDate(Jt + w / 360) };
  }
  // It's "dark" from 30 minutes after sunset until 20 minutes before sunrise (civil twilight, roughly).
  function isDark(now, lat, lng) {
    const t = sunTimes(now, lat, lng); if (!t) return false;
    return now > new Date(t.sunset.getTime() + 30 * 6e4) || now < new Date(t.sunrise.getTime() - 20 * 6e4);
  }

  function prepare(w) {
    const lamps = new Set(); let v = 0;
    for (const d of w.lamps || []) { v += d; lamps.add(v); }
    return { ...w, lampSet: lamps, cell: w.lampCell || [0.0003, 0.00045] };
  }
  // A mapped street lamp within about 45 m. Lamps are only partly mapped, so "no lamp" means "not known to be lit".
  function litAt(W, lng, lat) {
    const a = Math.round(lat / W.cell[0]), b = Math.round(lng / W.cell[1]);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) if (W.lampSet.has((a + i) * 1000000 + (b + j + 500000))) return true;
    return false;
  }
  // Nearest running tracks and hill-rep spots to a start ([lng,lat]).
  function nearby(W, start, opts = {}) {
    const tracks = (W.tracks || []).map(t => ({ ...t, away: hav(start, t.c) })).filter(t => t.away < (opts.trackKm || 6) * 1000).sort((a, b) => a.away - b.away).slice(0, opts.n || 3);
    const hills = (W.hills || []).map(h => ({ ...h, away: Math.min(hav(start, h.a), hav(start, h.b)) })).filter(h => h.away < (opts.hillKm || 4) * 1000)
      .sort((a, b) => a.away / 1000 - b.climb / 25 - (b.away / 1000 - a.climb / 25)).slice(0, opts.n || 3); // a bigger hill is worth a little further
    return { tracks, hills };
  }

  root.WaymarkWinter = { sunTimes, isDark, prepare, litAt, nearby, hav };
})(typeof globalThis !== 'undefined' ? globalThis : this);
