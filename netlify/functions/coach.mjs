// "Ask your coach": a chat about the runner's training plan. Claude answers questions and gives insights
// from the plan and the runs they've logged, and can propose changes to sessions in the next three weeks.
// The browser shows proposed changes for the runner to accept, and checks them against the plan's limits
// before applying them. Only plan numbers, run totals and the chat text are sent; never GPS or location.
// Env: ANTHROPIC_API_KEY (required), WAYMARK_PASSCODE (optional).
import Anthropic from '@anthropic-ai/sdk';
import { json, checkPass, readJSON, checkAccount } from '../lib/common.mjs';
import '../../public/plan-core.js';

const P = globalThis.WaymarkPlan;
const MODEL = 'claude-sonnet-5-5';

const SYSTEM = `You are the runner's coach in the Waymark Run Club app: experienced, warm and straight-talking. You see their race, their plan for the next three weeks, a summary of the whole block, and the runs they've logged. Answer by calling coach_reply exactly once.
- answer: plain British English, km and min/km, no markdown headings or tables. Usually two to five short sentences; up to about 150 words when they ask for an explanation or a review of their training. Use the numbers you were given (planned vs done, paces, long runs) to back up insights. Never invent data you don't have (no heart rate, sleep or splits unless listed). You can't see GPS or routes.
- changes: only when the runner asks for a change, or tells you something that clearly needs one (illness, pain, a missed week, a busy day, a race moved). Otherwise an empty list. Each change replaces the whole session on that date, and only dates in "Sessions you may change" are allowed. Keep the week's total about the same when moving a run (move it, don't add one), and never raise a week's total by more than 10% or make the long run more than 10% longer. Keep easy days easy and keep the taper. For pain or illness, ease off: rest or easy running, and suggest seeing a physio or GP if it persists. Say in the answer what you changed and why; the runner then chooses whether to apply it.
- type is one of rest, easy, recovery, long, tempo, intervals, hills, race. A rest day has km 0. title is short (e.g. "8 km easy"); detail is one sentence on how to run it.
- Stay on running, training, recovery, nutrition for training, and the Waymark app. Politely decline anything else.`;

const obj = (properties, required) => ({ type: 'object', properties, required: required || Object.keys(properties), additionalProperties: false });
const TOOL = {
  name: 'coach_reply', strict: true,
  description: 'Your reply to the runner, and any changes to their upcoming sessions for them to accept.',
  input_schema: obj({
    answer: { type: 'string' },
    changes: {
      type: 'array',
      items: obj({ date: { type: 'string' }, type: { type: 'string', enum: P.TYPES }, km: { type: 'number' }, title: { type: 'string' }, detail: { type: 'string' } })
    }
  })
};

const str = (v, n) => typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').trim().slice(0, n) : '';
const num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
const day = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
function cleanSession(s) {
  if (!s || typeof s !== 'object' || !P.TYPES.includes(s.type) || !day(s.date)) return null;
  const w = P.cleanWorkout(s.workout);
  return { date: s.date, type: s.type, km: num(s.km, 0, 60) ?? 0, title: str(s.title, 60), detail: str(s.detail, 240), workout: w, done: s.done ? { km: num(s.done.km, 0, 120), sec: num(s.done.sec, 0, 60_000) } : null };
}
const desc = s => `${s.date} ${P.DAYS[P.dow(P.parseDay(s.date))]}: ${s.type}${s.km ? `, ${s.km} km` : ''}${s.title ? ` "${s.title}"` : ''}${s.workout ? ` (${P.workoutTitle(s.workout)}, ${s.workout.warm} km warm-up, ${s.workout.cool} km cool-down)` : ''}`
  + (s.done && s.done.km ? ` [done: ${s.done.km.toFixed(1)} km${s.done.sec ? ` in ${P.fmtTime(s.done.sec)}, ${P.fmtPace(s.done.sec / s.done.km)}` : ''}]` : '');

export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  if (!process.env.ANTHROPIC_API_KEY) return json({ error: 'Claude is not set up on the server yet (ANTHROPIC_API_KEY is missing).' }, 503);
  const denied = checkPass(req); if (denied) return denied;
  let b; try { b = await readJSON(req, 60_000); } catch (e) { return json({ error: e.message }, e.status || 400); }
  const question = str(b.question, 800);
  if (!question) return json({ error: 'Ask a question first.' }, 400);
  const today = day(b.today);
  if (!today) return json({ error: 'Some plan details are missing.' }, 400);
  const limited = await checkAccount(req, 'coach', 40); if (limited) return limited;

  const recent = (Array.isArray(b.recent) ? b.recent : []).slice(0, 21).map(cleanSession).filter(Boolean);
  const upcoming = (Array.isArray(b.upcoming) ? b.upcoming : []).slice(0, 21).map(cleanSession).filter(s => s && s.date >= today);
  const weeks = (Array.isArray(b.weeks) ? b.weeks : []).slice(0, 30).map(w => w && `wk ${num(w.n, 1, 30)} ${str(w.phase, 10)} ${num(w.planned, 0, 300) ?? 0} km planned${w.done != null ? `, ${num(w.done, 0, 400) ?? 0} km done` : ''}${w.long ? `, long ${num(w.long, 0, 60)} km` : ''}`).filter(Boolean);
  const paces = b.paces && typeof b.paces === 'object' ? Object.entries(b.paces).filter(([k]) => /^[a-z0-9]{1,10}$/.test(k)).map(([k, v]) => [k, num(v, 120, 1200)]).filter(([, v]) => v).slice(0, 10) : [];
  const runs = (Array.isArray(b.runs) ? b.runs : []).slice(0, 40).map(r => r && day(r.date) && num(r.km, 0.5, 120) ? `${r.date}: ${num(r.km, 0.5, 120).toFixed(1)} km${num(r.sec, 60, 60_000) ? ` in ${P.fmtTime(r.sec)} (${P.fmtPace(r.sec / r.km)})` : ''}` : null).filter(Boolean);

  const context = [
    `Today is ${today} (${P.DAYS[P.dow(P.parseDay(today))]}).`,
    `Race: ${str(b.race, 80) || 'not given'}. Runner's note when building the plan: ${str(b.note, 300) || 'none'}.`,
    paces.length ? `Target paces: ${paces.map(([k, v]) => `${k} ${P.fmtPace(v)}`).join(', ')}.` : '',
    `Whole block: ${weeks.join('; ') || 'not given'}.`,
    '', 'Last two weeks of the plan (with what was done):', ...(recent.length ? recent.map(desc) : ['none']),
    '', 'Sessions you may change (today and the next three weeks):', ...(upcoming.length ? upcoming.map(desc) : ['none']),
    '', 'Runs logged in the last 8 weeks:', ...(runs.length ? runs : ['none']),
    b.garminHidden === true ? '\nSome runs synced from the runner\'s Garmin are not shared with you (they have not opted in), so a session that looks missed may have been run. Don\'t assume missed sessions; ask if it matters.' : null
  ].filter(x => x !== null).join('\n');

  // Earlier chat, oldest first. Claude's earlier turns are given back as plain text.
  const history = (Array.isArray(b.history) ? b.history : []).slice(-16)
    .map(m => m && (m.role === 'me' || m.role === 'claude') ? { role: m.role === 'me' ? 'user' : 'assistant', content: str(m.text, 1500) } : null)
    .filter(m => m && m.content);
  while (history.length && history[0].role !== 'user') history.shift();
  const messages = [];
  for (const m of history) { if (messages.length && messages[messages.length - 1].role === m.role) messages[messages.length - 1].content += '\n' + m.content; else messages.push({ ...m }); }
  if (messages.length && messages[messages.length - 1].role === 'user') messages.pop();
  messages.push({ role: 'user', content: `<plan>\n${context}\n</plan>\n\n${question}` });

  const enc = new TextEncoder();
  const work = async () => {
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 25_000 });
    let res;
    try {
      res = await client.beta.messages.create({
        model: MODEL, max_tokens: 2500, system: SYSTEM, tools: [TOOL], tool_choice: { type: 'auto' },
        output_config: { effort: 'low' }, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default', messages
      });
    } catch (e) {
      if (e instanceof Anthropic.RateLimitError) return { error: 'Claude is busy right now. Try again in a minute.' };
      console.error('Coach request failed', e && e.status, e && e.message);
      return { error: 'Claude could not answer just now. Try again.' };
    }
    if (res.stop_reason === 'refusal') return { error: 'Claude could not help with that one.' };
    const call = (res.content || []).find(c => c.type === 'tool_use' && c.name === 'coach_reply');
    if (!call) {
      const text = (res.content || []).filter(c => c.type === 'text').map(c => c.text).join(' ').trim();
      return text ? { answer: str(text, 2000), changes: [] } : { error: 'Claude did not finish. Try again.' };
    }
    const ok = new Map(upcoming.map(s => [s.date, s]));
    const changes = (call.input.changes || []).filter(c => ok.has(c.date) && P.TYPES.includes(c.type)).slice(0, 14)
      .map(c => ({ date: c.date, type: c.type, km: c.type === 'rest' ? 0 : Math.round((num(c.km, 0, 60) ?? 0) * 10) / 10, title: str(c.title, 60), detail: str(c.detail, 240) }));
    return { answer: str(call.input.answer, 2000), changes };
  };
  // Stream spaces while Claude thinks, so the request isn't cut off on Netlify.
  return new Response(new ReadableStream({
    async start(ctrl) {
      const beat = setInterval(() => { try { ctrl.enqueue(enc.encode(' ')); } catch (e) {} }, 3000);
      let out; try { out = await work(); } catch (e) { out = { error: 'Claude could not answer just now. Try again.' }; }
      clearInterval(beat); ctrl.enqueue(enc.encode(JSON.stringify(out))); ctrl.close();
    }
  }), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
};

export const config = {
  path: '/api/coach',
  rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ['ip', 'domain'] }
};
