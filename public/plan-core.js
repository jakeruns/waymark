// Waymark training plans: the safe weekly framework, paces, a standard fallback week, and checks on
// what Claude writes. Runs in the browser (window.WaymarkPlan) and in Node tests.
// Claude writes the sessions; this file keeps the volume sensible (about 8% a week at most, an easier
// week every fourth week, a taper) so a bad answer can never produce a dangerous plan.
(function (root) {
  const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const RACES = {
    '5k': { km: 5, name: '5K', peak: 45, peakLong: 14, longStep: 1, taper: [0.85, 0.65] },
    '10k': { km: 10, name: '10K', peak: 50, peakLong: 16, longStep: 1, taper: [0.85, 0.65] },
    half: { km: 21.1, name: 'Half marathon', peak: 56, peakLong: 20, longStep: 1.2, taper: [0.8, 0.6] },
    marathon: { km: 42.2, name: 'Marathon', peak: 72, peakLong: 32, longStep: 1.6, taper: [0.75, 0.6, 0.45] }
  };
  const TYPES = ['rest', 'easy', 'recovery', 'long', 'tempo', 'intervals', 'hills', 'race'];
  const EFFORTS = { mp: 'Marathon', thr: 'Threshold', k10: '10K', k5: '5K' };
  const MIN_WEEKS = 6, MAX_WEEKS = 24;
  const r1 = x => Math.round(x * 10) / 10;
  const r5 = x => Math.round(x * 2) / 2;
  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

  // ---------- times and paces ----------
  // Times and paces as people type them: "5:45", "5.45", "5 45", "545", "1:45:00", "1.45", "1h45", "14500", "48m30s".
  // Phones' number pads often have no colon, so any non-digit separates, and bare digits split from the right in pairs.
  function looseParts(s) {
    s = String(s || '').trim().toLowerCase(); if (!s) return null;
    let p;
    if (/^\d+$/.test(s)) { if (s.length > 6) return null; p = []; for (let i = s.length; i > 0; i -= 2) p.unshift(+s.slice(Math.max(0, i - 2), i)); }
    else { if (/[^\d\s:.,'"hms]/.test(s)) return null; p = s.split(/[^\d]+/).filter(Boolean).map(Number); }
    if (!p.length || p.length > 3 || p.slice(1).some(x => x > 59)) return null;
    return p;
  }
  function parsePace(s) { // -> seconds per km, from 2:00 to 20:59
    const p = looseParts(s); if (!p || p.length !== 2 || p[0] < 2 || p[0] > 20) return null;
    return p[0] * 60 + p[1];
  }
  function parseTime(s) { // a race time -> seconds. Two parts are h:mm when the first is under 10 (no race is run in under 10 minutes), else mm:ss.
    const p = looseParts(s); if (!p) return null;
    if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2];
    if (p.length === 2) return p[0] < 10 ? p[0] * 3600 + p[1] * 60 : p[0] * 60 + p[1];
    return null;
  }
  const fmtPace = sec => { sec = Math.round(sec); return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}/km`; };
  function fmtTime(sec) { const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = Math.round(sec % 60); return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0'); }

  // Training paces in seconds per km. With a goal time they come from it (Riegel's formula);
  // otherwise from the runner's easy pace, the same offsets the route finder uses.
  function paces({ race, goal, easy }) {
    const R = RACES[race] || RACES.half, g = parseTime(goal), e = parsePace(easy);
    if (g && g > R.km * 150 && g < R.km * 720) {
      const at = d => g * Math.pow(d / R.km, 1.06) / d;
      const mp = at(42.2), easyP = e || Math.round(mp + 75);
      return { easy: easyP, recovery: easyP + 30, long: easyP + 10, mp: Math.round(mp), thr: Math.round(at(15)), k10: Math.round(at(10)), k5: Math.round(at(5)), race: Math.round(g / R.km), fromGoal: true };
    }
    const base = e || 345;
    return { easy: base, recovery: base + 30, long: base + 10, mp: base - 45, thr: base - 70, k10: base - 85, k5: base - 100, race: null, fromGoal: false };
  }

  // ---------- dates (all as UTC midnight, so clocks changing never shifts a day) ----------
  const DAY_MS = 86400000;
  const isoDay = t => new Date(t).toISOString().slice(0, 10);
  const parseDay = s => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || '')); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : null; };
  const dow = t => (new Date(t).getUTCDay() + 6) % 7; // 0 = Monday
  const mondayOf = t => t - dow(t) * DAY_MS;

  // ---------- the framework ----------
  // opts: { race, raceDate 'YYYY-MM-DD', today 'YYYY-MM-DD', weeklyKm, longest, runDays [0..6], longDay 0..6 }
  function framework(opts) {
    const R = RACES[opts.race]; if (!R) throw new Error('Pick a race distance.');
    const raceT = parseDay(opts.raceDate), today = parseDay(opts.today);
    if (raceT == null || today == null) throw new Error('Pick a race date.');
    const raceMon = mondayOf(raceT);
    let startMon = dow(today) >= 5 ? mondayOf(today) + 7 * DAY_MS : mondayOf(today); // from the weekend, start next week
    let n = Math.round((raceMon - startMon) / (7 * DAY_MS)) + 1;
    if (n < MIN_WEEKS) throw new Error(`The race is too soon for a full plan. Pick a date at least ${MIN_WEEKS} weeks away.`);
    if (n > MAX_WEEKS) { n = MAX_WEEKS; startMon = raceMon - (n - 1) * 7 * DAY_MS; }
    const runDays = [...new Set((opts.runDays || []).filter(d => d >= 0 && d <= 6))].sort((a, b) => a - b);
    if (runDays.length < 3) throw new Error('Pick at least 3 days a week you can run.');
    const longDay = runDays.includes(opts.longDay) ? opts.longDay : runDays[runDays.length - 1];

    const k0 = clamp(Number(opts.weeklyKm) || 15, 8, 140);
    const L0 = clamp(Number(opts.longest) || k0 * 0.35, 5, 42);
    const taper = R.taper.slice(0, Math.max(1, Math.min(R.taper.length, n - 4)));
    const build = n - taper.length;
    // Peak: the race's usual peak, but never more than 1.6 times now, and only as fast as ~8% a week allows.
    const daysCap = runDays.length * 14;
    const peak = r5(clamp(Math.min(Math.max(R.peak, k0 * 1.1), k0 * 1.6, k0 * Math.pow(1.08, Math.max(1, build - 3)), daysCap), k0, 160));
    const growth = Math.pow(peak / k0, 1 / Math.max(1, build - 3)); // reach the peak as the Peak phase starts
    const weeks = [];
    let km = k0, long = Math.min(L0, Math.max(k0 * 0.45, 6)), lastLong = long;
    for (let i = 0; i < n; i++) {
      const monday = startMon + i * 7 * DAY_MS, raceWeek = i === n - 1;
      let phase, cut = false, wkKm, lng;
      if (i < build) {
        km = Math.min(peak, i === 0 ? k0 : km * growth);
        long = Math.min(R.peakLong, i === 0 ? long : long + R.longStep);
        cut = (i + 1) % 4 === 0 && i < build - 1;
        wkKm = cut ? km * 0.8 : km;
        lng = Math.min(cut ? long * 0.75 : long, Math.max(wkKm * 0.5, L0));
        phase = i < Math.max(2, Math.round(build * 0.3)) ? 'Base' : i >= build - 3 ? 'Peak' : 'Build';
        if (!cut) lastLong = lng;
      } else {
        const t = taper[i - build];
        wkKm = raceWeek ? R.km + 5 * Math.min(3, runDays.filter(d => d < dow(raceT) - 1).length) : peak * t;
        phase = raceWeek ? 'Race' : 'Taper';
        lng = raceWeek ? R.km : Math.min(lastLong * Math.min(1, t + 0.1), wkKm * 0.5 + 2);
      }
      weeks.push({ n: i + 1, monday: isoDay(monday), phase, km: r5(wkKm), long: r5(Math.min(lng, raceWeek ? R.km : 38)), cut, raceWeek });
    }
    return { race: opts.race, raceName: R.name, raceKm: R.km, raceDate: isoDay(raceT), raceDay: dow(raceT), start: isoDay(startMon), runDays, longDay, weeklyKm: k0, longest: L0, peak, weeks };
  }

  // ---------- workouts ----------
  const wkTotal = w => r1(w.warm + w.reps * w.rep + Math.max(0, w.reps - 1) * w.rec + w.cool);
  function cleanWorkout(w) {
    if (!w || typeof w !== 'object') return null;
    const n = (v, lo, hi, d) => { const x = Number(v); return Number.isFinite(x) ? clamp(x, lo, hi) : d; };
    const out = { warm: r1(n(w.warm ?? w.warmup_km, 0, 10, 2)), reps: Math.round(n(w.reps, 1, 20, 1)), rep: r1(n(w.rep ?? w.rep_km, 0.2, 30, 1)), rec: r1(n(w.rec ?? w.recovery_km, 0, 3, 0)), cool: r1(n(w.cool ?? w.cooldown_km, 0, 10, 2)), pace: EFFORTS[w.pace ?? w.effort] ? (w.pace ?? w.effort) : 'thr' };
    if (out.reps === 1) out.rec = 0;
    return out;
  }
  function workoutTitle(w) { return (w.reps > 1 ? `${w.reps} × ${w.rep >= 1 ? w.rep + ' km' : Math.round(w.rep * 1000) + ' m'}` : `${w.rep} km`) + ' at ' + EFFORTS[w.pace].toLowerCase() + ' pace'; }

  // A standard quality session for the race, phase and how far through the plan we are (p from 0 to 1).
  function quality(race, phase, slot, p) {
    const pick = (a, b) => r5(a + (b - a) * p);
    if (phase === 'Base') return slot === 0 ? { type: 'tempo', w: { warm: 2, reps: 3, rep: 1, rec: 0.4, cool: 2, pace: 'thr' } } : { type: 'hills', w: null };
    if (race === 'marathon') return slot === 0 ? { type: 'tempo', w: { warm: 2, reps: 1, rep: pick(5, 9), rec: 0, cool: 2, pace: 'thr' } } : { type: 'tempo', w: { warm: 2, reps: 2, rep: pick(3, 5), rec: 0.8, cool: 1.5, pace: 'mp' } };
    if (race === 'half') return slot === 0 ? { type: 'tempo', w: { warm: 2, reps: 1, rep: pick(5, 9), rec: 0, cool: 2, pace: 'thr' } } : { type: 'intervals', w: { warm: 2, reps: Math.round(pick(4, 6)), rep: 1, rec: 0.4, cool: 2, pace: 'k10' } };
    if (race === '10k') return slot === 0 ? { type: 'intervals', w: { warm: 2, reps: Math.round(pick(4, 6)), rep: 1, rec: 0.4, cool: 2, pace: 'k10' } } : { type: 'tempo', w: { warm: 2, reps: 1, rep: pick(4, 7), rec: 0, cool: 2, pace: 'thr' } };
    return slot === 0 ? { type: 'intervals', w: { warm: 2, reps: Math.round(pick(5, 8)), rep: 0.8, rec: 0.4, cool: 2, pace: 'k5' } } : { type: 'tempo', w: { warm: 2, reps: 1, rep: pick(3, 6), rec: 0, cool: 2, pace: 'thr' } };
  }

  // Shrink a session so it stays a sensible share of a small week.
  function fitQuality(w, maxKm) {
    w = { ...w };
    for (let k = 0; k < 40 && wkTotal(w) > maxKm; k++) {
      if (w.warm > 1.5) { w.warm = r1(w.warm - 0.5); w.cool = r1(Math.max(1, w.cool - 0.5)); }
      else if (w.reps > 3) w.reps--;
      else if (w.rep > 1.5) w.rep = r5(w.rep - 0.5);
      else if (w.warm > 1) { w.warm = 1; w.cool = 1; }
      else if (w.reps > 2) w.reps--;
      else break;
    }
    return w;
  }

  // Which run days get the quality sessions: spread out, never the day before the long run.
  function qualityDays(runDays, longDay, count) {
    const cands = runDays.filter(d => d !== longDay && (d + 1) % 7 !== longDay && d !== (longDay + 1) % 7);
    const pool = cands.length ? cands : runDays.filter(d => d !== longDay);
    if (count <= 1 || pool.length < 2) return pool.slice(0, Math.min(count, 1));
    let best = [pool[0], pool[pool.length - 1]], gap = -1;
    for (const a of pool) for (const b of pool) if (a < b) { const g = Math.min(b - a, 7 - (b - a)); if (g > gap) { gap = g; best = [a, b]; } }
    return best;
  }

  // The standard week: used when Claude can't be reached, and as Claude's starting point.
  function standardWeek(fw, i, pc) {
    const wk = fw.weeks[i], p = fw.weeks.length > 1 ? i / (fw.weeks.length - 1) : 1;
    const days = Array.from({ length: 7 }, (_, d) => ({ day: d, type: 'rest', km: 0, title: 'Rest day', detail: 'Rest, or a gentle walk and some stretching.' }));
    if (wk.raceWeek) {
      const rd = fw.raceDay;
      days[rd] = { day: rd, type: 'race', km: fw.raceKm, title: fw.raceName + ' race', detail: pc.race ? `Race day. Aim for ${fmtPace(pc.race)}, and hold back for the first few km.` : 'Race day. Start steady and finish strong.' };
      const before = fw.runDays.filter(d => d < rd && d < rd - 1);
      before.slice(-3).forEach((d, k, a) => {
        if (k === a.length - 2 || (a.length === 1 && k === 0)) days[d] = { day: d, type: 'tempo', km: 5, title: '5 km with a few race-pace km', detail: 'Easy running with 2 × 1 km at race pace to stay sharp.', workout: { warm: 1.5, reps: 2, rep: 1, rec: 0.5, cool: 1, pace: fw.race === 'marathon' ? 'mp' : fw.race === 'half' ? 'thr' : fw.race === '10k' ? 'k10' : 'k5' } };
        else days[d] = { day: d, type: 'easy', km: 5, title: '5 km easy', detail: 'Relaxed and short. Save your legs for the race.' };
      });
      return days;
    }
    const nQ = wk.phase === 'Taper' ? 1 : fw.runDays.length >= 4 ? 2 : 1;
    const qd = qualityDays(fw.runDays, fw.longDay, nQ);
    days[fw.longDay] = { day: fw.longDay, type: 'long', km: wk.long, title: `${wk.long} km long run`, detail: wk.phase === 'Peak' && fw.race !== '5k' ? 'Steady, with the last 3 km a little quicker.' : 'Steady and conversational. Take water if it is over 90 minutes.' };
    let used = wk.long;
    qd.forEach((d, slot) => {
      const q = quality(fw.race, wk.phase, slot, p);
      if (q.w) {
        const w = fitQuality(q.w, Math.max(5, wk.km * 0.28));
        days[d] = { day: d, type: q.type, km: wkTotal(w), title: workoutTitle(w), detail: `${w.warm} km easy, then ${workoutTitle(w)}${w.reps > 1 && w.rec ? ` with ${w.rec * 1000} m jogs` : ''}, then ${w.cool} km easy.`, workout: w };
      } else {
        const km = r5(Math.max(6, wk.km * 0.15));
        days[d] = { day: d, type: 'hills', km, title: `${km} km with hill repeats`, detail: '6 × 60 s up a moderate hill, jog back down. Easy running either side.' };
      }
      used += days[d].km;
    });
    const easyDays = fw.runDays.filter(d => days[d].type === 'rest');
    const left = Math.max(0, wk.km - used);
    easyDays.forEach(d => {
      const afterHard = ['long', 'tempo', 'intervals', 'hills'].includes(days[(d + 6) % 7].type);
      const km = r5(clamp(left / easyDays.length, 4, Math.max(5, wk.long * 0.8)));
      days[d] = afterHard
        ? { day: d, type: 'recovery', km, title: `${km} km recovery`, detail: `Very easy, ${fmtPace(pc.recovery)} or slower. Flat and soft underfoot.` }
        : { day: d, type: 'easy', km, title: `${km} km easy`, detail: `Conversational, around ${fmtPace(pc.easy)}.` };
    });
    return days;
  }

  // ---------- what Claude writes ----------
  // Accept Claude's week only if it is sane; otherwise keep the standard week. Returns { days, ok, why }.
  function checkWeek(fw, i, claudeDays, pc) {
    const std = standardWeek(fw, i, pc), wk = fw.weeks[i];
    if (!Array.isArray(claudeDays)) return { days: std, ok: false, why: 'no sessions' };
    const days = Array.from({ length: 7 }, (_, d) => ({ day: d, type: 'rest', km: 0, title: 'Rest day', detail: 'Rest, or a gentle walk and some stretching.' }));
    for (const s of claudeDays) {
      const d = DAYS.indexOf(String(s && s.day).slice(0, 3));
      if (d < 0 || !TYPES.includes(s.type)) continue;
      if (s.type !== 'rest' && !fw.runDays.includes(d) && !(wk.raceWeek && d === fw.raceDay)) continue; // only on days they can run
      // Claude sometimes fills an empty workout on easy runs, or writes a rest day as a 0 km run.
      let w = cleanWorkout(s.workout);
      if (w && (w.reps * w.rep < 0.8 || !['tempo', 'intervals', 'hills', 'long', 'race'].includes(s.type))) w = null;
      let km = s.type === 'rest' ? 0 : Number(s.km) || 0;
      if (km < 1 && w) km = wkTotal(w);
      if (km < 1) continue; // a rest day
      km = r1(clamp(km, 1, 45));
      if (w) { // the session's km wins: the cool-down (then warm-up) takes up any difference
        const diff = km - wkTotal(w);
        w.cool = r1(w.cool + diff);
        if (w.cool < 0) { w.warm = r1(w.warm + w.cool); w.cool = 0; }
        if (w.warm < 0) w = null;
      }
      const title = String(s.title || '').slice(0, 60) || `${km} km ${s.type}`;
      days[d] = { day: d, type: s.type, km, title, detail: String(s.detail || '').slice(0, 240) };
      if (w) days[d].workout = w;
    }
    const total = days.reduce((a, s) => a + s.km, 0), longest = Math.max(...days.map(s => s.km));
    if (wk.raceWeek && days[fw.raceDay].type !== 'race') { days[fw.raceDay] = std[fw.raceDay]; }
    if (!days.some(s => s.km > 0)) return { days: std, ok: false, why: 'empty week' };
    if (total > wk.km * 1.2 + 3 || total < wk.km * 0.6) return { days: std, ok: false, why: `total ${r1(total)} km, expected about ${wk.km}` };
    if (!wk.raceWeek && longest > wk.long * 1.15 + 1) return { days: std, ok: false, why: `long run ${longest} km, expected about ${wk.long}` };
    return { days, ok: true };
  }

  // ---------- links into the route finder ----------
  const ROUTE_TYPE = { easy: 'easy', recovery: 'recovery', long: 'long', tempo: 'tempo', intervals: 'tempo', hills: 'hills', race: 'tempo' };
  function sessionLink(s, course) {
    const o = { t: ROUTE_TYPE[s.type] || 'easy', km: r1(clamp(s.km, 5, 50)), title: s.title };
    if (course && ['long', 'tempo', 'race', 'easy'].includes(s.type)) o.rc = String(course).slice(0, 40);
    if (s.workout) o.w = s.workout;
    return '/?session=' + encodeURIComponent(JSON.stringify(o));
  }

  // ---------- fitness from uploaded runs ----------
  // acts: [{ t: ms, km, sec }] runs only. Looks at the 8 weeks before `now`, or the latest 8 weeks of data if older.
  function fitness(acts, now) {
    const runs = (acts || []).filter(a => a && a.km >= 1 && a.km < 120 && a.sec > 0 && a.sec / a.km > 150 && a.sec / a.km < 900).sort((a, b) => a.t - b.t);
    if (!runs.length) return null;
    const end = Math.min(now, runs[runs.length - 1].t + DAY_MS), from = end - 56 * DAY_MS;
    const recent = runs.filter(a => a.t > from && a.t <= end);
    if (!recent.length) return null;
    const total = recent.reduce((s, a) => s + a.km, 0);
    const pacesS = recent.filter(a => a.km >= 4).map(a => a.sec / a.km).sort((a, b) => a - b);
    const med = pacesS.length ? pacesS[Math.floor(pacesS.length / 2)] : null;
    return { weeklyKm: r1(total / 8), longest: r1(Math.max(...recent.map(a => a.km))), easy: med ? fmtPace(med).replace('/km', '') : null, runs: recent.length, from: isoDay(from), to: isoDay(end), stale: now - end > 14 * DAY_MS };
  }
  // ---------- race predictions and heart rate zones (all on the device) ----------
  // Riegel: T2 = T1 x (D2 / D1)^1.06, from your best recent effort over enough distance.
  const runLike = a => a && a.km >= 1 && a.km < 120 && a.sec > 0 && a.sec / a.km > 150 && a.sec / a.km < 900;
  function predict(acts, now, days = 120) {
    const runs = (acts || []).filter(runLike); if (!runs.length) return null;
    const last = Math.max(...runs.map(a => a.t)), end = Math.min(now, last + DAY_MS), from = end - days * DAY_MS;
    const recent = runs.filter(a => a.t > from && a.t <= end);
    const out = {};
    for (const [key, R] of Object.entries(RACES)) {
      const D = key === 'half' ? 21.0975 : key === 'marathon' ? 42.195 : R.km;
      let best = null;
      for (const a of recent) {
        if (a.km < Math.max(3, D / 4)) continue; // too short to say much about this distance
        const sec = a.sec * Math.pow(D / a.km, 1.06);
        if (!best || sec < best.sec) best = { sec: Math.round(sec), from: { t: a.t, km: r1(a.km), sec: Math.round(a.sec) } };
      }
      if (best) out[key] = { ...best, name: R.name, pace: fmtPace(best.sec / D).replace('/km', ''), time: fmtTime(Math.round(best.sec)) };
    }
    return Object.keys(out).length ? { races: out, runs: recent.length, from: isoDay(from), to: isoDay(end), stale: now - end > 21 * DAY_MS } : null;
  }
  const ZONES = [['Zone 1', 'Warm up', 0.5], ['Zone 2', 'Easy', 0.6], ['Zone 3', 'Aerobic', 0.7], ['Zone 4', 'Threshold', 0.8], ['Zone 5', 'Maximum', 0.9]];
  // Max heart rate from the last year of runs, ignoring a lone spike (a strap glitch reads high).
  function maxHr(acts, now) {
    const mx = (acts || []).filter(a => a && a.mx && a.t > now - 365 * DAY_MS).map(a => a.mx).sort((a, b) => b - a);
    if (!mx.length) return null;
    return mx.length > 1 && mx[0] - mx[1] > 4 ? mx[1] : mx[0];
  }
  // Five zones as % of max (Garmin's default), or of heart rate reserve when resting HR is known.
  function hrZones(max, rest) {
    if (!(max >= 120 && max <= 230)) return null;
    const useRest = rest >= 30 && rest < max - 40;
    const at = f => Math.round(useRest ? rest + f * (max - rest) : f * max);
    return ZONES.map(([name, label, lo], i) => ({ name, label, lo: at(lo), hi: i < 4 ? at(ZONES[i + 1][2]) - 1 : max }));
  }
  const zoneOf = (zones, hr) => { if (!zones || !hr) return -1; for (let i = zones.length - 1; i >= 0; i--) if (hr >= zones[i].lo) return i; return -1; };
  // How your recent runs spread across zones, and where your easier runs sit.
  function hrSpread(acts, zones, now) {
    if (!zones) return null;
    const recent = (acts || []).filter(a => runLike(a) && a.hr && a.t > now - 56 * DAY_MS);
    if (recent.length < 3) return null;
    const count = [0, 0, 0, 0, 0]; for (const a of recent) { const z = zoneOf(zones, a.hr); if (z >= 0) count[z]++; }
    const paces = recent.map(a => a.sec / a.km).sort((a, b) => a - b), mid = paces[Math.floor(paces.length / 2)];
    const easy = recent.filter(a => a.sec / a.km >= mid).map(a => a.hr).sort((a, b) => a - b);
    const easyHr = easy[Math.floor(easy.length / 2)];
    return { runs: recent.length, count, easyHr, easyZone: zoneOf(zones, easyHr) };
  }
  // The uploaded run that best matches a session's date (same day, then the day either side).
  function matchRun(acts, date, km) {
    const t = parseDay(date); if (t == null) return null;
    let best = null, score = Infinity;
    for (const a of acts || []) {
      const day = Date.UTC(new Date(a.t).getUTCFullYear(), new Date(a.t).getUTCMonth(), new Date(a.t).getUTCDate());
      const off = Math.abs(day - t) / DAY_MS; if (off > 1) continue;
      const s = off * 10 + Math.abs(a.km - km) / Math.max(1, km);
      if (s < score) { score = s; best = a; }
    }
    return best;
  }

  root.WaymarkPlan = { DAYS, DAY_NAMES, RACES, TYPES, EFFORTS, MIN_WEEKS, MAX_WEEKS, parsePace, parseTime, fmtPace, fmtTime, looseParts, paces, framework, standardWeek, checkWeek, cleanWorkout, workoutTitle, wkTotal, sessionLink, fitness, matchRun, predict, maxHr, hrZones, zoneOf, hrSpread, isoDay, parseDay, dow, DAY_MS };
})(typeof globalThis !== 'undefined' ? globalThis : this);
