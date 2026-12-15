// Waymark accounts: sign in with an emailed code (or link), and keep your plan, runs and favourite
// routes in sync across devices. Talks to Supabase directly; row-level security means each person
// can only read and write their own row. Does nothing until the site owner turns accounts on.
(function (root) {
  const SESSION = 'rf_session';
  // What follows you between devices (localStorage keys without the rf_ prefix).
  const SYNCED = ['plan', 'planDone', 'planSetup', 'planRuns', 'pace', 'favs', 'coach', 'hrSet'];
  // "Your routes" (from GPS tracks, so they show where someone lives) only sync when the runner turns it on.
  const MINE = ['myRoutes', 'myRoutesGone', 'syncMyRoutes'];
  const keys = remote => localStorage.getItem('rf_syncMyRoutes') === 'true' || (remote && remote.syncMyRoutes === 'true') ? SYNCED.concat(MINE) : SYNCED;
  let cfg = null, cfgP = null, refreshing = null;
  const listeners = new Set();

  async function config() {
    if (cfg) return cfg;
    cfgP = cfgP || fetch('/api/config').then(r => r.ok ? r.json() : { accounts: false }).catch(() => ({ accounts: false }));
    cfg = await cfgP; return cfg;
  }
  const load = () => { try { return JSON.parse(localStorage.getItem(SESSION)); } catch (e) { return null; } };
  function save(s) { if (s) localStorage.setItem(SESSION, JSON.stringify(s)); else localStorage.removeItem(SESSION); listeners.forEach(f => { try { f(s); } catch (e) {} }); }
  const now = () => Math.floor(Date.now() / 1000);

  async function auth(path, body, token) {
    const c = await config(); if (!c.accounts) throw new Error('Accounts are not set up on this site.');
    const h = { apikey: c.supabaseKey, 'Content-Type': 'application/json' }; if (token) h.Authorization = 'Bearer ' + token;
    const r = await fetch(c.supabaseUrl + '/auth/v1/' + path, { method: body ? 'POST' : 'GET', headers: h, body: body ? JSON.stringify(body) : undefined });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = d.msg || d.error_description || d.message || '';
      throw Object.assign(new Error(r.status === 429 ? 'Too many tries. Wait a minute and try again.' : /expired|invalid/i.test(msg) ? 'That code has expired or is wrong. Request a new one.' : msg || 'Sign-in failed. Try again.'), { status: r.status });
    }
    return d;
  }
  function keep(d) {
    const s = { access_token: d.access_token, refresh_token: d.refresh_token, expires_at: d.expires_at || now() + (d.expires_in || 3600), email: d.user && d.user.email, id: d.user && d.user.id };
    save(s); return s;
  }

  // Step 1: email a code (and a link). Step 2: verify the code.
  const sendCode = email => auth('otp?redirect_to=' + encodeURIComponent(location.origin + '/plan.html'), { email: String(email).trim(), create_user: true });
  const verify = async (email, code) => keep(await auth('verify', { type: 'email', email: String(email).trim(), token: String(code).replace(/\s/g, '') }));
  // Arriving from the emailed link: the session is in the address bar.
  async function fromLink() {
    const h = new URLSearchParams(location.hash.slice(1));
    if (h.get('error_description')) { history.replaceState(null, '', location.pathname); throw new Error(h.get('error_description').replace(/\+/g, ' ')); }
    if (!h.get('access_token')) return null;
    history.replaceState(null, '', location.pathname);
    const user = await auth('user', null, h.get('access_token'));
    return keep({ access_token: h.get('access_token'), refresh_token: h.get('refresh_token'), expires_in: +h.get('expires_in') || 3600, user });
  }
  // A current access token, refreshed when needed; null when signed out.
  async function token() {
    const s = load(); if (!s) return null;
    if (s.expires_at - 60 > now()) return s.access_token;
    refreshing = refreshing || auth('token?grant_type=refresh_token', { refresh_token: s.refresh_token })
      .then(d => keep({ ...d, user: d.user || { email: s.email, id: s.id } }).access_token)
      .catch(e => { if (e.status && e.status < 500) save(null); return null; })
      .finally(() => { refreshing = null; });
    return refreshing;
  }
  async function signOut() {
    const s = load();
    if (s) { try { const c = await config(); await fetch(c.supabaseUrl + '/auth/v1/logout', { method: 'POST', headers: { apikey: c.supabaseKey, Authorization: 'Bearer ' + s.access_token } }); } catch (e) {} }
    save(null); localStorage.removeItem('rf_syncSnap'); localStorage.removeItem('rf_syncRemoteAt');
  }

  // ---------- sync ----------
  function snapshot() { const o = {}; for (const k of keys()) { const v = localStorage.getItem('rf_' + k); if (v !== null) o[k] = v; } return o; }
  function hash(str) { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36) + ':' + str.length; }
  const snapHash = () => hash(JSON.stringify(snapshot()));
  async function rest(method, body) {
    const c = await config(), t = await token(); if (!c.accounts || !t) return null;
    const h = { apikey: c.supabaseKey, Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' };
    if (method === 'POST') h.Prefer = 'resolution=merge-duplicates,return=minimal';
    const q = method === 'GET' ? '?select=data,updated_at' : method === 'DELETE' ? '?user_id=eq.' + encodeURIComponent(load().id) : '';
    const r = await fetch(c.supabaseUrl + '/rest/v1/plans' + q, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    if (!r.ok) throw new Error('Could not reach your account (' + r.status + ').');
    return method === 'GET' ? r.json() : true;
  }
  async function push() {
    const s = load(); if (!s) return false;
    const at = new Date().toISOString(), h = snapHash();
    await rest('POST', { user_id: s.id, data: snapshot(), updated_at: at });
    localStorage.setItem('rf_syncSnap', h); localStorage.setItem('rf_syncRemoteAt', at);
    return true;
  }
  // Bring this device and the account into line. Returns 'pulled' when this device took the account's
  // copy (so the page should redraw), 'pushed' when it sent its own, or '' when nothing changed.
  async function sync() {
    const s = load(); if (!s) return '';
    const rows = await rest('GET'); if (!rows) return '';
    const remote = rows[0], localChanged = localStorage.getItem('rf_syncSnap') !== snapHash();
    const hasLocal = !!localStorage.getItem('rf_plan') || !!localStorage.getItem('rf_favs');
    if (!remote) { if (hasLocal) { await push(); return 'pushed'; } return ''; }
    const lastRemote = localStorage.getItem('rf_syncRemoteAt'), remoteNewer = remote.updated_at !== lastRemote;
    // Take the account's copy when it changed elsewhere and this device has no unsent edits, or when
    // this device has never synced (signing in on a new phone brings your plan with you).
    if (remoteNewer && (!localChanged || !hasLocal || lastRemote === null)) {
      for (const k of keys(remote.data)) { const v = remote.data && remote.data[k]; if (typeof v === 'string') localStorage.setItem('rf_' + k, v); else localStorage.removeItem('rf_' + k); }
      localStorage.setItem('rf_syncSnap', snapHash()); localStorage.setItem('rf_syncRemoteAt', remote.updated_at);
      return 'pulled';
    }
    if (localChanged) { await push(); return 'pushed'; }
    return '';
  }
  // Delete everything saved to the account (this device keeps its own copy until the person clears it).
  async function deleteSaved() {
    if (!load()) return false;
    await rest('DELETE');
    localStorage.removeItem('rf_syncSnap'); localStorage.removeItem('rf_syncRemoteAt');
    return true;
  }
  // Keep syncing quietly: when the page opens, comes back into view, and shortly after changes.
  function autoSync(onPulled) {
    let busy = false;
    const run = async () => { if (busy || !load()) return; busy = true; try { if ((await sync()) === 'pulled' && onPulled) onPulled(); } catch (e) { console.warn(e.message); } busy = false; };
    run();
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') run(); else if (load() && localStorage.getItem('rf_syncSnap') !== snapHash()) push().catch(() => {}); });
    setInterval(() => { if (load() && localStorage.getItem('rf_syncSnap') !== snapHash()) run(); }, 15000);
    return run;
  }

  root.WaymarkAccount = { config, current: load, sendCode, verify, fromLink, token, signOut, sync, push, deleteSaved, autoSync, onChange: f => listeners.add(f), SYNCED };
})(typeof globalThis !== 'undefined' ? globalThis : this);
