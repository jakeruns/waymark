// Reads runs from Garmin and Strava exports on the device. Nothing here is uploaded: the plan only
// sends Claude the totals (km a week, longest run, easy pace).
// Understands: Strava bulk export (.zip with activities.csv), Garmin data export (.zip with
// *summarizedActivities.json), and single .fit, .gpx and .tcx files, also gzipped (.gz) or zipped.
// Each run comes back as { t: start time in ms, km, sec, name }.
(function (root) {
  const RUN = /run|jog/i, NOT_RUN = /ride|cycl|bik|swim|walk|hik|row|ski|yoga|strength|weight/i;
  const FIT_EPOCH = 631065600; // 1989-12-31 in Unix seconds

  // ---------- containers ----------
  async function inflate(bytes, format) {
    const ds = new DecompressionStream(format);
    const out = new Response(new Blob([bytes]).stream().pipeThrough(ds));
    return new Uint8Array(await out.arrayBuffer());
  }
  async function readBlob(blob) { return new Uint8Array(await blob.arrayBuffer()); }

  // A small zip reader. Reads only the directory and the entries asked for, so large exports are fine.
  async function zipEntries(blob) {
    const size = blob.size, tailLen = Math.min(size, 65557);
    const tail = await readBlob(blob.slice(size - tailLen));
    const dv = new DataView(tail.buffer);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('That zip file looks damaged.');
    let count = dv.getUint16(eocd + 10, true), cdSize = dv.getUint32(eocd + 12, true), cdOff = dv.getUint32(eocd + 16, true);
    if (cdOff === 0xffffffff || count === 0xffff) { // zip64
      const loc = eocd - 20;
      if (loc >= 0 && dv.getUint32(loc, true) === 0x07064b50) {
        const z64off = Number(dv.getBigUint64(loc + 8, true));
        const z = new DataView((await readBlob(blob.slice(z64off, z64off + 56))).buffer);
        count = Number(z.getBigUint64(32, true)); cdSize = Number(z.getBigUint64(40, true)); cdOff = Number(z.getBigUint64(48, true));
      }
    }
    const cd = await readBlob(blob.slice(cdOff, cdOff + cdSize)), c = new DataView(cd.buffer), dec = new TextDecoder();
    const out = [];
    for (let p = 0, k = 0; k < count && p + 46 <= cd.length; k++) {
      if (c.getUint32(p, true) !== 0x02014b50) break;
      const method = c.getUint16(p + 10, true);
      let csize = c.getUint32(p + 20, true), usize = c.getUint32(p + 24, true), off = c.getUint32(p + 42, true);
      const nlen = c.getUint16(p + 28, true), xlen = c.getUint16(p + 30, true), clen = c.getUint16(p + 32, true);
      const name = dec.decode(cd.subarray(p + 46, p + 46 + nlen));
      for (let x = p + 46 + nlen; x + 4 <= p + 46 + nlen + xlen;) { // zip64 sizes and offset
        const id = c.getUint16(x, true), len = c.getUint16(x + 2, true);
        if (id === 1) { let y = x + 4; if (usize === 0xffffffff) { usize = Number(c.getBigUint64(y, true)); y += 8; } if (csize === 0xffffffff) { csize = Number(c.getBigUint64(y, true)); y += 8; } if (off === 0xffffffff) off = Number(c.getBigUint64(y, true)); }
        x += 4 + len;
      }
      const dt = c.getUint16(p + 12, true), dd = c.getUint16(p + 14, true); // DOS time and date
      const mtime = Date.UTC(1980 + (dd >> 9), ((dd >> 5) & 15) - 1, dd & 31, dt >> 11, (dt >> 5) & 63, (dt & 31) * 2);
      out.push({ name, method, csize, usize, off, mtime });
      p += 46 + nlen + xlen + clen;
    }
    const read = async e => {
      const h = new DataView((await readBlob(blob.slice(e.off, e.off + 30))).buffer);
      const start = e.off + 30 + h.getUint16(26, true) + h.getUint16(28, true);
      const raw = await readBlob(blob.slice(start, start + e.csize));
      if (e.method === 0) return raw;
      if (e.method === 8) return inflate(raw, 'deflate-raw');
      throw new Error('Unsupported zip compression');
    };
    return out.filter(e => !e.name.endsWith('/')).map(e => ({ name: e.name, size: e.usize, mtime: e.mtime, read: () => read(e) }));
  }

  // ---------- formats ----------
  const hav = (a, b) => { const R = 6371000, r = d => d * Math.PI / 180, dLat = r(b[0] - a[0]), dLng = r(b[1] - a[1]); const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a[0])) * Math.cos(r(b[0])) * Math.sin(dLng / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };

  // Thin a GPS track to a point every ~20 m: [[lng, lat, elevation or null], ...]
  function thin(pts) {
    const out = []; let last = null;
    for (const q of pts) { if (!last || hav(last, q) >= 20) { out.push([+q[1].toFixed(5), +q[0].toFixed(5), q[3] == null || !Number.isFinite(q[3]) ? null : Math.round(q[3] * 10) / 10]); last = q; } }
    return out;
  }
  // Heart rate fields we trust: a believable bpm, else nothing.
  const bpm = x => { x = Math.round(+x); return x >= 60 && x <= 230 ? x : undefined; };
  const withHr = (o, hr, mx) => { hr = bpm(hr); mx = bpm(mx); if (hr) o.hr = hr; if (mx && (!hr || mx >= hr)) o.mx = mx; return o; };

  function parseGPX(text, name, wantTrack) {
    const type = (/<type>([^<]*)<\/type>/i.exec(text) || [])[1] || '';
    if (type && NOT_RUN.test(type) && !RUN.test(type)) return [];
    const pts = [];
    const re = /<trkpt\b[^>]*?lat="([-\d.]+)"[^>]*?lon="([-\d.]+)"[^>]*?>([\s\S]*?)<\/trkpt>|<trkpt\b[^>]*?lon="([-\d.]+)"[^>]*?lat="([-\d.]+)"[^>]*?>([\s\S]*?)<\/trkpt>/g;
    let m;
    while ((m = re.exec(text))) {
      const lat = +(m[1] ?? m[5]), lon = +(m[2] ?? m[4]), inner = m[3] ?? m[6] ?? '';
      const t = Date.parse((/<time>([^<]+)<\/time>/.exec(inner) || [])[1]);
      const ele = parseFloat((/<ele>([^<]+)<\/ele>/.exec(inner) || [])[1]);
      pts.push([lat, lon, t, ele]);
    }
    if (pts.length < 2) return [];
    const hrs = [...text.matchAll(/<(?:\w+:)?hr>(\d{2,3})<\/(?:\w+:)?hr>/g)].map(m => bpm(m[1])).filter(Boolean);
    let d = 0, moving = 0;
    for (let i = 1; i < pts.length; i++) {
      const step = hav(pts[i - 1], pts[i]); d += step;
      const dt = (pts[i][2] - pts[i - 1][2]) / 1000;
      if (dt > 0 && dt < 60 && step / dt > 0.5) moving += dt; // skip pauses
    }
    const t0 = pts[0][2], t1 = pts[pts.length - 1][2];
    const sec = moving || (t1 - t0) / 1000;
    return Number.isFinite(t0) && sec > 0 ? [withHr({ t: t0, km: d / 1000, sec, name, ...(wantTrack ? { pts: thin(pts) } : {}) }, hrs.length ? hrs.reduce((a, b) => a + b, 0) / hrs.length : 0, hrs.length ? Math.max(...hrs) : 0)] : [];
  }

  function parseTCX(text, name, wantTrack) {
    const out = [];
    for (const a of text.match(/<Activity\b[\s\S]*?<\/Activity>/g) || []) {
      const sport = (/Sport="([^"]*)"/.exec(a) || [])[1] || '';
      if (sport && !RUN.test(sport)) continue;
      let km = 0, sec = 0, t = null, hrSum = 0, hrSec = 0, mx = 0; const laps = [];
      for (const lap of a.match(/<Lap\b[\s\S]*?<\/Lap>/g) || []) {
        if (t == null) t = Date.parse((/StartTime="([^"]+)"/.exec(lap) || [])[1]);
        const head = lap.split(/<Track>/)[0];
        const ls = +((/<TotalTimeSeconds>([\d.]+)</.exec(head) || [])[1] || 0), lk = +((/<DistanceMeters>([\d.]+)</.exec(head) || [])[1] || 0) / 1000;
        sec += ls; km += lk; if (lk > 0 && ls > 0) laps.push([+lk.toFixed(3), +ls.toFixed(1)]);
        const ah = bpm((/<AverageHeartRateBpm>\s*<Value>(\d+)</.exec(head) || [])[1]), mh = bpm((/<MaximumHeartRateBpm>\s*<Value>(\d+)</.exec(head) || [])[1]);
        if (ah && ls > 0) { hrSum += ah * ls; hrSec += ls; } if (mh) mx = Math.max(mx, mh);
      }
      let pts;
      if (wantTrack) {
        pts = [];
        for (const m of a.matchAll(/<Trackpoint>[\s\S]*?<\/Trackpoint>/g)) {
          const la = parseFloat((/<LatitudeDegrees>([^<]+)</.exec(m[0]) || [])[1]), ln = parseFloat((/<LongitudeDegrees>([^<]+)</.exec(m[0]) || [])[1]);
          if (Number.isFinite(la) && Number.isFinite(ln)) pts.push([la, ln, null, parseFloat((/<AltitudeMeters>([^<]+)</.exec(m[0]) || [])[1])]);
        }
        pts = thin(pts);
      }
      if (Number.isFinite(t) && km > 0 && sec > 0) out.push(withHr({ t, km, sec, name, ...(laps.length > 1 ? { laps: laps.slice(0, 40) } : {}), ...(pts ? { pts } : {}) }, hrSec ? hrSum / hrSec : 0, mx));
    }
    return out;
  }

  // FIT: reads the session summary (message 18): start time, sport, timer time, distance, average and max heart rate.
  function parseFIT(bytes, name, wantTrack) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 14) return [];
    const hlen = bytes[0];
    if (String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) !== '.FIT') return [];
    const end = Math.min(bytes.length, hlen + dv.getUint32(4, true));
    const defs = {}, out = [], laps = [], track = [];
    let p = hlen;
    const readField = (pos, size, base, little) => {
      if (size === 1) return bytes[pos];
      if (size === 2) return dv.getUint16(pos, little);
      if (size === 4) return dv.getUint32(pos, little);
      return null;
    };
    while (p < end) {
      const h = bytes[p++];
      if (h & 0x80) { // compressed timestamp: a data message
        const def = defs[(h >> 5) & 3]; if (!def) return out;
        p = dataMsg(def, p); continue;
      }
      const local = h & 0x0f;
      if (h & 0x40) {
        const little = bytes[p + 1] === 0, gnum = little ? dv.getUint16(p + 2, true) : dv.getUint16(p + 2, false), n = bytes[p + 4];
        const fields = []; let q = p + 5;
        for (let i = 0; i < n; i++, q += 3) fields.push({ num: bytes[q], size: bytes[q + 1], base: bytes[q + 2] });
        let dev = 0;
        if (h & 0x20) { const nd = bytes[q]; q++; for (let i = 0; i < nd; i++, q += 3) dev += bytes[q + 1]; }
        defs[local] = { gnum, little, fields, dev };
        p = q;
      } else {
        const def = defs[local]; if (!def) return out;
        p = dataMsg(def, p);
      }
    }
    if (out.length === 1 && laps.length > 1) out[0].laps = laps.slice(0, 40);
    if (wantTrack && out.length === 1) out[0].pts = thin(track);
    return out;
    function dataMsg(def, pos) {
      const v = {};
      let q = pos;
      const want = def.gnum === 18 || def.gnum === 19 || (wantTrack && def.gnum === 20);
      for (const f of def.fields) { if (want) v[f.num] = readField(q, f.size, f.base, def.little); q += f.size; }
      q += def.dev;
      if (def.gnum === 20 && v[0] != null && v[1] != null && v[0] !== 0x7fffffff && v[1] !== 0x7fffffff) { // a GPS record (semicircles)
        const k = 180 / 2147483648, alt = v[78] != null && v[78] !== 0xffffffff ? v[78] / 5 - 500 : v[2] != null && v[2] !== 0xffff ? v[2] / 5 - 500 : null;
        track.push([(v[0] | 0) * k, (v[1] | 0) * k, null, alt]);
      }
      if (def.gnum === 19 && v[9] != null && v[9] !== 0xffffffff && v[8] != null && v[8] !== 0xffffffff && v[9] > 0) laps.push([+(v[9] / 100000).toFixed(3), +(v[8] / 1000).toFixed(1)]);
      if (def.gnum === 18) {
        const sport = v[5], dist = v[9], time = v[8] ?? v[7], start = v[2];
        const ok = x => x != null && x !== 0xffffffff;
        if ((sport === 1 || sport == null || sport === 0xff) && ok(dist) && ok(time) && ok(start))
          out.push(withHr({ t: (start + FIT_EPOCH) * 1000, km: dist / 100000, sec: time / 1000, name }, v[16] !== 0xff ? v[16] : 0, v[17] !== 0xff ? v[17] : 0));
      }
      return q;
    }
  }

  // CSV with quoted fields
  function csvRows(text) {
    const rows = []; let row = [], f = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += ch; }
      else if (ch === '"') q = true;
      else if (ch === ',') { row.push(f); f = ''; }
      else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
      else f += ch;
    }
    if (f || row.length) { row.push(f); rows.push(row); }
    return rows;
  }
  // Strava activities.csv. It has two "Distance" columns (your units, then metres); use the metres one.
  function parseStravaCSV(text) {
    const rows = csvRows(text); if (rows.length < 2) return [];
    const head = rows[0].map(h => h.trim());
    const col = n => head.indexOf(n), cols = n => head.map((h, i) => h === n ? i : -1).filter(i => i >= 0);
    const iDate = col('Activity Date'), iType = col('Activity Type'), iName = col('Activity Name');
    const dists = cols('Distance'), moving = cols('Moving Time'), elapsed = cols('Elapsed Time'), avgHr = cols('Average Heart Rate'), maxHr = cols('Max Heart Rate');
    if (iDate < 0 || !dists.length) return [];
    const out = [];
    for (const r of rows.slice(1)) {
      if (iType >= 0 && !RUN.test(r[iType] || '')) continue;
      const t = Date.parse((r[iDate] || '').replace(/,(\s*\d{1,2}:)/, '$1') + ' UTC') || Date.parse(r[iDate]);
      const num = i => parseFloat(String(r[i] || '').replace(/,/g, ''));
      let m = dists.length > 1 ? num(dists[dists.length - 1]) : NaN;
      if (!(m > 0)) m = num(dists[0]) * 1000; // only the km column
      const sec = num(moving[moving.length - 1]) || num(elapsed[elapsed.length - 1]) || num(elapsed[0]);
      if (Number.isFinite(t) && m > 0 && sec > 0) out.push(withHr({ t, km: m / 1000, sec, name: (r[iName] || '').slice(0, 60) }, avgHr.length ? num(avgHr[avgHr.length - 1]) : 0, maxHr.length ? num(maxHr[maxHr.length - 1]) : 0));
    }
    return out;
  }
  // Garmin summarizedActivities.json. Units vary between exports, so pick the reading that gives a
  // believable running pace.
  function parseGarminJSON(text) {
    let data; try { data = JSON.parse(text); } catch (e) { return []; }
    const list = [];
    const walk = x => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === 'object') { if (Array.isArray(x.summarizedActivitiesExport)) list.push(...x.summarizedActivitiesExport); else if ('activityType' in x && 'distance' in x) list.push(x); } };
    walk(data);
    const out = [];
    for (const a of list) {
      const type = typeof a.activityType === 'string' ? a.activityType : (a.activityType && a.activityType.typeKey) || '';
      if (!RUN.test(type)) continue;
      const t = Number(a.startTimeLocal ?? a.startTimeGmt ?? a.beginTimestamp) || Date.parse(a.startTimeLocal);
      const d = Number(a.distance), dur = Number(a.movingDuration ?? a.duration ?? a.elapsedDuration);
      let best = null;
      for (const dm of [d / 100, d, d * 1000]) for (const s of [dur / 1000, dur]) {
        const km = dm / 1000, pace = s / km;
        if (km >= 0.5 && km <= 150 && pace >= 150 && pace <= 900 && (!best || Math.abs(pace - 330) < Math.abs(best.sec / best.km - 330))) best = { km, sec: s };
      }
      if (best && Number.isFinite(t)) out.push(withHr({ t, ...best, name: String(a.name || '').slice(0, 60) }, a.averageHR ?? a.avgHr, a.maxHR ?? a.maxHr));
    }
    return out;
  }

  // ---------- one file of any kind ----------
  async function parseBytes(name, bytes, depth) {
    const lower = name.toLowerCase();
    if (lower.endsWith('.gz')) return parseBytes(name.slice(0, -3), await inflate(bytes, 'gzip'), depth);
    if (lower.endsWith('.fit')) return parseFIT(bytes, name);
    const text = () => new TextDecoder().decode(bytes);
    if (lower.endsWith('.gpx')) return parseGPX(text(), name);
    if (lower.endsWith('.tcx')) return parseTCX(text().trim(), name);
    if (lower.endsWith('.csv')) return parseStravaCSV(text());
    if (lower.endsWith('.json')) return parseGarminJSON(text());
    if (lower.endsWith('.zip') && depth < 2) return parseZip(new Blob([bytes]), depth + 1);
    return [];
  }
  async function parseZip(blob, depth, progress) {
    const entries = await zipEntries(blob);
    const base = e => e.name.split('/').pop().toLowerCase();
    // Summaries first: they cover every activity without opening thousands of files.
    const strava = entries.find(e => base(e) === 'activities.csv');
    if (strava) { const r = parseStravaCSV(new TextDecoder().decode(await strava.read())); if (r.length) return r; }
    const garmin = entries.filter(e => /summarizedactivities.*\.json$/.test(base(e)));
    if (garmin.length) { const r = []; for (const e of garmin) r.push(...parseGarminJSON(new TextDecoder().decode(await e.read()))); if (r.length) return r; }
    const files = entries.filter(e => /\.(fit|gpx|tcx)(\.gz)?$/.test(base(e)) || (depth < 2 && base(e).endsWith('.zip'))).slice(0, 5000);
    const out = [];
    for (let i = 0; i < files.length; i++) {
      try { out.push(...await parseBytes(files[i].name, await files[i].read(), depth)); } catch (e) { /* skip a broken file */ }
      if (progress && i % 50 === 0) progress(i, files.length);
    }
    return out;
  }
  // files: File objects from an <input type=file>. Returns runs, newest first, without duplicates.
  async function readFiles(files, progress) {
    const all = [];
    for (const f of files) {
      if (f.name.toLowerCase().endsWith('.zip')) all.push(...await parseZip(f, 0, progress));
      else all.push(...await parseBytes(f.name, new Uint8Array(await f.arrayBuffer()), 0));
    }
    const seen = new Set();
    return all.filter(a => { const k = Math.round(a.t / 60000) + ':' + Math.round(a.km * 10); if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => b.t - a.t);
  }

  // GPS tracks of runs since `since` (ms), for spotting the routes someone runs again and again.
  // Exports hold thousands of files, so zip entries older than `since` are skipped by their date.
  async function readTracks(files, since, progress) {
    const out = [], todo = [];
    const add = async (name, bytes) => { try { for (const r of await trackBytes(name, bytes)) if (r.t >= since && r.pts && r.pts.length >= 20) out.push(r); } catch (e) { /* skip */ } };
    async function trackBytes(name, bytes) {
      const lower = name.toLowerCase();
      if (lower.endsWith('.gz')) return trackBytes(name.slice(0, -3), await inflate(bytes, 'gzip'));
      if (lower.endsWith('.fit')) return parseFIT(bytes, name, true);
      if (lower.endsWith('.gpx')) return parseGPX(new TextDecoder().decode(bytes), name, true);
      if (lower.endsWith('.tcx')) return parseTCX(new TextDecoder().decode(bytes).trim(), name, true);
      return [];
    }
    async function walkZip(blob, depth) {
      const entries = await zipEntries(blob);
      const dates = new Set(entries.map(e => Math.round(e.mtime / 864e5)));
      const datesMean = dates.size > 3; // an export written in one go stamps every file with the same date
      for (const e of entries) {
        const b = e.name.split('/').pop().toLowerCase();
        if (/wellness|monitor|sleep|metrics/i.test(e.name)) continue;
        if (b.endsWith('.zip') && depth < 2) { await walkZip(new Blob([await e.read()]), depth + 1); continue; }
        if (!/\.(fit|gpx|tcx)(\.gz)?$/.test(b)) continue;
        if (datesMean && e.mtime < since - 7 * 864e5) continue;
        todo.push(e);
      }
    }
    for (const f of files) {
      if (f.name.toLowerCase().endsWith('.zip')) await walkZip(f, 0);
      else await add(f.name, new Uint8Array(await f.arrayBuffer()));
    }
    const list = todo.sort((a, b) => b.mtime - a.mtime).slice(0, 800);
    for (let i = 0; i < list.length; i++) {
      await add(list[i].name, await list[i].read());
      if (progress && i % 25 === 0) progress(i, list.length);
    }
    const seen = new Set();
    return out.filter(a => { const k = Math.round(a.t / 60000); if (seen.has(k)) return false; seen.add(k); return true; }).sort((a, b) => b.t - a.t);
  }

  root.WaymarkFitness = { readTracks, readFiles, parseGPX, parseTCX, parseFIT, parseStravaCSV, parseGarminJSON, csvRows, zipEntries };
})(typeof globalThis !== 'undefined' ? globalThis : this);
