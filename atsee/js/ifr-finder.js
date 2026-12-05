// IFR flight finder — scans the stored traffic tiles around the step-1
// airport for GA flights that look like IFR training or an IFR checkride:
// holds (a 360 that takes 3-9 min with a straight leg, at a steady
// altitude) plus practice approaches (descending to low AGL near another
// airport, then a missed approach or a landing). Same logic as the
// stand-alone find_ifr_flights.py that scans the full adsb.lol archive.
//
// Self-contained: main.js only calls init() through a guarded hook;
// removing this file's <script> tag (and the #section-ifr markup) turns it
// off. Needs data/airport-elev.json (public US airports -> field elevation)
// for the AGL checks; it is fetched the first time a scan runs.

const ATSeeIfrFinder = (() => {
  const HOUR_MS = 3600 * 1000;
  // Each UTC date's data window runs about 11:30Z-00:30Z, so a "day" here is
  // 11:00Z on that date to 01:00Z the next (the tail is read from the next
  // date's tiles, which is where the pipeline stores it).
  const DAY_START_H = 11;
  const DAY_END_H = 25;

  const FLIGHT_GAP_MS = 10 * 60 * 1000;   // split a track into flights at gaps this long
  const GROUND_STOP_MS = 3 * 60 * 1000;   // ...or after this long stopped on the ground
  const HOME_NM = 6;                       // first/last point this close = departed/returned home

  // ---- geometry -----------------------------------------------------------
  function nm(lat1, lon1, lat2, lon2) {
    const dlat = (lat2 - lat1) * 60;
    const dlon = (lon2 - lon1) * 60 * Math.cos(((lat1 + lat2) / 2) * Math.PI / 180);
    return Math.hypot(dlat, dlon);
  }
  const angDiff = (a, b) => ((b - a + 540) % 360) - 180;

  // ---- N-number from a US ICAO hex (a00001 = N1 ... adf7c7 = N99999) -------
  const NN_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const NN_ALL = NN_LETTERS + '0123456789';
  const SUFFIX = 1 + NN_LETTERS.length * (1 + NN_LETTERS.length); // 601
  const B4 = 1 + NN_LETTERS.length + 10;  // 35
  const B3 = 10 * B4 + SUFFIX;            // 951
  const B2 = 10 * B3 + SUFFIX;            // 10111
  const B1 = 10 * B2 + SUFFIX;            // 101711
  function nnSuffix(off) {
    if (off === 0) return '';
    const c0 = NN_LETTERS[Math.floor((off - 1) / (NN_LETTERS.length + 1))];
    const rem = (off - 1) % (NN_LETTERS.length + 1);
    return rem === 0 ? c0 : c0 + NN_LETTERS[rem - 1];
  }
  function hexToNNumber(hex) {
    let i = parseInt(hex, 16) - 0xa00001;
    if (!Number.isFinite(i) || i < 0 || i >= 915399) return null;
    let out = 'N' + (Math.floor(i / B1) + 1);
    i %= B1;
    if (i < SUFFIX) return out + nnSuffix(i);
    i -= SUFFIX;
    out += Math.floor(i / B2); i %= B2;
    if (i < SUFFIX) return out + nnSuffix(i);
    i -= SUFFIX;
    out += Math.floor(i / B3); i %= B3;
    if (i < SUFFIX) return out + nnSuffix(i);
    i -= SUFFIX;
    out += Math.floor(i / B4); i %= B4;
    return i === 0 ? out : out + NN_ALL[i - 1];
  }

  // ---- flight analysis (port of find_ifr_flights.py) ----------------------
  // points: [{t, lat, lon, alt, gs, track}], alt 0 = on the ground.
  function splitFlights(points) {
    const flights = [];
    let cur = [];
    let stoppedSince = null;
    for (const p of points) {
      const prev = cur[cur.length - 1];
      const onGround = p.alt === 0 || (p.gs != null && p.gs < 20);
      if (prev && p.t - prev.t > FLIGHT_GAP_MS) {
        flights.push(cur); cur = []; stoppedSince = null;
      }
      if (onGround) {
        if (stoppedSince == null) stoppedSince = p.t;
        if (p.t - stoppedSince > GROUND_STOP_MS && cur.length) {
          flights.push(cur); cur = [];
          continue; // drop the parked points
        }
      } else {
        stoppedSince = null;
      }
      cur.push(p);
    }
    if (cur.length) flights.push(cur);
    return flights;
  }

  function detectHolds(pts) {
    const holds = [];
    const n = pts.length;
    let i = 0;
    while (i < n) {
      const p0 = pts[i];
      if (p0.alt == null || p0.alt < 2000 || p0.track == null) { i++; continue; }
      let cum = 0, straight = 0, sStart = null, j = i + 1, ok = false;
      let altMin = p0.alt, altMax = p0.alt, altSum = p0.alt, altN = 1;
      while (j < n) {
        const pj = pts[j], pp = pts[j - 1];
        if (pj.t - p0.t > 540000 || pj.alt == null || pj.track == null || pp.track == null) break;
        const dturn = angDiff(pp.track, pj.track);
        const dt = Math.max((pj.t - pp.t) / 1000, 0.1);
        cum += dturn;
        altMin = Math.min(altMin, pj.alt); altMax = Math.max(altMax, pj.alt);
        altSum += pj.alt; altN++;
        if (Math.abs(dturn) / dt < 0.6) {
          if (sStart == null) sStart = pp.t;
          straight = Math.max(straight, (pj.t - sStart) / 1000);
        } else {
          sStart = null;
        }
        if (Math.abs(cum) >= 350) {
          const dur = (pj.t - p0.t) / 1000;
          let span = 0;
          for (let k = i; k <= j; k++) span = Math.max(span, nm(p0.lat, p0.lon, pts[k].lat, pts[k].lon));
          ok = dur >= 180 && dur <= 540 && straight >= 35 && span <= 6 && altMax - altMin <= 400;
          break;
        }
        j++;
      }
      if (ok) {
        let la = 0, lo = 0;
        for (let k = i; k <= j; k++) { la += pts[k].lat; lo += pts[k].lon; }
        const c = j - i + 1;
        holds.push({ tStart: p0.t, tEnd: pts[j].t, lat: la / c, lon: lo / c, alt: Math.round(altSum / altN) });
        i = j + 1;
      } else {
        i++;
      }
    }
    return holds;
  }

  function nearestAirport(airports, lat, lon, maxNm) {
    let best = null;
    for (const a of airports) {
      if (Math.abs(a.lat - lat) > 0.2) continue;
      const d = nm(lat, lon, a.lat, a.lon);
      if (d > maxNm) continue;
      if (!best || d < best.d || (a.type !== 'small_airport' && d < best.d + 0.5)) best = { d, a };
    }
    return best;
  }

  // airports: [{icao, lat, lon, elev, type}] — public fields with a known elevation
  function detectApproaches(pts, airports, homeIcao) {
    const events = [];
    const n = pts.length;
    if (!n) return events;
    const tFirst = pts[0].t, tLast = pts[n - 1].t;
    let i = 1;
    while (i < n - 1) {
      const p = pts[i];
      if (p.alt == null) { i++; continue; }
      const near = nearestAirport(airports, p.lat, p.lon, 2.5);
      if (!near) { i++; continue; }
      const ap = near.a;
      const ground = p.alt === 0;
      const agl = ground ? 0 : p.alt - ap.elev;
      if (!(ground || agl < 700)) { i++; continue; }

      let j = i, lowest = { agl, k: i };
      let landed = ground || (p.gs != null && p.gs < 35);
      while (j < n && pts[j].t - p.t < 600000) {
        const pj = pts[j];
        if (pj.alt == null) { j++; continue; }
        const a = pj.alt === 0 ? 0 : pj.alt - ap.elev; // a ground point counts as 0 AGL
        if (pj.alt === 0 || (pj.gs != null && pj.gs < 35)) landed = true;
        if (a < lowest.agl) lowest = { agl: a, k: j };
        if (a > 1200 && nm(pj.lat, pj.lon, ap.lat, ap.lon) > 1.0) break;
        j++;
      }
      // came down from >= 1500 ft AGL within the last 15 min?
      let cameHigh = false;
      for (let k = i; k > 0 && p.t - pts[k].t < 900000; k--) {
        if (pts[k].alt != null && pts[k].alt - ap.elev > 1500) { cameHigh = true; break; }
      }
      const tLow = pts[lowest.k].t;
      // The home field's own departure and arrival look like an approach;
      // a low pass there in the middle of the flight still counts.
      const isHomeEnds = ap.icao === homeIcao && (tLow - tFirst < 8 * 60000 || tLast - tLow < 8 * 60000);
      if (cameHigh && !isHomeEnds) {
        events.push({ t: tLow, icao: ap.icao, kind: landed ? 'landing' : 'missed', minAgl: Math.round(lowest.agl) });
      }
      i = j + 1;
    }
    return events;
  }

  function analyseAircraft(hex, points, ctx) {
    const { home, airports } = ctx;
    const out = [];
    const meta = points[points.length - 1];
    for (const f of splitFlights(points)) {
      if (f.length < 30) continue;
      const dur = f[f.length - 1].t - f[0].t;
      if (dur < 45 * 60000 || dur > 5 * HOUR_MS) continue;
      const first = f[0], last = f[f.length - 1];
      const depHome = nm(first.lat, first.lon, home.lat, home.lon) <= HOME_NM;
      const arrHome = nm(last.lat, last.lon, home.lat, home.lon) <= HOME_NM;
      const holds = detectHolds(f);
      const apps = detectApproaches(f, airports, home.icao);
      let maxAlt = 0;
      for (const p of f) if (p.alt != null && p.alt > maxAlt) maxAlt = p.alt;
      let score = Math.min(holds.length, 2) * 2 + Math.min(apps.length, 4) * 1.5;
      if (depHome || arrHome) score += 1;
      if (dur >= HOUR_MS && dur <= 3.5 * HOUR_MS) score += 1;
      if (maxAlt >= 2500 && maxAlt <= 9000) score += 1;
      let flight = '';
      for (const p of f) if (p.flight && p.flight.trim()) { flight = p.flight.trim(); break; }
      out.push({
        hex, flight, reg: hexToNNumber(hex), type: meta.type || '',
        startMs: first.t, endMs: last.t, durMin: Math.round(dur / 60000),
        depHome, arrHome, holds, approaches: apps, maxAlt, score,
      });
    }
    return out;
  }

  // ---- data ---------------------------------------------------------------
  let elevPromise = null;
  function loadElevations() {
    if (!elevPromise) {
      elevPromise = fetch('data/airport-elev.json')
        .then((r) => (r.ok ? r.json() : {}))
        .catch(() => { elevPromise = null; return {}; });
    }
    return elevPromise;
  }

  function isPublicField(ap) {
    if (ap.type === 'large_airport' || ap.type === 'medium_airport') return true;
    if (ap.type !== 'small_airport' || ap.country !== 'US') return false;
    return /^[A-Z0-9]{3}$/.test(ap.icao) || /^K[A-Z0-9]{3}$/.test(ap.icao);
  }

  function isGa(category, type) {
    return typeof classifyAircraft === 'function'
      ? classifyAircraft(category, type) === 'ga-prop'
      : (category || '').toUpperCase() === 'A1';
  }

  async function scanDate(date, home, radiusNm, airports, onProgress) {
    const day0 = Date.parse(`${date}T00:00:00Z`);
    const q = await TrafficStore.queryPoints(home.lat, home.lon, radiusNm,
      day0 + DAY_START_H * HOUR_MS, day0 + DAY_END_H * HOUR_MS, onProgress);
    const results = [];
    for (const [hex, list] of q.perHex) {
      if (!list.length || !isGa(list[0].category, list[0].type)) continue;
      list.sort((a, b) => a.t - b.t);
      results.push(...analyseAircraft(hex, list, { home, airports }));
    }
    return results;
  }

  // ---- UI -----------------------------------------------------------------
  let hooks = null;
  const $ = (id) => document.getElementById(id);
  const fmtZ = (ms) => new Date(ms).toISOString().slice(11, 16) + 'Z';
  const fmtLocal = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  let lastResults = [];
  let scanning = false;

  async function refreshDates() {
    const sel = $('ifr-date');
    if (!sel) return;
    let manifest = null;
    try { manifest = await TrafficStore.getManifest(); } catch (e) { return; }
    const dates = ((manifest && manifest.dates) || []).slice().reverse();
    const prev = sel.value;
    sel.innerHTML = `<option value="all">All dates (${dates.length})</option>` +
      dates.map((d) => `<option value="${d}">${d}</option>`).join('');
    if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
  }

  function setStatus(text, cls = '') {
    const s = $('ifr-status');
    s.textContent = text;
    s.className = `step-note ${cls}`;
  }

  async function runScan() {
    if (scanning) return;
    const home = hooks.getAirport();
    if (!home) { setStatus('Set an airport first (step 1).', 'status-warn'); return; }
    const radiusNm = parseFloat($('ifr-radius').value);
    let manifest;
    try { manifest = await TrafficStore.getManifest(); } catch (e) {
      setStatus(`Couldn’t read the data list: ${e.message}`, 'status-error'); return;
    }
    const all = ((manifest && manifest.dates) || []).slice().reverse();
    const pick = $('ifr-date').value;
    const dates = pick === 'all' ? all : [pick];
    if (!dates.length) { setStatus('No traffic data available yet.', 'status-warn'); return; }

    scanning = true;
    $('ifr-scan-btn').disabled = true;
    $('ifr-results').innerHTML = '';
    try {
      const elev = await loadElevations();
      const airports = findAirportsWithinRadius(home.lat, home.lon, radiusNm + 10)
        .filter((ap) => (isPublicField(ap) || ap.icao === home.icao) && elev[ap.icao] != null)
        .map((ap) => ({ icao: ap.icao, lat: ap.lat, lon: ap.lon, type: ap.type, elev: elev[ap.icao] }));
      const results = [];
      for (let d = 0; d < dates.length; d++) {
        const label = `Scanning ${dates[d]} (${d + 1}/${dates.length})`;
        setStatus(`${label}…`, 'dz-loading');
        const found = await scanDate(dates[d], home, radiusNm, airports, (done, total) => {
          if (total) setStatus(`${label} · ${done}/${total} tiles`, 'dz-loading');
        });
        results.push(...found);
      }
      const onlyHome = $('ifr-home-only').checked;
      lastResults = results
        .filter((r) => r.holds.length >= 1 && r.approaches.length >= 2)
        .filter((r) => !onlyHome || r.depHome || r.arrHome)
        .sort((a, b) => b.score - a.score || a.startMs - b.startMs);
      renderResults();
      setStatus(lastResults.length
        ? `${lastResults.length} flight${lastResults.length > 1 ? 's' : ''} with holds and approaches · ${dates.length} date${dates.length > 1 ? 's' : ''} · ${radiusNm} NM`
        : `No IFR-style flights found (${dates.length} date${dates.length > 1 ? 's' : ''}, ${radiusNm} NM).`, lastResults.length ? 'status-ok' : '');
    } catch (e) {
      setStatus(`Scan failed: ${e.message}`, 'status-error');
    } finally {
      scanning = false;
      $('ifr-scan-btn').disabled = false;
    }
  }

  function renderResults() {
    const box = $('ifr-results');
    box.innerHTML = lastResults.map((r, i) => {
      const name = r.flight || r.reg || r.hex.toUpperCase();
      const reg = r.reg && r.reg !== name ? ` <span class="ifr-sub">${esc(r.reg)}</span>` : '';
      const route = `${r.depHome ? 'from home' : 'from elsewhere'} · ${r.arrHome ? 'back home' : 'ends elsewhere'}`;
      const holds = r.holds.map((h) => `${h.alt.toLocaleString()} ft`).join(', ');
      const apps = r.approaches.map((a) => `${esc(a.icao)} ${a.kind === 'landing' ? 'landing' : 'missed'}`).join(' · ');
      const date = new Date(r.startMs).toISOString().slice(0, 10);
      return `<div class="ifr-item">
        <div class="ifr-row1"><strong>${esc(name)}</strong>${reg} <span class="ifr-sub">${esc(r.type)}</span><span class="ifr-score" title="Score">${r.score.toFixed(1)}</span></div>
        <div class="ifr-row">${date} ${fmtZ(r.startMs)}–${fmtZ(r.endMs)} (${fmtLocal(r.startMs)}–${fmtLocal(r.endMs)} local) · ${r.durMin} min</div>
        <div class="ifr-row">Holds ${r.holds.length}: ${holds}</div>
        <div class="ifr-row">Approaches ${r.approaches.length}: ${apps}</div>
        <div class="ifr-row ifr-sub">${route} · max ${r.maxAlt.toLocaleString()} ft</div>
        <button type="button" class="btn-subtle ifr-replay" data-i="${i}">Replay this flight</button>
      </div>`;
    }).join('');
    box.querySelectorAll('.ifr-replay').forEach((b) => b.addEventListener('click', () => {
      const r = lastResults[+b.dataset.i];
      hooks.replayFlight({ hex: r.hex, flight: r.flight || r.reg || '', startMs: r.startMs, endMs: r.endMs });
    }));
  }

  // hooks: { getAirport() -> {icao, lat, lon} | null, replayFlight({hex, flight, startMs, endMs}) }
  function init(h) {
    hooks = h;
    if (!$('section-ifr')) return;
    $('ifr-scan-btn').addEventListener('click', runScan);
    $('section-ifr').addEventListener('toggle', () => { if ($('section-ifr').open) refreshDates(); });
  }

  return {
    init,
    // exposed for tests
    splitFlights, detectHolds, detectApproaches, analyseAircraft, hexToNNumber,
  };
})();

if (typeof module !== 'undefined') module.exports = ATSeeIfrFinder; // node tests
