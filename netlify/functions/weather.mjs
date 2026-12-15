// GET /api/weather?lat=..&lng=..  The week's forecast for a run, from Open-Meteo (no key, no personal data).
// The position is rounded to about 5 km before it leaves Waymark, so nobody learns where you start,
// and the CDN caches each rounded square for 30 minutes.
import { json, AREAS } from '../lib/common.mjs';

const URL_ = 'https://api.open-meteo.com/v1/forecast';
const r05 = v => Math.round(v * 20) / 20;

// Open-Meteo's hourly/daily arrays -> { days: { 'YYYY-MM-DD': { sunrise, sunset, hours: [{ h, t, feels, rain, mm, wind, gust, dir, code }] } } }
export function compact(d) {
  const H = d && d.hourly, D = d && d.daily; if (!H || !Array.isArray(H.time) || !D) throw new Error('No forecast');
  const days = {};
  (D.time || []).forEach((day, i) => { days[day] = { sunrise: String(D.sunrise[i]).slice(11, 16), sunset: String(D.sunset[i]).slice(11, 16), hours: [] }; });
  H.time.forEach((t, i) => {
    const day = t.slice(0, 10), h = +t.slice(11, 13); if (!days[day] || h < 5 || h > 22) return;
    days[day].hours.push({ h, t: Math.round(H.temperature_2m[i]), feels: Math.round(H.apparent_temperature[i]), rain: H.precipitation_probability[i] ?? null,
      mm: +(H.precipitation[i] || 0).toFixed(1), wind: Math.round(H.wind_speed_10m[i]), gust: Math.round(H.wind_gusts_10m[i] || 0), dir: Math.round(H.wind_direction_10m[i]), code: H.weather_code[i] });
  });
  return { days };
}

export default async (req) => {
  const u = new URL(req.url), lat = Number(u.searchParams.get('lat')), lng = Number(u.searchParams.get('lng'));
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return json({ error: 'Where?' }, 400);
  const area = AREAS.find(a => lat >= a.minLat && lat <= a.maxLat && lng >= a.minLng && lng <= a.maxLng);
  if (!area) return json({ error: 'Weather is only for London and Manchester.' }, 400);
  const q = new URLSearchParams({ latitude: r05(lat).toFixed(2), longitude: r05(lng).toFixed(2), timezone: 'Europe/London', forecast_days: '8', wind_speed_unit: 'kmh',
    hourly: 'temperature_2m,apparent_temperature,precipitation_probability,precipitation,wind_speed_10m,wind_gusts_10m,wind_direction_10m,weather_code',
    daily: 'sunrise,sunset' });
  try {
    const res = await fetch(URL_ + '?' + q, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error('Open-Meteo ' + res.status);
    const out = compact(await res.json());
    return new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=900', 'Netlify-CDN-Cache-Control': 'public, s-maxage=1800, stale-while-revalidate=600' } });
  } catch (e) { console.error('weather', e.message); return json({ error: 'No forecast right now.' }, 502); }
};

export const config = { path: '/api/weather' };
