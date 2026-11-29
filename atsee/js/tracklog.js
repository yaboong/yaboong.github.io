// ForeFlight track log (CSV export) -> an extra "aircraft" merged into the
// ADS-B snapshots, replacing that aircraft's own (often patchy, low-altitude)
// ADS-B track. Parsed entirely in the browser; nothing is uploaded.
//
// ForeFlight CSV layout:
//   line 1: flight metadata header  (Pilot, Tail Number, Derived Origin, ...)
//   line 2: flight metadata values
//   line 3: point header            (Timestamp, Latitude, Longitude, Altitude, Course, Speed, ...)
//   line 4+: one point per second   (Timestamp = epoch seconds, Altitude = ft MSL
//                                    (GPS), Speed = kt, Course = deg or -1 when stopped)

const Tracklog = (() => {
  // Minimal CSV line splitter: handles quoted fields (with "" escapes and
  // commas inside quotes), which the metadata line uses.
  function splitCsvLine(line) {
    const out = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quoted) {
        if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (c === '"') quoted = false;
        else cur += c;
      } else if (c === '"') quoted = true;
      else if (c === ',') { out.push(cur); cur = ''; }
      else cur += c;
    }
    out.push(cur);
    return out;
  }

  function num(v) {
    if (v == null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  /** Parses ForeFlight CSV text. Throws with a readable message if it isn't one. */
  function parseForeFlightCsv(text) {
    const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
    const pointHeaderIdx = lines.findIndex((l) => /^Timestamp,Latitude,Longitude/i.test(l.trim()));
    if (pointHeaderIdx < 0) throw new Error('not a ForeFlight track log CSV (no "Timestamp,Latitude,Longitude" header)');

    // Metadata: the header/value pair right before the point header, if present.
    const meta = {};
    if (pointHeaderIdx >= 2) {
      const keys = splitCsvLine(lines[pointHeaderIdx - 2]);
      const vals = splitCsvLine(lines[pointHeaderIdx - 1]);
      keys.forEach((k, i) => { meta[k.trim()] = (vals[i] || '').trim(); });
    }

    const cols = splitCsvLine(lines[pointHeaderIdx]).map((c) => c.trim().toLowerCase());
    const ix = (name) => cols.indexOf(name);
    const iT = ix('timestamp'), iLat = ix('latitude'), iLon = ix('longitude');
    const iAlt = ix('altitude'), iCrs = ix('course'), iSpd = ix('speed');

    const points = [];
    for (let i = pointHeaderIdx + 1; i < lines.length; i++) {
      const f = lines[i].split(',');
      const t = num(f[iT]), lat = num(f[iLat]), lon = num(f[iLon]);
      if (t == null || lat == null || lon == null) continue;
      const crs = iCrs >= 0 ? num(f[iCrs]) : null;
      points.push({
        t: Math.round(t * 1000), // epoch ms
        lat,
        lon,
        alt: iAlt >= 0 ? num(f[iAlt]) : null,
        gs: iSpd >= 0 ? num(f[iSpd]) : null,
        track: crs != null && crs >= 0 ? crs : null,
      });
    }
    if (points.length < 2) throw new Error('the track log has no position points');
    points.sort((a, b) => a.t - b.t);

    const tail = (meta['Tail Number'] || '').toUpperCase();
    return {
      tail,
      hex: nNumberToIcaoHex(tail),
      origin: (meta['Derived Origin'] || '').toUpperCase(),
      destination: (meta['Derived Destination'] || '').toUpperCase(),
      points,
      startMs: points[0].t,
      endMs: points[points.length - 1].t,
    };
  }

  // US N-number -> ICAO 24-bit address (FAA's registry numbering), e.g.
  // N12345 -> a061d9. Returns null for anything that isn't a valid N-number.
  const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O
  const SUFFIX_SIZE = 1 + LETTERS.length * (1 + LETTERS.length); // 601
  const BUCKET4 = 1 + LETTERS.length + 10;                        // 35
  const BUCKET3 = 10 * BUCKET4 + SUFFIX_SIZE;                      // 951
  const BUCKET2 = 10 * BUCKET3 + SUFFIX_SIZE;                      // 10111
  const BUCKET1 = 10 * BUCKET2 + SUFFIX_SIZE;                      // 101711

  function suffixOffset(s) {
    if (!s) return 0;
    const a = LETTERS.indexOf(s[0]);
    if (a < 0 || s.length > 2) return null;
    let off = a * (LETTERS.length + 1) + 1;
    if (s.length === 2) {
      const b = LETTERS.indexOf(s[1]);
      if (b < 0) return null;
      off += b + 1;
    }
    return off;
  }

  function nNumberToIcaoHex(reg) {
    const m = /^N([1-9][0-9A-Z]{0,4})$/.exec((reg || '').toUpperCase().replace(/[\s-]/g, ''));
    if (!m) return null;
    const s = m[1];
    let out = 0xa00001 + (Number(s[0]) - 1) * BUCKET1;
    const buckets = [BUCKET2, BUCKET3, BUCKET4];
    for (let i = 1; i < s.length; i++) {
      const c = s[i];
      if (LETTERS.includes(c)) {
        // Letters end the number: up to two (one at the 5th position).
        const off = i === 4 ? LETTERS.indexOf(c) + 1 : suffixOffset(s.slice(i));
        if (off == null || (i === 4 && s.length > 5)) return null;
        return (out + off).toString(16);
      }
      if (!/[0-9]/.test(c)) return null;
      if (i === 4) return (out + 1 + LETTERS.length + Number(c)).toString(16);
      out += SUFFIX_SIZE + Number(c) * buckets[i - 1];
    }
    return out.toString(16);
  }

  // Interpolated position at time t (ms), or null outside the log or across
  // a gap in it.
  const MAX_GAP_MS = 10 * 1000;
  function lerpAngle(a, b, f) {
    if (a == null) return b;
    if (b == null) return a;
    const d = ((b - a + 540) % 360) - 180;
    return (a + d * f + 360) % 360;
  }
  function positionAt(log, t) {
    const pts = log.points;
    if (t < pts[0].t || t > pts[pts.length - 1].t) return null;
    let lo = 0, hi = pts.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (pts[mid].t <= t) lo = mid; else hi = mid;
    }
    const a = pts[lo], b = pts[hi];
    if (b.t - a.t > MAX_GAP_MS) return null;
    const f = b.t === a.t ? 0 : (t - a.t) / (b.t - a.t);
    const lin = (x, y) => (x == null ? y : y == null ? x : x + (y - x) * f);
    return {
      lat: lin(a.lat, b.lat),
      lon: lin(a.lon, b.lon),
      alt: lin(a.alt, b.alt),
      gs: lin(a.gs, b.gs),
      track: lerpAngle(a.track, b.track, f),
    };
  }

  function makeAircraft(log, p) {
    return {
      hex: log.hex || 'tracklog',
      flight: log.tail || 'MY TRACK',
      lat: p.lat,
      lon: p.lon,
      // GPS altitude (ft MSL). Never 0, so "Hide ground aircraft" doesn't
      // hide your own airplane while it taxis.
      alt: p.alt != null ? Math.max(1, Math.round(p.alt)) : null,
      gs: p.gs != null ? Math.round(p.gs) : null,
      track: p.track != null ? Math.round(p.track) : null,
      category: 'A1',
      type: null,
      tracklog: true,
    };
  }

  /**
   * Returns new snapshots with the track log merged in: the same aircraft's
   * ADS-B entries (matched by ICAO hex from the tail number, or by callsign
   * = tail number) are removed, and the track log's interpolated position is
   * added at every snapshot time it covers. With no ADS-B snapshots at all,
   * builds a 2-second grid from the track log alone.
   */
  const GRID_MS = 2000;
  function mergeIntoSnapshots(snapshots, log) {
    const hex = (log.hex || '').toLowerCase();
    const tail = (log.tail || '').toUpperCase();
    const isSame = (ac) => (hex && ac.hex === hex) || (tail && (ac.flight || '').trim().toUpperCase() === tail);

    if (!snapshots || !snapshots.length) {
      const out = [];
      for (let t = Math.ceil(log.startMs / GRID_MS) * GRID_MS; t <= log.endMs; t += GRID_MS) {
        const p = positionAt(log, t);
        if (p) out.push({ t, ac: [makeAircraft(log, p)] });
      }
      return out;
    }

    return snapshots.map((snap) => {
      const ac = snap.ac.filter((a) => !isSame(a));
      const p = positionAt(log, snap.t);
      if (p) ac.push(makeAircraft(log, p));
      return { t: snap.t, ac };
    });
  }

  return { parseForeFlightCsv, nNumberToIcaoHex, mergeIntoSnapshots, positionAt };
})();

if (typeof module !== 'undefined') module.exports = Tracklog; // node tests
