// Traffic data access for the blog's ATSee page — the browser-side replacement for the
// original project's server.py /api/extract-traffic + db.py query_points().
//
// Instead of asking a Postgres/PostGIS server, the browser reads static
// tiles that _atsee_pipeline/build_tiles.py (GitHub Actions, daily) uploads to
// object storage:
//   <DATA_BASE_URL>/manifest.json                       available dates + coverage
//   <DATA_BASE_URL>/tiles/<date>/index.json             which tiles exist that date
//   <DATA_BASE_URL>/tiles/<date>/<HH>/<lat>_<lon>.json.gz   one UTC hour x 1x1 degree
// The spatial index the DB used to provide is the tile naming itself: a
// query only downloads the hour/cell files its radius + time window touch.
//
// buildSnapshots()/resampleHex() below are line-for-line ports of
// scripts/adsb_extract.py from the original project (same 2-second grid,
// same 45-second segment split, same Python rounding), so the snapshots
// handed to timesync.js are the same as what /api/extract-traffic returned.

const TrafficStore = (() => {
  const EARTH_RADIUS_NM = 3440.065;
  const NM_TO_METERS_TS = 1852.0;
  const GRID_INTERVAL_SEC = 2;
  const MAX_GAP_SEC = 45;
  const HOUR_MS = 3600 * 1000;
  const FETCH_CONCURRENCY = 8;

  const baseUrl = () => (window.ATSEE_SITE && window.ATSEE_SITE.DATA_BASE_URL || '').replace(/\/+$/, '');

  let manifestPromise = null;
  const indexCache = new Map(); // date -> Promise<index doc | null>

  // Tiles are stored gzip'd. R2 serves them with Content-Encoding: gzip, so
  // fetch() usually hands back plain JSON already — but a host that serves
  // the raw .gz bytes (e.g. the local dev server) is handled too, by
  // checking for the gzip magic number.
  async function fetchJson(url, { noCache = false } = {}) {
    const res = await fetch(url, noCache ? { cache: 'no-cache' } : undefined);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    const buf = new Uint8Array(await res.arrayBuffer());
    let bytes = buf;
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
      const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
      bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    }
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  function getManifest({ refresh = false } = {}) {
    if (!manifestPromise || refresh) {
      manifestPromise = fetchJson(`${baseUrl()}/manifest.json`, { noCache: true }).catch((err) => {
        manifestPromise = null; // let the next call retry
        throw err;
      });
    }
    return manifestPromise;
  }

  // A date can be rebuilt in place (e.g. a forced re-run), so the index is
  // revalidated rather than reused for the whole page session: kept in
  // memory for INDEX_TTL_MS, then fetched again with no-cache (a cheap 304
  // when unchanged).
  const INDEX_TTL_MS = 60 * 1000;
  function getDateIndex(date) {
    const hit = indexCache.get(date);
    if (!hit || Date.now() - hit.at > INDEX_TTL_MS) {
      const p = fetchJson(`${baseUrl()}/tiles/${date}/index.json`, { noCache: true }).catch((err) => {
        indexCache.delete(date);
        throw err;
      });
      indexCache.set(date, { at: Date.now(), p });
      return p;
    }
    return hit.p;
  }

  // ---- geometry (same formulas as the original Python) --------------------

  const toRad = (d) => d * Math.PI / 180;

  function haversineNm(lat1, lon1, lat2, lon2) {
    const p1 = toRad(lat1), p2 = toRad(lat2);
    const dphi = toRad(lat2 - lat1);
    const dlambda = toRad(lon2 - lon1);
    const a = Math.sin(dphi / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dlambda / 2) ** 2;
    return 2 * EARTH_RADIUS_NM * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  // Rectangle that circumscribes the radius circle (same formula as
  // ingest_points.py's _bbox_around) — used only to pick candidate tiles;
  // the exact circular cut happens per point afterwards.
  function bboxAround(lat, lon, radiusNm) {
    const dLat = (radiusNm * NM_TO_METERS_TS) / 111320;
    const dLon = dLat / Math.cos(toRad(lat));
    return { latMin: lat - dLat, latMax: lat + dLat, lonMin: lon - dLon, lonMax: lon + dLon };
  }

  function utcDateHour(absHour) {
    const d = new Date(absHour * HOUR_MS);
    const pad = (n) => String(n).padStart(2, '0');
    return {
      date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
      hh: pad(d.getUTCHours()),
    };
  }

  async function mapLimit(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    async function worker() {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i], i);
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
  }

  // ---- query: replacement for db.py query_points() -------------------------
  // Every point within radiusNm of (lat, lon), inside [startMs, endMs]
  // (inclusive), grouped per aircraft hex with the same per-point fields
  // query_points returned (t, lat, lon, alt, gs, track, flight, category,
  // type). onProgress(done, total) reports tile downloads.
  async function queryPoints(lat, lon, radiusNm, startMs, endMs, onProgress) {
    const box = bboxAround(lat, lon, radiusNm);
    const latCells = [], lonCells = [];
    for (let a = Math.floor(box.latMin); a <= Math.floor(box.latMax); a++) latCells.push(a);
    for (let o = Math.floor(box.lonMin); o <= Math.floor(box.lonMax); o++) lonCells.push(o);

    const jobs = [];
    const missingDates = new Set();
    for (let h = Math.floor(startMs / HOUR_MS); h <= Math.floor(endMs / HOUR_MS); h++) {
      const { date, hh } = utcDateHour(h);
      const index = await getDateIndex(date);
      if (!index) { missingDates.add(date); continue; }
      const present = new Set((index.tiles && index.tiles[hh]) || []);
      for (const a of latCells) {
        for (const o of lonCells) {
          const key = `${a}_${o}`;
          // ?v=<build time>: tiles are cached for an hour, so a rebuilt date
          // would otherwise keep serving the old tile files from the browser
          // cache. A new build time = a new URL = fresh tiles.
          const v = index.builtAt ? `?v=${encodeURIComponent(index.builtAt)}` : '';
          if (present.has(key)) jobs.push(`${baseUrl()}/tiles/${date}/${hh}/${key}.json.gz${v}`);
        }
      }
    }

    let done = 0;
    if (onProgress) onProgress(0, jobs.length);
    const tiles = await mapLimit(jobs, FETCH_CONCURRENCY, async (url) => {
      const tile = await fetchJson(url);
      done++;
      if (onProgress) onProgress(done, jobs.length);
      return tile;
    });

    const perHex = new Map();
    let pointCount = 0;
    for (const tile of tiles) {
      if (!tile) continue;
      const hourStart = tile.hourStartMs;
      for (const [hex, flight0, cat0, type, pts] of tile.ac) {
        let flight = flight0, category = cat0;
        let list = null;
        for (const p of pts) {
          if (p.length > 6) { flight = p[6]; category = p[7]; }
          const t = hourStart + p[0];
          if (t < startMs || t > endMs) continue;
          if (haversineNm(lat, lon, p[1], p[2]) > radiusNm) continue;
          if (!list) {
            list = perHex.get(hex);
            if (!list) { list = []; perHex.set(hex, list); }
          }
          list.push({ t, lat: p[1], lon: p[2], alt: p[3], gs: p[4], track: p[5], flight, category, type });
          pointCount++;
        }
      }
    }
    return { perHex, pointCount, tileCount: jobs.length, missingDates: [...missingDates] };
  }

  // ---- resampling: port of scripts/adsb_extract.py --------------------------

  // Python's round(): halves go to the nearest even integer.
  function pyRound(x) {
    const f = Math.floor(x);
    const diff = x - f;
    if (diff > 0.5) return f + 1;
    if (diff < 0.5) return f;
    return f % 2 === 0 ? f : f + 1;
  }

  const lerp = (a, b, f) => a + (b - a) * f;
  function lerpAngleDeg(a, b, f) {
    const diff = (((b - a + 540) % 360) + 360) % 360 - 180;
    return (((a + diff * f + 360) % 360) + 360) % 360;
  }
  function blendNum(a, b, frac, angle = false) {
    if (a === null || a === undefined) return b;
    if (b === null || b === undefined) return a;
    return angle ? lerpAngleDeg(a, b, frac) : lerp(a, b, frac);
  }

  function resampleHex(points) {
    points = points.slice().sort((x, y) => x.t - y.t);
    const segments = [[points[0]]];
    for (let i = 1; i < points.length; i++) {
      const p = points[i];
      const seg = segments[segments.length - 1];
      if (p.t - seg[seg.length - 1].t > MAX_GAP_SEC * 1000) segments.push([p]);
      else seg.push(p);
    }

    const gridMs = GRID_INTERVAL_SEC * 1000;
    const out = [];
    for (const seg of segments) {
      if (seg.length === 1) {
        // Snap a lone point onto the shared grid (see adsb_extract.py).
        out.push([pyRound(seg[0].t / gridMs) * gridMs, seg[0]]);
        continue;
      }
      let j = 0;
      let tick = Math.ceil(seg[0].t / gridMs) * gridMs;
      const lastT = seg[seg.length - 1].t;
      while (tick <= lastT) {
        while (j + 2 < seg.length && seg[j + 1].t < tick) j++;
        const a = seg[j], b = seg[j + 1];
        const span = b.t - a.t;
        const frac = span <= 0 ? 0 : Math.max(0, Math.min(1, (tick - a.t) / span));
        out.push([pyRound(tick), {
          lat: lerp(a.lat, b.lat, frac),
          lon: lerp(a.lon, b.lon, frac),
          alt: blendNum(a.alt, b.alt, frac),
          gs: blendNum(a.gs, b.gs, frac),
          track: blendNum(a.track, b.track, frac, true),
          flight: b.flight || a.flight,
          category: b.category || a.category,
          type: a.type || b.type,
        }]);
        tick += gridMs;
      }
    }
    return out;
  }

  function buildSnapshots(perHex, airportLat, airportLon, radiusNm) {
    const byTick = new Map();
    for (const [hex, points] of perHex) {
      for (const [t, f] of resampleHex(points)) {
        if (haversineNm(airportLat, airportLon, f.lat, f.lon) > radiusNm) continue;
        const ac = {
          hex, flight: f.flight, lat: f.lat, lon: f.lon, alt: f.alt, gs: f.gs,
          track: f.track, category: f.category, type: f.type,
        };
        let list = byTick.get(t);
        if (!list) { list = []; byTick.set(t, list); }
        list.push(ac);
      }
    }
    return [...byTick.keys()].sort((a, b) => a - b).map((t) => ({ t, ac: byTick.get(t) }));
  }

  // ---- one call = what POST /api/extract-traffic used to do ---------------
  async function extractTraffic({ airport, radiusNm, startMs, endMs, onProgress }) {
    const q = await queryPoints(airport.lat, airport.lon, radiusNm, startMs, endMs, onProgress);
    const snapshots = buildSnapshots(q.perHex, airport.lat, airport.lon, radiusNm);
    return {
      snapshots,
      aircraftCount: q.perHex.size,
      snapshotCount: snapshots.length,
      pointCount: q.pointCount,
      tileCount: q.tileCount,
      missingDates: q.missingDates,
    };
  }

  return { getManifest, getDateIndex, queryPoints, buildSnapshots, resampleHex, extractTraffic, haversineNm, pyRound };
})();

if (typeof module !== 'undefined') module.exports = TrafficStore; // node tests
