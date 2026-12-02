// Fixes / waypoints on the ATSee map (BODRE, ZIMMR, ...), from the FAA's
// 28-day NASR data that _atsee_pipeline/build_fixes.py uploads to R2 next to
// the ADS-B tiles, one file per 1x1 degree cell:
//   <DATA_BASE_URL>/fixes/index.json             {"cycle", "cells": {"41_-74": 172, ...}}
//   <DATA_BASE_URL>/fixes/<lat>_<lon>.json.gz    {"fixes": [[id, lat, lon, use, charts], ...]}
// Only the cells around the visible map are loaded. Dots appear from
// FIX_MIN_ZOOM, names from FIX_LABEL_MIN_ZOOM (when not too many are in view).
//
// Self-contained: main.js only calls init() through a guarded hook, so
// removing this file's <script> tag (and the two checkboxes marked "Fixes" in
// index.html) turns it off.
const ATSeeFixes = (() => {
  const FIX_MIN_ZOOM = 9;
  const FIX_LABEL_MIN_ZOOM = 10;
  const MAX_LABELS = 700;          // more than this in view: dots only
  const COLOR = '#a5b4fc';

  let map = null;
  let enabled = false;            // "Fixes" checkbox, off by default
  let approachOnly = false;
  let index = null;                // Set of cell keys, once loaded
  let indexPromise = null;
  const cells = new Map();         // key -> array | Promise
  let layer = null;
  let canvas = null;
  const $ = (id) => document.getElementById(id);

  function baseUrl() {
    const base = (window.ATSEE_SITE && window.ATSEE_SITE.DATA_BASE_URL) || '';
    return `${base.replace(/\/+$/, '')}/fixes`;
  }

  // R2 serves .json.gz with Content-Encoding: gzip (plain JSON to fetch());
  // the local dev server serves the raw gzip bytes.
  async function fetchJson(url, noCache) {
    const res = await fetch(url, noCache ? { cache: 'no-cache' } : undefined);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    let bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
      bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    }
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  function loadIndex() {
    if (!indexPromise) {
      indexPromise = fetchJson(`${baseUrl()}/index.json`, true)
        .then((doc) => { index = new Set(Object.keys((doc && doc.cells) || {})); return index; })
        .catch((err) => {
          console.warn(`ATSee: fixes unavailable (${err.message})`);
          indexPromise = null;
          return null;
        });
    }
    return indexPromise;
  }

  function loadCell(key) {
    if (!cells.has(key)) {
      const p = fetchJson(`${baseUrl()}/${key}.json.gz`)
        .then((doc) => { const list = (doc && doc.fixes) || []; cells.set(key, list); return list; })
        .catch((err) => { console.warn(`ATSee: fixes cell ${key}: ${err.message}`); cells.delete(key); return []; });
      cells.set(key, p);
    }
    return cells.get(key);
  }

  function visibleCellKeys(bounds) {
    const keys = [];
    for (let la = Math.floor(bounds.getSouth()); la <= Math.floor(bounds.getNorth()); la++) {
      for (let lo = Math.floor(bounds.getWest()); lo <= Math.floor(bounds.getEast()); lo++) {
        keys.push(`${la}_${lo}`);
      }
    }
    return keys;
  }

  function symbolSvg(use) {
    // RNAV waypoint: four-point star (as on the charts); everything else: triangle
    return use === 'WP'
      ? '<svg viewBox="0 0 12 12" width="11" height="11"><path d="M6 0.5L7.3 4.7 11.5 6 7.3 7.3 6 11.5 4.7 7.3 0.5 6 4.7 4.7z" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>'
      : '<svg viewBox="0 0 12 12" width="10" height="10"><path d="M6 1.2L11 10.5H1z" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';
  }

  function clearLayer() {
    if (layer) { map.removeLayer(layer); layer = null; }
  }

  let renderToken = 0;
  async function render() {
    const token = ++renderToken;
    if (!map || !enabled || map.getZoom() < FIX_MIN_ZOOM) { clearLayer(); return; }
    const idx = index || await loadIndex();
    if (!idx || token !== renderToken) return;
    const bounds = map.getBounds().pad(0.1);
    const keys = visibleCellKeys(bounds).filter((k) => idx.has(k));
    const lists = await Promise.all(keys.map(loadCell));
    if (token !== renderToken) return;   // the view moved on meanwhile

    const inView = [];
    for (const list of lists) {
      for (const f of list) {
        if (approachOnly && !(f[4] || '').includes('I')) continue;
        if (bounds.contains([f[1], f[2]])) inView.push(f);
      }
    }
    const withLabels = map.getZoom() >= FIX_LABEL_MIN_ZOOM && inView.length <= MAX_LABELS;
    const group = L.layerGroup();
    for (const [id, lat, lon, use] of inView) {
      if (withLabels) {
        L.marker([lat, lon], {
          icon: L.divIcon({
            className: 'fix-label',
            html: `<span class="fix-symbol">${symbolSvg(use)}</span><span class="fix-name">${id}</span>`,
            iconSize: null,
          }),
          interactive: false,
          keyboard: false,
          zIndexOffset: -2000,     // under the aircraft
        }).addTo(group);
      } else {
        L.circleMarker([lat, lon], {
          renderer: canvas, radius: 2, weight: 1, color: COLOR, fillOpacity: 0.6, interactive: false,
        }).addTo(group);
      }
    }
    clearLayer();
    layer = group.addTo(map);
  }

  // Fixes within radiusNm of a point, nearest first: [{id, lat, lon, use, charts, distNm}].
  // Used by the approach chart alignment (js/approach-chart.js).
  async function near(lat, lon, radiusNm) {
    const idx = index || await loadIndex();
    if (!idx) return [];
    const dLat = radiusNm / 60;
    const dLon = radiusNm / (60 * Math.max(Math.cos(lat * Math.PI / 180), 0.1));
    const keys = [];
    for (let la = Math.floor(lat - dLat); la <= Math.floor(lat + dLat); la++) {
      for (let lo = Math.floor(lon - dLon); lo <= Math.floor(lon + dLon); lo++) {
        if (idx.has(`${la}_${lo}`)) keys.push(`${la}_${lo}`);
      }
    }
    const out = [];
    for (const list of await Promise.all(keys.map(loadCell))) {
      for (const [id, fLat, fLon, use, charts] of list) {
        const distNm = distanceNm(lat, lon, fLat, fLon);
        if (distNm <= radiusNm) out.push({ id, lat: fLat, lon: fLon, use, charts, distNm });
      }
    }
    return out.sort((a, b) => a.distNm - b.distNm);
  }

  function distanceNm(lat1, lon1, lat2, lon2) {
    const r = Math.PI / 180;
    const a = Math.sin((lat2 - lat1) * r / 2) ** 2
      + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin((lon2 - lon1) * r / 2) ** 2;
    return 2 * 3440.065 * Math.asin(Math.sqrt(a));
  }

  function init({ map: leafletMap }) {
    map = leafletMap;
    if (!map) return;
    canvas = L.canvas({ padding: 0.2 });
    const toggle = $('toggle-fixes');
    const approachToggle = $('toggle-fixes-approach');
    enabled = toggle.checked;
    approachOnly = approachToggle.checked;
    toggle.addEventListener('change', () => { enabled = toggle.checked; render(); });
    approachToggle.addEventListener('change', () => { approachOnly = approachToggle.checked; render(); });
    map.on('moveend zoomend', render);
    render();
  }

  return { init, near };
})();
