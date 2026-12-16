// Training plans: the framework, the checks on Claude's weeks, file reading and the /api/plan function.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installMockFetch } from './mock-upstream.mjs';
await import('../public/plan-core.js');
await import('../public/fitness.js');
const P = globalThis.WaymarkPlan, F = globalThis.WaymarkFitness;

const log = [];
const restore = installMockFetch(log);
after(restore);
process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
const plan = (await import('../netlify/functions/plan.mjs')).default;
beforeEach(() => { log.length = 0; delete process.env.WAYMARK_PASSCODE; });

const base = { race: 'half', raceDate: '2027-04-04', today: '2026-12-13', weeklyKm: 32, longest: 14, runDays: [1, 3, 5, 6], longDay: 6, goal: '1:45:00', easy: '5:45' };

test('framework: 16 weeks from next Monday, gentle build, cutbacks and taper', () => {
  const fw = P.framework(base);
  assert.equal(fw.start, '2026-12-14');
  assert.equal(fw.weeks.length, 16);
  for (let i = 1; i < fw.weeks.length - 2; i++) {
    const a = fw.weeks[i - 1], b = fw.weeks[i];
    if (!a.cut && !b.cut) assert.ok(b.km <= a.km * 1.1 + 0.5, `week ${b.n} jumps from ${a.km} to ${b.km}`);
  }
  assert.ok(fw.weeks.some(w => w.cut));
  assert.equal(fw.weeks.at(-1).phase, 'Race');
  assert.equal(fw.weeks.at(-2).phase, 'Taper');
  assert.ok(Math.max(...fw.weeks.map(w => w.long)) <= 21.1);
  assert.ok(fw.peak <= 32 * 1.6);
});

test('framework: refuses races too soon and too few run days, caps long plans at 24 weeks', () => {
  assert.throws(() => P.framework({ ...base, raceDate: '2027-01-10' }), /too soon/);
  assert.throws(() => P.framework({ ...base, runDays: [1, 6] }), /at least 3 days/);
  const fw = P.framework({ ...base, raceDate: '2027-12-05' });
  assert.equal(fw.weeks.length, 24);
  assert.equal(fw.weeks.at(-1).monday, '2027-11-29');
});

test('standard weeks pass their own checks for every race', () => {
  for (const race of Object.keys(P.RACES)) for (const [km, long, days] of [[15, 6, [1, 3, 6]], [40, 16, [1, 2, 3, 5, 6]], [70, 25, [0, 1, 2, 3, 4, 5, 6]]]) {
    const fw = P.framework({ ...base, race, weeklyKm: km, longest: long, runDays: days, goal: '' }), pc = P.paces({ race, easy: '5:45' });
    fw.weeks.forEach((w, i) => {
      const std = P.standardWeek(fw, i, pc);
      assert.ok(std.every(s => s.type === 'rest' || days.includes(s.day) || s.type === 'race'), `${race} wk ${w.n}: run on a rest day`);
      if (w.raceWeek) assert.equal(std[fw.raceDay].type, 'race');
      const c = P.checkWeek(fw, i, std.map(s => ({ ...s, day: P.DAYS[s.day] })), pc);
      assert.ok(c.ok, `${race} ${km} km wk ${w.n}: ${c.why}`);
    });
  }
});

test('checkWeek drops runs on rest days and rejects weeks far off the target', () => {
  const fw = P.framework(base), pc = P.paces(base), wk = fw.weeks[2];
  const good = [{ day: 'Tue', type: 'easy', km: wk.km * 0.3, title: 'Easy', detail: '' }, { day: 'Thu', type: 'easy', km: wk.km * 0.3, title: 'Easy', detail: '' }, { day: 'Sun', type: 'long', km: wk.long, title: 'Long', detail: '' }, { day: 'Mon', type: 'easy', km: 8, title: 'x', detail: '' }];
  const c = P.checkWeek(fw, 2, good, pc);
  assert.ok(c.ok, c.why);
  assert.equal(c.days[0].type, 'rest');
  const huge = P.checkWeek(fw, 2, [{ day: 'Sun', type: 'long', km: 40, title: 'Long', detail: '' }], pc);
  assert.equal(huge.ok, false);
  assert.equal(P.checkWeek(fw, 2, 'nonsense', pc).ok, false);
});

test('paces from a goal time are faster than easy, and tempo sits between 10K and marathon', () => {
  const pc = P.paces(base);
  assert.equal(P.fmtPace(pc.race), '4:59/km');
  assert.ok(pc.k5 < pc.k10 && pc.k10 < pc.thr && pc.thr < pc.mp && pc.mp < pc.easy);
});

test('session links carry type, distance and workout for the route finder', () => {
  const u = new URL(P.sessionLink({ type: 'intervals', km: 9, title: '5 × 1 km', workout: { warm: 2, reps: 5, rep: 1, rec: 0.4, cool: 2, pace: 'k10' } }), 'https://x.test');
  const s = JSON.parse(u.searchParams.get('session'));
  assert.equal(s.t, 'tempo'); assert.equal(s.w.reps, 5);
  const short = JSON.parse(new URL(P.sessionLink({ type: 'recovery', km: 3, title: 'r' }), 'https://x.test').searchParams.get('session'));
  assert.equal(short.km, 5);
});

test('fitness: weekly km, longest and easy pace from the last 8 weeks', () => {
  const now = Date.UTC(2026, 11, 13), day = 86400000, acts = [];
  for (let i = 1; i <= 24; i++) acts.push({ t: now - i * 2 * day, km: i % 6 === 0 ? 16 : 8, sec: (i % 6 === 0 ? 16 : 8) * 340 });
  acts.push({ t: now - 200 * day, km: 30, sec: 30 * 360 }); // old, ignored
  const f = P.fitness(acts, now);
  assert.equal(f.longest, 16);
  assert.equal(f.easy, '5:40');
  assert.ok(f.weeklyKm > 20 && f.weeklyKm < 30);
  assert.ok(P.matchRun(acts, '2026-12-11', 8));
});

// ---------- files ----------
function fitFile(sessions) { // a minimal FIT file with one definition and session messages
  const def = [0x40, 0, 0, 18, 0, 4, 2, 4, 0x86, 5, 1, 0, 8, 4, 0x86, 9, 4, 0x86];
  const body = [...def];
  for (const s of sessions) {
    const b = new DataView(new ArrayBuffer(14)); b.setUint8(0, 0);
    b.setUint32(1, Math.round(s.t / 1000) - 631065600, true); b.setUint8(5, s.sport ?? 1); b.setUint32(6, s.sec * 1000, true); b.setUint32(10, s.km * 100000, true);
    body.push(...new Uint8Array(b.buffer).slice(0, 14));
  }
  const h = new DataView(new ArrayBuffer(14)); h.setUint8(0, 14); h.setUint8(1, 0x20); h.setUint16(2, 2100, true); h.setUint32(4, body.length, true);
  [46, 70, 73, 84].forEach((c, i) => h.setUint8(8 + i, c));
  return new Uint8Array([...new Uint8Array(h.buffer), ...body, 0, 0]);
}

test('reads FIT session summaries, skipping rides', () => {
  const t = Date.UTC(2026, 10, 1, 8);
  const r = F.parseFIT(fitFile([{ t, km: 10, sec: 3300 }, { t: t + 3600e3, km: 40, sec: 5400, sport: 2 }]), 'a.fit');
  assert.equal(r.length, 1);
  assert.equal(r[0].km, 10); assert.equal(r[0].sec, 3300); assert.equal(r[0].t, t);
});

test('reads GPX tracks and TCX laps', () => {
  const pts = Array.from({ length: 50 }, (_, i) => `<trkpt lat="${51.55 + i * 0.0009}" lon="-0.1"><time>${new Date(Date.UTC(2026, 10, 2, 7, 0, i * 30)).toISOString()}</time></trkpt>`).join('');
  const g = F.parseGPX(`<gpx><trk><type>running</type><trkseg>${pts}</trkseg></trk></gpx>`, 'a.gpx')[0];
  assert.ok(Math.abs(g.km - 4.9) < 0.1, g.km);
  assert.equal(g.sec, 49 * 30);
  assert.equal(F.parseGPX(`<gpx><trk><type>cycling</type><trkseg>${pts}</trkseg></trk></gpx>`, 'b.gpx').length, 0);
  const tcx = `<TrainingCenterDatabase><Activities><Activity Sport="Running"><Lap StartTime="2026-11-03T07:00:00Z"><TotalTimeSeconds>1500</TotalTimeSeconds><DistanceMeters>5000</DistanceMeters><Track><Trackpoint><DistanceMeters>10</DistanceMeters></Trackpoint></Track></Lap><Lap StartTime="2026-11-03T07:25:00Z"><TotalTimeSeconds>1500</TotalTimeSeconds><DistanceMeters>4800</DistanceMeters></Lap></Activity></Activities></TrainingCenterDatabase>`;
  const x = F.parseTCX(tcx, 'a.tcx')[0];
  assert.equal(x.km, 9.8); assert.equal(x.sec, 3000);
});

test('reads Strava activities.csv (metres column) and Garmin summarized activities in centimetres', () => {
  const csv = 'Activity ID,Activity Date,Activity Name,Activity Type,Elapsed Time,Distance,Moving Time,Distance\n1,"Nov 5, 2026, 7:12:33 AM",Morning Run,Run,3000,"10.02",2950,10020.5\n2,"Nov 6, 2026, 7:12:33 AM",Ride,Ride,3600,30,3500,30000\n';
  const s = F.parseStravaCSV(csv);
  assert.equal(s.length, 1); assert.ok(Math.abs(s[0].km - 10.02) < 0.01); assert.equal(s[0].sec, 2950);
  assert.equal(new Date(s[0].t).toISOString(), '2026-11-05T07:12:33.000Z');
  const g = F.parseGarminJSON(JSON.stringify([{ summarizedActivitiesExport: [{ activityType: 'running', startTimeLocal: Date.UTC(2026, 10, 7, 8), distance: 1200000, duration: 3960000, name: 'Run' }, { activityType: 'cycling', distance: 3000000, duration: 3600000, startTimeLocal: 1 }] }]));
  assert.equal(g.length, 1); assert.equal(g[0].km, 12); assert.equal(g[0].sec, 3960);
});

test('reads runs out of a zip export', async () => {
  // build a stored (uncompressed) zip with activities/1.fit and a gzipped gpx
  const enc = new TextEncoder(), files = [];
  files.push(['activities/1.fit', fitFile([{ t: Date.UTC(2026, 10, 8, 8), km: 7, sec: 2400 }])]);
  const gpx = enc.encode(`<gpx><trk><trkseg>${Array.from({ length: 20 }, (_, i) => `<trkpt lat="${51.5 + i * 0.001}" lon="-0.1"><time>${new Date(Date.UTC(2026, 10, 9, 7, 0, i * 30)).toISOString()}</time></trkpt>`).join('')}</trkseg></trk></gpx>`);
  const gz = new Uint8Array(await new Response(new Blob([gpx]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  files.push(['activities/2.gpx.gz', gz]);
  const parts = [], cd = []; let off = 0;
  for (const [name, data] of files) {
    const n = enc.encode(name), lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, n.length, true);
    parts.push(new Uint8Array(lh.buffer), n, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true); ch.setUint16(28, n.length, true); ch.setUint32(42, off, true);
    cd.push(new Uint8Array(ch.buffer), n);
    off += 30 + n.length + data.length;
  }
  const cdLen = cd.reduce((s, x) => s + x.length, 0), end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, cdLen, true); end.setUint32(16, off, true);
  const zip = new File([...parts, ...cd, new Uint8Array(end.buffer)], 'export.zip');
  const runs = await F.readFiles([zip]);
  assert.equal(runs.length, 2);
  assert.equal(runs[1].km, 7);
  assert.ok(Math.abs(runs[0].km - 2.1) < 0.1);
});

// ---------- /api/plan ----------
const post = (body, headers = {}) => new Request('https://waymark.test/api/plan', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const readJSON = async res => JSON.parse(await res.text());

test('plan function: sends only the framework and numbers, returns weeks in range', async () => {
  const res = await plan(post({ profile: { ...base, note: 'Calf niggle\u0000 last month' }, from: 4, to: 6 }));
  assert.equal(res.status, 200);
  const data = await readJSON(res);
  assert.deepEqual(data.weeks.map(w => w.week), [4, 5, 6]);
  const sent = log.find(l => l.url.startsWith('https://api.anthropic.com/'));
  assert.equal(sent.body.model, 'claude-sonnet-5-5');
  assert.equal(sent.body.tools[0].name, 'write_weeks');
  assert.equal(sent.body.fallbacks, 'default');
  const text = sent.body.messages[0].content;
  assert.match(text, /Write weeks 4 to 6/);
  assert.match(text, /Week 16 \(2027-03-29\): Race/);
  assert.match(text, /Runner's note: Calf niggle  last month/);
  // the browser accepts these weeks once its checks run
  const fw = P.framework(base), pc = P.paces(base);
  for (const w of data.weeks) { const c = P.checkWeek(fw, w.week - 1, w.sessions, pc); assert.ok(c.ok, c.why); assert.equal(c.days[0].type, 'rest'); }
});

test('plan function: rejects bad input before calling Claude, and honours the passcode', async () => {
  assert.equal((await plan(post({ profile: { ...base, race: 'ultra' }, from: 1, to: 3 }))).status, 400);
  assert.equal((await plan(post({ profile: base, from: 1, to: 9 }))).status, 400);
  assert.equal((await plan(post({ profile: { ...base, raceDate: '2027-01-03' }, from: 1, to: 3 }))).status, 400);
  assert.equal(log.length, 0);
  process.env.WAYMARK_PASSCODE = 'pace';
  assert.equal((await plan(post({ profile: base, from: 1, to: 3 }))).status, 401);
  assert.equal((await plan(post({ profile: base, from: 1, to: 3 }, { 'x-waymark-pass': 'pace' }))).status, 200);
});

test('checkWeek tidies Claude quirks: 0 km "rest" runs, empty workouts, workouts that do not add up', () => {
  const fw = P.framework(base), pc = P.paces(base), wk = fw.weeks[9];
  const c = P.checkWeek(fw, 9, [
    { day: 'Tue', type: 'easy', km: 8, title: '8 km easy', detail: '', workout: { warmup_km: 0, reps: 0, rep_km: 0, recovery_km: 0, cooldown_km: 0, effort: 'thr' } },
    { day: 'Thu', type: 'tempo', km: 11, title: '11 km tempo', detail: '', workout: { warmup_km: 2, reps: 2, rep_km: 3, recovery_km: 1, cooldown_km: 2, effort: 'thr' } },
    { day: 'Sat', type: 'easy', km: 0, title: 'Rest', detail: 'Rest.' },
    { day: 'Sun', type: 'long', km: wk.long, title: 'Long, fast finish', detail: '', workout: { warmup_km: 3, reps: 3, rep_km: 4, recovery_km: 1, cooldown_km: 2, effort: 'mp' } },
    { day: 'Wed', type: 'recovery', km: wk.km - 19 - wk.long, title: 'Recovery', detail: '' }
  ], pc);
  assert.ok(c.ok, c.why);
  assert.equal(c.days[1].workout, undefined);
  assert.equal(c.days[3].km, 11); assert.equal(c.days[3].workout.cool, 2);
  assert.equal(c.days[5].type, 'rest');
  assert.equal(c.days[6].km, wk.long); assert.equal(P.wkTotal(c.days[6].workout), wk.long);
});

test('accounts: when on, Claude features need sign-in and /api/config says where', async () => {
  const config = (await import('../netlify/functions/config.mjs')).default;
  assert.deepEqual(await (await config()).json(), { accounts: false, feedback: false });
  process.env.SUPABASE_URL = 'https://test.supabase.co/'; process.env.SUPABASE_ANON_KEY = 'sb_publishable_test';
  try {
    assert.deepEqual(await (await config()).json(), { accounts: true, feedback: false, garmin: false, supabaseUrl: 'https://test.supabase.co', supabaseKey: 'sb_publishable_test' });
    const no = await plan(post({ profile: base, from: 1, to: 3 }));
    assert.equal(no.status, 401); assert.equal((await no.json()).error, 'signin');
    assert.equal((await plan(post({ profile: base, from: 1, to: 3 }, { authorization: 'Bearer wrong-token-0123456789abcdef' }))).status, 401);
    const yes = await plan(post({ profile: base, from: 1, to: 3 }, { authorization: 'Bearer good-token-0123456789abcdef' }));
    assert.equal(yes.status, 200); assert.equal((await readJSON(yes)).weeks.length, 3);
    const claude = (await import('../netlify/functions/claude.mjs')).default;
    const ask = new Request('https://waymark.test/api/claude', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal((await claude(ask)).status, 401);
  } finally { delete process.env.SUPABASE_URL; delete process.env.SUPABASE_ANON_KEY; }
});

test('feedback function: off by default; sends the run against the plan; only offers upcoming dates', async () => {
  const feedback = (await import('../netlify/functions/feedback.mjs')).default;
  const req = body => new Request('https://waymark.test/api/feedback', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const body = { race: 'Half marathon', paces: P.paces(base), week: { planned: 40, done: 20, phase: 'Build', n: 6, of: 16 },
    session: { date: '2027-01-19', type: 'tempo', km: 10, title: '3 × 2 km tempo', detail: 'At 4:53/km', workout: { warm: 2, reps: 3, rep: 2, rec: 0.5, cool: 1, pace: 'thr' } },
    run: { km: 9.6, sec: 3100, laps: [[2, 690], [2, 590], [0.5, 200], [2, 588]] }, note: 'Legs heavy today',
    upcoming: [{ date: '2027-01-21', type: 'intervals', km: 10, title: '5 × 1 km', detail: '' }, { date: '2027-01-24', type: 'long', km: 18, title: 'Long', detail: '' }] };
  assert.equal((await feedback(req(body))).status, 404);
  process.env.WAYMARK_FEEDBACK = 'on';
  try {
    assert.equal((await feedback(req({ ...body, run: { km: 'x' } }))).status, 400);
    const res = await feedback(req(body));
    assert.equal(res.status, 200);
    const d = await res.json();
    assert.equal(d.adjust, 'ease');
    assert.deepEqual(d.changes.map(c => c.date), ['2027-01-21']);
    const sent = log.find(l => l.url.startsWith('https://api.anthropic.com/')).body.messages[0].content;
    assert.match(sent, /Actual run: 9\.60 km in 51:40, average 5:23\/km/);
    assert.match(sent, /2\.00 km 9:50 4:55\/km/);
    assert.match(sent, /Runner says: Legs heavy today/);
  } finally { delete process.env.WAYMARK_FEEDBACK; }
});

test('coach function: answers with the plan in context, keeps history, only offers dates from today', async () => {
  const coach = (await import('../netlify/functions/coach.mjs')).default;
  const req = body => new Request('https://waymark.test/api/coach', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const body = { today: '2027-01-18', race: 'Half marathon on 2027-04-11', paces: P.paces(base), weeks: [{ n: 6, phase: 'Build', planned: 40, done: 12, long: 16 }],
    recent: [{ date: '2027-01-17', type: 'long', km: 16, title: 'Long run', done: { km: 16.2, sec: 5900 } }],
    upcoming: [{ date: '2027-01-21', type: 'tempo', km: 10, title: 'Tempo' }, { date: '2027-01-24', type: 'long', km: 18, title: 'Long' }],
    runs: [{ date: '2027-01-17', km: 16.2, sec: 5900 }],
    history: [{ role: 'claude', text: 'Hi' }, { role: 'me', text: 'How am I doing?' }, { role: 'claude', text: 'Well.' }], question: "I can't run Thursday" };
  assert.equal((await coach(req({ ...body, question: '' }))).status, 400);
  const res = await coach(req(body));
  assert.equal(res.status, 200);
  const d = JSON.parse(await res.text());
  assert.match(d.answer, /rest day/);
  assert.deepEqual(d.changes.map(c => c.date), ['2027-01-21']);
  const sent = log.filter(l => l.url.startsWith('https://api.anthropic.com/')).pop().body;
  assert.equal(sent.messages[0].role, 'user');
  assert.equal(sent.messages.length, 3);
  assert.match(sent.messages[2].content, /2027-01-17 Sun: long, 16 km "Long run" \[done: 16\.2 km/);
  assert.match(sent.messages[2].content, /I can't run Thursday$/);
});

test('usage counts: hit records an event per device per day; stats are owner-only', async () => {
  const mem = new Map();
  globalThis.__testGetStore = name => ({
    get: async k => mem.has(name + ':' + k) ? JSON.parse(mem.get(name + ':' + k)) : null,
    setJSON: async (k, v) => { mem.set(name + ':' + k, JSON.stringify(v)); },
    list: async ({ prefix }) => ({ blobs: [...mem.keys()].filter(k => k.startsWith(name + ':' + prefix)).map(k => ({ key: k.slice(name.length + 1) })) })
  });
  const hit = (await import('../netlify/functions/hit.mjs')).default, stats = (await import('../netlify/functions/stats.mjs')).default;
  const post = b => new Request('https://waymark.test/api/hit', { method: 'POST', body: JSON.stringify(b) });
  try {
    assert.equal((await hit(post({ e: 'visit', d: 'abcdefgh12' }))).status, 200);
    await hit(post({ e: 'visit', d: 'abcdefgh12' })); await hit(post({ e: 'visit', d: 'zzzzzzzz99' })); await hit(post({ e: 'search', d: 'zzzzzzzz99' }));
    assert.equal((await hit(post({ e: 'nonsense', d: 'abcdefgh12' }))).status, 400);
    assert.equal((await hit(post({ e: 'visit', d: 'x' }))).status, 400);
    process.env.SUPABASE_URL = 'https://test.supabase.co'; process.env.SUPABASE_ANON_KEY = 'sb_publishable_test';
    const get = tok => stats(new Request('https://waymark.test/api/stats', { headers: tok ? { Authorization: 'Bearer ' + tok } : {} }));
    assert.equal((await get()).status, 503);
    process.env.OWNER_EMAIL = 'owner@example.com';
    assert.equal((await get()).status, 401);
    assert.equal((await get('good-token-for-runner-0123456789')).status, 403);
    const res = await get('good-token-for-owner-0123456789');
    assert.equal(res.status, 200);
    const today = (await res.json()).days[0];
    assert.equal(today.devices, 2); assert.equal(today.events.visit, 2); assert.equal(today.events.search, 1);
  } finally { delete globalThis.__testGetStore; delete process.env.OWNER_EMAIL; delete process.env.SUPABASE_URL; delete process.env.SUPABASE_ANON_KEY; }
});

test('fitness: heart rate read from Strava CSV, Garmin JSON and GPX', () => {
  const csv = 'Activity ID,Activity Date,Activity Name,Activity Type,Elapsed Time,Distance,Max Heart Rate,Moving Time,Distance,Average Heart Rate\n1,"Dec 1, 2026, 7:00:00 AM",Morning,Run,1800,5.0,181,1750,5000,152\n';
  const s = F.parseStravaCSV(csv)[0];
  assert.equal(s.hr, 152); assert.equal(s.mx, 181);
  const g = F.parseGarminJSON(JSON.stringify([{ summarizedActivitiesExport: [{ activityType: 'running', startTimeGmt: Date.UTC(2026, 11, 2), distance: 1000000, duration: 3000000, averageHR: 149, maxHR: 400 }] }]))[0];
  assert.equal(g.hr, 149); assert.equal(g.mx, undefined, 'a 400 bpm reading is a glitch');
  const gpx = '<gpx><trk><trkseg>' + [0, 1, 2].map(i => `<trkpt lat="51.5" lon="${-0.1 + i * 0.01}"><time>2026-12-03T07:0${i}:00Z</time><extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>${140 + i * 10}</gpxtpx:hr></gpxtpx:TrackPointExtension></extensions></trkpt>`).join('') + '</trkseg></trk></gpx>';
  const r = F.parseGPX(gpx, 'a.gpx')[0];
  assert.equal(r.hr, 150); assert.equal(r.mx, 160);
});

test('fitness: race predictions from best effort, zones from max heart rate', () => {
  const now = Date.UTC(2026, 11, 15), day = 864e5;
  const runs = [
    { t: now - 3 * day, km: 10, sec: 50 * 60, hr: 165, mx: 186 },   // a hard 10K in 50:00
    { t: now - 5 * day, km: 6, sec: 6 * 360, hr: 145, mx: 160 },     // easy 6:00/km
    { t: now - 8 * day, km: 8, sec: 8 * 370, hr: 147, mx: 199 },     // strap spike
    { t: now - 400 * day, km: 5, sec: 20 * 60, hr: 170, mx: 190 }    // too old
  ];
  const p = P.predict(runs, now);
  assert.equal(p.races['10k'].time, '50:00');
  assert.equal(p.races['5k'].time, '23:59'); // the 10K effort scaled down; the easy 6 km gives a slower one
  assert.ok(/^1:5\d:\d\d$/.test(p.races.half.time), p.races.half.time);
  assert.equal(p.races.marathon, undefined, 'too far to guess a marathon from 10 km');
  assert.equal(P.maxHr(runs, now), 186, 'a lone spike is ignored');
  const z = P.hrZones(190);
  assert.deepEqual(z.map(x => [x.lo, x.hi]), [[95, 113], [114, 132], [133, 151], [152, 170], [171, 190]]);
  const zr = P.hrZones(190, 50);
  assert.equal(zr[1].lo, 134); // 50 + 0.6 x 140
  const sp = P.hrSpread(runs, z, now);
  assert.equal(sp.runs, 3); assert.equal(sp.easyZone, 2);
  assert.equal(P.hrZones(90), null);
});

test('garmin: connect with PKCE, runs arrive by push and ping, disconnect revokes and deletes', async () => {
  const mem = new Map();
  globalThis.__testGetStore = name => ({
    get: async (k, o) => { const v = mem.get(name + ':' + k); return v == null ? null : o && o.type === 'text' ? v : JSON.parse(v); },
    set: async (k, v) => { mem.set(name + ':' + k, v); },
    setJSON: async (k, v) => { mem.set(name + ':' + k, JSON.stringify(v)); },
    delete: async k => { mem.delete(name + ':' + k); }
  });
  Object.assign(process.env, { SUPABASE_URL: 'https://test.supabase.co', SUPABASE_ANON_KEY: 'sb_publishable_test', GARMIN_CLIENT_ID: 'garmin-id', GARMIN_CLIENT_SECRET: 'garmin-secret' });
  const log = []; const undo = installMockFetch(log);
  const { default: garmin, toRun } = await import('../netlify/functions/garmin.mjs');
  const me = { Authorization: 'Bearer good-token-0123456789abcdef' };
  const call = (path, init = {}) => garmin(new Request('https://waymark.test/api/garmin/' + path, init));
  try {
    assert.equal(toRun({ activityType: 'CYCLING', distanceInMeters: 20000, durationInSeconds: 3000, startTimeInSeconds: 1 }), null);
    assert.equal((await call('start', { method: 'POST' })).status, 401, 'needs sign-in');
    const { url } = await (await call('start', { method: 'POST', headers: me })).json();
    const u = new URL(url);
    assert.equal(u.origin + u.pathname, 'https://connect.garmin.com/oauth2Confirm');
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(u.searchParams.get('redirect_uri'), 'https://waymark.test/api/garmin/callback');
    const state = u.searchParams.get('state');
    const cb = await call(`callback?code=good-code&state=${state}`);
    assert.equal(cb.status, 302); assert.match(cb.headers.get('location'), /garmin=ok/);
    assert.match((await call(`callback?code=good-code&state=${state}`)).headers.get('location'), /garmin=expired/, 'a state works once');
    assert.ok(![...mem.values()].some(v => /garmin-access|garmin-refresh/.test(v)), 'Garmin tokens are encrypted at rest');
    const tokenCall = log.find(x => x.url.includes('oauth/token'));
    assert.equal(tokenCall.body.code_verifier.length >= 43, true);
    // push: a run and a bike ride for this person, and one for a stranger
    const push = b => call('push', { method: 'POST', body: JSON.stringify(b) });
    assert.equal((await push({ activities: [
      { userId: 'g-123', summaryId: 'a1', activityType: 'RUNNING', activityName: 'Morning Run', startTimeInSeconds: 1765800000, durationInSeconds: 3000, distanceInMeters: 10000, averageHeartRateInBeatsPerMinute: 155, maxHeartRateInBeatsPerMinute: 181 },
      { userId: 'g-123', summaryId: 'a2', activityType: 'ROAD_BIKING', startTimeInSeconds: 1765810000, durationInSeconds: 3600, distanceInMeters: 30000 },
      { userId: 'g-999', summaryId: 'x', activityType: 'RUNNING', startTimeInSeconds: 1765800000, durationInSeconds: 3000, distanceInMeters: 10000 }] })).status, 200);
    await push({ activities: [{ userId: 'g-123', callbackURL: 'https://apis.garmin.com/wellness-api/rest/activities?uploadStartTimeInSeconds=1&uploadEndTimeInSeconds=2&token=t' }] });
    await push({ activities: [{ userId: 'g-123', callbackURL: 'https://evil.example/steal' }] });
    const st = await (await call('status', { headers: me })).json();
    assert.equal(st.connected, true); assert.equal(st.feedback, false, 'Claude feedback is off until they turn it on');
    assert.deepEqual(st.runs.map(r => [r.id, r.km, r.hr || null]), [['p1', 6, 150], ['a1', 10, 155]]);
    assert.ok(!log.some(x => x.url.startsWith('https://evil.example')));
    assert.equal(st.runs[0].dev, 'Forerunner 965', 'device model kept for Garmin attribution');
    assert.equal((await (await call('status?since=1765850000000', { headers: me })).json()).runs.length, 1);
    assert.equal((await (await call('settings', { method: 'POST', headers: me, body: '{"feedback":true}' })).json()).feedback, true);
    assert.ok(log.some(x => x.url.includes('/backfill/activities?')), 'connecting asks Garmin for the last 30 days');
    assert.equal((await (await call('backfill', { method: 'POST', headers: me })).json()).skipped, true, 'not again within 6 hours');
    // disconnect: tells Garmin, deletes everything
    assert.equal((await call('disconnect', { method: 'POST', headers: me })).status, 200);
    assert.ok(log.some(x => x.url.endsWith('/user/registration')));
    assert.equal([...mem.keys()].filter(k => k.startsWith('garmin:') && !k.startsWith('garmin:pkce') && !k.startsWith('garmin:meta')).length, 0);
    // deregistration from Garmin's side does the same
    const { url: url2 } = await (await call('start', { method: 'POST', headers: me })).json();
    await call(`callback?code=good-code&state=${new URL(url2).searchParams.get('state')}`);
    await push({ deregistrations: [{ userId: 'g-123' }] });
    assert.equal((await (await call('status', { headers: me })).json()).connected, true, 'a forged deregistration (token still works) is ignored');
    globalThis.__garminRevoked = true;
    await push({ deregistrations: [{ userId: 'g-123' }] });
    assert.equal((await (await call('status', { headers: me })).json()).connected, false);
  } finally { undo(); delete globalThis.__garminRevoked; delete globalThis.__testGetStore; for (const k of ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'GARMIN_CLIENT_ID', 'GARMIN_CLIENT_SECRET']) delete process.env[k]; }
});

test('links: plans a low-turn street link and returns steering pins', async () => {
  const { default: links } = await import('../netlify/functions/links.mjs');
  const call = b => links(new Request('https://waymark.test/api/links', { method: 'POST', body: JSON.stringify(b) }));
  const j = await (await call({ city: 'london', pairs: [[[-0.0553, 51.5345], [-0.0420, 51.5370]], [[-0.0553, 51.5345], [2.35, 48.85]], [[-0.0553, 51.5345], [-0.20, 51.60]]] })).json();
  assert.ok(j.links[0] && j.links[0].pins.length >= 2, 'a link with pins');
  assert.ok(j.links[0].m > 900 && j.links[0].m < 2500);
  assert.equal(j.links[1], null, 'outside the area');
  assert.equal(j.links[2], null, 'too far apart');
  assert.equal((await links(new Request('https://waymark.test/api/links'))).status, 405);
});

test('garmin: plan sessions become Training API workouts, routes become courses', async () => {
  const { toWorkout, toCourse } = await import('../netlify/functions/garmin.mjs');
  const w = toWorkout({ title: '5 × 1 km at 10K pace', detail: 'd', km: 9.6, type: 'intervals', effort: '10K pace',
    workout: { warm: '2', reps: 5, rep: 1, rec: 0.4, cool: 2 }, pace: { easy: 330, fx: 255 } });
  const st = w.segments[0].steps;
  assert.deepEqual(st.map(s => s.intensity || s.type), ['WARMUP', 'WorkoutRepeatStep', 'COOLDOWN']);
  assert.equal(st[1].repeatValue, 5); assert.equal(st[1].steps.length, 2);
  assert.equal(w.estimatedDistanceInMeters, 10600); // numbers, not strings joined
  const eff = st[1].steps[0];
  assert.ok(eff.targetValueLow < eff.targetValueHigh && Math.abs(1000 / eff.targetValueLow - 260) < 1);
  assert.deepEqual([...st, ...st[1].steps].map(s => s.stepOrder).sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  const easy = toWorkout({ title: 'Easy 6 km', km: 6, type: 'easy', pace: { easy: 340 } }).segments[0].steps;
  assert.equal(easy.length, 1); assert.equal(easy[0].durationValue, 6000);
  const line = Array.from({ length: 500 }, (_, i) => [-0.1 + i * 0.0001, 51.5, i % 2 ? null : 20]);
  const c = toCourse({ name: 'Canal loop', km: 3.5, coords: line });
  assert.ok(c.geoPoints.length > 20 && c.geoPoints.length < 500);
  assert.deepEqual(c.geoPoints[c.geoPoints.length - 1], { latitude: 51.5, longitude: -0.0501 });
  assert.throws(() => toCourse({ coords: [] }));
});

test('weather: rounds the position, keeps 5:00-22:00 per day, refuses places outside the cities', async () => {
  const { default: weather, compact } = await import('../netlify/functions/weather.mjs');
  const time = [], n = 48; for (let i = 0; i < n; i++) time.push(`2026-12-${15 + Math.floor(i / 24)}T${String(i % 24).padStart(2, '0')}:00`);
  const arr = v => Array(n).fill(v);
  const fake = { hourly: { time, temperature_2m: arr(4.4), apparent_temperature: arr(1.2), precipitation_probability: arr(20), precipitation: arr(0), wind_speed_10m: arr(18), wind_gusts_10m: arr(30), wind_direction_10m: arr(225), weather_code: arr(3) },
    daily: { time: ['2026-12-15', '2026-12-16'], sunrise: ['2026-12-15T08:01', '2026-12-16T08:02'], sunset: ['2026-12-15T15:51', '2026-12-16T15:52'] } };
  const c = compact(fake);
  assert.equal(c.days['2026-12-15'].hours.length, 18); assert.equal(c.days['2026-12-16'].sunset, '15:52');
  assert.equal(c.days['2026-12-15'].hours[0].feels, 1);
  const real = globalThis.fetch; let asked = '';
  globalThis.fetch = async u => { asked = String(u); return new Response(JSON.stringify(fake)); };
  try {
    const ok = await weather(new Request('https://w.test/api/weather?lat=51.5612&lng=-0.1093'));
    assert.equal(ok.status, 200);
    assert.match(asked, /latitude=51\.55&longitude=-0\.10/); // ~5 km squares, never the exact start
    assert.equal((await weather(new Request('https://w.test/api/weather?lat=48.85&lng=2.35'))).status, 400);
  } finally { globalThis.fetch = real; }
});

test('race practice: routes unlike the race cost more', async () => {
  await import('../public/races.js');
  const R = globalThis.WaymarkRaces;
  const flat = { climb: 2, green: 0.1, rough: 0, sharp: 0.5 }, hilly = { climb: 10, green: 0.1, rough: 0, sharp: 0.5 };
  assert.ok(R.mismatch('london-marathon', flat) < R.mismatch('london-marathon', hilly));
  assert.ok(R.mismatch('hilly-trail', hilly) < R.mismatch('hilly-trail', flat));
  assert.ok(R.mismatch('royal-parks-half', { ...flat, green: 0.8 }) < R.mismatch('royal-parks-half', flat));
  assert.equal(R.mismatch('nope', flat), 0);
  assert.match(R.why('london-marathon', flat), /^like the London Marathon: 20 m climb per 10 km$/);
  assert.match(R.why('london-marathon', hilly), /race is about 25/);
  assert.deepEqual(R.forDistance(42.2).map(([k]) => k).slice(0, 2), ['london-marathon', 'manchester-marathon']);
});

test('times and paces typed without a colon', () => {
  for (const [s, v] of [['1:45:00', 6300], ['14500', 6300], ['1.45', 6300], ['1h45', 6300], ['48.30', 2910], ['4830', 2910], ['25:00', 1500], ['35900', 14340]]) assert.equal(P.parseTime(s), v, s);
  for (const [s, v] of [['5:45', 345], ['5.45', 345], ['545', 345], ['5,45', 345]]) assert.equal(P.parsePace(s), v, s);
  for (const s of ['abc', '1:75', '', '1234567']) assert.equal(P.parseTime(s), null, s);
  assert.equal(P.paces({ race: 'half', goal: '1.45', easy: '5.45' }).race, Math.round(6300 / 21.0975));
});
