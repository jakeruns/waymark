// "What does Claude think?": short coaching feedback on one uploaded run, compared with the planned
// session, with optional small changes to the next 7 days. The browser checks any change against the
// plan's safety rules before offering it. Only numbers, plan text and a short note are accepted.
// Off until WAYMARK_FEEDBACK=on is set in Netlify.
// Env: ANTHROPIC_API_KEY (required), WAYMARK_FEEDBACK, WAYMARK_PASSCODE (optional).
import Anthropic from '@anthropic-ai/sdk';
import { json, checkPass, readJSON, checkAccount } from '../lib/common.mjs';
import '../../public/plan-core.js';

const P = globalThis.WaymarkPlan;
const MODEL = 'claude-sonnet-5-5';

const SYSTEM = `You are an experienced, encouraging running coach in the Waymark Run Club app. A runner has uploaded a run. Compare it with the planned session and give feedback by calling give_feedback once.
- comment: two or three short sentences in British English, in km and min/km. Be specific about what the numbers show (distance, average pace against the target, laps if given). Praise what went well; if something was off, say what to do next time. Do not invent data you were not given (no heart rate, no splits unless laps are listed).
- Easy and recovery runs: going a little quick is common; gently remind them easy days should feel easy. Workouts: judge the effort laps against the target pace if laps are given; otherwise judge the average.
- adjust: "none" unless there is a clear reason. "ease" if the runner reports pain, illness or heavy fatigue, or the run was well short of the plan or far slower than planned on a workout. "push" only if they say it felt very easy and the numbers agree, and never in a taper or race week.
- changes: only when adjust is not "none". Change at most three sessions, only from the list of upcoming sessions, keeping their dates. Easing means shorter or easier sessions (swap a workout for an easy run, or trim km); pushing means at most 10% more on one session. Never add runs on rest days. If the runner mentions pain, suggest rest or easy running and seeing a physio if it persists.`;

const obj = (properties, required) => ({ type: 'object', properties, required: required || Object.keys(properties), additionalProperties: false });
const TOOL = {
  name: 'give_feedback', strict: true,
  description: 'Feedback on the run, and any changes to the coming sessions.',
  input_schema: obj({
    comment: { type: 'string' },
    adjust: { type: 'string', enum: ['none', 'ease', 'push'] },
    changes: {
      type: 'array',
      items: obj({ date: { type: 'string' }, type: { type: 'string', enum: P.TYPES }, km: { type: 'number' }, title: { type: 'string' }, detail: { type: 'string' } })
    }
  })
};

const str = (v, n) => typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n) : '';
const num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
const day = v => /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
function cleanSession(s) {
  if (!s || typeof s !== 'object' || !P.TYPES.includes(s.type) || !day(s.date)) return null;
  const w = P.cleanWorkout(s.workout);
  return { date: s.date, type: s.type, km: num(s.km, 0, 60) ?? 0, title: str(s.title, 60), detail: str(s.detail, 240), workout: w };
}
const desc = s => `${s.date} (${P.DAYS[P.dow(P.parseDay(s.date))]}): ${s.type}, ${s.km} km, "${s.title}"${s.workout ? `, workout ${P.workoutTitle(s.workout)} with ${s.workout.warm} km warm-up and ${s.workout.cool} km cool-down` : ''}${s.detail ? `. ${s.detail}` : ''}`;

export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  if (process.env.WAYMARK_FEEDBACK !== 'on') return json({ error: 'Run feedback is not switched on.' }, 404);
  if (!process.env.ANTHROPIC_API_KEY) return json({ error: 'Claude is not set up on the server yet (ANTHROPIC_API_KEY is missing).' }, 503);
  const denied = checkPass(req); if (denied) return denied;
  let b; try { b = await readJSON(req, 12_000); } catch (e) { return json({ error: e.message }, e.status || 400); }
  const session = cleanSession(b.session);
  const run = b.run && { km: num(b.run.km, 0.5, 120), sec: num(b.run.sec, 60, 60_000) };
  if (!session || !run || run.km == null || run.sec == null) return json({ error: 'Some run details are missing.' }, 400);
  const limited = await checkAccount(req, 'feedback', 30); if (limited) return limited;
  const laps = (Array.isArray(b.run.laps) ? b.run.laps : []).slice(0, 40).map(l => Array.isArray(l) ? [num(l[0], 0.01, 60), num(l[1], 1, 30000)] : null).filter(l => l && l[0] && l[1]);
  const upcoming = (Array.isArray(b.upcoming) ? b.upcoming : []).slice(0, 7).map(cleanSession).filter(Boolean);
  const paces = b.paces && typeof b.paces === 'object' ? Object.fromEntries(['easy', 'recovery', 'long', 'mp', 'thr', 'k10', 'k5', 'race'].map(k => [k, num(b.paces[k], 120, 1200)]).filter(([, v]) => v)) : {};
  const week = b.week && { planned: num(b.week.planned, 0, 300), done: num(b.week.done, 0, 300), phase: str(b.week.phase, 12), n: num(b.week.n, 1, 30), of: num(b.week.of, 1, 30) };
  const lines = [
    `Race: ${str(b.race, 40) || 'not given'}.${week ? ` Week ${week.n} of ${week.of} (${week.phase}); ${week.done} of ${week.planned} km done so far this week.` : ''}`,
    `Target paces: ${Object.entries(paces).map(([k, v]) => `${k} ${P.fmtPace(v)}`).join(', ')}.`,
    `Planned session: ${desc(session)}`,
    `Actual run: ${run.km.toFixed(2)} km in ${P.fmtTime(run.sec)}, average ${P.fmtPace(run.sec / run.km)}.`,
    laps.length ? `Laps (km, time, pace): ${laps.map(l => `${l[0].toFixed(2)} km ${P.fmtTime(l[1])} ${P.fmtPace(l[1] / l[0])}`).join('; ')}` : 'No lap data.',
    str(b.note, 300) ? `Runner says: ${str(b.note, 300)}` : 'Runner left no note.',
    '', 'Upcoming sessions you may change:', ...(upcoming.length ? upcoming.map(desc) : ['none'])
  ];

  let res;
  try {
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 25_000 });
    res = await client.beta.messages.create({
      model: MODEL, max_tokens: 1500, system: SYSTEM, tools: [TOOL], tool_choice: { type: 'auto' },
      output_config: { effort: 'low' }, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      messages: [{ role: 'user', content: lines.join('\n') }]
    });
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) return json({ error: 'Claude is busy right now. Try again in a minute.' }, 429);
    console.error('Feedback request failed', e && e.status, e && e.message);
    return json({ error: 'Claude could not look at this run just now. Try again.' }, 502);
  }
  const call = (res.content || []).find(c => c.type === 'tool_use' && c.name === 'give_feedback');
  if (!call || res.stop_reason === 'max_tokens' || res.stop_reason === 'refusal') return json({ error: 'Claude did not finish. Try again.' }, 502);
  const ok = new Set(upcoming.map(s => s.date));
  const changes = call.input.adjust === 'none' ? [] : (call.input.changes || []).filter(c => ok.has(c.date)).slice(0, 3);
  return json({ comment: str(call.input.comment, 600), adjust: call.input.adjust, changes });
};

export const config = {
  path: '/api/feedback',
  rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ['ip', 'domain'] }
};
