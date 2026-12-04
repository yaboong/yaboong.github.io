// Leaflet map wrapper: base-layer switching (FAA diagram image overlay vs.
// tile provider), aircraft marker lifecycle, and fading trails.

// Fixed reference-ring radii (NM) drawn around the airport, like a radar
// scope's range rings — gives an at-a-glance sense of scale regardless of
// the actual data radius that was logged/extracted.
const RANGE_RING_RADII_NM = [5, 10, 20, 30, 40, 50, 100];
const NM_TO_METERS = 1852;
const INGEST_COVERAGE_COLOR = '#ffb347'; // amber — distinct from range rings' blue
const HIGHLIGHT_GREEN_HEX = '#3bff00'; // matches --accent
const HIGHLIGHT_PINK_HEX = '#ff2ec0';  // matches --highlight-pink
const FLASH_MS = 3000;
// Plain-scroll zoom step — deliberately coarser than the +/- buttons'
// zoomDelta (0.25): a wheel notch is a much chunkier input than a single
// button click, so matching the button's step made plain scrolling feel
// like it needed far too many notches to get anywhere.
const ZOOM_STEP_FINE = 0.5;

// ---- Runway/taxiway overlay ------------------------------------------------
// © OpenStreetMap contributors, ODbL — https://www.openstreetmap.org/copyright.
// 1. Prebuilt: _atsee_pipeline/build_airport_features.py (monthly GitHub
//    Actions run) stores one file per large/medium CONUS airport next to the
//    ADS-B tiles: <DATA_BASE_URL>/airport-features/<ICAO>.json.gz, listed in
//    airport-features/index.json. This is the normal path — fast, and it
//    doesn't depend on the public Overpass servers being up.
// 2. Fallback, for airports not in the index (small fields) or if the
//    prebuilt file can't be read: ask Overpass from the browser, trying
//    several public servers in turn (the main one is often "at capacity"),
//    and cache the result in localStorage for 30 days.
const OVERPASS_URLS = [
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
// Big hubs (DEN, DFW, ORD, ATL, ...) spread runways/taxiways 3+ NM from the
// airport reference point — 2 NM cut their outer taxiways off.
const AIRPORT_FEATURES_QUERY_RADIUS_NM = 4;
const AIRPORT_FEATURES_TTL_MS = 30 * 24 * 3600 * 1000;
// A single-airport query normally answers in a few seconds; a server that
// hangs longer than this is overloaded, so move on to the next one.
const OVERPASS_PER_SERVER_TIMEOUT_MS = 12000;
// v2: earlier entries may hold empty/partial results from Overpass timeouts.
const AIRPORT_FEATURES_CACHE_PREFIX = 'atsee.airportFeatures.v2.';

// Drop the old v1 cache entries (many hold empty results from timeouts).
try {
  Object.keys(localStorage)
    .filter((k) => k.startsWith('atsee.airportFeatures.v1.'))
    .forEach((k) => localStorage.removeItem(k));
} catch (e) { /* storage disabled */ }

function readAirportFeaturesCache(icao) {
  try {
    const raw = localStorage.getItem(AIRPORT_FEATURES_CACHE_PREFIX + icao);
    return raw ? JSON.parse(raw) : null; // { fetchedAt, runway: geojson, taxiway: geojson }
  } catch (e) {
    return null;
  }
}

function writeAirportFeaturesCache(icao, entry) {
  try {
    localStorage.setItem(AIRPORT_FEATURES_CACHE_PREFIX + icao, JSON.stringify(entry));
  } catch (e) {
    // storage full/disabled — just skip caching
  }
}

function airportFeaturesBaseUrl() {
  const base = (window.ATSEE_SITE && window.ATSEE_SITE.DATA_BASE_URL) || '';
  return `${base.replace(/\/+$/, '')}/airport-features`;
}

// R2 serves the .json.gz files with Content-Encoding: gzip, so fetch() hands
// back plain JSON; a host serving the raw gzip bytes (the local dev server)
// is handled by checking the gzip magic number.
async function fetchMaybeGzipJson(url, { noCache = false } = {}) {
  const res = await fetch(url, noCache ? { cache: 'no-cache' } : undefined);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  let bytes = buf;
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

let prebuiltIndexPromise = null;
function loadPrebuiltAirportIndex() {
  if (!prebuiltIndexPromise) {
    // no-cache: revalidate every time (a cheap 304 when unchanged), so a
    // freshly uploaded index is seen right away instead of after an hour.
    prebuiltIndexPromise = fetchMaybeGzipJson(`${airportFeaturesBaseUrl()}/index.json`, { noCache: true })
      .then((doc) => (doc && doc.airports) || {})
      .catch((err) => {
        console.warn(`ATSee: prebuilt airport features index unavailable (${err.message})`);
        prebuiltIndexPromise = null; // try again on the next airport lookup
        return {};
      });
  }
  return prebuiltIndexPromise;
}

async function fetchPrebuiltAirportFeatures(code) {
  const index = await loadPrebuiltAirportIndex();
  if (!index[code]) return null;
  const doc = await fetchMaybeGzipJson(`${airportFeaturesBaseUrl()}/${code}.json.gz`);
  return { runway: doc.runway, taxiway: doc.taxiway };
}

async function fetchOverpassOnce(url, query) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), OVERPASS_PER_SERVER_TIMEOUT_MS);
  try {
    const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: query }), signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    // A busy Overpass server can answer 200 with a "runtime error" remark and
    // no (or partial) elements — treat that as a failure, not as "no taxiways".
    if (data.remark && /error|timed out/i.test(data.remark)) throw new Error(data.remark);
    return data;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function fetchOverpassAirportFeatures(lat, lon) {
  const dLat = (AIRPORT_FEATURES_QUERY_RADIUS_NM * NM_TO_METERS) / 111320;
  const dLon = dLat / Math.cos(lat * Math.PI / 180);
  const bbox = `${lat - dLat},${lon - dLon},${lat + dLat},${lon + dLon}`;
  const query = `[out:json][timeout:25];
(
  way["aeroway"="runway"](${bbox});
  way["aeroway"="taxiway"](${bbox});
);
out geom;`;

  let data = null;
  const errors = [];
  for (const url of OVERPASS_URLS) {
    try {
      data = await fetchOverpassOnce(url, query);
      break;
    } catch (err) {
      errors.push(`${new URL(url).host}: ${err.name === 'AbortError' ? 'timeout' : err.message}`);
    }
  }
  if (!data) throw new Error(`all Overpass servers failed (${errors.join('; ')})`);

  const collections = {
    runway: { type: 'FeatureCollection', features: [] },
    taxiway: { type: 'FeatureCollection', features: [] },
  };
  for (const elm of data.elements || []) {
    const kind = elm.tags && elm.tags.aeroway;
    if (elm.type !== 'way' || !collections[kind] || !Array.isArray(elm.geometry) || elm.geometry.length < 2) continue;
    collections[kind].features.push({
      type: 'Feature',
      properties: { ref: elm.tags.ref, osmId: elm.id },
      geometry: { type: 'LineString', coordinates: elm.geometry.map((pt) => [pt.lon, pt.lat]) },
    });
  }
  return collections;
}

async function fetchAirportFeatures(icao) {
  const code = (icao || '').trim().toUpperCase();
  const airport = findAirportByIcao(code);
  if (!airport) throw new Error(`ICAO "${code}" not found in the bundled airport dataset`);

  try {
    const prebuilt = await fetchPrebuiltAirportFeatures(code);
    if (prebuilt) {
      return { runway: { geojson: prebuilt.runway, source: 'prebuilt' }, taxiway: { geojson: prebuilt.taxiway, source: 'prebuilt' } };
    }
  } catch (err) {
    console.warn(`ATSee: prebuilt airport features for ${code} unavailable (${err.message}); trying Overpass`);
  }

  const cached = readAirportFeaturesCache(code);
  if (cached && Date.now() - cached.fetchedAt < AIRPORT_FEATURES_TTL_MS) {
    return { runway: { geojson: cached.runway, source: 'cache' }, taxiway: { geojson: cached.taxiway, source: 'cache' } };
  }
  try {
    const fresh = await fetchOverpassAirportFeatures(airport.lat, airport.lon);
    // Only cache a result that has runways — an empty one is more likely a
    // hiccup (or missing map data) than a fact worth remembering for 30 days.
    if (fresh.runway.features.length) {
      writeAirportFeaturesCache(code, { fetchedAt: Date.now(), runway: fresh.runway, taxiway: fresh.taxiway });
    }
    return { runway: { geojson: fresh.runway, source: 'live' }, taxiway: { geojson: fresh.taxiway, source: 'live' } };
  } catch (err) {
    if (cached) {
      return { runway: { geojson: cached.runway, source: 'stale-cache' }, taxiway: { geojson: cached.taxiway, source: 'stale-cache' } };
    }
    throw err;
  }
}

// Runway end numbers. OSM tags a runway way with ref "06/24", "4R/22L", ...
// but the way's drawing direction says nothing about which end is which, and
// one runway is sometimes split into several ways sharing a ref. So: gather
// every way with the same ref, take the two endpoints farthest apart as the
// runway's ends, and work out which end is "06" from the bearing — traffic on
// runway 06 rolls toward ~060°, so its number sits at the end it starts from.
// Comparing a true bearing with a magnetic designator is fine here: CONUS
// variation (under ~20°) is far smaller than the 180° between the two ends.
// Each number is nudged a little past its end so it doesn't sit on the line.
const RUNWAY_LABEL_OFFSET_M = 120;
const RUNWAY_LABEL_MIN_ZOOM = 13; // below this a big airport's numbers pile up on each other
const TAXIWAY_LABEL_MIN_ZOOM = 14; // taxiway letters are denser still

function runwayHeadingDeg(designator) {
  const m = /^(\d{1,2})/.exec(designator);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  return n >= 1 && n <= 36 ? (n * 10) % 360 : null;
}

function bearingDeg(lat1, lon1, lat2, lon2) {
  const toRad = Math.PI / 180;
  const y = Math.sin((lon2 - lon1) * toRad) * Math.cos(lat2 * toRad);
  const x = Math.cos(lat1 * toRad) * Math.sin(lat2 * toRad)
    - Math.sin(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.cos((lon2 - lon1) * toRad);
  return (Math.atan2(y, x) / toRad + 360) % 360;
}

function angleDiffDeg(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

function buildRunwayEndLabels(runwayFc) {
  const byRef = new Map();
  for (const f of (runwayFc && runwayFc.features) || []) {
    const ref = (f.properties && f.properties.ref || '').replace(/\s+/g, '');
    const coords = f.geometry && f.geometry.coordinates;
    if (!ref.includes('/') || !Array.isArray(coords) || coords.length < 2) continue;
    if (!byRef.has(ref)) byRef.set(ref, []);
    byRef.get(ref).push(coords[0], coords[coords.length - 1]);
  }
  const labels = [];
  for (const [ref, ends] of byRef) {
    const [d1, d2] = ref.split('/');
    const h1 = runwayHeadingDeg(d1);
    const h2 = runwayHeadingDeg(d2 || '');
    // Skip refs that aren't a real reciprocal pair (helipads, typos like "14/38").
    if (h1 == null || h2 == null || angleDiffDeg(h1 + 180, h2) > 20) continue;
    // Farthest-apart pair of way endpoints = the runway's two ends.
    let a = ends[0], b = ends[1], best = -1;
    for (let i = 0; i < ends.length; i++) {
      for (let j = i + 1; j < ends.length; j++) {
        const dx = (ends[i][0] - ends[j][0]) * Math.cos(ends[i][1] * Math.PI / 180);
        const dy = ends[i][1] - ends[j][1];
        const dist = dx * dx + dy * dy;
        if (dist > best) { best = dist; a = ends[i]; b = ends[j]; }
      }
    }
    if (best <= 0) continue;
    const brgAB = bearingDeg(a[1], a[0], b[1], b[0]);
    // Rolling a->b means a is d1's end; otherwise b is.
    const [end1, end2] = angleDiffDeg(brgAB, h1) <= angleDiffDeg(brgAB, h1 + 180) ? [a, b] : [b, a];
    const push = (end, other, text) => {
      // Step RUNWAY_LABEL_OFFSET_M beyond `end`, away from `other`.
      const len = Math.sqrt(best); // degrees (lon scaled), same metric as above
      const ux = (end[0] - other[0]) * Math.cos(end[1] * Math.PI / 180) / len;
      const uy = (end[1] - other[1]) / len;
      const stepDeg = RUNWAY_LABEL_OFFSET_M / 111320;
      labels.push({
        text,
        lat: end[1] + uy * stepDeg,
        lon: end[0] + (ux * stepDeg) / Math.cos(end[1] * Math.PI / 180),
      });
    };
    push(end1, end2, d1);
    push(end2, end1, d2);
  }
  return labels;
}

// One label per distinct taxiway `ref` (e.g. "A", "B1") — skips any
// feature OSM has no ref tag for, rather than trying to label every
// segment. A single real-world taxiway is usually split into several
// separate OSM ways as it curves/branches, all sharing the same ref;
// labeling every one of them would stack duplicate signs on top of each
// other, so only the longest segment per ref gets a label (a reasonable
// stand-in for "pick a representative point along it" without needing to
// stitch the ways back into one line).
function buildTaxiwaySignPositions(geojson) {
  if (!geojson || !Array.isArray(geojson.features)) return [];
  const longestByRef = new Map(); // ref -> { length, lat, lon }
  for (const f of geojson.features) {
    const ref = f.properties && f.properties.ref;
    const coords = f.geometry && f.geometry.coordinates;
    if (!ref || !Array.isArray(coords) || coords.length < 2) continue;

    let length = 0;
    for (let i = 1; i < coords.length; i++) {
      const dLon = coords[i][0] - coords[i - 1][0];
      const dLat = coords[i][1] - coords[i - 1][1];
      length += Math.sqrt(dLon * dLon + dLat * dLat);
    }
    const existing = longestByRef.get(ref);
    if (existing && existing.length >= length) continue;

    const mid = coords[Math.floor(coords.length / 2)]; // [lon, lat]
    longestByRef.set(ref, { length, lat: mid[1], lon: mid[0] });
  }
  return Array.from(longestByRef, ([ref, pos]) => ({ ref, lat: pos.lat, lon: pos.lon }));
}

class MapView {
  constructor(elId, constants) {
    this.constants = constants;
    // zoomSnap is one global setting Leaflet applies to *every* zoom
    // change regardless of input (it rounds the result in _limitZoom) —
    // there's no built-in way to give buttons a different step size than
    // the scroll wheel. So: zoomSnap is off (0) so zoomDelta (0.25)
    // actually sticks instead of being rounded back to the nearest whole
    // level every time — that's the fine step for the +/- buttons (the
    // plain scroll wheel below uses its own, coarser ZOOM_STEP_FINE).
    // Leaflet's built-in wheel handler is disabled in favor of a custom
    // one that also adds a coarse (whole-level) step on Shift+scroll, and
    // always zooms around the map's current center rather than the
    // cursor position.
    this.map = L.map(elId, {
      zoomControl: false,
      attributionControl: false,
      zoomSnap: 0,
      zoomDelta: 0.25,
      scrollWheelZoom: false,
      // Leaflet's own arrow-key panning would otherwise steal Left/Right
      // (and stop them from bubbling to the global keydown handler in
      // main.js) whenever the map has focus — arrow keys are needed
      // everywhere for the 3s audio skip, and panning the map with them
      // isn't a feature this app uses.
      keyboard: false,
    });
    this.map.getContainer().addEventListener('wheel', (e) => {
      e.preventDefault();
      // Holding Shift makes some browsers/trackpads remap the wheel's
      // vertical motion onto deltaX instead of deltaY — their usual
      // "Shift = scroll horizontally" convention kicking in — which left
      // deltaY near 0 and dir stuck on the same sign regardless of scroll
      // direction (Shift+up and Shift+down both zoomed the same way).
      // Reading whichever axis actually moved sidesteps that.
      const rawDelta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      const dir = rawDelta < 0 ? 1 : -1;
      // Plain scroll: fine step (ZOOM_STEP_FINE). Shift+scroll: coarse, a
      // full level at a time — jumps to the next/previous whole level
      // from wherever the fine zooming left it, same as the old
      // always-coarse wheel behavior. setZoomAround (not setZoom) zooms
      // toward the cursor position rather than keeping the map's current
      // center fixed — reverted back to this after adding the 1/2/3 view
      // slots (see main.js), which now cover the "jump back to a known
      // framing" need that center-anchored zooming was standing in for.
      const targetZoom = e.shiftKey
        ? Math.round(this.map.getZoom()) + dir
        : this.map.getZoom() + dir * ZOOM_STEP_FINE;
      this.map.setZoomAround(this.map.mouseEventToLatLng(e), targetZoom);
    });
    L.control.zoom({ position: 'bottomright' }).addTo(this.map);
    this.onZoomChange = null; // set by main.js — called with the current zoom level on every change, however triggered (wheel, +/-, drag, setZoom)
    this.map.on('zoom', () => { if (this.onZoomChange) this.onZoomChange(this.map.getZoom()); });
    this.map.on('zoomend', () => this._updateLabelZoomClasses());
    this.baseLayer = null;
    this.markers = new Map();   // hex -> L.marker
    this.trailLayers = new Map(); // hex -> L.layerGroup of polyline segments
    this.showLabels = true;
    this.showTrails = true;
    this.highlightGroups = { green: [], pink: [] }; // two independent highlight sets, e.g. "far" vs. "close" traffic
    this.subtitleFlagTerms = { inHighlight: [], trafficAlert: [] }; // currently-live "Flash callsign" terms (main.js) — see setSubtitleFlagTerms
    this.labelFields = { callsign: true, altitude: true, gs: false, type: false }; // matches the Settings > Label checkboxes' default checked state in index.html
    this.declutterNonHighlighted = false; // when on (+ a highlight is active), non-highlighted aircraft drop to callsign-only
    this.dimNonHighlighted = false; // when on (+ a highlight is active), non-highlighted icons/labels/trails fade — off by default: highlighting emphasizes the match, it doesn't gray out everyone else
    this.onAircraftContextMenu = null; // set by main.js — called with the aircraft's last-known data on right-click
    this.flashingHexes = new Set(); // brief attention-flash on click/pill-text-click, not a highlight-state change
    this._flashTimeout = null;

    this.airportMarkers = new Map(); // icao -> L.marker, every pin currently plotted (searched airport + nearby)
    this.rangeRingsLayer = null;
    this.showAirportMarker = true;
    this.showRangeRings = true;
    this.hideOtherAirports = true; // matches the unchecked-by-default "Nearby airports" checkbox (public fields only when on — see main.js isMajorEnoughForNearbyPin)
    this._airportLat = null;  // the *searched* airport only — range rings are always centered here
    this._airportLon = null;

    this.runwayLayer = null;
    this.runwayLabelsLayer = null;
    this.extraRunwayLayer = null;
    this._extraRunwayData = new Map(); // icao -> runway GeoJSON, for the extra (non-primary) airports
    this._extraRunwayRequestId = 0;
    this.showRunways = true;
    this.showRunwayLabels = true; // sub-toggle of showRunways — runway end numbers
    this._runwayData = null; // GeoJSON for the current airport, once fetched — see loadAirportFeaturesFor

    this.taxiwayLayer = null;
    this.taxiwaySignsLayer = null;
    this.showTaxiways = true; // on by default — at the default (zoomed-out) view they're just faint lines, and their letters only appear once zoomed in
    this.showTaxiwaySigns = true; // letters always come with the Taxiways toggle (one checkbox); hidden when zoomed out, see _updateLabelZoomClasses
    this._taxiwayData = null;

    this._runwayRequestId = 0; // guards a slow fetch response from a since-superseded airport lookup landing late (shared by both runway and taxiway loads, which fetch together)

    this.ingestCoverageLayer = null;
    this.showIngestCoverage = false; // off by default — the coverage box is clutter until asked for
    this._dataCoverageRegion = null; // {latMin, latMax, lonMin, lonMax} — set once via setDataCoverageRegion, independent of the *searched* airport
  }

  // Wrappers so callers (main.js's Settings > Map zoom input) don't reach
  // into this.map directly — matches every other MapView getter/setter.
  getZoom() { return this.map.getZoom(); }
  setZoom(zoom) { this.map.setZoom(zoom); }
  getCenter() { const c = this.map.getCenter(); return { lat: c.lat, lon: c.lng }; }

  // Call after #map's own box (its CSS `right`) changes size — sidebar
  // hamburger toggle, presentation mode — so Leaflet recomputes its
  // container size. Leaflet's default pan:true keeps the container's
  // unaffected (left) edge geographically anchored, which is exactly why
  // this makes the visible center differ between sidebar shown/hidden
  // instead of silently keeping the old (now off-center) one.
  invalidateSize() { this.map.invalidateSize(); }

  setAirportView(lat, lon, zoom, options) {
    this.map.setView([lat, lon], zoom || this.constants.DEFAULT_ZOOM, options);
  }

  // Smooth move for saved views: Leaflet's flyTo pans and zooms together
  // along one curve (zooming out a little on long moves), where setView
  // jumps outright whenever the zoom changes by more than a few levels or
  // the target is off screen. Fires 'moveend' at the end like setView.
  flyToView(lat, lon, zoom, durationSec) {
    this.map.flyTo([lat, lon], zoom || this.constants.DEFAULT_ZOOM, { duration: durationSec || 1 });
  }

  // Fires cb once the current pan/zoom transition actually settles —
  // 'moveend' covers both animated and instant setView calls. main.js's
  // gotoViewSlot uses this to apply a saved view's icon/label sizes only
  // *after* an animated setAirportView finishes, since Leaflet fires
  // 'zoom' (and so the zoom-tiered auto-size) repeatedly mid-animation,
  // not just once at the end.
  onceViewSettled(cb) {
    this.map.once('moveend', cb);
  }

  /** Sets the searched airport's position — drives the range rings only
   * (pins themselves come from setAirportPins, which includes this one
   * plus everything else within radius). */
  setAirportCenter(lat, lon) {
    this._airportLat = lat;
    this._airportLon = lon;
    this._redrawRangeRings();
  }

  /** Replaces every airport pin on the map. `list`: [{icao, name, lat,
   * lon, country, isoRegion}, ...] — typically the searched airport plus
   * everything within some radius of it. `primaryIcao` (the one actually
   * searched for) gets a distinct pink pin so it stands out from the
   * rest. Each pin is click-to-reveal (Leaflet popup: click opens
   * name/state, click elsewhere or on another pin closes it — no custom
   * show/hide logic needed). */
  setAirportPins(list, primaryIcao, extraIcaos = []) {
    for (const m of this.airportMarkers.values()) this.map.removeLayer(m);
    this.airportMarkers.clear();

    for (const ap of list) {
      // Extra airports typed after the primary one get the same pink pin and
      // stay visible even with "Nearby airports" off.
      const isPrimary = ap.icao === primaryIcao || extraIcaos.includes(ap.icao);
      const marker = L.marker([ap.lat, ap.lon], {
        icon: makeAirportDivIcon(this.constants.AIRPORT_ICON_SIZE_PX, isPrimary),
        zIndexOffset: isPrimary ? -900 : -1000, // primary sits just above the rest when pins overlap
      });
      marker._isPrimaryAirport = isPrimary;
      marker.bindPopup(this._buildAirportPopupHtml(ap));
      // ICAO code under the pin; hidden via CSS when "Airport codes" is off.
      marker.bindTooltip(ap.icao, {
        permanent: true, direction: 'bottom', offset: [0, 2], className: 'airport-code-label', interactive: false,
      });
      this.airportMarkers.set(ap.icao, marker);
    }
    this._applyAirportPinVisibility();
  }

  _buildAirportPopupHtml(ap) {
    const state = regionCode(ap.isoRegion);
    const place = [state, ap.country].filter(Boolean).join(', ');
    return `<div class="airport-popup"><strong>${ap.icao}</strong> — ${ap.name}${place ? `<br>${place}` : ''}</div>`;
  }

  setAirportCodesVisible(visible) {
    this.map.getContainer().classList.toggle('airport-codes-hidden', !visible);
  }

  setAirportMarkerVisible(visible) {
    this.showAirportMarker = visible;
    this._applyAirportPinVisibility();
  }

  // "Hide others": only the primary (pink, searched-for) pin stays
  // visible — every other nearby airport's pin is hidden, without
  // discarding them (still there, just not on the map, so toggling this
  // back off doesn't need a re-query).
  setHideOtherAirports(hide) {
    this.hideOtherAirports = hide;
    this._applyAirportPinVisibility();
  }

  _applyAirportPinVisibility() {
    for (const m of this.airportMarkers.values()) {
      const shouldShow = this.showAirportMarker && (m._isPrimaryAirport || !this.hideOtherAirports);
      if (shouldShow && !this.map.hasLayer(m)) m.addTo(this.map);
      if (!shouldShow && this.map.hasLayer(m)) this.map.removeLayer(m);
    }
  }

  /** Draws (or, with null, clears) one aircraft's whole flight path:
   * an array of [[lat, lon], ...] segments (split where its track has gaps). */
  setSelectedPath(segments) {
    if (this.selectedPathLayer) {
      this.map.removeLayer(this.selectedPathLayer);
      this.selectedPathLayer = null;
    }
    if (segments && segments.length) {
      this.selectedPathLayer = L.polyline(segments, {
        color: '#fefb53', weight: 2.5, opacity: 0.9, interactive: false,
      }).addTo(this.map);
    }
  }

  /** Track-log breadcrumb: the route flown up to "now" (null clears it). */
  setTracklogBreadcrumb(latlngs) {
    if (!latlngs || latlngs.length < 2) {
      if (this.breadcrumbLayer) { this.map.removeLayer(this.breadcrumbLayer); this.breadcrumbLayer = null; }
      return;
    }
    if (!this.breadcrumbLayer) {
      this.breadcrumbLayer = L.polyline(latlngs, {
        color: '#74f9fd', weight: 3, opacity: 0.85, interactive: false,
      }).addTo(this.map);
    } else {
      this.breadcrumbLayer.setLatLngs(latlngs);
    }
  }

  setRangeRingsVisible(visible) {
    this.showRangeRings = visible;
    this._redrawRangeRings();
  }

  // Fetches and shows the current airport's runways + taxiways
  // (fetchAirportFeatures above — prebuilt file, else Overpass). Best-
  // effort only — any failure (network, timeout, malformed response, zero
  // results) just leaves no overlay for this airport; never surfaced as an
  // error, since this is a nice-to-have overlay, not core functionality.
  // Not awaited by callers (fire-and-forget), same as loadWaveform() in
  // main.js — the rest of the app doesn't wait on this.
  async loadAirportFeaturesFor(icao) {
    this._runwayData = null;
    this._taxiwayData = null;
    this._applyRunwayVisibility(); // clear whatever the previous airport had while the new one loads
    this._applyTaxiwayVisibility();
    if (!icao) return;

    const requestId = ++this._runwayRequestId;
    try {
      const result = await fetchAirportFeatures(icao);
      if (requestId !== this._runwayRequestId) return; // superseded by a newer airport lookup while this was in flight
      this._runwayData = result.runway && result.runway.geojson;
      this._taxiwayData = result.taxiway && result.taxiway.geojson;
      this._applyRunwayVisibility();
      this._applyTaxiwayVisibility();
    } catch (err) {
      console.warn(`ATSee: airport features fetch failed for ${icao} (${err.message})`);
    }
  }

  // Extra airports typed after the primary one: runway centerlines only (no
  // numbers, no taxiways), shown/hidden with the same Runways checkbox.
  async loadExtraAirportRunways(icaos) {
    const requestId = ++this._extraRunwayRequestId;
    const wanted = new Set(icaos || []);
    for (const code of [...this._extraRunwayData.keys()]) {
      if (!wanted.has(code)) this._extraRunwayData.delete(code);
    }
    this._applyExtraRunwayVisibility();
    await Promise.all([...wanted].filter((code) => !this._extraRunwayData.has(code)).map(async (code) => {
      try {
        const result = await fetchAirportFeatures(code);
        if (requestId !== this._extraRunwayRequestId) return; // a newer airport list since
        if (result.runway && result.runway.geojson) this._extraRunwayData.set(code, result.runway.geojson);
        this._applyExtraRunwayVisibility();
      } catch (err) {
        console.warn(`ATSee: runway fetch failed for ${code} (${err.message})`);
      }
    }));
  }

  _applyExtraRunwayVisibility() {
    if (this.extraRunwayLayer) {
      this.map.removeLayer(this.extraRunwayLayer);
      this.extraRunwayLayer = null;
    }
    if (!this.showRunways || !this._extraRunwayData.size) return;
    const group = L.layerGroup();
    for (const fc of this._extraRunwayData.values()) {
      L.geoJSON(fc, { style: { color: '#f5f5f5', weight: 4, opacity: 0.9 }, interactive: false }).addTo(group);
    }
    this.extraRunwayLayer = group.addTo(this.map);
    this._restackRunwayTaxiway();
  }

  setRunwaysVisible(visible) {
    this.showRunways = visible;
    this._applyRunwayVisibility();
    this._applyExtraRunwayVisibility();
  }

  setRunwayLabelsVisible(visible) {
    this.showRunwayLabels = visible;
    this._applyRunwayVisibility();
  }

  setTaxiwaysVisible(visible) {
    this.showTaxiways = visible;
    this._applyTaxiwayVisibility();
  }

  setTaxiwaySignsVisible(visible) {
    this.showTaxiwaySigns = visible;
    this._applyTaxiwayVisibility();
  }

  // Keeps runway centerlines visually above taxiway centerlines whenever
  // either layer is (re)added, regardless of which one was toggled/loaded
  // last — both still sit under aircraft/trails via bringToBack.
  _restackRunwayTaxiway() {
    if (this.runwayLayer) this.runwayLayer.bringToBack();
    if (this.extraRunwayLayer) this.extraRunwayLayer.eachLayer((l) => l.bringToBack());
    if (this.taxiwayLayer) this.taxiwayLayer.bringToBack();
  }

  _applyRunwayVisibility() {
    if (this.runwayLayer) {
      this.map.removeLayer(this.runwayLayer);
      this.runwayLayer = null;
    }
    if (this.runwayLabelsLayer) {
      this.map.removeLayer(this.runwayLabelsLayer);
      this.runwayLabelsLayer = null;
    }
    if (this.showRunways && this._runwayData) {
      this.runwayLayer = L.geoJSON(this._runwayData, {
        style: { color: '#f5f5f5', weight: 4, opacity: 0.9 },
        interactive: false,
      }).addTo(this.map);

      if (this.showRunwayLabels) {
        const group = L.layerGroup();
        for (const lbl of buildRunwayEndLabels(this._runwayData)) {
          L.marker([lbl.lat, lbl.lon], {
            icon: L.divIcon({ className: 'runway-label', html: lbl.text, iconSize: null }),
            interactive: false,
            keyboard: false,
          }).addTo(group);
        }
        this.runwayLabelsLayer = group.addTo(this.map);
      }
    }
    this._updateLabelZoomClasses();
    this._restackRunwayTaxiway();
  }

  // Hides runway numbers / taxiway letters (via CSS) when zoomed out so far
  // that a big airport's labels would pile up on top of each other.
  _updateLabelZoomClasses() {
    const el = this.map.getContainer();
    const zoom = this.map.getZoom();
    el.classList.toggle('runway-labels-hidden', zoom < RUNWAY_LABEL_MIN_ZOOM);
    el.classList.toggle('taxiway-labels-hidden', zoom < TAXIWAY_LABEL_MIN_ZOOM);
  }

  _applyTaxiwayVisibility() {
    if (this.taxiwayLayer) {
      this.map.removeLayer(this.taxiwayLayer);
      this.taxiwayLayer = null;
    }
    if (this.taxiwaySignsLayer) {
      this.map.removeLayer(this.taxiwaySignsLayer);
      this.taxiwaySignsLayer = null;
    }
    if (this.showTaxiways && this._taxiwayData) {
      this.taxiwayLayer = L.geoJSON(this._taxiwayData, {
        style: { color: '#f5f5f5', weight: 2, opacity: 0.5, dashArray: '4 4' },
        interactive: false,
      }).addTo(this.map);

      if (this.showTaxiwaySigns) {
        const signs = L.layerGroup();
        for (const sign of buildTaxiwaySignPositions(this._taxiwayData)) {
          L.marker([sign.lat, sign.lon], {
            icon: L.divIcon({ className: 'taxiway-sign', html: sign.ref, iconSize: [18, 14], iconAnchor: [9, 7] }),
            interactive: false,
          }).addTo(signs);
        }
        this.taxiwaySignsLayer = signs.addTo(this.map);
      }
    }
    this._updateLabelZoomClasses();
    this._restackRunwayTaxiway();
  }

  _redrawRangeRings() {
    if (this.rangeRingsLayer) {
      this.map.removeLayer(this.rangeRingsLayer);
      this.rangeRingsLayer = null;
    }
    if (!this.showRangeRings || this._airportLat == null) return;

    const group = L.layerGroup();
    for (const nm of RANGE_RING_RADII_NM) {
      L.circle([this._airportLat, this._airportLon], {
        radius: nm * NM_TO_METERS,
        color: '#8fb8ff',
        weight: 1,
        opacity: 0.35,
        fill: false,
        interactive: false,
      }).addTo(group);

      // Degrees latitude per meter is ~constant regardless of latitude,
      // so this places the label at the ring's true north point without
      // needing a great-circle projection.
      const labelLat = this._airportLat + (nm * NM_TO_METERS) / 111320;
      L.marker([labelLat, this._airportLon], {
        icon: L.divIcon({ className: 'range-ring-label', html: `${nm}NM`, iconSize: [36, 14], iconAnchor: [18, 7] }),
        interactive: false,
      }).addTo(group);
    }
    group.addTo(this.map);
    this.rangeRingsLayer = group;
  }

  // Shows what the traffic tiles actually cover: one fixed region box
  // (manifest.json's `region`, set in _atsee_pipeline/build_tiles.py). ATSee Web
  // replacement for the original's per-ingest-airport circles. Independent
  // of the *searched* airport/range rings above.
  setDataCoverageRegion(region) {
    this._dataCoverageRegion = region;
    this._redrawIngestCoverage();
  }

  setIngestCoverageVisible(visible) {
    this.showIngestCoverage = visible;
    this._redrawIngestCoverage();
  }

  _redrawIngestCoverage() {
    if (this.ingestCoverageLayer) {
      this.map.removeLayer(this.ingestCoverageLayer);
      this.ingestCoverageLayer = null;
    }
    const r = this._dataCoverageRegion;
    if (!this.showIngestCoverage || !r) return;

    this.ingestCoverageLayer = L.rectangle([[r.latMin, r.lonMin], [r.latMax, r.lonMax]], {
      color: INGEST_COVERAGE_COLOR,
      weight: 1,
      opacity: 0.6,
      dashArray: '4 4',
      fill: true,
      fillColor: INGEST_COVERAGE_COLOR,
      fillOpacity: 0.04,
      interactive: false,
    }).addTo(this.map);
  }

  setLabelFields(fields) {
    this.labelFields = fields;
    this._refreshAllLabels();
  }

  setDeclutterNonHighlighted(enabled) {
    this.declutterNonHighlighted = enabled;
    this._refreshAllLabels();
  }

  // Icon opacity + trail opacity update on the next render() pass (the
  // caller follows this with renderFrame()); nothing here needs an
  // immediate DOM patch the way label text does.
  setDimNonHighlighted(enabled) {
    this.dimNonHighlighted = enabled;
  }

  _refreshAllLabels() {
    for (const marker of this.markers.values()) {
      const el = marker.getElement();
      const labelEl = el && el.querySelector('.ac-label');
      if (labelEl && marker._acLastData) {
        const isHi = el.classList.contains('highlighted-green') || el.classList.contains('highlighted-pink');
        this._applyLabelText(labelEl, marker._acLastData, isHi);
      }
    }
  }

  setBaseLayer(baseLayerConfig) {
    if (this.baseLayer) {
      this.map.removeLayer(this.baseLayer);
      this.baseLayer = null;
    }
    if (!baseLayerConfig) return;

    if (baseLayerConfig.type === 'faa') {
      const bounds = baseLayerConfig.bounds; // [[south,west],[north,east]]
      this.baseLayer = L.imageOverlay(baseLayerConfig.imageUrl, bounds);
      this.baseLayer.addTo(this.map);
      this.map.fitBounds(bounds);
    } else if (baseLayerConfig.type === 'tile') {
      let url = baseLayerConfig.urlTemplate;
      if (baseLayerConfig.apiKey) {
        url = url.includes('{apiKey}')
          ? url.replace('{apiKey}', baseLayerConfig.apiKey)
          : url + (url.includes('?') ? '&' : '?') + 'api_key=' + encodeURIComponent(baseLayerConfig.apiKey);
      }
      // CARTO's basemap CDN serves from 4 subdomains (a-d); Leaflet
      // defaults to only 3 (a-c) unless told otherwise.
      this.baseLayer = L.tileLayer(url, { attribution: baseLayerConfig.attribution || '', subdomains: 'abcd', maxNativeZoom: 20, maxZoom: 22 });
      this.baseLayer.addTo(this.map);
    } else {
      console.warn('ATSee: unknown baseLayer.type', baseLayerConfig.type);
    }
  }

  setBaseLayerVisible(visible) {
    if (!this.baseLayer) return;
    if (visible && !this.map.hasLayer(this.baseLayer)) this.baseLayer.addTo(this.map);
    if (!visible && this.map.hasLayer(this.baseLayer)) this.map.removeLayer(this.baseLayer);
  }

  setLabelsVisible(visible) {
    this.showLabels = visible;
    for (const marker of this.markers.values()) {
      const el = marker.getElement();
      if (!el) continue;
      const label = el.querySelector('.ac-label');
      if (label) label.style.display = visible ? '' : 'none';
    }
  }

  setTrailsVisible(visible) {
    this.showTrails = visible;
    for (const group of this.trailLayers.values()) {
      if (visible && !this.map.hasLayer(group)) group.addTo(this.map);
      if (!visible && this.map.hasLayer(group)) this.map.removeLayer(group);
    }
  }

  /** Two independent term lists (each already a plain array of trimmed,
   * uppercased strings — main.js owns the pill state). Partial match per
   * term, same as before. If a term somehow ends up matching in both
   * groups, pink wins (it's the "closer/more urgent" color). */
  setHighlight(greenTerms, pinkTerms) {
    this.highlightGroups = { green: greenTerms || [], pink: pinkTerms || [] };
  }

  // "Flash callsign" terms currently live (main.js recomputes every
  // frame from which terms are mentioned in the active subtitle line) —
  // { inHighlight, trafficAlert }, two differently-matched groups, see
  // render()'s comment on each.
  setSubtitleFlagTerms(terms) {
    this.subtitleFlagTerms = {
      inHighlight: (terms && terms.inHighlight) || [],
      trafficAlert: (terms && terms.trafficAlert) || [],
    };
  }

  _matchColor(flight) {
    if (this.highlightGroups.pink.some((t) => flight.includes(t))) return 'pink';
    if (this.highlightGroups.green.some((t) => flight.includes(t))) return 'green';
    return null;
  }

  // Briefly (3s) blinks the given hexes without touching highlight state
  // — used both for "locate this pill on the map" (click pill text) and
  // "confirm this is the one" (click an already-highlighted aircraft).
  _flash(hexes) {
    for (const hex of hexes) this.flashingHexes.add(hex);
    this._refreshFlashClasses();
    clearTimeout(this._flashTimeout);
    this._flashTimeout = setTimeout(() => {
      this.flashingHexes.clear();
      this._refreshFlashClasses();
    }, FLASH_MS);
  }
  flashHex(hex) { this._flash([hex]); }
  flashTerm(term) {
    const t = (term || '').trim().toUpperCase();
    const hexes = [];
    for (const [hex, marker] of this.markers) {
      const flight = (marker._acLastData?.flight || '').trim().toUpperCase();
      if (flight.includes(t)) hexes.push(hex);
    }
    this._flash(hexes);
  }
  _refreshFlashClasses() {
    for (const [hex, marker] of this.markers) {
      const el = marker.getElement();
      if (!el) continue;
      const isFlashing = this.flashingHexes.has(hex);
      el.classList.toggle('flashing', isFlashing);
      const isHi = el.classList.contains('highlighted-green') || el.classList.contains('highlighted-pink');
      if (!isHi) {
        const svgEl = el.querySelector('.ac-plane-svg');
        const last = marker._acLastData;
        if (svgEl) svgEl.style.backgroundColor = isFlashing ? HIGHLIGHT_PINK_HEX : ((last && !last.tracklog && altitudeToColor(last.alt)) || '');
      }
    }
  }

  /** Main per-frame render: aircraft list (from resolveAircraftAt) + trails map. */
  render(aircraftList, trails) {
    const seenHex = new Set();
    const hasHighlight = this.highlightGroups.green.length > 0 || this.highlightGroups.pink.length > 0;

    // "Flash callsign" has two differently-matched term groups (see
    // setSubtitleFlagTerms):
    // - inHighlight: ATC's spoken *abbreviation* of a callsign ("258",
    //   not "DAL258"). Matched only against the already-curated
    //   Highlight callsign (green/pink) terms, not against every
    //   aircraft on screen — a highlight term H "resolves" the
    //   abbreviation when H itself contains it, and only a *highlighted*
    //   aircraft matching that H can blink from it. This can't collide
    //   with unrelated traffic the way scanning all aircraft could,
    //   since it never leaves the small, human-picked highlight set; if
    //   an abbreviation genuinely resolves to more than one highlighted
    //   callsign (ATC wouldn't normally abbreviate ambiguously, but if
    //   it happens) every one of them blinks — no special-casing needed,
    //   each aircraft is judged independently below.
    // - trafficAlert: a *full* callsign, matched with exact equality
    //   against the aircraft's own callsign — unambiguous by
    //   construction, so no per-frame collision bookkeeping is needed at
    //   all (a duplicate ADS-B track sharing the same real callsign
    //   correctly blinks both copies, which is the right call, not a
    //   false positive to suppress).
    const inHighlightTerms = this.subtitleFlagTerms.inHighlight
      .map((raw) => (raw || '').trim().toUpperCase()).filter(Boolean);
    const trafficAlertTerms = this.subtitleFlagTerms.trafficAlert
      .map((raw) => (raw || '').trim().toUpperCase()).filter(Boolean);
    const allHighlightTerms = [...this.highlightGroups.green, ...this.highlightGroups.pink]
      .map((h) => (h || '').trim().toUpperCase());

    for (const ac of aircraftList) {
      if (ac.lat == null || ac.lon == null) continue;
      seenHex.add(ac.hex);
      // Partial match: typing a fragment of a callsign (e.g. "123" or
      // "DAL") highlights any aircraft whose callsign contains it, so you
      // don't need the exact full callsign to find the one you're after.
      const flight = (ac.flight || '').trim().toUpperCase();
      const color = hasHighlight ? this._matchColor(flight) : null;
      this._updateAircraftMarker(ac, color, hasHighlight, flight, inHighlightTerms, trafficAlertTerms, allHighlightTerms);
    }

    // Remove markers for aircraft no longer present.
    for (const [hex, marker] of this.markers) {
      if (!seenHex.has(hex)) {
        this.map.removeLayer(marker);
        this.markers.delete(hex);
      }
    }

    this._renderTrails(trails, hasHighlight);
  }

  _updateAircraftMarker(ac, color, hasHighlight, flight, inHighlightTerms, trafficAlertTerms, allHighlightTerms) {
    const constants = this.constants;
    const isHighlighted = !!color;
    let marker = this.markers.get(ac.hex);

    if (!marker) {
      const iconFile = resolveAircraftIcon(ac.category, ac.type);
      // keyboard:false — Leaflet otherwise makes the icon tabindex="0"
      // focusable. Left-clicking it sets focus (no visible ring yet,
      // browsers only show :focus-visible once a keyboard event follows),
      // so the very next arrow-key press — the same key the app uses for
      // the audio -3/+3s skip — flips the browser into keyboard modality
      // and draws a focus outline right on the aircraft. Not focusable at
      // all means that can never happen.
      marker = L.marker([ac.lat, ac.lon], {
        icon: makeAircraftDivIcon(constants.ICON_SIZE_PX, iconFile),
        keyboard: false,
      });
      marker._acIconFile = iconFile;
      marker.addTo(this.map);
      this.markers.set(ac.hex, marker);
      // Click any aircraft -> flash it and hand it to main.js, which toggles
      // its full flight path (see setSelectedPath).
      marker.on('click', () => {
        this.flashHex(marker._acLastData.hex);
        if (this.onAircraftClick) this.onAircraftClick(marker._acLastData);
      });
      // Right-click -> hand off to main.js to add this callsign to the
      // green highlight group (Leaflet auto-suppresses the native browser
      // context menu here since a 'contextmenu' listener is registered).
      marker.on('contextmenu', () => {
        if (this.onAircraftContextMenu) this.onAircraftContextMenu(marker._acLastData);
      });
    } else {
      marker.setLatLng([ac.lat, ac.lon]);
    }

    const el = marker.getElement();
    if (!el) return;

    el.classList.toggle('highlighted-green', color === 'green');
    el.classList.toggle('highlighted-pink', color === 'pink');
    el.classList.toggle('muted', hasHighlight && !isHighlighted && this.dimNonHighlighted);
    el.classList.toggle('flashing', this.flashingHexes.has(ac.hex));
    el.classList.toggle('stale', ac.state === 'stale');
    el.classList.toggle('tracklog', !!ac.tracklog);
    // "Flash callsign" — see render()'s comment on the two term groups.
    // inHighlight only ever blinks an aircraft that's already
    // highlighted, and only via a highlight term that both matches this
    // aircraft AND itself contains the abbreviation — trafficAlert
    // blinks on exact callsign equality, no highlight requirement.
    const inHighlightFlagged = isHighlighted && inHighlightTerms.some((t) =>
      allHighlightTerms.some((h) => h.includes(t) && flight.includes(h))
    );
    const trafficAlertFlagged = trafficAlertTerms.includes(flight);
    const isFlagged = inHighlightFlagged || trafficAlertFlagged;
    el.classList.toggle('subtitle-flagged', isFlagged);
    // Highlighted aircraft must render above overlapping non-highlighted
    // ones so their label isn't hidden underneath — Leaflet stacks markers
    // by latitude by default, zIndexOffset overrides that per-marker.
    marker.setZIndexOffset(isHighlighted ? 1000 : 0);

    const planeEl = el.querySelector('.ac-plane');
    if (planeEl && !AIRCRAFT_ICON_NO_ROTATE.has(marker._acIconFile)) {
      const trackDeg = ac.track != null ? ac.track : 0;
      planeEl.style.transform = `rotate(${trackDeg}deg)`;
    }

    const svgEl = el.querySelector('.ac-plane-svg');
    if (svgEl) {
      const isFlashing = this.flashingHexes.has(ac.hex);
      // Highlighted and track-log aircraft take their color from CSS instead
      // of the altitude color.
      const altColor = !isHighlighted && !ac.tracklog ? altitudeToColor(ac.alt) : null;
      svgEl.style.backgroundColor = isFlashing && !isHighlighted ? HIGHLIGHT_PINK_HEX : (altColor || '');
    }

    marker._acLastData = ac;
    const labelEl = el.querySelector('.ac-label');
    if (labelEl) {
      this._applyLabelText(labelEl, ac, isHighlighted);
      labelEl.style.display = this.showLabels ? '' : 'none';
    }
  }

  // Callsign is opt-in same as altitude/GS/type now (see setLabelFields),
  // just on its own line above them — e.g. "2350ft / 90kts / PA28" below
  // "N32258". Two real DOM nodes (not one string with embedded HTML) so
  // untrusted flight/type text from a loaded log can never be
  // interpreted as markup.
  //
  // declutterNonHighlighted (set via the "Show details for highlighted
  // only" checkbox, itself only offered once a highlight is active):
  // when on, every aircraft *except* the highlighted one(s) drops straight
  // to callsign-only, regardless of which detail fields are checked —
  // this never forces callsign back on if the checkbox has it off, it
  // only ever suppresses the detail line. If no detail field is checked
  // in the first place there's nothing to suppress, so this naturally
  // has no visible effect either way.
  _applyLabelText(labelEl, ac, isHighlighted) {
    const callsignEl = labelEl.querySelector('.ac-label-callsign');
    const detailsEl = labelEl.querySelector('.ac-label-details');
    callsignEl.textContent = (ac.flight || '').trim() || '----';
    callsignEl.style.display = this.labelFields.callsign ? '' : 'none';

    const hasHighlight = this.highlightGroups.green.length > 0 || this.highlightGroups.pink.length > 0;
    const suppressDetails = this.declutterNonHighlighted && hasHighlight && !isHighlighted;
    const parts = [];
    if (!suppressDetails) {
      if (this.labelFields.altitude && ac.alt != null) parts.push(`${Math.round(ac.alt)}ft`);
      if (this.labelFields.gs && ac.gs != null) parts.push(`${Math.round(ac.gs)}kts`);
      if (this.labelFields.type && ac.type) parts.push(ac.type);
    }
    detailsEl.textContent = parts.join(' / ');
    detailsEl.style.display = parts.length ? '' : 'none';
  }

  _renderTrails(trails, hasHighlight) {
    const seenHex = new Set();
    if (this.showTrails) {
      for (const [hex, pts] of trails) {
        if (pts.length < 2) continue;
        seenHex.add(hex);
        this._drawTrail(hex, pts, hasHighlight);
      }
    }
    for (const [hex, group] of this.trailLayers) {
      if (!seenHex.has(hex)) {
        this.map.removeLayer(group);
        this.trailLayers.delete(hex);
      }
    }
  }

  _drawTrail(hex, pts, hasHighlight) {
    let group = this.trailLayers.get(hex);
    if (group) {
      this.map.removeLayer(group);
    }
    group = L.layerGroup();
    const hexColor = hasHighlight ? this._hexHighlightColor(hex) : null;
    const isHighlighted = !!hexColor;
    const shouldDim = hasHighlight && !isHighlighted && this.dimNonHighlighted;
    const baseColor = hexColor === 'pink' ? HIGHLIGHT_PINK_HEX : hexColor === 'green' ? HIGHLIGHT_GREEN_HEX : this.constants.NORMAL_COLOR;
    const n = pts.length;
    for (let i = 1; i < n; i++) {
      const age = i / n; // 0 = oldest, 1 = newest
      const opacity = shouldDim
        ? 0.08 + age * 0.12
        : 0.1 + age * 0.5;
      const seg = [[pts[i - 1].lat, pts[i - 1].lon], [pts[i].lat, pts[i].lon]];
      if (isHighlighted) {
        // hairline dark edge under the neon line, so it still shows on a light map
        L.polyline(seg, { color: '#000', weight: 4.2, opacity: opacity * 0.55, lineCap: 'butt', interactive: false }).addTo(group);
      }
      L.polyline(seg, {
        color: baseColor,
        weight: isHighlighted ? 3 : 2,
        opacity,
        lineCap: isHighlighted ? 'butt' : 'round',   // no darker beads where segments overlap
        interactive: false,
      }).addTo(group);
    }
    group.addTo(this.map);
    this.trailLayers.set(hex, group);
  }

  _hexHighlightColor(hex) {
    const marker = this.markers.get(hex);
    const el = marker && marker.getElement();
    if (!el) return null;
    if (el.classList.contains('highlighted-pink')) return 'pink';
    if (el.classList.contains('highlighted-green')) return 'green';
    return null;
  }
}
