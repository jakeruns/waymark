// Waymark training plan screens: set a goal, Claude writes the plan, then each run links to the route finder.
'use strict';
{
const $ = s => document.querySelector(s);
const P = window.WaymarkPlan, F = window.WaymarkFitness;
const store = {
  get(k, d) { try { const v = localStorage.getItem('rf_' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('rf_' + k, JSON.stringify(v)); } catch (e) {} }
};
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const niceDate = iso => { const t = P.parseDay(iso), d = new Date(t); return `${P.DAYS[P.dow(t)]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; };
const addDays = (iso, n) => P.isoDay(P.parseDay(iso) + n * P.DAY_MS);
const CHUNK = 3; // weeks per request to Claude
const setStatus = (id, t, err) => { const s = $(id); s.textContent = t; s.classList.toggle('err', !!err); };

let plan = store.get('plan', null);
let done = store.get('planDone', {});
let runs = store.get('planRuns', []);
const A = window.WaymarkAccount;
let afterSignIn = null; // where to go once signed in
function reloadState() { plan = store.get('plan', null); done = store.get('planDone', {}); runs = store.get('planRuns', []); setup = { ...defaultSetup(), ...store.get('planSetup', {}) }; coach = store.get('coach', []); }
// Runs from several files of one export can repeat (summary + .fit): keep one per start time, with heart rate when any copy has it.
const saveRuns = () => {
  const by = new Map();
  for (const r of runs) { const k = Math.round(r.t / 120000), o = by.get(k); if (!o) by.set(k, { ...r }); else { o.hr = o.hr || r.hr; o.mx = o.mx || r.mx; if (r.src === 'garmin') { o.src = 'garmin'; o.dev = o.dev || r.dev; } } }
  runs = [...by.values()].sort((a, b) => b.t - a.t).slice(0, 3000);
  store.set('planRuns', runs.map(r => ({ t: r.t, km: +r.km.toFixed(2), sec: Math.round(r.sec), ...(r.hr ? { hr: r.hr } : {}), ...(r.mx ? { mx: r.mx } : {}), ...(r.src === 'garmin' ? { src: 'garmin', ...(r.dev ? { dev: r.dev } : {}) } : {}) })));
};
// Garmin's rules: data from a Garmin device is labelled "Garmin [device model]" wherever it is shown,
// and it only goes to Claude when the person has opted in (gm.feedback).
const garminName = dev => 'Garmin' + (dev ? ' ' + String(dev).replace(/^garmin\s*/i, '').replace(/([a-z])(\d)/gi, '$1 $2').replace(/^\w/, c => c.toUpperCase()) : '');
const fromGarmin = x => !!x && x.src === 'garmin';
const forClaude = x => !fromGarmin(x) || gm.feedback;

// ---------- 1. goal ----------
function defaultSetup() {
  const t = P.parseDay(todayIso()) + 16 * 7 * P.DAY_MS, sunday = t + ((6 - P.dow(t)) * P.DAY_MS);
  return { race: 'half', raceDate: P.isoDay(sunday), goal: '', runDays: [1, 3, 5, 6], longDay: 6, weeklyKm: '', longest: '', easy: store.get('pace', ''), note: '' };
}
let setup = { ...defaultSetup(), ...store.get('planSetup', {}) };
const saveSetup = () => store.set('planSetup', setup);

function seg(el, opts, cur, pick, multi) {
  el.innerHTML = Object.entries(opts).map(([k, v]) => `<button type="button" data-k="${esc(k)}" aria-pressed="${multi ? cur.includes(+k) : String(k) === String(cur)}">${esc(v)}</button>`).join('');
  el.querySelectorAll('button').forEach(b => b.onclick = () => pick(b.dataset.k));
}
function renderSetup() {
  if (window.WaymarkRaces) {
    const R = P.RACES[setup.race], list = WaymarkRaces.forDistance(R ? R.km : 0);
    if (setup.course && !list.some(([k]) => k === setup.course)) setup.course = '';
    $('#course').innerHTML = '<option value="">Not listed, or no race</option>' + list.map(([k, r]) => `<option value="${k}"${k === setup.course ? ' selected' : ''}>${esc(r.name)}</option>`).join('');
  }
  seg($('#races'), Object.fromEntries(Object.entries(P.RACES).map(([k, r]) => [k, r.name.replace(' marathon', '')])), setup.race, k => { setup.race = k; saveSetup(); renderSetup(); });
  seg($('#days'), Object.fromEntries(P.DAYS.map((d, i) => [i, d.slice(0, 2)])), setup.runDays, k => {
    const d = +k, has = setup.runDays.includes(d);
    setup.runDays = has ? setup.runDays.filter(x => x !== d) : [...setup.runDays, d].sort();
    if (!setup.runDays.includes(setup.longDay) && setup.runDays.length) setup.longDay = setup.runDays[setup.runDays.length - 1];
    saveSetup(); renderSetup();
  }, true);
  seg($('#longDay'), Object.fromEntries(P.DAYS.map((d, i) => [i, d.slice(0, 2)])), setup.longDay, k => { if (!setup.runDays.includes(+k)) setup.runDays = [...setup.runDays, +k].sort(); setup.longDay = +k; saveSetup(); renderSetup(); });
  $('#longDay').querySelectorAll('button').forEach(b => { b.disabled = false; });
  $('#dayCount').textContent = `${setup.runDays.length} runs a week`;
  for (const id of ['raceDate', 'goal', 'weeklyKm', 'longest', 'easy', 'note']) if (document.activeElement !== $('#' + id)) $('#' + id).value = setup[id] ?? '';
  $('#goal').placeholder = { '5k': '25:00', '10k': '50:00', half: '1:50:00', marathon: '3:59:00' }[setup.race];
  try {
    const fw = P.framework({ ...setup, today: todayIso() });
    $('#weeksTxt').textContent = `${fw.weeks.length} weeks, starting ${niceDate(fw.start)}.` + (fw.start > todayIso() && P.parseDay(fw.start) - P.parseDay(todayIso()) > 7 * P.DAY_MS ? ' Plans run 24 weeks at most, so it starts later.' : '');
    $('#weeksTxt').classList.remove('err');
  } catch (e) { $('#weeksTxt').textContent = e.message; }
}
['raceDate', 'goal', 'weeklyKm', 'longest', 'easy', 'note'].forEach(id => $('#' + id).addEventListener('input', () => { setup[id] = $('#' + id).value; saveSetup(); if (id === 'raceDate') renderSetup(); }));
// Tidy times and paces typed without a colon (phone number pads have none): "14500" or "1.45" -> 1:45:00, "545" -> 5:45.
$('#goal').addEventListener('change', () => { const t = P.parseTime(setup.goal); if (t) { setup.goal = $('#goal').value = P.fmtTime(t); saveSetup(); } });
$('#easy').addEventListener('change', () => { const t = P.parsePace(setup.easy); if (t) { setup.easy = $('#easy').value = P.fmtPace(t).replace('/km', ''); saveSetup(); } });

$('#fitFiles').onchange = async e => {
  const files = [...e.target.files]; e.target.value = '';
  if (!files.length) return;
  setStatus('#fitStatus', 'Reading your runs on this device…');
  try {
    const acts = await F.readFiles(files, (i, n) => setStatus('#fitStatus', `Reading your runs… ${i} of ${n} files`));
    if (!acts.length) { setStatus('#fitStatus', 'No runs found in that file. Try the full export zip, or a few .fit or .gpx runs.', true); return; }
    runs = [...acts, ...runs]; saveRuns();
    const fit = P.fitness(acts, Date.now());
    if (!fit) { setStatus('#fitStatus', 'Found runs, but none recent enough to judge your fitness.', true); return; }
    Object.assign(setup, { weeklyKm: String(Math.round(fit.weeklyKm)), longest: String(fit.longest) });
    if (fit.easy) setup.easy = fit.easy;
    saveSetup(); renderSetup();
    $('#fitSrc').textContent = 'from your export';
    const msg = `From ${fit.runs} runs, ${niceDate(fit.from)} to ${niceDate(fit.to)}.` + (fit.stale ? ' Your latest run is a while ago, so adjust these if you have done less since.' : ' Adjust them if they look off.');
    setStatus('#fitStatus', msg);
    learnRoutes(files, t => setStatus('#fitStatus', msg + ' ' + t));
  } catch (err) { setStatus('#fitStatus', 'Could not read that file: ' + err.message, true); }
};

$('#course').onchange = e => { // routes for long and race-pace runs then match the course's hills and surface
  setup.course = e.target.value; saveSetup();
  if (plan) { plan.profile = { ...plan.profile, course: setup.course }; store.set('plan', plan); if (A && A.current()) A.push().catch(() => {}); }
};
function readSetup() {
  const n = v => v === '' || v == null ? NaN : Number(v);
  if (!(n(setup.weeklyKm) >= 0)) throw new Error('Add roughly how many km a week you run now, or fill it in from an export.');
  if (!(n(setup.longest) > 0)) throw new Error('Add your longest run in the last couple of months.');
  if (setup.easy && !P.parsePace(setup.easy)) throw new Error('Easy pace should look like 5:45 or 5.45 (minutes and seconds per km).');
  if (setup.goal && !P.parseTime(setup.goal)) throw new Error('Goal time should look like 1:45:00, 1.45 or 48.30.');
  const g = P.parseTime(setup.goal), e = P.parsePace(setup.easy);
  if (g) setup.goal = P.fmtTime(g); if (e) setup.easy = P.fmtPace(e).replace('/km', '');
  if (g) { const R = P.RACES[setup.race], per = g / R.km; if (per < 150 || per > 720) throw new Error(`A goal of ${setup.goal} for a ${R.name.toLowerCase()} looks off. Write it like ${$('#goal').placeholder}.`); }
  return { race: setup.race, raceDate: setup.raceDate, goal: setup.goal.trim(), runDays: setup.runDays, longDay: setup.longDay, weeklyKm: n(setup.weeklyKm), longest: n(setup.longest), easy: setup.easy.trim(), note: setup.note.trim().slice(0, 300), course: setup.course || '' };
}

async function askClaude(profile, from, to) {
  const h = { 'Content-Type': 'application/json' }, pass = String(store.get('pass', '') || '');
  if (pass) h['X-Waymark-Pass'] = pass;
  const t = A && await A.token(); if (t) h.Authorization = 'Bearer ' + t;
  const res = await fetch('/api/plan', { method: 'POST', headers: h, body: JSON.stringify({ profile, from, to }) });
  let data = null; try { data = JSON.parse(await res.text()); } catch (e) {}
  if (res.status === 401 && data && data.error === 'signin') throw Object.assign(new Error('Sign in to build a plan with Claude.'), { stop: true, signin: true });
  if (res.status === 429 && data && data.error) throw Object.assign(new Error(data.error), { stop: true });
  if (res.status === 401) throw Object.assign(new Error('This Waymark needs a passcode. Enter it in Settings on the Routes page.'), { stop: true });
  if (res.status === 503 || res.status === 404) throw Object.assign(new Error((data && data.error) || 'Claude is not set up on this site yet.'), { stop: true });
  if (!res.ok || !data || data.error) throw new Error((data && data.error) || 'Claude could not be reached.');
  return data.weeks || [];
}

async function build() {
  if (A) { const c = await A.config(); if (c.accounts && !A.current()) { store.set('buildAfter', Date.now()); location.hash = '#account'; setStatus('#acctStatus', 'Sign in with your email, then Claude builds your plan straight away. It is saved to your account.'); return; } }
  let profile, fw;
  try { profile = { ...readSetup(), today: todayIso() }; fw = P.framework(profile); } catch (e) { setStatus('#buildStatus', e.message, true); return; }
  const pc = P.paces(profile);
  $('#build').disabled = true;
  const chunks = []; for (let a = 1; a <= fw.weeks.length; a += CHUNK) chunks.push([a, Math.min(fw.weeks.length, a + CHUNK - 1)]);
  const got = {}; let finished = 0, stopped = null;
  setStatus('#buildStatus', `Claude is writing your ${fw.weeks.length}-week plan… this takes about half a minute.`);
  const work = async ([a, b]) => {
    for (let attempt = 0; attempt < 2 && !stopped; attempt++) {
      try { for (const w of await askClaude(profile, a, b)) got[w.week] = w; break; }
      catch (e) { if (e.stop) { stopped = e.message; break; } if (attempt) console.warn('Weeks', a, b, e.message); }
    }
    finished++;
    if (!stopped) setStatus('#buildStatus', `Claude is writing your plan… ${Math.min(fw.weeks.length, finished * CHUNK)} of ${fw.weeks.length} weeks`);
  };
  const queue = chunks.slice();
  await Promise.all([0, 1, 2].map(async () => { while (queue.length) await work(queue.shift()); }));
  // One more, unhurried try for any weeks that didn't come back (a busy moment usually passes).
  for (const c of chunks) if (!stopped && !got[c[0]]) { finished--; await work(c); }
  const weeks = fw.weeks.map((w, i) => {
    const cw = got[w.n];
    if (cw) { const c = P.checkWeek(fw, i, cw.sessions, pc); if (!c.ok) console.warn('Week', w.n, 'kept standard:', c.why, JSON.stringify(cw.sessions)); return { n: w.n, note: c.ok ? String(cw.note || '').slice(0, 120) : '', days: c.days, by: c.ok ? 'claude' : 'standard' }; }
    return { n: w.n, note: '', days: P.standardWeek(fw, i, pc), by: 'standard' };
  });
  plan = { profile, fw, pc, weeks, built: Date.now() };
  store.set('plan', plan);
  window.waymarkHit && waymarkHit('plan_built');
  if (A && A.current()) A.push().catch(e => console.warn(e.message)); // save to the account straight away
  $('#build').disabled = false;
  const byClaude = weeks.filter(w => w.by === 'claude').length;
  setStatus('#buildStatus', '');
  location.hash = '#w' + currentWeek();
  setStatus('#weekStatus', stopped ? `${stopped} For now this is Waymark's standard plan.` : byClaude < weeks.length ? `Claude wrote ${byClaude} of ${weeks.length} weeks; the rest use Waymark's standard plan. Rebuild from Goal to try again.` : '', !!stopped);
}
$('#build').onclick = build;

// ---------- 2. week ----------
function currentWeek() {
  if (!plan) return 1;
  const i = Math.floor((P.parseDay(todayIso()) - P.parseDay(plan.fw.start)) / (7 * P.DAY_MS));
  return Math.min(plan.weeks.length, Math.max(1, i + 1));
}
const dayDate = (wk, d) => addDays(plan.fw.weeks[wk.n - 1].monday, d);
const TAG = { rest: 'Rest', easy: 'Easy', recovery: 'Recovery', long: 'Long', tempo: 'Tempo', intervals: 'Intervals', hills: 'Hills', race: 'Race' };
function renderWeek(n) {
  const wk = plan.weeks[n - 1], fwk = plan.fw.weeks[n - 1], today = todayIso();
  $('#wkRace').textContent = `${plan.fw.raceName} · ${niceDate(plan.fw.raceDate)}${plan.profile.goal ? ' · goal ' + plan.profile.goal : ''}`;
  $('#wkTitle').textContent = `Week ${n} of ${plan.weeks.length}`;
  const planned = wk.days.reduce((s, d) => s + d.km, 0);
  const did = wk.days.reduce((s, d) => s + (done[dayDate(wk, d.day)] ? (done[dayDate(wk, d.day)].km || d.km) : 0), 0);
  $('#wkMeta').innerHTML = `<span><b>${Math.round(planned)}</b> km planned</span><span><b>${Math.round(did)}</b> km done</span><span>${esc(fwk.phase)}${fwk.cut ? ' · easier week' : ''}</span>` +
    (wk.days.some(d => fromGarmin(done[dayDate(wk, d.day)])) ? `<span class="gsrc">Runs from ${esc(garminName(wk.days.map(d => done[dayDate(wk, d.day)]).find(fromGarmin).dev))}</span>` : '');
  $('#wkProg').style.width = Math.min(100, Math.round(100 * did / Math.max(1, planned))) + '%';
  $('#weeks').innerHTML = plan.weeks.map(w => `<button type="button" data-n="${w.n}" aria-current="${w.n === n}">Wk ${w.n}</button>`).join('');
  $('#weeks').querySelectorAll('button').forEach(b => b.onclick = () => { location.hash = '#w' + b.dataset.n; });
  const cur = $('#weeks').querySelector('[aria-current=true]'); if (cur) cur.scrollIntoView({ block: 'nearest', inline: 'center' });
  $('#wkNote').hidden = !wk.note; $('#wkNote').textContent = wk.note;
  $('#dayList').innerHTML = wk.days.map(d => {
    const date = dayDate(wk, d.day), dn = done[date], isToday = date === today;
    const st = dn && dn.extra ? `Ran ${dn.km.toFixed(1)} km ✓` : dn ? 'Done ✓' : isToday ? 'Today' : '';
    return `<a class="day${isToday ? ' today' : ''}${d.type === 'rest' ? ' rest' : ''}" href="#s${date}">
      <span class="d"><small>${P.DAYS[d.day]}</small><b>${new Date(P.parseDay(date)).getUTCDate()}</b></span>
      <span class="body"><span class="t"><span class="tag t-${d.type}">${TAG[d.type]}</span>${esc(d.title)}${d.changed ? ' <span class="changed">updated</span>' : ''}</span>${d.type === 'rest' ? '' : `<span class="x">${esc(d.detail)}</span>`}</span>
      <span class="st" style="${isToday && !dn ? 'color:var(--run)' : ''}">${st}</span></a>`;
  }).join('');
  $('#gmPromo').hidden = !store.get('garminCfg', false) || store.get('garminOn', false) || store.get('gmPromoOff', 0) > Date.now();
  const by = plan.weeks.filter(w => w.by === 'claude').length;
  $('#byTxt').innerHTML = (by ? `Plan written by Claude${by < plan.weeks.length ? ` (${by} of ${plan.weeks.length} weeks)` : ''}, checked by Waymark for safe weekly distances.` : 'Waymark standard plan.') + ` Built ${niceDate(P.isoDay(Date.UTC(new Date(plan.built).getFullYear(), new Date(plan.built).getMonth(), new Date(plan.built).getDate())))}.`;
}

// Tick off planned runs that match uploaded runs (same day, or a day either side).
const doneFrom = r => ({ km: +r.km.toFixed(2), sec: Math.round(r.sec), t: r.t, how: 'upload', ...(r.src === 'garmin' ? { src: 'garmin', ...(r.dev ? { dev: r.dev } : {}) } : {}), ...(r.laps ? { laps: r.laps } : {}) });
function autoTick(acts) {
  let n = 0; const today = todayIso();
  const dayOf = a => P.isoDay(a.t - new Date(a.t).getTimezoneOffset() * 60000);
  const taken = r => Object.values(done).some(x => x && Math.abs((x.t || 0) - r.t) < 120000); // one run, one session
  const sessions = [];
  for (const wk of plan.weeks) for (const d of wk.days) { const date = dayDate(wk, d.day); if (d.km && date <= today) sessions.push({ date, d }); }
  // Undo an earlier mistake: a run that ticked the day before or after when its own day had a session planned.
  for (const [date, x] of Object.entries(done)) {
    if (!x || !x.t || x.extra || x.how !== 'upload' || x.src !== 'garmin') continue;
    const own = dayOf(x), at = sessionAt(own);
    if (own !== date && at && at.d && at.d.km && !done[own]) delete done[date];
  }
  const open = date => !(done[date] && done[date].how === 'upload');
  // First, runs on the same day as a planned run. Then, for sessions still open, a run a day either side,
  // as long as that run's own day had nothing planned (so Wednesday's run never ticks Tuesday's session).
  for (const { date, d } of sessions) {
    if (!open(date)) continue;
    const r = P.matchRun(acts.filter(a => a && dayOf(a) === date && !taken(a)), date, d.km);
    if (r) { done[date] = doneFrom(r); n++; }
  }
  for (const { date, d } of sessions) {
    if (!open(date) || date === today) continue;
    const r = P.matchRun(acts.filter(a => { if (!a || taken(a)) return false; const own = dayOf(a), at = sessionAt(own); return own !== date && own <= today && !(at && at.d && at.d.km); }), date, d.km);
    if (r) { done[date] = doneFrom(r); n++; }
  }
  // Runs on rest days (or a day with nothing planned) show as extra runs, and count towards the week.
  const used = new Set(Object.values(done).map(x => x.t)), first = plan.fw.start;
  for (const r of acts) {
    if (!r || used.has(r.t)) continue;
    const date = P.isoDay(r.t - new Date(r.t).getTimezoneOffset() * 60000), at = sessionAt(date);
    if (date < first || date > today || !at || (at.d && at.d.km) || done[date]) continue;
    done[date] = { ...doneFrom(r), extra: true }; used.add(r.t); n++;
  }
  store.set('planDone', done);
  return n;
}
$('#runFiles').onchange = async e => {
  const files = [...e.target.files]; e.target.value = ''; if (!files.length) return;
  setStatus('#weekStatus', 'Reading your runs on this device…');
  try {
    const acts = await F.readFiles(files, (i, n) => setStatus('#weekStatus', `Reading… ${i} of ${n} files`));
    runs = [...acts, ...runs]; saveRuns();
    const n = autoTick(acts);
    route();
    const msg = n ? `Ticked off ${n} run${n > 1 ? 's' : ''} from your upload.` : acts.length ? 'Read your runs, but none were on planned run days so far.' : 'No runs found in that file.';
    setStatus('#weekStatus', msg, !acts.length);
    if (acts.length) learnRoutes(files, t => setStatus('#weekStatus', msg + ' ' + t));
  } catch (err) { setStatus('#weekStatus', 'Could not read that file: ' + err.message, true); }
};

// Spot the routes this runner does again and again (last 6 months of GPS tracks, read on this device).
async function learnRoutes(files, say) {
  const W = window.WaymarkRoutes; if (!W || !F.readTracks) return;
  try {
    say('Looking for your usual routes…');
    const tracks = await F.readTracks(files, Date.now() - 183 * 864e5, (i, n) => say(`Looking for your usual routes… ${i} of ${n}`));
    const found = W.learn(tracks); W.merge(found);
    say(found.length ? `Found ${found.length} route${found.length > 1 ? 's' : ''} you run regularly. Route search will suggest them first.` : tracks.length ? 'No repeated routes in the last 6 months.' : '');
  } catch (e) { say(''); }
}

// ---------- 3. session ----------
const ROUTE_WHY = {
  recovery: 'Waymark looks for the flattest, quietest green loop near your start.',
  easy: 'Waymark looks for a green loop, with parks and towpaths where it can.',
  long: 'Waymark finds a long, green route with little repeated ground.',
  tempo: 'The hard parts go on the flattest stretch with the fewest turns.',
  intervals: 'Reps go on the flattest stretch with the fewest turns, so you can hold the pace.',
  hills: 'Waymark looks for the most climbing it can find nearby.',
  race: 'Use it for a shake-out run, or practise on a route like the course.'
};
let curSession = null;
function renderSession(date) {
  const i = Math.floor((P.parseDay(date) - P.parseDay(plan.fw.start)) / (7 * P.DAY_MS));
  const wk = plan.weeks[i]; if (!wk) { location.hash = '#w' + currentWeek(); return; }
  const d = wk.days[P.dow(P.parseDay(date))], pc = plan.pc;
  curSession = { date, d };
  $('#backWeek').href = '#w' + wk.n; $('#backWeek').textContent = '‹ Week ' + wk.n;
  $('#sDate').textContent = niceDate(date) + (date === todayIso() ? ' · Today' : '');
  $('#sTitle').textContent = d.title;
  $('#sDetail').textContent = d.type === 'rest' ? 'Rest, or a gentle walk and some stretching. Rest days are when the training sinks in.' : d.detail;
  const w = d.workout;
  $('#sSteps').hidden = d.type === 'rest';
  if (d.type !== 'rest') {
    const f = P.fmtPace, steps = [];
    if (w) {
      if (w.warm) steps.push(['Warm-up', `${w.warm} km easy`, '']);
      for (let k = 0; k < w.reps; k++) {
        steps.push([w.reps > 1 ? `Rep ${k + 1}` : 'Effort', `${w.rep} km at ${f(pc[w.pace])}`, 'fx']);
        if (k < w.reps - 1 && w.rec) steps.push(['Jog', `${w.rec} km easy`, '']);
      }
      if (w.cool) steps.push(['Cool-down', `${w.cool} km easy`, '']);
    } else {
      const pace = { recovery: pc.recovery, easy: pc.easy, long: pc.long, hills: pc.easy, race: pc.race || pc.thr, tempo: pc.thr, intervals: pc.k10 }[d.type];
      steps.push([`${d.km} km`, d.type === 'recovery' ? `${f(pace)} or slower` : `about ${f(pace)}`, '']);
    }
    $('#stepList').innerHTML = steps.map(s => `<li class="${s[2]}"><span>${esc(s[0])}</span><b>${esc(s[1])}</b></li>`).join('');
  }
  $('#sRoute').hidden = $('#sAfter').hidden = d.type === 'rest';
  $('#sGarmin').hidden = d.type === 'rest' || !store.get('garminOn', false) || date < todayIso();
  renderWeather(date, d);
  setStatus('#gmSendStatus', store.get('garminSent', {})[date] ? 'Sent to Garmin ✓ Send again to replace it.' : '');
  $('#routeWhy').textContent = ROUTE_WHY[d.type] || '';
  $('#findRoute').textContent = `Find a route (${Math.max(5, Math.round(d.km * 10) / 10)} km)`;
  renderDone();
}
// ---------- weather and daylight for the session (forecast up to a week ahead) ----------
const wxCache = new Map();
const WX = c => c == null ? ['', ''] : c === 0 ? ['☀️', 'Sunny'] : c <= 2 ? ['🌤️', 'Bright spells'] : c === 3 ? ['☁️', 'Cloudy'] : c <= 48 ? ['🌫️', 'Foggy']
  : c <= 57 ? ['🌦️', 'Drizzle'] : c <= 67 ? ['🌧️', 'Rain'] : c <= 77 ? ['❄️', 'Snow'] : c <= 82 ? ['🌧️', 'Showers'] : c <= 86 ? ['❄️', 'Snow showers'] : ['⛈️', 'Thunder'];
const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
function wxWhere() {
  const s = store.get('start', null);
  if (Array.isArray(s) && Number.isFinite(s[0])) return s;
  return [51.5072, -0.1276];
}
async function renderWeather(date, d) {
  const box = $('#sWx'), ahead = (P.parseDay(date) - P.parseDay(todayIso())) / P.DAY_MS;
  box.hidden = true;
  if (d.type === 'rest' || ahead < 0 || ahead > 7) return;
  const [lat, lng] = wxWhere(), key = `${(Math.round(lat * 20) / 20).toFixed(2)},${(Math.round(lng * 20) / 20).toFixed(2)}`;
  let data = wxCache.get(key);
  if (!data || data.at < Date.now() - 20 * 6e4) {
    const res = await fetch(`/api/weather?lat=${lat.toFixed(3)}&lng=${lng.toFixed(3)}`).catch(() => null);
    const j = res && res.ok ? await res.json().catch(() => null) : null; if (!j) return;
    data = { at: Date.now(), j }; wxCache.set(key, data);
  }
  if (!curSession || curSession.date !== date) return; // moved on while loading
  const day = data.j.days[date]; if (!day || !day.hours.length) return;
  const mins = s => +s.slice(0, 2) * 60 + +s.slice(3, 5), rise = mins(day.sunrise), set = mins(day.sunset);
  const now = new Date(), nowH = date === todayIso() ? now.getHours() : -1;
  let when = [['Morning', 7], ['Lunchtime', 12], ['Evening', 18]];
  if (nowH >= 0) { when = when.filter(([, h]) => h + 1 >= nowH); if (nowH >= 5 && nowH <= 22 && !when.some(([, h]) => h === nowH)) when.unshift(['Now', nowH]); }
  const slots = when.map(([name, h]) => {
    const x = day.hours.find(o => o.h === h); if (!x) return null;
    const dark = h * 60 + 30 < rise - 20 || h * 60 > set + 30;
    const score = (x.rain || 0) + Math.max(0, x.wind - 15) * 2 + (dark ? 25 : 0) + Math.max(0, 2 - x.feels) * 3 + Math.max(0, x.feels - 20) * 3 + (h + 1 < nowH ? 1000 : 0);
    return { name, h, x, dark, score, past: h + 1 < nowH };
  }).filter(Boolean);
  if (!slots.length) return;
  const best = slots.filter(s => !s.past).sort((a, b) => a.score - b.score)[0];
  $('#wxSun').textContent = `Light from ${day.sunrise} to ${day.sunset}.`;
  $('#wxGrid').style.gridTemplateColumns = `repeat(${slots.length},1fr)`;
  $('#wxGrid').innerHTML = slots.map(s => { const [ic, label] = WX(s.x.code);
    return `<div class="${s === best ? 'best' : ''}" style="${s.past ? 'opacity:.45' : ''}"><small>${s.name}${s.dark ? ' · dark' : ''}</small><b>${ic} ${s.x.t}°</b>${esc(label)}<small>${s.x.rain != null ? s.x.rain + '% rain · ' : ''}${s.x.wind} km/h</small></div>`; }).join('');
  const tips = [], all = slots.filter(s => !s.past).map(s => s.x);
  if (best && slots.filter(s => !s.past).length > 1 && slots.some(s => !s.past && s.score - best.score > 15)) tips.push(`${best.name} looks best${best.x.rain != null && best.x.rain < 30 ? ', most likely dry' : ''}.`);
  const darkTime = `${String(Math.floor((set + 30) / 60)).padStart(2, '0')}:${String((set + 30) % 60).padStart(2, '0')}`;
  if (nowH >= 0 && nowH * 60 > set + 30) tips.push('It’s dark now. Find a route switches to After dark: lit streets, and no parks that shut at dusk.');
  else if (slots.some(s => s.dark && !s.past)) tips.push(`Dark by ${darkTime}. If you run after that, switch on After dark when you find a route: it picks lit streets and avoids parks that shut at dusk.`);
  const windy = all.reduce((m, x) => x.wind > m.wind ? x : m, { wind: 0 });
  if (windy.wind >= 25) tips.push(`Windy (up to ${windy.wind} km/h, gusts ${windy.gust}) from the ${COMPASS[Math.round(windy.dir / 45) % 8]}. Head into the wind first, so it's behind you on the way home.`);
  if (all.length > 1 && all.every(x => (x.rain || 0) >= 60)) tips.push('Wet all day. A cap keeps rain off your face, and easy runs are fine to swap with a dry day this week.');
  if (all.some(x => x.feels <= 2)) tips.push(`Feels like ${Math.min(...all.map(x => x.feels))}°. Gloves and a hat, and a longer warm-up${d.workout ? ' before the fast bits' : ''}.`);
  if (all.some(x => x.feels >= 22)) tips.push('Warm for running. Go easier than the pace says, and take water.');
  if (all.some(x => x.code >= 71 && x.code <= 77 || x.code === 85 || x.code === 86)) tips.push('Snow or ice possible. Watch footing on bridges and towpaths.');
  $('#wxTips').innerHTML = tips.map(t => `<li>${esc(t)}</li>`).join('');
  box.hidden = false;
}
function renderDone() {
  const { date, d } = curSession, dn = done[date];
  $('#fbAsk').hidden = true; $('#fbOut').hidden = true;
  $('#doneBox').hidden = !dn;
  $('#markDone').textContent = dn ? 'Not done' : 'Mark done';
  if (!dn) return;
  if (dn.how !== 'upload') { $('#doneBox').textContent = 'Done ✓ Upload the run from your watch to compare it with the plan.'; return; }
  const pace = dn.sec / dn.km, pc = plan.pc, bits = [`Done ✓ ${dn.km.toFixed(1)} km at ${P.fmtPace(pace)}. Plan: ${d.km} km.`];
  const off = (dn.km - d.km) / d.km;
  if (off < -0.15) bits.push('A bit shorter than planned. Fine now and then; if it keeps happening, the plan may be too much.');
  else if (off > 0.2) bits.push('Longer than planned. Keep an eye on the total for the week.');
  if (['easy', 'recovery'].includes(d.type) && pace < pc.easy - 20) bits.push(`Quick for ${d.type === 'recovery' ? 'a recovery' : 'an easy'} run. Easy days work best properly easy, around ${P.fmtPace(d.type === 'recovery' ? pc.recovery : pc.easy)}.`);
  else if (Math.abs(off) <= 0.15) bits.push('Right on target.');
  $('#doneBox').textContent = bits.join(' ');
  if (fromGarmin(dn)) $('#doneBox').insertAdjacentHTML('afterbegin', `<span class="gsrc">${esc(garminName(dn.dev))}</span>`);
  renderFeedback();
}

// ---------- Claude feedback on a run ----------
let fbOn = false;
function upcomingFrom(date) { // the next 7 days of run sessions after this one, from today on
  const out = [], today = todayIso();
  for (let k = 1; k <= 7; k++) {
    const dt = addDays(date, k); if (dt < today) continue;
    const s = sessionAt(dt); if (s && s.d.km > 0) out.push({ date: dt, ...s.d });
  }
  return out;
}
function sessionAt(date) {
  if (!plan) return null;
  const i = Math.floor((P.parseDay(date) - P.parseDay(plan.fw.start)) / (7 * P.DAY_MS)), wk = plan.weeks[i];
  return wk ? { wk, d: wk.days[P.dow(P.parseDay(date))] } : null;
}
function renderFeedback() {
  const { date } = curSession, dn = done[date], fb = dn && dn.fb;
  $('#fbAsk').hidden = !(fbOn && dn && dn.how === 'upload' && !fb && (dn.src !== 'garmin' || gm.feedback));
  $('#fbOut').hidden = !fb;
  if (!fb) return;
  const pend = fb.changes && fb.changes.length && !fb.decided;
  $('#fbOut').innerHTML = `<div class="note"><b>Claude:</b> ${esc(fb.comment)}</div>` + (pend
    ? `<div class="note"><b>Suggested ${fb.adjust === 'ease' ? 'easing off' : 'change'}:</b><ul class="steps">${fb.changes.map(c => `<li><span>${esc(niceDate(c.date))}</span><b>${esc(c.title)} · ${c.km} km</b></li>`).join('')}</ul>
       <div class="row" style="margin-top:8px"><button type="button" class="primary" id="fbApply">Update my plan</button><button type="button" id="fbKeep">Keep my plan</button></div></div>`
    : fb.decided === 'applied' ? '<p class="sub">Your plan was updated.</p>' : '');
  if (pend) { $('#fbApply').onclick = () => applyChanges(date); $('#fbKeep').onclick = () => { fb.decided = 'kept'; store.set('planDone', done); renderFeedback(); }; }
}
// Apply Claude's suggested changes, within the plan's rules: no runs on rest days, no more than 10% extra.
function applyChanges(date) {
  const fb = done[date].fb; let n = 0;
  for (const c of fb.changes) {
    const at = sessionAt(c.date); if (!at || c.date < todayIso() || !P.TYPES.includes(c.type)) continue;
    const old = at.d; if (!old.km) continue;
    const km = Math.round(Math.min(Math.max(c.type === 'rest' ? 0 : 1, Number(c.km) || 0), old.km * 1.1 + 0.5) * 10) / 10;
    const day = { day: old.day, type: km ? c.type : 'rest', km, title: String(c.title || '').slice(0, 60) || (km ? `${km} km ${c.type}` : 'Rest day'), detail: String(c.detail || '').slice(0, 240), changed: true };
    if (old.workout && day.type === old.type && km) { // keep the workout, with the cool-down taking up the difference
      const w = { ...old.workout }, diff = km - P.wkTotal(w); w.cool = Math.round((w.cool + diff) * 10) / 10;
      if (w.cool >= 0) day.workout = w;
    }
    at.wk.days[old.day] = day; n++;
  }
  fb.decided = 'applied'; store.set('planDone', done); store.set('plan', plan);
  renderFeedback();
  setStatus('#sStatus', n ? `Updated ${n} session${n > 1 ? 's' : ''}.` : 'Nothing to change.');
}
$('#fbBtn').onclick = async () => {
  const { date, d } = curSession, dn = done[date], at = sessionAt(date);
  const planned = at.wk.days.reduce((s, x) => s + x.km, 0);
  const did = at.wk.days.reduce((s, x) => { const e = done[dayDate(at.wk, x.day)]; return s + (e && forClaude(e) ? (e.km || x.km) : 0); }, 0);
  if (!forClaude(dn)) return;
  const body = {
    race: `${plan.fw.raceName} on ${plan.fw.raceDate}${plan.profile.goal ? ', goal ' + plan.profile.goal : ''}`,
    paces: plan.pc, week: { planned: Math.round(planned), done: Math.round(did), phase: plan.fw.weeks[at.wk.n - 1].phase, n: at.wk.n, of: plan.weeks.length },
    session: { date, ...d }, run: { km: dn.km, sec: dn.sec, laps: dn.laps || [] }, note: $('#fbNote').value.trim(), upcoming: upcomingFrom(date)
  };
  $('#fbBtn').disabled = true; setStatus('#sStatus', 'Claude is looking at your run…');
  try {
    const h = { 'Content-Type': 'application/json' }, pass = String(store.get('pass', '') || ''); if (pass) h['X-Waymark-Pass'] = pass;
    const t = A && await A.token(); if (t) h.Authorization = 'Bearer ' + t;
    const res = await fetch('/api/feedback', { method: 'POST', headers: h, body: JSON.stringify(body) });
    const data = await res.json().catch(() => null);
    if (res.status === 401 && data && data.error === 'signin') { afterSignIn = location.hash; location.hash = '#account'; setStatus('#acctStatus', 'Sign in to get feedback from Claude.'); return; }
    if (!res.ok || !data || data.error) throw new Error((data && data.error) || 'Claude could not be reached.');
    dn.fb = { comment: data.comment, adjust: data.adjust, changes: data.changes || [] };
    store.set('planDone', done); setStatus('#sStatus', ''); renderFeedback();
  } catch (err) { setStatus('#sStatus', err.message, true); }
  $('#fbBtn').disabled = false;
};
$('#toGarmin').onclick = async () => {
  if (!curSession) return;
  const { date, d } = curSession, pc = plan.pc, b = $('#toGarmin');
  const h = await authed(); if (!h) { setStatus('#gmSendStatus', 'Sign in first.', true); return; }
  const pace = d.workout ? pc[d.workout.pace] : { recovery: pc.recovery, easy: pc.easy, long: pc.long, hills: pc.easy, race: pc.race || pc.thr, tempo: pc.thr, intervals: pc.k10 }[d.type] || pc.easy;
  b.disabled = true; setStatus('#gmSendStatus', 'Sending…');
  try {
    const res = await fetch('/api/garmin/workout', { method: 'POST', headers: h, body: JSON.stringify({ date, title: d.title, detail: d.detail, km: d.km, type: d.type,
      workout: d.workout || null, effort: d.workout ? P.EFFORTS[d.workout.pace] + ' pace' : '', pace: { easy: d.workout ? pc.easy : pace, fx: pace } }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || 'Garmin didn’t take it (' + res.status + ').');
    const sent = store.get('garminSent', {}); sent[date] = 1; store.set('garminSent', sent);
    setStatus('#gmSendStatus', `Sent ✓ It's on your Garmin calendar for ${niceDate(date)}. Sync your watch and find it under Training › Workouts, or it shows up on the day.`);
    window.waymarkHit && waymarkHit('garmin_workout');
  } catch (e) { setStatus('#gmSendStatus', e.message, true); }
  b.disabled = false;
};
$('#findRoute').onclick = () => { if (curSession) location.href = P.sessionLink(curSession.d, plan.profile && plan.profile.course); };
$('#markDone').onclick = () => {
  const { date, d } = curSession;
  if (done[date]) delete done[date]; else done[date] = { km: d.km, how: 'manual' };
  store.set('planDone', done); renderDone();
};
$('#oneRun').onchange = async e => {
  const files = [...e.target.files]; e.target.value = ''; if (!files.length) return;
  setStatus('#sStatus', 'Reading the run on this device…');
  try {
    const acts = await F.readFiles(files);
    const r = P.matchRun(acts, curSession.date, curSession.d.km) || (acts.length === 1 ? acts[0] : null);
    if (!r) { setStatus('#sStatus', `No run on ${niceDate(curSession.date)} in that file.`, true); return; }
    runs = [...acts, ...runs]; saveRuns();
    done[curSession.date] = { km: +r.km.toFixed(2), sec: Math.round(r.sec), t: r.t, how: 'upload', ...(r.laps ? { laps: r.laps } : {}) };
    store.set('planDone', done); setStatus('#sStatus', ''); renderDone();
  } catch (err) { setStatus('#sStatus', 'Could not read that file: ' + err.message, true); }
};

// ---------- screens ----------
function setTab(id) {
  const tab = { '#vCoach': 'coach', '#vFitness': 'fitness', '#vAccount': 'account' }[id] || 'plan';
  document.querySelectorAll('#tabs a').forEach(a => { if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  $('#tabs [data-tab=coach]').hidden = !plan;
}
function show(id) { setTab(id); ['#vSetup', '#vWeek', '#vSession', '#vAccount', '#vCoach', '#vFitness'].forEach(v => { $(v).hidden = v !== id; }); window.scrollTo(0, 0); }
function route() {
  const h = location.hash;
  if (h === '#account') { show('#vAccount'); renderAccount(); return; }
  if (h === '#coach' && plan) { show('#vCoach'); renderCoach(); return; }
  if (h === '#fitness') { show('#vFitness'); renderFitness(); return; }
  if (!plan || h === '#setup') { show('#vSetup'); renderSetup(); $('#build').textContent = plan ? 'Rebuild my plan' : 'Build my plan'; return; }
  let m = /^#s(\d{4}-\d{2}-\d{2})$/.exec(h);
  if (m) { show('#vSession'); renderSession(m[1]); return; }
  m = /^#w(\d+)$/.exec(h);
  const n = m ? Math.min(plan.weeks.length, Math.max(1, +m[1])) : currentWeek();
  show('#vWeek'); renderWeek(n);
}
// ---------- coach chat ----------
let coach = store.get('coach', []);
const saveCoach = () => { coach = coach.slice(-60); store.set('coach', coach); };
const IDEAS = ['How is my training going?', "I can't run on Thursday this week", 'My legs feel heavy, should I ease off?', 'Am I on track for my goal?'];
function weekOf(date) { const s = sessionAt(date); return s ? s.wk : null; }
function coachContext() {
  const ok = Object.fromEntries(Object.entries(done).filter(([, e]) => forClaude(e)));
  const today = todayIso(), sess = (from, n) => { const out = []; for (let k = 0; k < n; k++) { const dt = addDays(from, k), s = sessionAt(dt); if (s) { const dn = ok[dt]; out.push({ date: dt, ...s.d, done: dn ? { km: dn.km || s.d.km, sec: dn.sec || null } : null }); } } return out; };
  const weeks = plan.weeks.map((w, i) => {
    const mon = plan.fw.weeks[i].monday, past = addDays(mon, 6) < today;
    return { n: w.n, phase: plan.fw.weeks[i].phase, planned: Math.round(w.days.reduce((a, x) => a + x.km, 0)), long: Math.max(...w.days.map(x => x.km)),
      done: past || mon <= today ? Math.round(w.days.reduce((a, x) => { const e = ok[addDays(mon, x.day)]; return a + (e ? (e.km || x.km) : 0); }, 0)) : undefined };
  });
  const since = Date.now() - 56 * P.DAY_MS;
  return {
    today, race: `${plan.fw.raceName} on ${plan.fw.raceDate}${plan.profile.goal ? ', goal ' + plan.profile.goal : ''}`, note: plan.profile.note || '',
    paces: plan.pc, weeks, recent: sess(addDays(today, -14), 14), upcoming: sess(today, 21),
    ...(gm.feedback ? {} : { garminHidden: runs.some(fromGarmin) || Object.values(done).some(fromGarmin) }),
    runs: runs.filter(r => r.t >= since && forClaude(r)).slice(0, 40).map(r => ({ date: P.isoDay(r.t - new Date(r.t).getTimezoneOffset() * 60000), km: r.km, sec: r.sec }))
  };
}
function renderCoach() {
  $('#coachBack').href = '#w' + currentWeek();
  const log = $('#coachLog');
  log.innerHTML = coach.length ? coach.map((m, i) => m.role === 'me' ? `<div class="msg me">${esc(m.text)}</div>`
    : `<div class="msg ai">${esc(m.text)}${m.changes && m.changes.length ? `<ul class="steps">${m.changes.map(c => `<li><span>${esc(niceDate(c.date))}</span><b>${c.type === 'rest' ? 'Rest' : esc(c.title || c.type) + ' · ' + c.km + ' km'}</b></li>`).join('')}</ul>`
      + (m.decided ? `<small>${m.decided === 'applied' ? 'Plan updated.' : m.decided === 'kept' ? 'Kept your plan as it was.' : esc(m.decided)}</small>`
        : `<div class="row"><button type="button" class="primary" data-apply="${i}">Update my plan</button><button type="button" data-keep="${i}">Keep my plan</button></div>`) : ''}</div>`).join('')
    : '<div class="msg ai">Hi! I can see your plan and the runs you have logged. Ask me anything about your training, or tell me what has changed and I will suggest how to adjust the plan.</div>';
  log.querySelectorAll('[data-apply]').forEach(b => b.onclick = () => applyCoach(+b.dataset.apply));
  log.querySelectorAll('[data-keep]').forEach(b => b.onclick = () => { coach[+b.dataset.keep].decided = 'kept'; saveCoach(); renderCoach(); });
  $('#coachIdeas').innerHTML = coach.length ? '' : IDEAS.map(q => `<button type="button">${esc(q)}</button>`).join('');
  $('#coachIdeas').querySelectorAll('button').forEach(b => b.onclick = () => { $('#coachQ').value = b.textContent; $('#coachQ').focus(); });
}
// Apply a reply's changes, within limits: only today onwards, race day untouched, and no week more than
// 10% bigger (or a long run more than 10% longer) than it was.
function applyCoach(i) {
  const m = coach[i], today = todayIso(), touched = new Map();
  for (const c of m.changes) {
    const at = sessionAt(c.date); if (!at || c.date < today || at.d.type === 'race' || c.type === 'race') continue;
    if (!touched.has(at.wk)) touched.set(at.wk, at.wk.days.map(d => ({ ...d })));
  }
  const before = new Map([...touched].map(([wk, days]) => [wk, days]));
  for (const c of m.changes) {
    const at = sessionAt(c.date); if (!at || !touched.has(at.wk) || c.date < today || at.d.type === 'race' || c.type === 'race') continue;
    const old = at.d, km = c.type === 'rest' ? 0 : Math.round(Math.max(1, Math.min(60, Number(c.km) || 0)) * 10) / 10;
    const d = { day: old.day, type: km ? c.type : 'rest', km, title: String(c.title || '').slice(0, 60) || (km ? `${km} km ${c.type}` : 'Rest day'), detail: String(c.detail || '').slice(0, 240), changed: true };
    if (old.workout && d.type === old.type && km) { const w = { ...old.workout }; w.cool = Math.round((w.cool + km - P.wkTotal(w)) * 10) / 10; if (w.cool >= 0) d.workout = w; }
    at.wk.days[old.day] = d;
  }
  let bad = null;
  for (const [wk, oldDays] of before) {
    const tot = a => a.reduce((s, x) => s + x.km, 0), lng = a => Math.max(0, ...a.map(x => x.km));
    if (tot(wk.days) > tot(oldDays) * 1.1 + 1 || lng(wk.days) > lng(oldDays) * 1.1 + 0.5) { bad = wk.n; wk.days = oldDays; }
  }
  m.decided = bad ? `Week ${bad} was left as it was: the change added more than 10%. Ask for something gentler.` : 'applied';
  store.set('plan', plan); saveCoach(); renderCoach();
}
$('#coachForm').onsubmit = async e => {
  e.preventDefault();
  const q = $('#coachQ').value.trim(); if (!q) return;
  if (A) { const c = await A.config(); if (c.accounts && !A.current()) { afterSignIn = '#coach'; location.hash = '#account'; setStatus('#acctStatus', 'Sign in to chat with your coach.'); return; } }
  const history = coach.map(m => ({ role: m.role, text: m.text + (m.changes && m.changes.length ? ` [Suggested changes: ${m.changes.map(c => `${c.date} ${c.type} ${c.km} km`).join('; ')}. Runner ${m.decided === 'applied' ? 'applied them' : m.decided === 'kept' ? 'kept the plan' : 'has not decided'}.]` : '') }));
  window.waymarkHit && waymarkHit('coach');
  coach.push({ role: 'me', text: q, t: Date.now() }); saveCoach(); $('#coachQ').value = ''; renderCoach();
  $('#coachSend').disabled = true; setStatus('#coachStatus', 'Claude is thinking…');
  try {
    const h = { 'Content-Type': 'application/json' }, pass = String(store.get('pass', '') || ''); if (pass) h['X-Waymark-Pass'] = pass;
    const t = A && await A.token(); if (t) h.Authorization = 'Bearer ' + t;
    const res = await fetch('/api/coach', { method: 'POST', headers: h, body: JSON.stringify({ ...coachContext(), history, question: q }) });
    let data = null; try { data = JSON.parse(await res.text()); } catch (err) {}
    if (res.status === 401 && data && data.error === 'signin') { coach.pop(); saveCoach(); afterSignIn = '#coach'; location.hash = '#account'; setStatus('#acctStatus', 'Sign in to chat with your coach.'); return; }
    if (!res.ok || !data || data.error) throw new Error((data && data.error) || 'Claude could not be reached.');
    coach.push({ role: 'claude', text: data.answer, changes: data.changes || [], t: Date.now() }); saveCoach();
    setStatus('#coachStatus', ''); renderCoach();
    const last = $('#coachLog').lastElementChild; if (last) last.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  } catch (err) { setStatus('#coachStatus', err.message, true); }
  $('#coachSend').disabled = false;
};
$('#coachQ').onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey && matchMedia('(hover:hover)').matches) { e.preventDefault(); $('#coachForm').requestSubmit(); } };
$('#coachClear').onclick = e => {
  const b = e.currentTarget; if (!b.dataset.armed) { b.dataset.armed = 1; b.textContent = 'Tap again to clear'; setTimeout(() => { delete b.dataset.armed; b.textContent = 'Clear chat'; }, 4000); return; }
  coach = []; saveCoach(); renderCoach(); b.textContent = 'Clear chat'; delete b.dataset.armed;
};

// ---------- account ----------
// ---------- fitness: race predictions and heart rate zones ----------
let hrSet = store.get('hrSet', {});
function renderFitness() {
  hrSet = store.get('hrSet', {});
  $('#fitBack').href = lastView === '#fitness' || lastView === '#account' ? '#' : lastView;
  const now = Date.now(), pr = P.predict(runs, now);
  const gRun = runs.find(fromGarmin);
  $('#fitGarmin').hidden = !gRun; if (gRun) $('#fitGarmin').textContent = `Includes data from ${garminName(gRun.dev)}`;
  $('#fitEmpty').hidden = !!runs.length;
  $('#predCard').hidden = !pr;
  if (pr) {
    const mine = setup.race;
    $('#preds').innerHTML = ['5k', '10k', 'half', 'marathon'].filter(k => pr.races[k]).map(k => {
      const r = pr.races[k];
      return `<div class="pred${k === mine ? ' mine' : ''}"><small>${esc(r.name)}${k === mine ? ' · your race' : ''}</small><b>${r.time}</b><span>${r.pace}/km</span></div>`;
    }).join('');
    const src = [...new Map(Object.values(pr.races).map(r => [r.from.t, r.from])).values()];
    $('#predFrom').textContent = `From your best effort${src.length > 1 ? 's' : ''} in the last 4 months: ` +
      src.map(r => `${r.km} km on ${niceDate(P.isoDay(r.t - new Date(r.t).getTimezoneOffset() * 60000))} in ${P.fmtTime(r.sec)}${(g => g ? ` (${garminName(g.dev)})` : '')(runs.find(x => x.t === r.t && fromGarmin(x)))}`).join(', ') + '. ' +
      'These assume you train for the distance, and the longer the race, the more it depends on your long runs. A recent race or hard parkrun gives the sharpest read.' + (pr.stale ? ' Your latest run is a while ago, so upload newer runs for a fresher read.' : '');
    const p = pr.races[mine];
    $('#useGoal').hidden = !p || setup.goal === p.time;
    if (p) $('#useGoal').textContent = `Use ${p.time} as my ${/K$/.test(p.name) ? p.name : p.name.toLowerCase()} goal`;
  }
  // heart rate
  const est = P.maxHr(runs, now), max = +hrSet.max || est, rest = +hrSet.rest || 0;
  const anyHr = runs.some(r => r.hr || r.mx);
  $('#hrCard').hidden = !runs.length;
  if (document.activeElement !== $('#hrMax')) $('#hrMax').value = max || '';
  if (document.activeElement !== $('#hrRest')) $('#hrRest').value = rest || '';
  $('#hrFrom').textContent = !anyHr ? 'No heart rate in your uploads yet. Upload again (the full Garmin export, .fit files, or Strava’s activities.csv) and it will be read, or type your max heart rate below.'
    : hrSet.max ? `Using the max you set.${est ? ` The highest in your runs this year is ${est} bpm.` : ''}`
    : est ? `Estimated from the highest heart rate in your runs this year (${est} bpm). Set your own if you know it from a lab or race.` : 'Type your max heart rate to see your zones.';
  const zones = P.hrZones(max, rest), sp = P.hrSpread(runs, zones, now);
  const total = sp ? Math.max(1, sp.count.reduce((a, b) => a + b, 0)) : 1, top = sp ? Math.max(1, ...sp.count) : 1;
  $('#zones').innerHTML = zones ? zones.map((z, i) => `<div class="zone"><b>${z.name.replace('Zone ', 'Z')}<small style="display:block;font-weight:500;color:var(--sub);font-size:12px">${z.label}</small></b>` +
    `<span class="zb z${i}" style="width:${sp ? Math.max(14, Math.round(100 * sp.count[i] / top)) : 100}%">${sp && sp.count[i] ? Math.round(100 * sp.count[i] / total) + '% of runs' : ''}</span>` +
    `<span class="n">${z.lo}–${z.hi}</span></div>`).join('') : '';
  const tip = $('#hrTip');
  if (zones && sp && sp.easyHr) {
    tip.hidden = false;
    const z2 = zones[1];
    tip.textContent = (sp.easyZone <= 1
      ? `Your easier runs average ${sp.easyHr} bpm, in zone 2 or below. That’s just right for building fitness without wearing you out.`
      : sp.easyZone === 2
      ? `Your easier runs average ${sp.easyHr} bpm, in zone 3. That’s the top end of easy: fine if you can chat, but dropping towards zone 2 (${z2.lo}–${z2.hi} bpm) helps you recover for the hard days.`
      : `Your easier runs average ${sp.easyHr} bpm, which is zone ${sp.easyZone + 1}. Easy runs work best in zone 2 (${z2.lo}–${z2.hi} bpm), so slowing down on easy days will help you recover for the hard ones.`)
      + ` Bars show where your ${sp.runs} runs of the last 8 weeks averaged.` + (rest ? '' : ' Add your resting heart rate (your watch shows it) for zones that fit you better.');
  } else tip.hidden = true;
}
const saveHr = () => { store.set('hrSet', hrSet); if (A && A.current()) A.push().catch(() => {}); };
for (const id of ['hrMax', 'hrRest']) $('#' + id).addEventListener('change', () => {
  const v = Math.round(+$('#' + id).value), key = id === 'hrMax' ? 'max' : 'rest';
  if (!v) delete hrSet[key]; else if (key === 'max' ? v >= 120 && v <= 230 : v >= 30 && v <= 100) hrSet[key] = v; else { setStatus('#fitUpStatus', key === 'max' ? 'Max heart rate should be between 120 and 230.' : 'Resting heart rate should be between 30 and 100.', true); return; }
  setStatus('#fitUpStatus', ''); saveHr(); renderFitness();
});
$('#useGoal').onclick = () => {
  const p = P.predict(runs, Date.now()); const r = p && p.races[setup.race]; if (!r) return;
  setup.goal = r.time; saveSetup();
  setStatus('#fitUpStatus', plan ? `Goal set to ${r.time}. Rebuild your plan from Goal to train at the new paces.` : `Goal set to ${r.time}.`);
  renderFitness();
};
$('#fitUp').onchange = async e => {
  const files = [...e.target.files]; e.target.value = ''; if (!files.length) return;
  setStatus('#fitUpStatus', 'Reading your runs on this device…');
  try {
    const acts = await F.readFiles(files, (i, n) => setStatus('#fitUpStatus', `Reading… ${i} of ${n} files`));
    if (!acts.length) { setStatus('#fitUpStatus', 'No runs found in that file. Try the full export zip, or a few .fit or .gpx runs.', true); return; }
    runs = [...acts, ...runs]; saveRuns();
    if (plan) autoTick(acts);
    const hr = acts.filter(a => a.hr).length;
    setStatus('#fitUpStatus', `Read ${acts.length} run${acts.length > 1 ? 's' : ''}${hr ? `, ${hr} with heart rate` : ''}.`);
    renderFitness();
    if (A && A.current()) A.push().catch(() => {});
    learnRoutes(files, () => {});
  } catch (err) { setStatus('#fitUpStatus', 'Could not read that file: ' + err.message, true); }
};
let lastView = '#';
addEventListener('hashchange', () => { if (location.hash !== '#account' && location.hash !== '#fitness') lastView = location.hash || '#'; });
function renderAccount() {
  const s = A.current();
  $('#acctBack').href = lastView === '#account' ? '#' : lastView;
  $('#acctOut').hidden = !!s; $('#acctIn').hidden = !s;
  $('#acctTitle').textContent = s ? 'Your account' : 'Sign in';
  if (s) $('#acctEmailTxt').textContent = s.email || '';
  renderGarmin();
  if (window.WaymarkRoutes) { $('#syncMine').checked = WaymarkRoutes.syncOn(); $('#mineCount').textContent = WaymarkRoutes.load().length; }
}
async function renderAcctLinks() {
  const c = await A.config(), s = A.current();
  $('#buildHint').hidden = !(c.accounts && !s);
  document.querySelectorAll('[data-acct]').forEach(a => { a.hidden = !c.accounts; a.querySelector('span').textContent = s ? 'Account' : 'Sign in'; });
}
let pendingEmail = '';
if (A) {
  $('#emailForm').onsubmit = async e => {
    e.preventDefault(); pendingEmail = $('#acctEmail').value.trim(); if (!pendingEmail) return;
    $('#sendCode').disabled = true; setStatus('#acctStatus', 'Sending…');
    try { await A.sendCode(pendingEmail); $('#codeForm').hidden = false; $('#acctCode').focus(); setStatus('#acctStatus', `We've emailed ${pendingEmail}. It can take a minute; check spam too.`); }
    catch (err) { setStatus('#acctStatus', err.message, true); }
    $('#sendCode').disabled = false;
  };
  $('#codeForm').onsubmit = async e => {
    e.preventDefault(); setStatus('#acctStatus', 'Signing in…');
    try { await A.verify(pendingEmail || $('#acctEmail').value, $('#acctCode').value); await signedIn(); }
    catch (err) { setStatus('#acctStatus', err.message, true); }
  };
  $('#signOut').onclick = async () => { await A.signOut(); setStatus('#acctStatus', 'Signed out. Your plan stays on this device.'); renderAccount(); renderAcctLinks(); };
  $('#delSaved').onclick = async e => {
    const b = e.currentTarget;
    if (!b.dataset.armed) { b.dataset.armed = '1'; b.textContent = 'Tap again to delete for good'; setTimeout(() => { delete b.dataset.armed; b.textContent = 'Delete my saved data'; }, 5000); return; }
    delete b.dataset.armed; b.textContent = 'Delete my saved data'; setStatus('#syncStatus', 'Deleting…');
    try { if (gm.connected) await fetch('/api/garmin/disconnect', { method: 'POST', headers: await authed() }).catch(() => {}); gm.connected = false; purgeGarmin(); await A.deleteSaved(); await A.signOut(); renderAccount(); renderAcctLinks(); setStatus('#acctStatus', 'Deleted from your account and signed out. This device still has its copy.'); }
    catch (err) { setStatus('#syncStatus', err.message, true); }
  };
  $('#syncMine').onchange = e => { WaymarkRoutes.setSync(e.target.checked); A.push().catch(() => {}); setStatus('#syncStatus', e.target.checked ? 'Your usual routes will sync to your account.' : 'Your usual routes stay on this device only.'); };
  $('#syncNow').onclick = async () => {
    setStatus('#syncStatus', 'Syncing…');
    try { const r = await A.sync(); if (r === 'pulled') reloadState(); setStatus('#syncStatus', r === 'pulled' ? 'Brought in your saved plan.' : 'All saved.'); }
    catch (err) { setStatus('#syncStatus', err.message, true); }
  };
}
async function signedIn() {
  window.waymarkHit && waymarkHit('signin');
  setStatus('#acctStatus', '');
  const hadPlan = !!plan;
  try { const r = await A.sync(); if (r === 'pulled') reloadState(); } catch (err) { console.warn(err.message); }
  renderAcctLinks();
  // They pressed Build before signing in: carry on and build (unless their account already has a plan).
  const wantBuild = Date.now() - store.get('buildAfter', 0) < 30 * 60000; store.set('buildAfter', 0);
  if (wantBuild && !(plan && !hadPlan)) { location.hash = '#setup'; route(); build(); return; }
  const to = afterSignIn || (plan ? '#w' + currentWeek() : '#setup'); afterSignIn = null;
  if (location.hash === to) route(); else location.hash = to;
}
// ---------- Garmin: runs from the watch tick off the plan ----------
let gm = { on: false, connected: false, feedback: false };
const authed = async () => { const t = A && await A.token(); return t ? { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' } : null; };
async function garminPull(say) {
  const h = await authed(); if (!h) return;
  // Always ask for every run Garmin has sent (at most a few hundred, small), so a run missed on this device
  // (another device fetched it first, or an account sync overwrote the tick) is picked up again.
  const res = await fetch('/api/garmin/status?since=0', { headers: h }).catch(() => null);
  const data = res && res.ok ? await res.json().catch(() => null) : null;
  if (!data) { if (say) setStatus('#gmStatus', 'Couldn’t reach Waymark’s server. Try again in a minute.', true); return; }
  if (!data.connected && gm.connected === false && (runs.some(fromGarmin) || Object.values(done).some(fromGarmin))) purgeGarmin(); // disconnected in Garmin Connect
  gm = { on: !!data.on, connected: !!data.connected, feedback: !!data.feedback, since: data.since, diag: data.diag, perms: data.perms };
  const was = store.get('garminOn', false); store.set('garminOn', gm.connected); if (was !== gm.connected) route();
  renderGarmin();
  let asked = false;
  if (data.connected && !store.get('garminBackfill', false)) { // runs from before connecting: ask once on each device
    store.set('garminBackfill', true); asked = true;
    fetch('/api/garmin/backfill', { method: 'POST', headers: h }).catch(() => {});
  }
  const all = (data.connected && data.runs) || [];
  const fresh = all.filter(r => !runs.some(x => Math.abs(x.t - r.t) < 120000));
  if (fresh.length) { runs = [...fresh, ...runs]; saveRuns(); }
  const before = JSON.stringify(done), n = plan && all.length ? autoTick(all) : 0, changed = JSON.stringify(done) !== before;
  const latest = all.slice().sort((a, b) => b.t - a.t)[0];
  let where = '';
  if (latest) {
    const d = new Date(latest.t), date = P.isoDay(latest.t - d.getTimezoneOffset() * 60000);
    const e = Object.entries(done).find(([, x]) => x && Math.abs((x.t || 0) - latest.t) < 120000);
    const what = `Latest Garmin run: ${latest.km.toFixed(1)} km on ${niceDate(date)}`;
    where = !plan ? `${what}. Build a plan and runs tick it off.` : e ? `${what}, ${e[1].extra ? 'shown as an extra run' : 'ticked off'} on ${niceDate(e[0])} ✓` : date < plan.fw.start ? `${what}, before your plan starts.` : `${what}. No planned run within a day of it to tick off.`;
  }
  const msg = fresh.length ? `${fresh.length} new run${fresh.length > 1 ? 's' : ''} from Garmin` + (n ? `, ticked off ${n} session${n > 1 ? 's' : ''}.` : '.') : '';
  if (say) setStatus('#gmStatus', [msg || (all.length ? 'Up to date.' : asked ? 'Asked Garmin for your recent runs. They arrive over the next few minutes.' : 'No runs from Garmin yet. They arrive a few minutes after your watch syncs with Garmin Connect.'), where].filter(Boolean).join(' '));
  else if (msg && plan && !$('#vWeek').hidden) setStatus('#weekStatus', msg);
  if ((fresh.length || changed) && A.current()) A.push().catch(() => {});
  if (fresh.length || changed) route();
}
// Remove Garmin data from this device (and the synced copy). Sessions it ticked off stay ticked, without the Garmin numbers.
function purgeGarmin() {
  runs = runs.filter(r => !fromGarmin(r)); saveRuns();
  for (const [date, e] of Object.entries(done)) if (fromGarmin(e)) { const s = sessionAt(date); done[date] = { km: s ? s.d.km : e.km, how: 'manual' }; }
  store.set('planDone', done); store.set('garminSince', 0); store.set('garminOn', false); store.set('garminSent', {});
  if (A && A.current()) A.push().catch(() => {});
}
function renderGarmin() {
  const c = gmConfigOn && A && A.current();
  $('#garminCard').hidden = !c;
  $('#gmOff').hidden = gm.connected; $('#gmOn').hidden = !gm.connected;
  $('#gmFb').checked = gm.feedback;
  $('#gmSince').textContent = gm.since ? ` since ${niceDate(P.isoDay(gm.since - new Date(gm.since).getTimezoneOffset() * 60000))}` : '';
}
let gmConfigOn = false;
$('#gmConnect').onclick = async () => {
  const h = await authed(); if (!h) { location.hash = '#account'; return; }
  $('#gmConnect').disabled = true; setStatus('#gmStatus', 'Opening Garmin…');
  try {
    const res = await fetch('/api/garmin/start', { method: 'POST', headers: h }); const data = await res.json();
    if (!res.ok || !data.url) throw new Error(data.error || 'Garmin is not set up yet.');
    window.waymarkHit && waymarkHit('garmin_connect');
    location.href = data.url;
  } catch (err) { setStatus('#gmStatus', err.message, true); $('#gmConnect').disabled = false; }
};
$('#gmPromoGo').onclick = () => { window.waymarkHit && waymarkHit('garmin_promo'); if (A && A.current()) $('#gmConnect').click(); else { location.hash = '#account'; setStatus('#acctStatus', 'Sign in first, then tap Connect Garmin.'); } };
$('#gmPromoNo').onclick = () => { store.set('gmPromoOff', Date.now() + 30 * 86400000); $('#gmPromo').hidden = true; };
$('#gmOut').onclick = async e => {
  const b = e.currentTarget;
  if (!b.dataset.armed) { b.dataset.armed = '1'; b.textContent = 'Tap again to disconnect'; setTimeout(() => { delete b.dataset.armed; b.textContent = 'Disconnect Garmin'; }, 5000); return; }
  delete b.dataset.armed; b.textContent = 'Disconnect Garmin'; setStatus('#gmStatus', 'Disconnecting…');
  try { await fetch('/api/garmin/disconnect', { method: 'POST', headers: await authed() }); gm.connected = false; purgeGarmin(); renderGarmin(); route(); setStatus('#gmStatus', 'Disconnected. Your Garmin data is deleted from Waymark, including this device. Sessions it ticked off stay ticked.'); }
  catch (err) { setStatus('#gmStatus', 'Could not disconnect: ' + err.message, true); }
};
$('#gmSync').onclick = async () => {
  store.set('garminBackfill', true); // a manual check also asks Garmin to resend recent runs
  const h = await authed(); let bf = null;
  if (h) bf = await fetch('/api/garmin/backfill', { method: 'POST', headers: h }).then(r => r.json()).catch(e => ({ ok: false, message: e.message }));
  await garminPull(true);
  const d = gm.diag; if (!d) return;
  if (bf && !bf.skipped) d.backfillNow = bf.ok ? 'accepted' : `refused (${bf.status || ''} ${bf.message || bf.error || ''})`;
  const ago = t => !t ? 'never' : t > Date.now() - 90e3 ? 'just now' : Math.round((Date.now() - t) / 60e3) + ' min ago';
  $('#gmDiag').hidden = false;
  $('#gmDiag').textContent = `Garmin last sent your data: ${ago(d.lastPush)} (${d.pushedRuns} runs of ${d.pushed} activities). Saved runs: ${d.stored}. History request: ${d.backfillNow || (d.backfill ? ago(d.backfill) + (d.backfillErr ? ', refused (' + d.backfillErr + ' ' + d.backfillMsg + ')' : ', accepted') : 'not yet')}. Any Garmin data received: ${ago(d.anyPush)}${(d.anyPushKeys || []).length ? ' (' + d.anyPushKeys.join(', ') + ')' : ''}. Permissions: ${(gm.perms || []).join(', ') || 'none' + (d.permsRaw ? ' (' + d.permsRaw + ')' : '')}.`;
};
$('#gmFb').onchange = async e => {
  try { await fetch('/api/garmin/settings', { method: 'POST', headers: await authed(), body: JSON.stringify({ feedback: e.target.checked }) }); gm.feedback = e.target.checked; setStatus('#gmStatus', e.target.checked ? 'Claude can now use your Garmin runs for feedback and coaching.' : 'Runs from Garmin won’t be sent to Claude.'); renderFeedback && curSession && renderFeedback(); }
  catch (err) { setStatus('#gmStatus', err.message, true); }
};
async function startGarmin() {
  const q = new URLSearchParams(location.search).get('garmin');
  if (q) {
    history.replaceState(null, '', location.pathname + location.hash);
    const say = { ok: 'Garmin connected. New runs will tick off your plan after your watch syncs.', denied: 'Garmin wasn’t connected: permission was not given.', expired: 'That took a while, so please try Connect Garmin again.', off: 'Garmin isn’t set up on Waymark yet.' }[q] || 'Something went wrong connecting Garmin. Please try again.';
    location.hash = '#account'; setTimeout(() => setStatus('#gmStatus', say, q !== 'ok'), 50);
  }
  gmConfigOn = !!(await A.config()).garmin; store.set('garminCfg', gmConfigOn);
  renderGarmin();
  if (!A.current() || !gmConfigOn) route(); // shows or hides the Connect Garmin card
  if (gmConfigOn && A.current()) await garminPull(false);
}
async function startAccounts() {
  if (!A) return;
  try { if (await A.fromLink()) { await signedIn(); } } catch (err) { location.hash = '#account'; setStatus('#acctStatus', err.message, true); }
  renderAcctLinks();
  fbOn = !!(await A.config()).feedback; if (curSession && !$('#vSession').hidden) renderFeedback();
  A.autoSync(() => { reloadState(); route(); });
  startGarmin().catch(e => console.warn(e.message));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && gm.connected) garminPull(false); });
}

addEventListener('hashchange', route);
route();
startAccounts();
if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').catch(() => {});
}
window.waymarkHit && waymarkHit('plan_visit', true);
