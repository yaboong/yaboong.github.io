// Subtitles (.srt) for ATSee: the current line shown over the map, "Flash
// callsign" (an aircraft blinks while the current line mentions it), and
// those mentions marked on the waveform with buttons / < > keys to jump
// between them. Ported from the original yaboong-atsee app, plus the
// waveform marks.
//
// Self-contained on purpose: main.js only calls the hooks returned at the
// bottom, each guarded by `typeof ATSeeSubtitles !== 'undefined'`. Removing
// this file's <script> tag (and the HTML marked "Subtitles" in index.html)
// turns the whole feature off without touching anything else.
//
// "Flash callsign" has two lists, matched differently by mapView.render():
// - In Highlight: ATC's spoken *abbreviation* ("258"), resolved only against
//   the Highlight callsigns (green/pink), so only a highlighted aircraft
//   whose callsign contains it blinks.
// - Traffic alert: a *full* callsign ("ASI76"), exact match, any aircraft.
// Either way a term counts as "mentioned" when the current subtitle line
// contains it (case-insensitive).
const ATSeeSubtitles = (() => {
  const MARK_COLORS = { highlight: '#2563eb', alert: '#f59e0b' };
  const MARK_HEIGHT_FRAC = 0.42;    // marks fill the bottom part of the waveform; bookmarks span it all
  const NEXT_EPSILON_SEC = 0.3;     // same feel as main.js's transmission/bookmark skips
  const PREV_RESTART_SEC = 1.5;
  const CAPTION_SIZE_KEY = 'atsee.captionSizePct';

  const state = {
    lines: [],            // [{startSec, endSec, text, upper}] from parseSrt (ui.js)
    fileName: null,
    inHighlight: [],      // Flash callsign terms, upper-case
    trafficAlert: [],
    mentions: [],         // [{sec, kind}] sorted — waveform marks / jump targets
    showCaptions: true,
  };
  let ctx = null;         // hooks from main.js, see init()
  const $ = (id) => document.getElementById(id);

  // ---- loading -------------------------------------------------------------
  function isSubtitleFile(file) {
    return /\.srt$/i.test((file && file.name) || '');
  }

  // Every .srt loaded since the last Remove, unshifted: [{name, lines}].
  // Joined recordings (js/audio-stitch.js) use one .srt per recording, each
  // matched by name and shifted to where that recording sits in the joined
  // timeline; a single recording uses the .srt with its name (or the last one).
  let loaded = [];

  async function loadFile(file) {
    let lines = [];
    try {
      lines = parseSrt(await readFileAsText(file));
    } catch (e) { /* reported below */ }
    if (!lines.length) {
      showInfo(`Couldn’t read subtitles from “${file.name}”. Use the .srt made from this recording.`, 'status-error');
      return;
    }
    loaded = loaded.filter((s) => s.name !== file.name);
    loaded.push({ name: file.name, lines });
    $('drop-subtitles').classList.add('loaded');
    rebuild();
  }

  function removeSubtitles() {
    loaded = [];
    $('drop-subtitles').classList.remove('loaded');
    $('subtitles-input').value = '';
    rebuild();
  }

  function baseName(name) {
    return (name || '').replace(/\.[^.]+$/, '').replace(/\.fixed$/i, '');
  }

  let unmatched = [];
  function rebuild() {
    const parts = ctx && ctx.getAudioParts && ctx.getAudioParts();
    let lines = [];
    unmatched = [];
    if (parts && parts.length > 1) {
      const used = [];
      for (const srt of loaded) {
        const part = parts.find((p) => baseName(p.name) === baseName(srt.name));
        if (!part) { unmatched.push(srt.name); continue; }
        used.push(srt.name);
        for (const l of srt.lines) lines.push({ ...l, startSec: l.startSec + part.offsetSec, endSec: l.endSec + part.offsetSec });
      }
      lines.sort((a, b) => a.startSec - b.startSec);
      state.fileName = used.length ? used.join(', ') : null;
      state.matchedCount = used.length;
    } else if (loaded.length) {
      const audioName = ctx && ctx.getAudioFileName();
      const pick = loaded.find((srt) => audioName && baseName(srt.name) === baseName(audioName)) || loaded[loaded.length - 1];
      lines = pick.lines.slice();
      state.fileName = pick.name;
      state.matchedCount = 1;
    } else {
      state.fileName = null;
    }
    state.lines = lines.map((l) => ({ ...l, upper: l.text.toUpperCase() }));
    recomputeMentions();
    refreshInfo();
    redraw();
  }

  function refreshInfo() {
    if (!state.fileName && !unmatched.length) {
      showInfo('', null);
      $('subtitles-actions').classList.add('hidden');
      return;
    }
    const parts = ctx && ctx.getAudioParts && ctx.getAudioParts();
    if (parts && parts.length > 1) {
      const text = `${state.matchedCount || 0} of ${parts.length} recordings have subtitles · ${state.lines.length} lines`
        + (unmatched.length ? ` — no recording named like ${unmatched.join(', ')}` : '');
      showInfo(text, unmatched.length ? 'status-warn' : '');
    } else {
      const audioName = ctx && ctx.getAudioFileName();
      const mismatch = audioName && baseName(audioName) !== baseName(state.fileName);
      showInfo(`${state.fileName} · ${state.lines.length} lines` +
        (mismatch ? ` — doesn’t match the recording (${audioName})` : ''), mismatch ? 'status-warn' : '');
    }
    $('subtitles-actions').classList.remove('hidden');
  }

  function showInfo(text, cls) {
    const infoEl = $('subtitles-info');
    infoEl.textContent = text;
    infoEl.className = 'step-note' + (cls ? ` ${cls}` : '') + (text ? '' : ' hidden');
  }

  // ---- per frame -------------------------------------------------------------
  function activeLine(t) {
    // lines are sorted by start; the last one starting at or before t
    const lines = state.lines;
    let lo = 0;
    let hi = lines.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid].startSec <= t) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    for (let i = found; i >= 0 && i > found - 3; i--) {   // overlapping lines: check a few back
      if (t <= lines[i].endSec) return lines[i];
    }
    return null;
  }

  // Called from main.js's renderFrame with the audio position. Updates the
  // caption and returns the Flash callsign terms mentioned right now, for
  // mapView.setSubtitleFlagTerms.
  function frame(t) {
    const line = state.lines.length ? activeLine(t) : null;
    const overlayEl = $('caption-overlay');
    if (line && state.showCaptions) {
      const textEl = $('caption-overlay-text');
      if (textEl.textContent !== line.text) textEl.textContent = line.text;
      overlayEl.classList.remove('hidden');
    } else {
      overlayEl.classList.add('hidden');
    }
    if (!line) return { inHighlight: [], trafficAlert: [] };
    return {
      inHighlight: state.inHighlight.filter((term) => line.upper.includes(term)),
      trafficAlert: state.trafficAlert.filter((term) => line.upper.includes(term)),
    };
  }

  // ---- waveform marks ----------------------------------------------------------
  function recomputeMentions() {
    const mentions = [];
    for (const line of state.lines) {
      let kind = null;
      if (state.trafficAlert.some((term) => line.upper.includes(term))) kind = 'alert';
      else if (state.inHighlight.some((term) => line.upper.includes(term))) kind = 'highlight';
      if (kind) mentions.push({ sec: line.startSec, kind });
    }
    state.mentions = mentions;
    const none = !mentions.length;
    $('skip-prev-mention').disabled = none;
    $('skip-next-mention').disabled = none;
    $('skip-prev-mention').classList.toggle('hidden', !state.lines.length);
    $('skip-next-mention').classList.toggle('hidden', !state.lines.length);
  }

  function drawWaveformMarks(c2d, w, h, dur, toX) {
    if (!state.mentions.length || !(dur > 0)) return;
    const markH = Math.max(6, Math.round(h * MARK_HEIGHT_FRAC));
    const xOf = toX || ((t) => (t / dur) * w);   // toX: the zoomed waveform's mapping
    c2d.save();
    for (const m of state.mentions) {
      const x = Math.round(xOf(m.sec));
      if (x < -2 || x > w + 2) continue;
      c2d.fillStyle = MARK_COLORS[m.kind];
      c2d.fillRect(x - 1, h - markH, 3, markH);
    }
    c2d.restore();
  }

  function seekToNextMention() {
    if (!ctx) return;
    const now = ctx.getTime() + NEXT_EPSILON_SEC;
    const target = state.mentions.find((m) => m.sec > now);
    if (target) ctx.seekTo(target.sec);
  }
  function seekToPrevMention() {
    if (!ctx) return;
    const limit = ctx.getTime() - PREV_RESTART_SEC;
    let target = null;
    for (const m of state.mentions) { if (m.sec < limit) target = m; else break; }
    if (target) ctx.seekTo(target.sec);
  }

  // ---- Flash callsign pills (same UI as Highlight callsigns) ---------------------
  const groupEl = (kind) => $(`subtitle-flag-tags-${kind}`);
  const listOf = (kind) => (kind === 'alert' ? state.trafficAlert : state.inHighlight);

  function renderPills(kind) {
    const containerEl = groupEl(kind);
    const clearBtn = $(`subtitle-flag-clear-${kind}`);
    containerEl.querySelectorAll('.highlight-pill').forEach((p) => p.remove());
    for (const term of listOf(kind)) {
      const pillEl = document.createElement('span');
      pillEl.className = 'highlight-pill';
      pillEl.dataset.term = term;
      pillEl.draggable = true;
      const textEl = document.createElement('span');
      textEl.className = 'highlight-pill-text';
      textEl.title = 'Click to flash-locate on the map';
      textEl.textContent = term;
      const xEl = document.createElement('span');
      xEl.className = 'highlight-pill-x';
      xEl.title = 'Remove';
      xEl.textContent = '×';
      pillEl.append(textEl, xEl);
      containerEl.insertBefore(pillEl, clearBtn);
    }
    containerEl.classList.toggle('hidden', !listOf(kind).length);
  }

  function termsChanged() {
    renderPills('highlight');
    renderPills('alert');
    recomputeMentions();
    redraw();
  }

  function addTerms(kind, rawText) {
    const seen = new Set([...state.inHighlight, ...state.trafficAlert]);
    const list = listOf(kind);
    for (const piece of rawText.split(/[,;\s]+/)) {
      const term = piece.replace(/-/g, '').trim().toUpperCase();
      if (term && !seen.has(term)) { seen.add(term); list.push(term); }
    }
    termsChanged();
  }

  function removeTerm(kind, term) {
    const list = listOf(kind);
    const i = list.indexOf(term);
    if (i >= 0) list.splice(i, 1);
    termsChanged();
  }

  function moveTerm(term, toKind) {
    state.inHighlight = state.inHighlight.filter((t) => t !== term);
    state.trafficAlert = state.trafficAlert.filter((t) => t !== term);
    listOf(toKind).push(term);
    termsChanged();
  }

  function wirePills(kind) {
    const containerEl = groupEl(kind);
    const inputEl = $(`subtitle-flag-input-${kind}`);
    $(`subtitle-flag-clear-${kind}`).addEventListener('click', () => {
      if (kind === 'alert') state.trafficAlert = []; else state.inHighlight = [];
      termsChanged();
    });
    containerEl.addEventListener('click', (e) => {
      const xEl = e.target.closest('.highlight-pill-x');
      if (xEl) { removeTerm(kind, xEl.closest('.highlight-pill').dataset.term); return; }
      const textEl = e.target.closest('.highlight-pill-text');
      if (textEl && ctx) ctx.mapView.flashTerm(textEl.closest('.highlight-pill').dataset.term);
    });
    containerEl.addEventListener('dragstart', (e) => {
      const pillEl = e.target.closest('.highlight-pill');
      if (pillEl) e.dataTransfer.setData('text/plain', pillEl.dataset.term);
    });
    const columnEl = inputEl.parentElement;
    columnEl.addEventListener('dragover', (e) => e.preventDefault());
    columnEl.addEventListener('drop', (e) => {
      e.preventDefault();
      const term = e.dataTransfer.getData('text/plain');
      if (term) moveTerm(term, kind);
    });
    inputEl.addEventListener('input', () => {
      const clean = inputEl.value.replace(/-/g, '').replace(/[;\s]+/g, ',').replace(/[^A-Za-z0-9,]/g, '');
      if (clean !== inputEl.value) inputEl.value = clean;
      if (!inputEl.value.includes(',')) return;
      const parts = inputEl.value.split(',');
      const rest = parts.pop();
      addTerms(kind, parts.join(','));
      inputEl.value = rest;
    });
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addTerms(kind, inputEl.value);
        inputEl.value = '';
      }
    });
  }

  // ---- captions settings -----------------------------------------------------------
  function applyCaptionSize(pct) {
    $('caption-size').value = pct;
    $('caption-size-value').textContent = `${pct}%`;
    document.documentElement.style.setProperty('--caption-font-scale', pct / 100);
  }

  function redraw() {
    if (ctx) ctx.redraw();
  }

  // ---- setup -----------------------------------------------------------------------
  // main.js hands over what this needs:
  //   mapView, getTime(), seekTo(sec) (animated), redraw(), getAudioFileName(), getAudioParts()
  function init(hooks) {
    ctx = hooks;
    wireMultiDropzone($('drop-subtitles'), $('subtitles-input'), (file) => {
      if (isSubtitleFile(file)) loadFile(file);
      else showInfo(`“${file.name}” isn’t an .srt subtitle file.`, 'status-error');
    });
    $('subtitles-remove-btn').addEventListener('click', removeSubtitles);
    $('toggle-captions').addEventListener('change', (e) => {
      state.showCaptions = e.target.checked;
      redraw();
    });
    let savedPct = 150;
    try { savedPct = parseInt(localStorage.getItem(CAPTION_SIZE_KEY), 10) || 150; } catch (e) { /* storage off */ }
    applyCaptionSize(savedPct);
    $('caption-size').addEventListener('input', (e) => {
      const pct = parseInt(e.target.value, 10);
      applyCaptionSize(pct);
      try { localStorage.setItem(CAPTION_SIZE_KEY, String(pct)); } catch (err) { /* storage off */ }
    });
    wirePills('highlight');
    wirePills('alert');
    $('skip-prev-mention').addEventListener('click', seekToPrevMention);
    $('skip-next-mention').addEventListener('click', seekToNextMention);
    document.addEventListener('keydown', (e) => {
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'textarea' || (tag === 'input' && e.target.type === 'text')) return;
      if (e.key === '<') { seekToPrevMention(); e.preventDefault(); }
      else if (e.key === '>') { seekToNextMention(); e.preventDefault(); }
    });
    recomputeMentions();
  }

  return {
    init,
    isSubtitleFile,
    loadFile,
    frame,
    drawWaveformMarks,
    onAudioChanged: () => rebuild(),
  };
})();
