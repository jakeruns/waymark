// Connect Garmin (Garmin Connect Developer Program, OAuth 2.0 with PKCE).
//   POST /api/garmin/start       signed in: returns the Garmin consent URL
//   GET  /api/garmin/callback    Garmin sends the person back here with a code
//   GET  /api/garmin/status      signed in: connected?, and runs received since
//   POST /api/garmin/settings    signed in: { feedback: true|false }
//   POST /api/garmin/backfill    signed in: Garmin resends the last 30 days of activities
//   POST /api/garmin/disconnect  signed in: revokes consent at Garmin and deletes everything we hold
//   POST /api/garmin/workout     signed in: a plan session -> a structured workout on the person's Garmin calendar (Training API)
//   POST /api/garmin/course      signed in: a route -> a course in Garmin Connect, ready to sync to the watch (Courses API)
//   POST /api/garmin/push        Garmin's webhook: activities (push or ping), deregistrations, permission changes
// Needs GARMIN_CLIENT_ID and GARMIN_CLIENT_SECRET in Netlify. Garmin data is kept only for this person, never
// used to train any AI model, and is deleted when they disconnect (in Waymark or in Garmin Connect).
import crypto from 'node:crypto';
import { json, getUser, accountsOn, readJSON } from '../lib/common.mjs';

const AUTH_URL = 'https://connect.garmin.com/oauth2Confirm';
const TOKEN_URL = 'https://connectapi.garmin.com/di-oauth2-service/oauth/token';
const API = 'https://apis.garmin.com/wellness-api/rest';
const TRAINING = 'https://apis.garmin.com/workoutportal/workout/v2';
const SCHEDULE = 'https://apis.garmin.com/training-api/schedule/';
const COURSES = 'https://apis.garmin.com/training-api/courses/v1/course';
const RUN = /RUN|TRAIL|TREADMILL|TRACK/i;
const MAX_RUNS = 400;

const on = () => !!(process.env.GARMIN_CLIENT_ID && process.env.GARMIN_CLIENT_SECRET && accountsOn());
const store = async () => (globalThis.__testGetStore || (await import('@netlify/blobs')).getStore)('garmin');
const b64url = buf => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const origin = req => { const u = new URL(req.url); return `${u.protocol}//${u.host}`; };
// Garmin access and refresh tokens are encrypted at rest (AES-256-GCM), with a key derived from the client secret,
// so the stored blobs alone are no use to anyone. Changing the secret just means people connect Garmin again.
const tokenKey = () => crypto.createHash('sha256').update('waymark-garmin-tokens:' + process.env.GARMIN_CLIENT_SECRET).digest();
export function seal(obj) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', tokenKey(), iv);
  const body = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), body].map(b => b.toString('base64')).join('.');
}
export function unseal(str) {
  try {
    const [iv, tag, body] = String(str).split('.').map(x => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', tokenKey(), iv); d.setAuthTag(tag);
    return JSON.parse(Buffer.concat([d.update(body), d.final()]).toString('utf8'));
  } catch { return null; }
}

async function tokenRequest(params) {
  const res = await fetch(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: process.env.GARMIN_CLIENT_ID, client_secret: process.env.GARMIN_CLIENT_SECRET, ...params }) });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || !data.access_token) throw new Error('Garmin token request failed (' + res.status + ')');
  const now = Date.now();
  return { access: data.access_token, refresh: data.refresh_token, exp: now + (Number(data.expires_in) || 86400) * 1000 - 600_000,
    rexp: now + (Number(data.refresh_token_expires_in) || 7_776_000) * 1000 - 600_000 };
}
// A working access token for this link, refreshing (and saving) it when it is about to run out.
async function accessFor(S, uid, link) {
  const t = unseal(link.tok);
  if (!t) throw new Error('Garmin sign-in is unreadable. Connect Garmin again.');
  if (t.exp > Date.now()) return t.access;
  if (!t.refresh || t.rexp < Date.now()) throw new Error('Garmin sign-in has expired. Connect Garmin again.');
  link.tok = seal(await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh }));
  await S.setJSON('link/' + uid, link);
  return unseal(link.tok).access;
}
const garminGet = async (token, url) => {
  const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  if (!res.ok) throw new Error('Garmin ' + res.status);
  return res.json();
};
// Activity summary -> the small run record the plan uses (same shape as uploaded files).
export function toRun(a) {
  if (!a || !RUN.test(String(a.activityType || '')) || !(a.distanceInMeters > 0) || !(a.durationInSeconds > 0) || !a.startTimeInSeconds) return null;
  const km = a.distanceInMeters / 1000, sec = a.durationInSeconds;
  if (sec / km < 150 || sec / km > 900) return null;
  const r = { id: String(a.summaryId || a.activityId || a.startTimeInSeconds), t: a.startTimeInSeconds * 1000, km: +km.toFixed(2), sec: Math.round(sec), name: String(a.activityName || '').slice(0, 60), src: 'garmin' };
  const dev = String(a.deviceName || '').replace(/[^\w .+-]/g, '').trim().slice(0, 40); if (dev && !/^unknown$/i.test(dev)) r.dev = dev;
  const hr = Math.round(a.averageHeartRateInBeatsPerMinute), mx = Math.round(a.maxHeartRateInBeatsPerMinute);
  if (hr >= 60 && hr <= 230) r.hr = hr; if (mx >= 60 && mx <= 230 && mx >= (r.hr || 0)) r.mx = mx;
  return r;
}
// ---------- sending to the watch ----------
const clampN = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v)));
const txt = (v, n) => String(v || '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, n);
const speed = secPerKm => +(1000 / secPerKm).toFixed(3); // Garmin pace targets are speeds in metres per second
// A plan session (as the app shows it) -> a Garmin Training API workout. Pace bands: efforts ±5 s/km,
// easy running from 15 s/km quicker to 30 s/km slower than easy pace.
export function toWorkout(s) {
  const easy = clampN(s.pace && s.pace.easy, 180, 720), fx = clampN((s.pace && s.pace.fx) || easy, 150, 720);
  if (!Number.isFinite(easy) || !Number.isFinite(fx)) throw new Error('Missing paces.');
  const steps = []; let order = 0;
  const step = (intensity, km, pace, slow, quick, description) => ({ type: 'WorkoutStep', stepOrder: ++order, intensity, description,
    durationType: 'DISTANCE', durationValue: Math.round(clampN(km, 0.1, 60) * 1000), targetType: 'PACE',
    targetValueLow: speed(pace + slow), targetValueHigh: speed(Math.max(120, pace - quick)) });
  const w0 = s.workout, w = w0 && typeof w0 === 'object' ? { warm: +w0.warm || 0, reps: +w0.reps || 0, rep: +w0.rep || 0, rec: +w0.rec || 0, cool: +w0.cool || 0 } : null;
  if (w && w.reps >= 1 && w.rep > 0) {
    if (w.warm > 0) steps.push(step('WARMUP', w.warm, easy, 30, 15, 'Easy warm-up'));
    const reps = Math.round(clampN(w.reps, 1, 20));
    if (reps === 1) steps.push(step('INTERVAL', w.rep, fx, 5, 5, txt(s.effort, 40) || 'Effort'));
    else {
      const rep = { type: 'WorkoutRepeatStep', stepOrder: ++order, repeatType: 'REPEAT_UNTIL_STEPS_CMPLT', repeatValue: reps, skipLastRestStep: true, steps: [] };
      rep.steps.push(step('INTERVAL', w.rep, fx, 5, 5, txt(s.effort, 40) || 'Effort'));
      if (w.rec > 0) rep.steps.push(step('RECOVERY', w.rec, easy, 60, 0, 'Easy jog'));
      steps.push(rep);
    }
    if (w.cool > 0) steps.push(step('COOLDOWN', w.cool, easy, 30, 15, 'Easy cool-down'));
  } else steps.push(step('ACTIVE', s.km, easy, s.type === 'recovery' ? 60 : 30, s.type === 'recovery' ? 0 : 15, txt(s.title, 60)));
  const km = w && w.reps ? w.warm + w.reps * w.rep + Math.max(0, w.reps - 1) * w.rec + w.cool : clampN(s.km, 0.1, 60);
  return { workoutName: txt(s.title, 50) || 'Waymark run', description: txt(s.detail, 500), sport: 'RUNNING',
    estimatedDistanceInMeters: Math.round(km * 1000), workoutProvider: 'Waymark Run Club', workoutSourceId: 'Waymark Run Club',
    isSessionTransitionEnabled: false, segments: [{ segmentOrder: 1, sport: 'RUNNING', steps }] };
}
// A route (lng,lat[,ele] coordinates) -> a Garmin course. Points thinned to one every ~15 m, at most 2,000.
export function toCourse(r) {
  const pts = (Array.isArray(r.coords) ? r.coords : []).filter(c => Array.isArray(c) && Math.abs(c[1]) <= 90 && Math.abs(c[0]) <= 180);
  if (pts.length < 2) throw new Error('No route to send.');
  const out = []; let last = null;
  const m = (a, b) => { const k = Math.PI / 180, x = (b[0] - a[0]) * k * Math.cos((a[1] + b[1]) / 2 * k), y = (b[1] - a[1]) * k; return Math.hypot(x, y) * 6371000; };
  for (const c of pts) if (!last || m(last, c) >= 15) { out.push(c); last = c; }
  if (out[out.length - 1] !== pts[pts.length - 1]) out.push(pts[pts.length - 1]);
  const step = Math.ceil(out.length / 2000), geo = out.filter((_, i) => i % step === 0 || i === out.length - 1);
  return { courseName: txt(r.name, 50) || 'Waymark route', description: txt(r.description, 500), distance: Math.round(clampN(r.km, 0.1, 200) * 1000),
    elevationGain: Math.round(clampN(r.ascent || 0, 0, 10000)), elevationLoss: Math.round(clampN(r.descent || 0, 0, 10000)),
    activityType: 'RUNNING', coordinateSystem: 'WGS84',
    geoPoints: geo.map(c => ({ latitude: +(+c[1]).toFixed(6), longitude: +(+c[0]).toFixed(6), ...(Number.isFinite(+c[2]) && c[2] != null ? { elevation: +(+c[2]).toFixed(1) } : {}) })) };
}
async function garminSend(token, url, body, method = 'POST') {
  const res = await fetch(url, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text().catch(() => '');
  if (!res.ok) { const e = new Error(`Garmin said no (${res.status}${text ? ' ' + text.slice(0, 200) : ''})`); e.status = res.status; throw e; }
  try { return text ? JSON.parse(text) : {}; } catch { return { raw: text.slice(0, 50) }; }
}
async function addRuns(S, uid, list) {
  const key = 'runs/' + uid, have = (await S.get(key, { type: 'json' })) || [];
  const byId = new Map(have.map(r => [r.id, r]));
  for (const r of list) if (r) byId.set(r.id, r);
  const all = [...byId.values()].sort((a, b) => b.t - a.t).slice(0, MAX_RUNS);
  await S.setJSON(key, all);
  return all.length;
}
// Ask Garmin to resend the last 30 days of activities (they arrive at the push endpoint, like new ones),
// so runs from before you connected tick off too. At most once every 6 hours per person.
async function backfill(S, uid, link) {
  if (link.bf && link.bf > Date.now() - (link.bfErr ? 600_000 : 6 * 3600_000)) return { ok: true, skipped: true };
  const end = Math.floor(Date.now() / 1000), start = end - 30 * 86400;
  const res = await fetch(`${API}/backfill/activities?summaryStartTimeInSeconds=${start}&summaryEndTimeInSeconds=${end}`, { headers: { Authorization: 'Bearer ' + await accessFor(S, uid, link) } });
  const text = res.ok ? '' : (await res.text().catch(() => '')).slice(0, 200);
  link.bf = Date.now(); link.bfErr = res.ok || res.status === 409 ? 0 : res.status; link.bfMsg = text; await S.setJSON('link/' + uid, link);
  if (link.bfErr) { console.error('garmin backfill', res.status, text); return { ok: false, status: res.status, message: text }; }
  return { ok: true };
}
async function forget(S, uid, gid) {
  await Promise.all([S.delete('link/' + uid), S.delete('runs/' + uid), gid ? S.delete('user/' + gid) : null]);
}

export default async (req) => {
  const action = new URL(req.url).pathname.split('/').pop();

  // ---------- Garmin's webhook ----------
  if (action === 'push') {
    if (req.method !== 'POST') return json({ ok: true });
    if (!on()) return json({ ok: true }); // nothing to store into yet
    const body = await readJSON(req, 5_000_000).catch(e => { console.error('garmin push body', e.message); return null; });
    if (!body) return json({ ok: true });
    const S = await store();
    // a little bookkeeping so the app can show whether Garmin is sending anything (no personal data)
    await S.setJSON('meta/lastPush', { t: Date.now(), keys: Object.keys(body).slice(0, 10), n: Object.values(body).reduce((a, v) => a + (Array.isArray(v) ? v.length : 0), 0) }).catch(() => {});
    const uidOf = async gid => gid ? await S.get('user/' + gid, { type: 'text' }) : null;
    try {
      // Deregistrations: Garmin doesn't sign webhooks, so check our token really was revoked before deleting,
      // or anyone who learnt a Garmin user id could disconnect that person.
      for (const d of body.deregistrations || []) {
        const uid = await uidOf(d.userId); if (!uid) continue;
        const link = await S.get('link/' + uid, { type: 'json' });
        const still = link ? await accessFor(S, uid, link).then(t => fetch(API + '/user/permissions', { headers: { Authorization: 'Bearer ' + t } })).then(r => r.ok).catch(() => false) : false;
        if (!still) await forget(S, uid, d.userId);
      }
      for (const p of body.userPermissionsChange || []) {
        const uid = await uidOf(p.userId); if (!uid) continue;
        const link = await S.get('link/' + uid, { type: 'json' }); if (!link) continue;
        link.perms = Array.isArray(p.permissions) ? p.permissions.slice(0, 20) : link.perms; await S.setJSON('link/' + uid, link);
      }
      const byUser = new Map();
      for (const a of [...(body.activities || []), ...(body.manuallyUpdatedActivities || [])]) {
        const uid = await uidOf(a.userId); if (!uid) continue;
        if (!byUser.has(uid)) byUser.set(uid, []);
        if (a.callbackURL) { // ping: fetch the summaries it points at
          const link = await S.get('link/' + uid, { type: 'json' }); if (!link) continue;
          const u = new URL(a.callbackURL);
          if (u.hostname !== 'apis.garmin.com') continue;
          const list = await garminGet(await accessFor(S, uid, link), u.toString()).catch(e => { console.error(e.message); return []; });
          byUser.get(uid).push(...(Array.isArray(list) ? list : []).map(toRun));
        } else byUser.get(uid).push(toRun(a));
      }
      for (const [uid, runs] of byUser) {
        const link = await S.get('link/' + uid, { type: 'json' });
        if (link) { link.lastPush = Date.now(); link.pushed = (link.pushed || 0) + runs.length; link.pushedRuns = (link.pushedRuns || 0) + runs.filter(Boolean).length; await S.setJSON('link/' + uid, link); }
        if (runs.some(Boolean)) await addRuns(S, uid, runs);
      }
    } catch (e) { console.error('garmin push', e.message); }
    return json({ ok: true }); // always 200, or Garmin keeps retrying
  }

  // ---------- back from Garmin's consent page ----------
  if (action === 'callback') {
    const u = new URL(req.url), back = m => Response.redirect(`${origin(req)}/plan.html?garmin=${m}#account`, 302);
    if (!on()) return back('off');
    const state = u.searchParams.get('state') || '', code = u.searchParams.get('code');
    if (!/^[\w-]{20,80}$/.test(state)) return back('error');
    const S = await store(), p = await S.get('pkce/' + state, { type: 'json' });
    await S.delete('pkce/' + state);
    if (!p || p.ts < Date.now() - 15 * 60_000) return back('expired');
    if (!code) return back('denied');
    try {
      const tok = await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: p.verifier, redirect_uri: p.redirect });
      const { userId } = await garminGet(tok.access, API + '/user/id');
      if (!userId) throw new Error('no Garmin user id');
      const perms = await garminGet(tok.access, API + '/user/permissions').catch(() => []);
      const old = await S.get('user/' + userId, { type: 'text' });
      if (old && old !== p.uid) await forget(S, old, null); // the Garmin account moved to another Waymark account
      await S.setJSON('link/' + p.uid, { gid: String(userId), tok: seal(tok), perms: Array.isArray(perms) ? perms : [], feedback: false, since: Date.now() });
      await S.set('user/' + userId, p.uid);
      await backfill(S, p.uid, await S.get('link/' + p.uid, { type: 'json' })).catch(e => console.error('garmin backfill', e.message));
      return back('ok');
    } catch (e) { console.error('garmin callback', e.message); return back('error'); }
  }

  // ---------- the signed-in person's own calls ----------
  if (!on()) return json({ on: false });
  const user = await getUser(req);
  if (!user) return json({ error: 'signin' }, 401);
  const S = await store(), link = await S.get('link/' + user.id, { type: 'json' });

  if (action === 'status') {
    if (!link) return json({ on: true, connected: false });
    const since = Number(new URL(req.url).searchParams.get('since')) || 0;
    const runs = ((await S.get('runs/' + user.id, { type: 'json' })) || []).filter(r => r.t > since);
    if (!(link.perms || []).length || new URL(req.url).searchParams.get('perms')) { // ask Garmin what the person allowed
      try { const p = await garminGet(await accessFor(S, user.id, link), API + '/user/permissions'); link.perms = Array.isArray(p) ? p.slice(0, 20) : Array.isArray(p && p.permissions) ? p.permissions.slice(0, 20) : []; link.permsRaw = Array.isArray(p) ? '' : JSON.stringify(p).slice(0, 200); await S.setJSON('link/' + user.id, link); }
      catch (e) { link.permsRaw = 'error: ' + e.message; }
    }
    const last = await S.get('meta/lastPush', { type: 'json' }).catch(() => null);
    return json({ on: true, connected: true, since: link.since, feedback: !!link.feedback, perms: link.perms || [], runs,
      diag: { lastPush: link.lastPush || 0, pushed: link.pushed || 0, pushedRuns: link.pushedRuns || 0, stored: ((await S.get('runs/' + user.id, { type: 'json' })) || []).length,
        backfill: link.bf || 0, backfillErr: link.bfErr || 0, backfillMsg: link.bfMsg || '', anyPush: last ? last.t : 0, permsRaw: link.permsRaw || '', anyPushKeys: last ? last.keys : [] } });
  }
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  if (action === 'start') {
    const verifier = b64url(crypto.randomBytes(48)), state = b64url(crypto.randomBytes(24));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const redirect = origin(req) + '/api/garmin/callback';
    await S.setJSON('pkce/' + state, { uid: user.id, verifier, redirect, ts: Date.now() });
    const url = AUTH_URL + '?' + new URLSearchParams({ response_type: 'code', client_id: process.env.GARMIN_CLIENT_ID, code_challenge: challenge, code_challenge_method: 'S256', redirect_uri: redirect, state });
    return json({ url });
  }
  if (action === 'settings') {
    if (!link) return json({ error: 'Garmin is not connected.' }, 400);
    const body = await readJSON(req, 1000).catch(() => ({}));
    link.feedback = !!body.feedback; await S.setJSON('link/' + user.id, link);
    return json({ ok: true, feedback: link.feedback });
  }
  if (action === 'backfill') {
    if (!link) return json({ error: 'Garmin is not connected.' }, 400);
    return json(await backfill(S, user.id, link).catch(e => ({ ok: false, error: e.message })));
  }
  if (action === 'workout' || action === 'course') {
    if (!link) return json({ error: 'Connect Garmin first, in Account.' }, 400);
    const need = action === 'workout' ? 'WORKOUT_IMPORT' : 'COURSE_IMPORT';
    if ((link.perms || []).length && !link.perms.includes(need)) return json({ error: `Garmin hasn't allowed ${action === 'workout' ? 'Training' : 'Courses'}. Disconnect and connect Garmin again with that switch on.` }, 403);
    const body = await readJSON(req, 400_000).catch(() => null);
    if (!body) return json({ error: 'Bad request.' }, 400);
    try {
      const token = await accessFor(S, user.id, link);
      if (action === 'course') {
        const c = await garminSend(token, COURSES, toCourse(body));
        return json({ ok: true, id: c.courseId || null });
      }
      const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? body.date : null;
      if (!date) return json({ error: 'Which day?' }, 400);
      link.sent = link.sent || {};
      const old = link.sent[date];
      if (old) await garminSend(token, TRAINING + '/' + encodeURIComponent(old), null, 'DELETE').catch(() => {}); // sending again replaces it
      const w = await garminSend(token, TRAINING, toWorkout(body));
      if (!w.workoutId) throw new Error('Garmin did not return a workout id.');
      await garminSend(token, SCHEDULE, { workoutId: w.workoutId, date });
      link.sent[date] = w.workoutId;
      const keep = Object.keys(link.sent).sort().slice(-60); link.sent = Object.fromEntries(keep.map(k => [k, link.sent[k]]));
      await S.setJSON('link/' + user.id, link);
      return json({ ok: true, id: w.workoutId });
    } catch (e) { console.error('garmin ' + action, e.message); return json({ error: e.message }, e.status === 401 || e.status === 403 ? 403 : 502); }
  }
  if (action === 'disconnect') {
    if (!link) return json({ ok: true });
    try { // revoke consent at Garmin too, as the programme requires
      const res = await fetch(API + '/user/registration', { method: 'DELETE', headers: { Authorization: 'Bearer ' + await accessFor(S, user.id, link) } });
      if (!res.ok && res.status !== 404) console.error('garmin deregister', res.status);
    } catch (e) { console.error('garmin deregister', e.message); }
    await forget(S, user.id, link.gid);
    return json({ ok: true });
  }
  return json({ error: 'Unknown' }, 404);
};

export const config = { path: '/api/garmin/:action' };
