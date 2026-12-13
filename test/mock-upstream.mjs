// Fake OpenRouteService and Anthropic responses, so the functions and the app can be tested offline.
const hav = (a, b) => { const R = 6371000, r = d => d * Math.PI / 180, dLat = r(b[1] - a[1]), dLng = r(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a[1])) * Math.cos(r(b[1])) * Math.sin(dLng / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };

export function fakeRoute(body) {
  let pts = body.coordinates.map(c => [c[0], c[1]]);
  const rt = body.options && body.options.round_trip;
  if (rt) { // a circle of the requested length through the start
    const o = pts[0], rad = rt.length / (2 * Math.PI), n = 60, ang0 = (rt.seed % 360) * Math.PI / 180, out = [];
    const cx = o[0] + rad * Math.cos(ang0) / (111320 * Math.cos(o[1] * Math.PI / 180)), cy = o[1] + rad * Math.sin(ang0) / 111320;
    for (let k = 0; k <= n; k++) { const a = ang0 + Math.PI + 2 * Math.PI * k / n; out.push([cx + rad * Math.cos(a) / (111320 * Math.cos(o[1] * Math.PI / 180)), cy + rad * Math.sin(a) / 111320]); }
    pts = out;
  }
  const dense = []; // add points every ~50 m so geometry helpers have something to chew on
  for (let i = 0; i < pts.length; i++) {
    if (i) { const a = pts[i - 1], b = pts[i], n = Math.max(1, Math.round(hav(a, b) / 50)); for (let k = 1; k < n; k++) dense.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]); }
    dense.push(pts[i]);
  }
  const coords = dense.map((c, i) => [+c[0].toFixed(6), +c[1].toFixed(6), 20 + 10 * Math.sin(i / 15)]);
  let distance = 0; for (let i = 1; i < coords.length; i++) distance += hav(coords[i - 1], coords[i]);
  const half = Math.floor(coords.length / 2);
  return { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: {
    summary: { distance, duration: distance }, ascent: 35, descent: 35,
    segments: [{ steps: [
      { type: 1, name: 'Test Road', distance: distance / 2, way_points: [0, half] },
      { type: 0, name: 'Canal Path', distance: distance / 2, way_points: [half, coords.length - 1] }
    ] }],
    extras: { waytype: { summary: [{ value: 1, amount: 20 }, { value: 4, amount: 50 }, { value: 3, amount: 30 }] }, surface: { summary: [{ value: 3, amount: 100 }] } }
  } }] };
}

export function fakeClaude(reqBody) {
  const last = reqBody.messages[reqBody.messages.length - 1].content;
  const greener = /green|canal|park/i.test(last);
  return { id: 'msg_test', type: 'message', role: 'assistant', model: reqBody.model, stop_reason: 'tool_use', stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 20 },
    content: [{ type: 'tool_use', id: 'toolu_test', name: 'update_route', input: greener
      ? { action: 'replan', reply: 'I have nudged it towards more parks and canal paths.', greener: true }
      : { action: 'none', reply: 'That route already looks good to me.' } }] };
}

// Install a fetch that answers ORS and Anthropic calls; everything else goes to the real fetch.
export function installMockFetch(log = []) {
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const reqBody = init.body ? JSON.parse(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body)) : null;
    const headers = new Headers(init.headers || (typeof input === 'object' ? input.headers : undefined));
    log.push({ url, body: reqBody, headers });
    const ok = data => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.startsWith('https://api.heigit.org/openrouteservice/')) return ok(fakeRoute(reqBody));
    if (url.startsWith('https://api.heigit.org/pelias/')) return ok({ features: [{ geometry: { coordinates: [-0.0553, 51.5345] }, properties: { label: 'Broadway Market, London' } }] });
    if (url.startsWith('https://api.anthropic.com/')) return ok(fakeClaude(reqBody));
    return real(input, init);
  };
  return () => { globalThis.fetch = real; };
}
