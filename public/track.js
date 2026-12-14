// Private usage counts (see netlify/functions/hit.mjs): an event name and a random id for this device.
// No cookies, no IP or location stored, nothing sent to anyone else.
(function (root) {
  let id = null;
  try { id = localStorage.getItem('rf_dev'); if (!id) { id = (Date.now().toString(36) + Math.random().toString(36).slice(2, 12)).slice(0, 20); localStorage.setItem('rf_dev', id); } } catch (e) {}
  const sent = new Set();
  root.waymarkHit = (e, once) => {
    if (!id || (once && sent.has(e))) return; sent.add(e);
    try { fetch('/api/hit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ e, d: id }), keepalive: true }).catch(() => {}); } catch (err) {}
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
