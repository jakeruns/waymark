(async function () {
  const $ = s => document.querySelector(s), A = window.WaymarkAccount;
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const t = A && await A.token().catch(() => null);
  if (!t) { $('#out').innerHTML = '<p>Sign in first: <a href="/plan.html#account">sign in with your email</a>, then come back to this page.</p>'; return; }
  const r = await fetch('/api/stats', { headers: { Authorization: 'Bearer ' + t } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { $('#out').innerHTML = `<p>${esc(d.error === 'signin' ? 'Sign in again to see stats.' : d.error || 'Could not load stats.')}</p>`; return; }
  const cols = [['devices', 'Visitors'], ['visit', 'Opened routes'], ['plan_visit', 'Opened plan'], ['welcome_near', 'Tapped "Find a run near me"'], ['search', 'Route searches'], ['route_found', 'Got routes'], ['fav', 'Saved a route'], ['share', 'Shared a route'], ['mine', 'Found usual routes'], ['signin', 'Signed in'], ['plan_built', 'Built a plan'], ['coach', 'Used coach'], ['signedIn', 'Signed-in people using Claude']];
  const val = (day, k) => k === 'devices' ? day.devices : k === 'signedIn' ? day.signedIn : day.events[k] || 0;
  const tot = k => d.days.reduce((s, x) => s + val(x, k), 0);
  $('#out').innerHTML = `<p class="sub">Numbers are devices (or people) per day, not clicks. Last 14 days, newest first.</p>
    <div style="overflow-x:auto"><table><tr><th></th>${d.days.map(x => `<th>${esc(x.day.slice(5))}</th>`).join('')}<th>14 days</th></tr>
    ${cols.map(([k, n]) => `<tr><td>${esc(n)}</td>${d.days.map(x => `<td>${val(x, k) || ''}</td>`).join('')}<td><b>${tot(k)}</b></td></tr>`).join('')}</table></div>
    <p class="sub">For the full list of accounts, see Supabase → Authentication → Users.</p>`;
})();
