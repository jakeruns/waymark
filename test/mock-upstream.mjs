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

// A plan answer: a sensible standard week for each requested week, as Claude would send it.
function fakePlan(reqBody) {
  const text = reqBody.messages[0].content, m = /Write weeks (\d+) to (\d+)/.exec(text);
  const weeks = [];
  for (let n = +m[1]; n <= +m[2]; n++) {
    const target = +new RegExp(`Week ${n} \\([^)]*\\): [^,]+(?:, cutback)?, ([\\d.]+) km`).exec(text)[1];
    weeks.push({ week: n, note: `Week ${n} focus`, sessions: [
      { day: 'Tue', type: 'tempo', km: 0, title: 'Tempo', detail: 'Steady tempo at 4:50/km.', workout: { warmup_km: 2, reps: 1, rep_km: 4, recovery_km: 0, cooldown_km: 2, effort: 'thr' } },
      { day: 'Thu', type: 'easy', km: Math.max(3, +(target * 0.25).toFixed(1)), title: 'Easy', detail: 'Easy and relaxed.' },
      { day: 'Sat', type: 'easy', km: Math.max(3, +(target * 0.2).toFixed(1)), title: 'Easy', detail: 'Easy and relaxed.' },
      { day: 'Sun', type: 'long', km: +(target * 0.35).toFixed(1), title: 'Long run', detail: 'Steady.' },
      { day: 'Mon', type: 'easy', km: 5, title: 'Not a run day', detail: 'Should be dropped.' }
    ] });
  }
  return { id: 'msg_plan', type: 'message', role: 'assistant', model: reqBody.model, stop_reason: 'tool_use', stop_sequence: null,
    usage: { input_tokens: 900, output_tokens: 400 }, content: [{ type: 'tool_use', id: 'toolu_plan', name: 'write_weeks', input: { weeks } }] };
}

export function fakeClaude(reqBody) {
  if (reqBody.tools && reqBody.tools[0].name === 'write_weeks') return fakePlan(reqBody);
  if (reqBody.tools && reqBody.tools[0].name === 'coach_reply') {
    const text = reqBody.messages[reqBody.messages.length - 1].content;
    const ask = text.split('</plan>').pop(), mayChange = text.split('Sessions you may change')[1] || '';
    const next = [...mayChange.matchAll(/^(\d{4}-\d{2}-\d{2}) \w+: (\w+), ([\d.]+) km/gm)].map(m => ({ date: m[1], type: m[2], km: +m[3] }));
    const move = /can't|cannot|move|busy|sore|tired/i.test(ask) && next[0];
    const input = { answer: move ? `No problem. I've swapped ${next[0].date} to a rest day.` : 'You are on track: 3 of 4 runs done this week.',
      changes: move ? [{ date: next[0].date, type: 'rest', km: 0, title: 'Rest day', detail: 'Rest.' }, { date: '2020-01-01', type: 'long', km: 40, title: 'Past', detail: '' }] : [] };
    return { id: 'msg_coach', type: 'message', role: 'assistant', model: reqBody.model, stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 900, output_tokens: 90 }, content: [{ type: 'tool_use', id: 'toolu_coach', name: 'coach_reply', input }] };
  }
  if (reqBody.tools && reqBody.tools[0].name === 'give_feedback') {
    const text = reqBody.messages[0].content, tired = /heavy|tired|pain|tight/i.test(text);
    const next = [...text.matchAll(/^(\d{4}-\d{2}-\d{2}) \(\w+\): (\w+), ([\d.]+) km/gm)].map(m => ({ date: m[1], type: m[2], km: +m[3] }));
    const input = { comment: 'Nicely judged: right on the planned distance at an easy effort.', adjust: tired ? 'ease' : 'none',
      changes: tired && next[0] ? [{ date: next[0].date, type: 'easy', km: Math.max(3, next[0].km - 3), title: 'Easy instead', detail: 'Swap the session for easy running while your legs recover.' }, { date: '2020-01-01', type: 'long', km: 40, title: 'Not offered', detail: '' }] : [] };
    return { id: 'msg_fb', type: 'message', role: 'assistant', model: reqBody.model, stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 600, output_tokens: 120 }, content: [{ type: 'tool_use', id: 'toolu_fb', name: 'give_feedback', input }] };
  }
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
    const reqBody = !init.body ? null : init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : JSON.parse(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body));
    const headers = new Headers(init.headers || (typeof input === 'object' ? input.headers : undefined));
    log.push({ url, body: reqBody, headers });
    const ok = data => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.startsWith('https://api.heigit.org/openrouteservice/')) return ok(fakeRoute(reqBody));
    if (url.startsWith('https://api.heigit.org/pelias/')) return ok({ features: [{ geometry: { coordinates: [-0.0553, 51.5345] }, properties: { label: 'Broadway Market, London' } }] });
    if (url.startsWith('https://api.anthropic.com/')) return ok(fakeClaude(reqBody));
    if (url === 'https://connectapi.garmin.com/di-oauth2-service/oauth/token') { // fake Garmin OAuth
      if (reqBody.client_secret !== 'garmin-secret') return new Response('{}', { status: 401 });
      if (reqBody.grant_type === 'authorization_code' && !(reqBody.code === 'good-code' && reqBody.code_verifier)) return new Response('{}', { status: 400 });
      return ok({ access_token: 'garmin-access-' + reqBody.grant_type, token_type: 'bearer', expires_in: 86400, refresh_token: 'garmin-refresh', refresh_token_expires_in: 7775998 });
    }
    if (url.startsWith('https://apis.garmin.com/wellness-api/rest/')) {
      if (globalThis.__garminRevoked || !/^Bearer garmin-access-/.test(headers.get('authorization') || '')) return new Response('{}', { status: 401 });
      if (url.endsWith('/user/id')) return ok({ userId: 'g-123' });
      if (url.endsWith('/user/permissions')) return ok(['ACTIVITY_EXPORT']);
      if (url.endsWith('/user/registration')) return new Response(null, { status: 204 });
      if (url.includes('/backfill/activities?')) return new Response(null, { status: 202 });
      if (url.includes('/activities?')) return ok([{ summaryId: 'p1', activityType: 'RUNNING', startTimeInSeconds: 1765900800, durationInSeconds: 1800, distanceInMeters: 6000, averageHeartRateInBeatsPerMinute: 150, deviceName: 'Forerunner 965' }]);
    }
    if (url === 'https://test.supabase.co/auth/v1/user') { // a fake Supabase sign-in check
      const a = headers.get('authorization'), key = headers.get('apikey') === 'sb_publishable_test';
      if (key && a === 'Bearer good-token-for-owner-0123456789') return ok({ id: 'user-owner', email: 'Owner@example.com' });
      if (key && a === 'Bearer good-token-for-runner-0123456789') return ok({ id: 'user-2', email: 'friend@example.com' });
      return key && a === 'Bearer good-token-0123456789abcdef'
        ? ok({ id: 'user-1', email: 'runner@example.com' }) : new Response('{"msg":"bad jwt"}', { status: 401 });
    }
    return real(input, init);
  };
  return () => { globalThis.fetch = real; };
}
