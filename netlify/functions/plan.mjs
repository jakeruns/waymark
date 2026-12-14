// "Build my plan": Claude writes a few weeks of training sessions at a time.
// The safe weekly framework (distance, long run, phases) is worked out here from the runner's numbers
// with public/plan-core.js, so Claude only fills in the sessions, and the browser checks them again.
// Only numbers, choices and a short note are accepted, so this can't be used as a general Claude API.
// Env: ANTHROPIC_API_KEY (required), WAYMARK_PASSCODE (optional).
import Anthropic from '@anthropic-ai/sdk';
import { json, checkPass, readJSON, checkAccount } from '../lib/common.mjs';
import '../../public/plan-core.js';

const P = globalThis.WaymarkPlan;
const MODEL = 'claude-sonnet-5-5'; // quick enough to answer inside Netlify's function time limit
const MAX_SPAN = 4; // weeks per request

const SYSTEM = `You are an experienced running coach writing part of a training plan for a runner in the UK (London or Manchester), for the Waymark Run Club app. Each session gets a route suggestion in the app, so describe the run, not the place.
Write the requested weeks by calling write_weeks once.
Rules:
- Only schedule runs on the runner's run days. Other days are rest; you may leave rest days out.
- Put the long run on the long-run day, close to that week's long-run distance.
- Each week's total should be within about 10% of its target km.
- Base weeks: one quality session (short tempo, strides or hills). Build and Peak weeks: two quality sessions if the runner runs 4 or more days, otherwise one. Taper: one short, sharp session. Never put hard sessions on back-to-back days, and make the day after a hard day or the long run easy or recovery.
- Cutback weeks (marked) are noticeably easier: shorter long run, lighter sessions.
- Race week: a couple of short easy runs, one with a few race-pace km, and the race on race day (type "race", the race distance).
- Workouts (tempo, intervals, race-pace work, long runs with a fast finish): fill in "workout" with warm-up, reps, rep length, recovery jog and cool-down in km, and the effort. Its total is the session's km. Effort: mp = marathon pace, thr = threshold/tempo, k10 = 10K pace, k5 = 5K pace.
- Use the pace table: put the actual target pace in the detail (for example "at 4:50/km"). Easy and recovery runs: say how easy, not just the pace.
- Respect the runner's note if they gave one (injuries, preferences), within these rules.
- title: short, like "12 km tempo" or "6 × 1 km". detail: one sentence, under 25 words, British English, km. note: the week's focus in under 15 words.`;

const obj = (properties, required) => ({ type: 'object', properties, required: required || Object.keys(properties), additionalProperties: false });
const TOOL = {
  name: 'write_weeks',
  description: 'Write the sessions for the requested weeks of the plan.',
  strict: true,
  input_schema: obj({
    weeks: {
      type: 'array',
      items: obj({
        week: { type: 'integer' },
        note: { type: 'string' },
        sessions: {
          type: 'array',
          items: obj({
            day: { type: 'string', enum: P.DAYS },
            type: { type: 'string', enum: P.TYPES },
            km: { type: 'number' },
            title: { type: 'string' },
            detail: { type: 'string' },
            workout: obj({
              warmup_km: { type: 'number' }, reps: { type: 'integer' }, rep_km: { type: 'number' },
              recovery_km: { type: 'number' }, cooldown_km: { type: 'number' }, effort: { type: 'string', enum: Object.keys(P.EFFORTS) }
            })
          }, ['day', 'type', 'km', 'title', 'detail'])
        }
      })
    }
  })
};

// Only the fields the plan needs, each checked, so nothing else can reach Claude.
function cleanProfile(p) {
  if (!p || typeof p !== 'object' || !P.RACES[p.race]) return null;
  const num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
  const days = Array.isArray(p.runDays) ? p.runDays.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6) : [];
  const out = {
    race: p.race, raceDate: /^\d{4}-\d{2}-\d{2}$/.test(p.raceDate) ? p.raceDate : null, today: /^\d{4}-\d{2}-\d{2}$/.test(p.today) ? p.today : null,
    goal: P.parseTime(p.goal) ? String(p.goal).trim().slice(0, 8) : '', easy: P.parsePace(p.easy) ? String(p.easy).trim() : '',
    weeklyKm: num(p.weeklyKm, 0, 200), longest: num(p.longest, 0, 60), runDays: days, longDay: num(p.longDay, 0, 6),
    note: typeof p.note === 'string' ? p.note.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 300) : ''
  };
  return out.raceDate && out.today ? out : null;
}

function prompt(prof, fw, pc, from, to) {
  const f = s => P.fmtPace(s);
  const lines = [
    `Race: ${fw.raceName} on ${P.DAY_NAMES[fw.raceDay]} ${fw.raceDate}${prof.goal ? `, goal time ${prof.goal}` : ', no goal time'}.`,
    `Runner now: about ${fw.weeklyKm} km a week, longest recent run ${fw.longest} km${prof.easy ? `, easy pace ${prof.easy}/km` : ''}.`,
    `Run days: ${fw.runDays.map(d => P.DAY_NAMES[d]).join(', ')}. Long-run day: ${P.DAY_NAMES[fw.longDay]}.`,
    `Paces: easy ${f(pc.easy)}, recovery ${f(pc.recovery)} or slower, long run ${f(pc.long)}, marathon (mp) ${f(pc.mp)}, threshold (thr) ${f(pc.thr)}, 10K (k10) ${f(pc.k10)}, 5K (k5) ${f(pc.k5)}${pc.race ? `, race pace ${f(pc.race)}` : ''}.`,
    prof.note ? `Runner's note: ${prof.note}` : '',
    '', 'The whole plan (week, starts Monday, phase, target km, long run km):',
    ...fw.weeks.map(w => `Week ${w.n} (${w.monday}): ${w.phase}${w.cut ? ', cutback' : ''}, ${w.km} km, long run ${w.raceWeek ? 'is the race' : w.long + ' km'}`),
    '', `Write weeks ${from} to ${to}.`
  ];
  return lines.filter(l => l !== null).join('\n');
}

let client = null;

// Netlify stops a plain function after about 10 s. A streamed response may run longer, so send a space
// every few seconds while Claude writes (JSON ignores leading spaces), then the answer.
function streamed(work) {
  const enc = new TextEncoder();
  return new Response(new ReadableStream({
    async start(ctrl) {
      const beat = setInterval(() => { try { ctrl.enqueue(enc.encode(' ')); } catch (e) {} }, 3000);
      let out;
      try { out = await work(); } catch (e) { out = { error: 'Claude could not write the plan just now. Try again.' }; }
      clearInterval(beat);
      ctrl.enqueue(enc.encode(JSON.stringify(out)));
      ctrl.close();
    }
  }), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  if (!process.env.ANTHROPIC_API_KEY) return json({ error: 'Plan building is not set up on the server yet (ANTHROPIC_API_KEY is missing).' }, 503);
  const denied = checkPass(req); if (denied) return denied;
  const limited = await checkAccount(req, 'plan', 40); if (limited) return limited;
  let body; try { body = await readJSON(req, 8_000); } catch (e) { return json({ error: e.message }, e.status || 400); }
  const prof = cleanProfile(body.profile);
  if (!prof) return json({ error: 'Some plan details are missing or not valid.' }, 400);
  let fw; try { fw = P.framework(prof); } catch (e) { return json({ error: e.message }, 400); }
  const from = Number(body.from), to = Number(body.to);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from || to > fw.weeks.length || to - from + 1 > MAX_SPAN) return json({ error: 'Bad week range.' }, 400);
  const pc = P.paces(prof);

  client = client || new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 50_000 });
  return streamed(async () => {
    let res;
    try {
      // If a safety check declines, the API retries on Anthropic's recommended fallback model.
      res = await client.beta.messages.create({
        model: MODEL, max_tokens: 6000, system: SYSTEM, tools: [TOOL], tool_choice: { type: 'auto' },
        output_config: { effort: 'low' }, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
        messages: [{ role: 'user', content: prompt(prof, fw, pc, from, to) }]
      });
    } catch (e) {
      if (e instanceof Anthropic.RateLimitError) return { error: 'Claude is busy for this site right now. Wait a minute and try again.' };
      if (e instanceof Anthropic.AuthenticationError) { console.error('Anthropic rejected the server key'); return { error: 'The Claude key on the server was not accepted. The site owner needs to check ANTHROPIC_API_KEY.' }; }
      if (e instanceof Anthropic.APIError && (e.status === 529 || e.status === 503)) return { error: 'Claude is overloaded right now. Try again in a minute.' };
      console.error('Plan request failed', e && e.status, e && e.message);
      return { error: 'Claude could not write the plan just now. Try again.' };
    }
    const call = (res.content || []).find(c => c.type === 'tool_use' && c.name === 'write_weeks');
    if (!call || res.stop_reason === 'max_tokens' || res.stop_reason === 'refusal') return { error: 'Claude did not finish these weeks. Try again.' };
    const weeks = (call.input.weeks || []).filter(w => w && w.week >= from && w.week <= to);
    return { weeks };
  });
};

// Building a plan makes a handful of requests in a row; keep it modest per visitor.
export const config = {
  path: '/api/plan',
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'] }
};
