// Approach chart overlay for ATSee: drop an approach plate (PDF or image),
// click two or more fixes on it and name them, and the chart is laid over the
// map at the right place, scale and rotation, under the traffic.
//
// Alignment: each point pairs a spot on the chart image with a known position
// — a fix from the FAA data (js/fixes.js) or an airport from the bundled list
// (airports.js). Two points fix scale + rotation + position; more points are
// fitted by least squares and their misfit is shown, so a mis-click stands
// out. Only the plan view is drawn to scale; "Crop to plan view" hides the
// rest of the plate (header, profile, minimums). Insets and "not to scale"
// parts of the plan view won't line up.
//
// Several plates can be loaded in one session and switched with the Chart
// menu (one is shown at a time). The alignment is saved per file name, so
// loading the same plate again puts it straight back on the map.
//
// Self-contained: main.js only calls init() through a guarded hook; removing
// this file's <script> tag (and the HTML marked "Approach chart") turns it off.
const ATSeeApproachChart = (() => {
  const PDFJS_VERSION = '4.10.38';
  const PDFJS_BASE = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build`;
  const RENDER_WIDTH_PX = 1800;          // PDF page rendered this wide
  const NEARBY_RADIUS_NM = 60;           // names offered when naming a point
  const STORE_PREFIX = 'atsee.chartAlign.';
  const crs = L.CRS.EPSG3857;
  const $ = (id) => document.getElementById(id);

  let ctx = null;                        // { map, fixesNear }
  function emptyChart() {
    return {
      fileName: null,
      url: null,                         // object URL of the rendered image
      w: 0, h: 0,                        // image size in px
      points: [],                        // [{fx, fy, name, lat, lon}] — fx/fy: 0..1 of the image
      crop: null,                        // {x0, y0, x1, y1} 0..1, or null
      fit: null,                         // {a: [re, im], b: [re, im], residualsNm: []}
    };
  }
  const charts = [];                     // every plate loaded this session
  let chart = emptyChart();              // the one shown / being aligned
  let overlay = null;                    // ChartLayer on the main map
  let settings = { show: true, dark: true, opacity: 0.7 };

  // ---- loading ---------------------------------------------------------------
  let pdfjsPromise = null;
  function loadPdfJs() {
    if (!pdfjsPromise) {
      pdfjsPromise = import(`${PDFJS_BASE}/pdf.min.mjs`).then((lib) => {
        try {
          // A module worker can't be created straight from another origin;
          // a tiny same-origin (blob) worker that imports it can.
          const src = new Blob([`import "${PDFJS_BASE}/pdf.worker.min.mjs";`], { type: 'text/javascript' });
          lib.GlobalWorkerOptions.workerPort = new Worker(URL.createObjectURL(src), { type: 'module' });
        } catch (e) {
          lib.GlobalWorkerOptions.workerSrc = `${PDFJS_BASE}/pdf.worker.min.mjs`;
        }
        return lib;
      });
      pdfjsPromise.catch(() => { pdfjsPromise = null; });
    }
    return pdfjsPromise;
  }

  async function renderPdf(file) {
    const lib = await loadPdfJs();
    const pdf = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    const page = await pdf.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: RENDER_WIDTH_PX / base.width });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const g = canvas.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: g, viewport }).promise;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    return { url: URL.createObjectURL(blob), w: canvas.width, h: canvas.height };
  }

  function loadImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => resolve({ url, w: img.naturalWidth, h: img.naturalHeight });
      img.onerror = () => reject(new Error('not an image'));
      img.src = url;
    });
  }

  let pendingLoads = 0;
  let loadChain = Promise.resolve();
  function queueFile(file) {             // one at a time, in drop order
    pendingLoads++;
    loadChain = loadChain.then(() => loadFile(file)).finally(() => { pendingLoads--; });
  }

  async function loadFile(file) {
    const isPdf = /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
    const isImage = /\.(png|jpe?g|gif|webp)$/i.test(file.name) || (file.type || '').startsWith('image/');
    if (!isPdf && !isImage) {
      showInfo(`“${file.name}” isn’t a PDF or image.`, 'status-error');
      return;
    }
    showInfo(`Opening ${file.name}…`, '');
    let img;
    try {
      img = isPdf ? await renderPdf(file) : await loadImage(file);
    } catch (err) {
      showInfo(`Couldn’t open “${file.name}”: ${err.message}`, 'status-error');
      return;
    }
    // the same plate again replaces its old copy
    const old = charts.findIndex((c) => c.fileName === file.name);
    if (old >= 0) { URL.revokeObjectURL(charts[old].url); charts.splice(old, 1); }
    const c = Object.assign(emptyChart(), { fileName: file.name, url: img.url, w: img.w, h: img.h });
    charts.push(c);
    selectChart(charts.length - 1);
    restoreAlignment();
    refreshOverlay();
    refreshInfo();
    renderChartSelect();
    if (!chart.fit && pendingLoads <= 1) openAligner();   // the last of a batch, if it needs it
  }

  function selectChart(i) {
    chart = charts[i] || emptyChart();
    const any = charts.length > 0;
    $('drop-chart').classList.toggle('loaded', any);
    $('chart-actions').classList.toggle('hidden', !any);
    $('chart-options').classList.toggle('hidden', !any);
    $('chart-select-row').classList.toggle('hidden', charts.length < 2);
    refreshOverlay();
    refreshInfo();
    renderChartSelect();
  }

  function renderChartSelect() {
    const sel = $('chart-select');
    sel.innerHTML = charts.map((c, i) =>
      `<option value="${i}"${c === chart ? ' selected' : ''}>${c.fileName.replace(/\.[^.]+$/, '')}${c.fit ? '' : ' (not aligned)'}</option>`).join('');
  }

  function removeChart() {
    const i = charts.indexOf(chart);
    if (i >= 0) { URL.revokeObjectURL(chart.url); charts.splice(i, 1); }
    if (!charts.length) $('chart-input').value = '';
    selectChart(Math.min(Math.max(i, 0), charts.length - 1));
  }

  // ---- saved alignments --------------------------------------------------------
  function storeKey() { return chart.fileName ? STORE_PREFIX + chart.fileName : null; }
  function saveAlignment() {
    const key = storeKey();
    if (!key) return;
    try {
      if (chart.points.length) localStorage.setItem(key, JSON.stringify({ points: chart.points, crop: chart.crop }));
      else localStorage.removeItem(key);
    } catch (e) { /* storage off */ }
  }
  function restoreAlignment() {
    try {
      const saved = JSON.parse(localStorage.getItem(storeKey()) || 'null');
      if (saved && Array.isArray(saved.points)) {
        chart.points = saved.points;
        chart.crop = saved.crop || null;
        computeFit();
      }
    } catch (e) { /* storage off */ }
  }

  // ---- fitting ------------------------------------------------------------------
  // Image point (fx, fy as 0..1) -> complex u (px, y up); world position ->
  // complex w (spherical Mercator metres). Fit w = a*u + b (a = scale +
  // rotation) by least squares — exact with two points.
  function imgToU(fx, fy) { return [fx * chart.w, -fy * chart.h]; }
  function cmul(p, q) { return [p[0] * q[0] - p[1] * q[1], p[0] * q[1] + p[1] * q[0]]; }

  function computeFit() {
    const pts = chart.points;
    if (pts.length < 2) { chart.fit = null; return; }
    const us = pts.map((p) => imgToU(p.fx, p.fy));
    const ws = pts.map((p) => { const m = crs.project(L.latLng(p.lat, p.lon)); return [m.x, m.y]; });
    const n = pts.length;
    const ub = [us.reduce((s, u) => s + u[0], 0) / n, us.reduce((s, u) => s + u[1], 0) / n];
    const wb = [ws.reduce((s, w) => s + w[0], 0) / n, ws.reduce((s, w) => s + w[1], 0) / n];
    let num = [0, 0];
    let den = 0;
    for (let i = 0; i < n; i++) {
      const du = [us[i][0] - ub[0], us[i][1] - ub[1]];
      const dw = [ws[i][0] - wb[0], ws[i][1] - wb[1]];
      num = [num[0] + dw[0] * du[0] + dw[1] * du[1], num[1] + dw[1] * du[0] - dw[0] * du[1]]; // dw * conj(du)
      den += du[0] * du[0] + du[1] * du[1];
    }
    if (den <= 0) { chart.fit = null; return; }
    const a = [num[0] / den, num[1] / den];
    const aub = cmul(a, ub);
    const b = [wb[0] - aub[0], wb[1] - aub[1]];
    // misfit per point, in NM (Mercator metres x cos(lat) -> ground metres)
    const residualsNm = pts.map((p, i) => {
      const w = cmul(a, us[i]);
      const dx = w[0] + b[0] - ws[i][0];
      const dy = w[1] + b[1] - ws[i][1];
      return (Math.hypot(dx, dy) * Math.cos(p.lat * Math.PI / 180)) / 1852;
    });
    chart.fit = { a, b, residualsNm };
  }

  function imgPxToLatLng(x, y) {
    const { a, b } = chart.fit;
    const w = cmul(a, [x, -y]);
    return crs.unproject(L.point(w[0] + b[0], w[1] + b[1]));
  }

  // ---- the overlay on the main map ------------------------------------------------
  const ChartLayer = L.Layer.extend({
    onAdd(map) {
      if (!map.getPane('atseeChart')) {
        const pane = map.createPane('atseeChart');
        pane.style.zIndex = 350;                 // above the base map, under trails/aircraft
        pane.style.pointerEvents = 'none';
      }
      this._img = L.DomUtil.create('img', 'atsee-chart-img leaflet-zoom-hide', map.getPane('atseeChart'));
      this._img.src = chart.url;
      this._img.width = chart.w;
      this._img.height = chart.h;
      this._style();
      this._update();
      // 'zoom'/'move' too: during a flyTo (saved views) Leaflet moves and zooms the
      // map frame by frame without its CSS zoom animation, firing 'zoom'
      // each frame — updating only at 'zoomend' left the chart standing
      // still and then snapping to size at the end.
      map.on('zoom move zoomend viewreset moveend resize', this._update, this);
    },
    onRemove(map) {
      map.off('zoom move zoomend viewreset moveend resize', this._update, this);
      L.DomUtil.remove(this._img);
    },
    _style() {
      this._img.style.opacity = settings.opacity;
      this._img.classList.toggle('dark', settings.dark);
      const c = chart.crop;
      this._img.style.clipPath = c
        ? `inset(${c.y0 * 100}% ${(1 - c.x1) * 100}% ${(1 - c.y1) * 100}% ${c.x0 * 100}%)`
        : '';
    },
    _update() {
      if (!chart.fit) return;
      const map = this._map;
      // unrounded layer points (latLngToLayerPoint rounds to whole pixels,
      // which would tilt a big chart by a hair)
      const origin = map.getPixelOrigin();
      const lp = (ll) => map.project(ll).subtract(origin);
      const p0 = lp(imgPxToLatLng(0, 0));
      const p1 = lp(imgPxToLatLng(chart.w, 0));
      const p2 = lp(imgPxToLatLng(0, chart.h));
      const m = [(p1.x - p0.x) / chart.w, (p1.y - p0.y) / chart.w,
        (p2.x - p0.x) / chart.h, (p2.y - p0.y) / chart.h, p0.x, p0.y];
      this._img.style.transform = `matrix(${m.join(',')})`;
    },
  });

  function refreshOverlay() {
    if (overlay) { ctx.map.removeLayer(overlay); overlay = null; }
    if (chart.url && chart.fit && settings.show) overlay = new ChartLayer().addTo(ctx.map);
  }

  function fitMapToChart() {
    if (!chart.fit) return;
    const c = chart.crop || { x0: 0, y0: 0, x1: 1, y1: 1 };
    const corners = [[c.x0, c.y0], [c.x1, c.y0], [c.x0, c.y1], [c.x1, c.y1]]
      .map(([fx, fy]) => imgPxToLatLng(fx * chart.w, fy * chart.h));
    ctx.map.fitBounds(L.latLngBounds(corners), { padding: [20, 20] });
  }

  function showInfo(text, cls) {
    const el = $('chart-info');
    el.textContent = text;
    el.className = 'step-note' + (cls ? ` ${cls}` : '') + (text ? '' : ' hidden');
  }

  function refreshInfo() {
    if (!chart.fileName) { showInfo('', null); return; }
    if (!chart.fit) {
      showInfo(`${chart.fileName} — not on the map yet: press Align and name two fixes.`, 'status-warn');
      return;
    }
    const worst = Math.max(...chart.fit.residualsNm);
    const names = chart.points.map((p) => p.name).join(', ');
    const misfit = chart.points.length > 2 ? ` · worst misfit ${worst.toFixed(2)} NM` : '';
    showInfo(`${chart.fileName} · aligned on ${names}${misfit}`, worst > 0.5 ? 'status-warn' : '');
  }

  // ---- the aligner (full-screen chart, click + name) --------------------------------
  let aligner = null;      // { map, image layer, markers, pending }
  let nearbyPlaces = [];   // [{name, lat, lon, label}] for the name box

  async function loadNearbyPlaces() {
    const c = ctx.map.getCenter();
    const out = [];
    const seen = new Set();
    if (ctx.fixesNear) {
      for (const f of await ctx.fixesNear(c.lat, c.lng, NEARBY_RADIUS_NM)) {
        if (seen.has(f.id)) continue;
        seen.add(f.id);
        out.push({ name: f.id, lat: f.lat, lon: f.lon, label: `${f.id} — fix${f.charts.includes('I') ? ' (approach)' : ''}` });
      }
    }
    if (typeof ATSEE_AIRPORTS !== 'undefined') {
      for (const r of ATSEE_AIRPORTS) {
        if (r[6] === 'heliport' || r[6] === 'closed') continue;
        if (Math.abs(r[2] - c.lat) > 1.2 || Math.abs(r[3] - c.lng) > 1.6) continue;
        if (seen.has(r[0])) continue;
        seen.add(r[0]);
        out.push({ name: r[0], lat: r[2], lon: r[3], label: `${r[0]} — ${r[1]} (airport reference point)` });
      }
    }
    nearbyPlaces = out;
    $('chart-place-options').innerHTML = out.map((p) => `<option value="${p.name}">${p.label}</option>`).join('');
  }

  function findPlace(name) {
    const n = name.trim().toUpperCase();
    return nearbyPlaces.find((p) => p.name === n) || null;
  }

  function openAligner() {
    if (!chart.url) return;
    const modal = $('chart-align');
    modal.classList.remove('hidden');
    loadNearbyPlaces();
    if (!aligner) {
      const map = L.map('chart-align-map', {
        crs: L.CRS.Simple, minZoom: -4, maxZoom: 3, zoomSnap: 0.25, attributionControl: false, keyboard: false,
      });
      aligner = { map, imageLayer: null, markers: L.layerGroup().addTo(map), pending: null, cropRect: null };
      map.on('click', onAlignerClick);
      wireCropDrag(map);
    }
    const bounds = [[-chart.h, 0], [0, chart.w]];
    if (aligner.imageLayer) aligner.map.removeLayer(aligner.imageLayer);
    aligner.imageLayer = L.imageOverlay(chart.url, bounds).addTo(aligner.map);
    aligner.map.invalidateSize();
    aligner.map.fitBounds(bounds);
    renderAlignerPoints();
  }

  function closeAligner() {
    $('chart-align').classList.add('hidden');
    cancelPending();
    setCropMode(false);
  }

  function onAlignerClick(e) {
    if (cropMode) return;
    const fx = e.latlng.lng / chart.w;
    const fy = -e.latlng.lat / chart.h;
    if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return;
    cancelPending();
    const marker = L.circleMarker(e.latlng, { radius: 7, color: '#e11d48', weight: 2, fill: false }).addTo(aligner.map);
    aligner.pending = { fx, fy, marker };
    const box = $('chart-name-box');
    box.classList.remove('hidden');
    const input = $('chart-name-input');
    input.value = '';
    $('chart-name-error').textContent = '';
    input.focus();
  }

  function cancelPending() {
    if (aligner && aligner.pending) {
      aligner.map.removeLayer(aligner.pending.marker);
      aligner.pending = null;
    }
    $('chart-name-box').classList.add('hidden');
  }

  function confirmPending() {
    if (!aligner || !aligner.pending) return;
    const place = findPlace($('chart-name-input').value);
    if (!place) {
      $('chart-name-error').textContent = 'Not a fix or airport within 60 NM — pick one from the list.';
      return;
    }
    const { fx, fy } = aligner.pending;
    chart.points = chart.points.filter((p) => p.name !== place.name);
    chart.points.push({ fx, fy, name: place.name, lat: place.lat, lon: place.lon });
    cancelPending();
    afterPointsChanged();
  }

  function removePoint(name) {
    chart.points = chart.points.filter((p) => p.name !== name);
    afterPointsChanged();
  }

  function afterPointsChanged() {
    computeFit();
    saveAlignment();
    renderAlignerPoints();
    refreshOverlay();
    refreshInfo();
    renderChartSelect();
  }

  function renderAlignerPoints() {
    if (!aligner) return;
    aligner.markers.clearLayers();
    chart.points.forEach((p) => {
      const ll = [-p.fy * chart.h, p.fx * chart.w];
      L.circleMarker(ll, { radius: 7, color: '#16a34a', weight: 3, fill: false }).addTo(aligner.markers);
      L.marker(ll, {
        icon: L.divIcon({ className: 'chart-point-label', html: p.name, iconSize: null }),
        interactive: false,
      }).addTo(aligner.markers);
    });
    const list = $('chart-point-list');
    list.innerHTML = '';
    chart.points.forEach((p, i) => {
      const li = document.createElement('li');
      const res = chart.fit && chart.points.length > 2 ? ` · ${chart.fit.residualsNm[i].toFixed(2)} NM off` : '';
      li.innerHTML = `<span>${p.name}${res}</span>`;
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'chart-point-x';
      x.textContent = '×';
      x.title = 'Remove this point';
      x.addEventListener('click', () => removePoint(p.name));
      li.append(x);
      list.append(li);
    });
    const need = Math.max(0, 2 - chart.points.length);
    $('chart-align-status').textContent = need
      ? `Click a fix on the chart, then name it — ${need} more to go. Pick ones far apart.`
      : 'Aligned. Add a third point to check the fit, or press Done.';
    $('chart-align-done').disabled = !chart.fit;
    if (aligner.cropRect) { aligner.map.removeLayer(aligner.cropRect); aligner.cropRect = null; }
    if (chart.crop) {
      const c = chart.crop;
      aligner.cropRect = L.rectangle([[-c.y0 * chart.h, c.x0 * chart.w], [-c.y1 * chart.h, c.x1 * chart.w]],
        { color: '#2563eb', weight: 2, fill: false, dashArray: '6 4', interactive: false }).addTo(aligner.map);
    }
  }

  // Crop: drag a box around the plan view.
  let cropMode = false;
  function setCropMode(on) {
    cropMode = on;
    $('chart-crop-btn').classList.toggle('active', on);
    $('chart-crop-btn').textContent = on ? 'Drag a box around the plan view…' : 'Crop to plan view';
    if (aligner) {
      if (on) aligner.map.dragging.disable(); else aligner.map.dragging.enable();
      aligner.map.getContainer().classList.toggle('crop-mode', on);
    }
  }
  function wireCropDrag(map) {
    let start = null;
    let rect = null;
    map.on('mousedown', (e) => {
      if (!cropMode) return;
      start = e.latlng;
      rect = L.rectangle([start, start], { color: '#2563eb', weight: 2, fill: false, interactive: false }).addTo(map);
    });
    map.on('mousemove', (e) => { if (cropMode && start && rect) rect.setBounds([start, e.latlng]); });
    map.on('mouseup', (e) => {
      if (!cropMode || !start) return;
      const clamp = (v) => Math.max(0, Math.min(1, v));
      const xs = [start.lng, e.latlng.lng].map((v) => clamp(v / chart.w)).sort((a, b) => a - b);
      const ys = [-start.lat, -e.latlng.lat].map((v) => clamp(v / chart.h)).sort((a, b) => a - b);
      map.removeLayer(rect);
      start = null; rect = null;
      if (xs[1] - xs[0] > 0.05 && ys[1] - ys[0] > 0.05) {
        chart.crop = { x0: xs[0], x1: xs[1], y0: ys[0], y1: ys[1] };
        saveAlignment();
        refreshOverlay();
      }
      setCropMode(false);
      renderAlignerPoints();
    });
  }

  // ---- setup ----------------------------------------------------------------------
  function init(hooks) {
    ctx = hooks;
    if (!ctx.map) return;
    wireMultiDropzone($('drop-chart'), $('chart-input'), (file) => queueFile(file));
    $('chart-select').addEventListener('change', (e) => selectChart(parseInt(e.target.value, 10)));
    $('chart-align-btn').addEventListener('click', openAligner);
    $('chart-remove-btn').addEventListener('click', removeChart);
    $('chart-zoom-btn').addEventListener('click', fitMapToChart);
    $('chart-align-done').addEventListener('click', () => { closeAligner(); fitMapToChart(); });
    $('chart-align-cancel').addEventListener('click', closeAligner);
    $('chart-crop-btn').addEventListener('click', () => setCropMode(!cropMode));
    $('chart-crop-clear').addEventListener('click', () => {
      chart.crop = null; saveAlignment(); refreshOverlay(); renderAlignerPoints();
    });
    $('chart-name-ok').addEventListener('click', confirmPending);
    $('chart-name-cancel').addEventListener('click', cancelPending);
    $('chart-name-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); confirmPending(); }
      if (e.key === 'Escape') { e.preventDefault(); cancelPending(); }
      e.stopPropagation();   // keep Space / arrows from reaching the player shortcuts
    });
    const showEl = $('chart-show');
    const darkEl = $('chart-dark');
    const opEl = $('chart-opacity');
    settings = { show: showEl.checked, dark: darkEl.checked, opacity: opEl.value / 100 };
    showEl.addEventListener('change', () => { settings.show = showEl.checked; refreshOverlay(); });
    darkEl.addEventListener('change', () => { settings.dark = darkEl.checked; if (overlay) overlay._style(); });
    opEl.addEventListener('input', () => {
      settings.opacity = opEl.value / 100;
      $('chart-opacity-value').textContent = `${opEl.value}%`;
      if (overlay) overlay._style();
    });
  }

  return { init };
})();
