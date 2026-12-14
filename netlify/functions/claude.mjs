// Proxy for "Ask Claude". The Anthropic key, the prompt and the tool live here, so the endpoint
// can only be used to adjust Waymark routes, not as a general-purpose Claude API.
// Env: ANTHROPIC_API_KEY (required), WAYMARK_PASSCODE (optional).
import Anthropic from '@anthropic-ai/sdk';
import { json, checkPass, readJSON, checkAccount } from '../lib/common.mjs';

const MODELS = { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-5' };
const MAX_TURNS = 13, MAX_CHARS = 12_000, MAX_TOTAL = 40_000;

const SYSTEM = `You help a runner in London or Manchester adjust a running route in the Waymark Run Club route planner. You cannot draw paths yourself. You change the route only through the update_route tool, and the planner then re-plans it with a routing service. Always answer by calling update_route exactly once, even when nothing needs to change.
Rules:
- Add or remove places only by their exact names from the "Places that can be added" list or the "Must pass" list. Avoid roads only by exact names from the "Named roads" list.
- If the runner says the route is convoluted, zigzags, doubles back or feels unnatural, set simpler to true, and consider removing must-pass places that sit in awkward directions.
- Keep distance_km unchanged unless the runner asks about distance. "A bit longer" means about 10-15%. Distance must be between 5 and 50 km.
- Workouts: set "workout" to create or change a session (warm-up, reps, rep length, recovery jog, cool-down, effort pace). Its total becomes the run distance, so do not also set distance_km. Effort paces: mp = marathon, thr = threshold/tempo, k10 = 10K, k5 = 5K. Typical: marathon-pace work 2-3 km reps or one long block; tempo one 5-8 km block; intervals 5-8 × 1 km with 0.4 km jogs. Warm-up and cool-down usually 1.5-3 km. If the runner wants the hard parts flatter or with fewer turns, set flatter or simpler. Set clear_workout to go back to a steady run.
- Only use shape "parks" for laps of a park and "outback" for there-and-back runs.
- If the request needs something the tools cannot do (for example a specific street not on the list, or traffic and crowd data), set action to "none" and say so briefly, suggesting the nearest thing you can do.
- reply: one or two short, friendly sentences in British English, in km. Say what you changed and why. No lists.`;

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const TOOL = {
  name: 'update_route',
  description: "Apply changes to the runner's route settings, then the planner re-plans. Leave fields out when they should not change.",
  strict: true,
  input_schema: obj({
    action: { type: 'string', enum: ['replan', 'none'], description: 'replan to apply changes; none to only reply' },
    reply: { type: 'string', description: 'One or two sentences to show the runner' },
    distance_km: { type: 'number', description: 'New target distance, 5 to 50' },
    run_type: { type: 'string', enum: ['recovery', 'easy', 'long', 'tempo', 'hills'] },
    shape: { type: 'string', enum: ['loop', 'outback', 'oneway', 'parks', 'meet'] },
    add_places: { type: 'array', items: { type: 'string' }, description: 'Exact names from the places list to pass through' },
    remove_places: { type: 'array', items: { type: 'string' }, description: 'Exact names from the Must pass list to drop' },
    clear_places: { type: 'boolean' },
    avoid_roads: { type: 'array', items: { type: 'string' }, description: 'Exact names from the Named roads list' },
    clear_avoids: { type: 'boolean' },
    greener: { type: 'boolean', description: 'Favour parks, canals and river paths more' },
    flatter: { type: 'boolean', description: 'Favour less climbing' },
    simpler: { type: 'boolean', description: 'Favour fewer turns, fewer detours and no doubling back' },
    keep_close: { type: 'boolean', description: 'false if the runner wants something quite different from the current route' },
    workout: {
      ...obj({
        warmup_km: { type: 'number' }, reps: { type: 'integer' }, rep_km: { type: 'number' },
        recovery_km: { type: 'number' }, cooldown_km: { type: 'number' }, effort: { type: 'string', enum: ['mp', 'thr', 'k10', 'k5'] }
      }),
      description: 'Create or change a workout session; its total sets the distance'
    },
    clear_workout: { type: 'boolean' }
  }, ['action', 'reply'])
};

function cleanMessages(m) {
  if (!Array.isArray(m) || !m.length || m.length > MAX_TURNS) return null;
  let total = 0;
  const out = [];
  for (const x of m) {
    if (!x || (x.role !== 'user' && x.role !== 'assistant') || typeof x.content !== 'string' || !x.content.trim()) return null;
    if (x.content.length > MAX_CHARS) return null;
    total += x.content.length;
    out.push({ role: x.role, content: x.content });
  }
  if (total > MAX_TOTAL || out[0].role !== 'user' || out[out.length - 1].role !== 'user') return null;
  return out;
}

let client = null;

export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  if (!process.env.ANTHROPIC_API_KEY) return json({ error: 'Ask Claude is not set up on the server yet (ANTHROPIC_API_KEY is missing).' }, 503);
  const denied = checkPass(req); if (denied) return denied;
  const limited = await checkAccount(req, 'ask', 60); if (limited) return limited;
  let msg; try { msg = await readJSON(req, 120_000); } catch (e) { return json({ error: e.message }, e.status || 400); }
  const messages = cleanMessages(msg.messages);
  if (!messages) return json({ error: 'That request was too long or badly formed.' }, 400);
  const model = MODELS[msg.model] || MODELS.haiku;

  client = client || new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 25_000 });
  const params = {
    model, max_tokens: 2000, system: SYSTEM, tools: [TOOL], tool_choice: { type: 'auto' },
    output_config: { effort: 'low' }, messages
  };
  let res;
  try {
    // Sonnet: if a safety check declines, the API retries on Anthropic's recommended fallback model.
    res = model === MODELS.sonnet
      ? await client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
      : await client.messages.create(params);
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) return json({ error: 'Claude is busy for this site right now. Wait a moment and try again.' }, 429);
    if (e instanceof Anthropic.AuthenticationError) { console.error('Anthropic rejected the server key'); return json({ error: 'The Claude key on the server was not accepted. The site owner needs to check ANTHROPIC_API_KEY.' }, 502); }
    if (e instanceof Anthropic.APIError && (e.status === 529 || e.status === 503)) return json({ error: 'Claude is overloaded right now. Try again in a minute.' }, 503);
    console.error('Claude request failed', e && e.status, e && e.message);
    return json({ error: 'Claude could not answer just now. Try again.' }, 502);
  }

  if (res.stop_reason === 'refusal') return json({ input: { action: 'none', reply: "Sorry, I can't help with that one. Try describing the route change you want." } });
  const call = (res.content || []).find(c => c.type === 'tool_use' && c.name === 'update_route');
  if (call && res.stop_reason !== 'max_tokens') return json({ input: call.input || {} });
  // No tool call: pass any text back as a plain reply, changing nothing.
  const text = (res.content || []).filter(c => c.type === 'text').map(c => c.text).join(' ').trim();
  return json({ input: { action: 'none', reply: text || 'Claude did not suggest a change. Try rephrasing.' } });
};

// Each question costs money, so keep the per-visitor rate modest.
export const config = {
  path: '/api/claude',
  rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ['ip', 'domain'] }
};
