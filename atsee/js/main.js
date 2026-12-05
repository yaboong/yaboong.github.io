// ATSee — app wiring. Ties together file loading, the time-sync model,
// and the map renderer.

(function () {
  const state = {
    snapshots: [],
    fileStartUtcMs: null,       // set only from the file name (parseLiveAtcFilenameUtcMs: "Nov-26-2026" + "1600Z" anywhere in it)
    audioStartDetected: 'none', // 'none' | 'filename' — for the sync readout
    fineOffsetSec: 0,
    coarseOffsetSec: 0,
    highlightGreen: [],       // two-color multi-select pills — see the Highlight section wiring below
    highlightPink: [],
    config: null,
    audioReady: false,
    logReady: false,
    waveformPeaks: null,       // Float32Array, one peak (0..1) per canvas pixel column
    waveformThreshold: 0,      // peak level above which a bin counts as "has transmission"
    waveformDuration: 0,
    waveformFine: null,        // Float32Array, peaks at WAVEFORM_FINE_PER_SEC — drawn when the waveform is zoomed in
    waveformView: null,        // {start, end} seconds shown when zoomed in; null = the whole recording
    showTransmissionTint: true,
    wavConvertAvailable: false, // true when the browser can decode audio for in-browser WAV conversion (js/audio-wav.js)
    savedViews: Array(9).fill(null), // 9 slots, each { lat, lon, zoom, iconPct, textPct, iconHighlightPct, textHighlightPct } or null — in-memory only, not persisted
    airportReady: false,       // true once an airport has been confirmed via the ICAO input (Enter/Lookup) — DEFAULT_CONFIG's seed airport does NOT count, so an auto traffic-fetch never silently queries the wrong (stale default) airport
    pendingTrafficFetch: false, // true when an mp3 was registered before airportReady — re-fires the fetch once applyAirport runs
    wavReadyPromise: null,     // set by handleAudioFile when WAV conversion kicks off — see fetchTrafficForWindow for why the auto-sync seek waits on it
    tracklog: null,            // parsed ForeFlight track log (js/tracklog.js) merged into the snapshots, or null
    adsbSnapshots: [],         // the ADS-B snapshots as fetched, before the track log is merged in
    bookmarks: [],             // audio positions (s), sorted — right-click the waveform; saved per file name in localStorage
    bookmarkViews: {},         // bookmarkKey(sec) -> saved-view snapshot to jump the map to when that bookmark plays (Shift+right-click) — in memory only, gone on reload
    audioParts: null,          // joined recordings: [{name, startMs, offsetSec, durationSec}] (js/audio-stitch.js), else null
    audioSpanSec: null,        // joined recordings: total length
    replayRange: null,         // { startMs, endMs } while traffic is replayed without audio (step 2 "Replay without audio")
    pendingPathHex: null,      // { hex, flight } to select once the next traffic load lands (IFR finder → Replay this flight)
    audioLoadId: 0,            // bumped per audio file / unload — late async work (WAV conversion, waveform decode) for a stale file is dropped
    fetchId: 0,                // bumped per traffic fetch — a slow earlier fetch can't overwrite a newer one
    loadedRadiusNm: null,      // radius actually used for the last successful traffic fetch, or null if nothing's been fetched yet — lets a radius change skip re-querying when the already-loaded data already covers it (see the radius <select> listener)
    // Non-destructive display filters — narrow what's *rendered*, never
    // touch state.snapshots (the loaded log stays intact) or the
    // highlight system (independent of these). null = that bound is off.
    filters: {
      altMinFt: null, altMaxFt: null,
      distMinNm: null, distMaxNm: null,
      hideGround: true, // matches the checked-by-default "Hide ground aircraft" checkbox
      gsMinKt: null, gsMaxKt: null,
      gaOnly: false,
    },
  };

  const audioEl = document.getElementById('audio-el');
  const mapView = new MapView('map', ATSEE_CONSTANTS);

  const PLAY_ICON = '▶';   // ▶ — shown while paused (click to play)
  const PAUSE_ICON = '⏸';  // ⏸ — shown while playing (click to pause)

  // ---- DOM refs -----------------------------------------------------
  const el = (id) => document.getElementById(id);
  // Optional subtitles feature (js/subtitles.js) — every use below is
  // guarded, so dropping that file's <script> tag turns it off cleanly.
  const subtitles = typeof ATSeeSubtitles !== 'undefined' ? ATSeeSubtitles : null;
  // Optional altimeter correction (js/altimeter.js), same guarded pattern.
  const altimeter = typeof ATSeeAltimeter !== 'undefined' ? ATSeeAltimeter : null;
  // Optional fixes/waypoints layer (js/fixes.js), same guarded pattern.
  const fixes = typeof ATSeeFixes !== 'undefined' ? ATSeeFixes : null;
  // Optional approach chart overlay (js/approach-chart.js), same guarded pattern.
  const approachChart = typeof ATSeeApproachChart !== 'undefined' ? ATSeeApproachChart : null;
  // Optional IFR flight finder (js/ifr-finder.js), same guarded pattern.
  const ifrFinder = typeof ATSeeIfrFinder !== 'undefined' ? ATSeeIfrFinder : null;
  // Optional joining of several recordings into one (js/audio-stitch.js).
  const audioStitch = typeof ATSeeAudioStitch !== 'undefined' ? ATSeeAudioStitch : null;
  const dropMediaEl = el('drop-media');
  const trafficStatus = el('traffic-status');
  const audioStatus = el('audio-status');
  const radiusSelect = el('radius-nm-select');
  const syncStatus = el('sync-status');
  const stepAirportEl = el('step-airport');
  const stepAudioEl = el('step-audio');
  const airportMismatchEl = el('airport-mismatch');
  const airportCoverageEl = el('airport-coverage');
  const coverageNoticeEl = el('coverage-notice');
  const recordingGapNoticeEl = el('recording-gap-notice');
  const trafficAlertEl = el('traffic-alert');
  const radiusNoteEl = el('radius-note');
  const playPauseBtn = el('play-pause');
  const scrubBar = el('scrub-bar');
  const audioElapsedEl = el('audio-elapsed');
  const utcClockEl = el('utc-clock');
  const fineOffsetSlider = el('fine-offset');
  const fineOffsetValue = el('fine-offset-value');
  const coarseOffsetMinInput = el('coarse-offset-min-input');
  const coarseOffsetValue = el('coarse-offset-value');
  const totalOffsetValue = el('total-offset-value');
  const highlightInputs = { green: el('highlight-input-green'), pink: el('highlight-input-pink') };
  const attributionFooter = el('attribution-footer');
  const presentationToggle = el('presentation-toggle');
  const mapEl = el('map');
  const recordToggleBtn = el('record-toggle');
  const recordStatus = el('record-status');
  const icaoLookupInput = el('icao-lookup');
  const icaoLookupBtn = el('icao-lookup-btn');
  const icaoLookupStatus = el('icao-lookup-status');
  const bottomBarsEl = el('bottom-bars');
  const waveformBarEl = el('waveform-bar');
  const waveformCanvas = el('waveform-canvas');
  const waveformCtx = waveformCanvas.getContext('2d');
  const waveformStatusEl = el('waveform-status');
  const waveformTintToggle = el('waveform-tint-toggle');
  const dataBarEl = el('data-bar');
  const dataBarCanvas = el('data-bar-canvas');
  const dataBarCtx = dataBarCanvas.getContext('2d');
  const dataBarStatusEl = el('data-bar-status');
  const skipBack10Btn = el('skip-back-10');
  const skipBack3Btn = el('skip-back-3');
  const skipFwd3Btn = el('skip-fwd-3');
  const skipFwd10Btn = el('skip-fwd-10');
  const skipNextTransmissionBtn = el('skip-next-transmission');
  const skipPrevTransmissionBtn = el('skip-prev-transmission');
  const skipNextBookmarkBtn = el('skip-next-bookmark');
  const skipPrevBookmarkBtn = el('skip-prev-bookmark');
  const muteToggleBtn = el('mute-toggle');
  const panelToggleBtn = el('panel-toggle');
  const offsetGearBtn = el('offset-gear-btn');
  const offsetPopover = el('offset-popover');

  let scrubDragging = false;
  let audioCtx = null;

  // ---- Playback time-source abstraction ----------------------------------
  // When audio is loaded, the <audio> element is the clock (spec's t_abs_ms
  // model). With only a traffic log loaded, there's no audio to drive
  // playback — this lightweight virtual clock fills in so the log can
  // still be played/scrubbed/sped up on its own, spanning its own
  // first-to-last snapshot range. `playback` is the single interface the
  // rest of the app (transport controls, renderFrame) talks to; it just
  // delegates to whichever source is active.
  const virtualClock = {
    playing: false,
    rate: 1,
    markSec: 0,
    markWallMs: 0,
    durationSec: 0,
    get currentTime() {
      if (!this.playing) return this.markSec;
      const dt = (Date.now() - this.markWallMs) / 1000 * this.rate;
      return Math.min(this.durationSec, this.markSec + dt);
    },
    set currentTime(sec) {
      this.markSec = Math.max(0, Math.min(this.durationSec, sec));
      this.markWallMs = Date.now();
    },
    reset(durationSec) {
      this.durationSec = durationSec;
      this.markSec = 0;
      this.markWallMs = Date.now();
      this.playing = false;
    },
    play() {
      if (this.playing) return;
      if (this.markSec >= this.durationSec) this.markSec = 0;
      this.playing = true;
      this.markWallMs = Date.now();
    },
    pause() {
      if (!this.playing) return;
      this.markSec = this.currentTime;
      this.playing = false;
    },
    setRate(r) {
      // Re-anchor first, or the new rate would apply retroactively and jump.
      if (this.playing) { this.markSec = this.currentTime; this.markWallMs = Date.now(); }
      this.rate = r;
    },
  };

  const playback = {
    get usingAudio() { return state.audioReady; },
    get currentTime() { return this.usingAudio ? audioEl.currentTime : virtualClock.currentTime; },
    set currentTime(sec) {
      if (this.usingAudio) audioEl.currentTime = sec;
      else virtualClock.currentTime = sec;
    },
    get duration() { return this.usingAudio ? (audioEl.duration || 0) : virtualClock.durationSec; },
    get paused() { return this.usingAudio ? audioEl.paused : !virtualClock.playing; },
    play() {
      if (this.usingAudio) { audioEl.play(); return; }
      virtualClock.play();
      playPauseBtn.textContent = PAUSE_ICON;
      renderFrame();
    },
    pause() {
      if (this.usingAudio) { audioEl.pause(); return; }
      virtualClock.pause();
      playPauseBtn.textContent = PLAY_ICON;
      renderFrame();
    },
    setRate(r) {
      virtualClock.setRate(r);
      if (this.usingAudio) { audioEl.playbackRate = r; audioEl.defaultPlaybackRate = r; }
    },
  };

  // ---- Config (airport / base map) ----------------------------------
  // No JSON editor in the UI — the config object lives in memory,
  // seeded from DEFAULT_CONFIG (config.js) and mutated only by a
  // successful ICAO lookup below. Edit DEFAULT_CONFIG directly to change
  // the base-map provider/attribution.
  function applyConfig(cfg) {
    state.config = cfg;
    mapView.setBaseLayer(cfg.baseLayer);
    if (cfg.airport) {
      mapView.setAirportView(cfg.airport.lat, cfg.airport.lon);
      mapView.setAirportCenter(cfg.airport.lat, cfg.airport.lon); // drives the range rings
      const nearby = findAirportsWithinRadius(cfg.airport.lat, cfg.airport.lon, ATSEE_CONSTANTS.AIRPORT_PIN_RADIUS_NM);
      // Private strips, heliports etc. are left out of the nearby pins (see
      // isMajorEnoughForNearbyPin) — but never the primary/searched airport.
      mapView.loadAirportFeaturesFor(cfg.airport.icao);
      refreshAirportPins(cfg, nearby);
    }
    updateAttributionFooter();
  }

  // Pins: the primary airport + any extra airports typed after it (all
  // pink, always shown) + nearby airports (hidden unless "Nearby airports").
  // Nearby pins skip private and other minor fields. US public-use airports
  // have a 3-character FAA code (7B2, 3B0, C44) or a K + 3 ICAO code (KBAF);
  // private-use strips get 4-character codes with digits (31MA, CT29, MA86).
  // Heliports, seaplane bases with such codes, balloonports and closed
  // fields are dropped the same way. Outside the US: medium/large only.
  function isMajorEnoughForNearbyPin(ap) {
    if (ap.type === 'large_airport' || ap.type === 'medium_airport') return true;
    if (['heliport', 'balloonport', 'closed'].includes(ap.type)) return false;
    if (ap.country !== 'US') return false;
    return /^[A-Z0-9]{3}$/.test(ap.icao) || /^K[A-Z0-9]{3}$/.test(ap.icao);
  }

  function refreshAirportPins(cfg, nearby) {
    const extras = cfg.airport.extraIcaos || [];
    const list = (nearby || findAirportsWithinRadius(cfg.airport.lat, cfg.airport.lon, ATSEE_CONSTANTS.AIRPORT_PIN_RADIUS_NM))
      .filter((ap) => isMajorEnoughForNearbyPin(ap) || ap.icao === cfg.airport.icao || extras.includes(ap.icao));
    for (const code of extras) {
      if (!list.some((ap) => ap.icao === code)) {
        const ap = findAirportByIcao(code);
        if (ap) list.push(ap);
      }
    }
    mapView.setAirportPins(list, cfg.airport.icao, extras);
    mapView.loadExtraAirportRunways(extras); // extra airports: runway lines only
  }

  // "Audio: liveatc.net" only while an audio file is loaded — see
  // DEFAULT_CONFIG.audioAttribution in config.js for why.
  function updateAttributionFooter() {
    const cfg = state.config || DEFAULT_CONFIG;
    const parts = [];
    if (state.audioReady && cfg.audioAttribution) parts.push(cfg.audioAttribution);
    if (cfg.attribution) parts.push(cfg.attribution);
    attributionFooter.textContent = parts.join(', ');
  }

  applyConfig(JSON.parse(JSON.stringify(DEFAULT_CONFIG))); // seed default view immediately (deep clone — don't mutate the shared default)
  updateSteps();

  // LiveATC audio filenames start with the airport code followed by a
  // dash ("KBDL-App-Aug-20-2026-1200Z.mp3", "7B2-Twr-..."), but that code
  // itself is 3 chars for an FAA local identifier (7B2, 1B9 — small US
  // fields with no real ICAO code) or 4 for ICAO, and some feeds append a
  // channel digit ("KDVT3-Twr-North-..." for KDVT's 3rd feed). Rather than
  // guess a fixed length, try the whole dash-delimited prefix first, then
  // trim from 4 chars down to 3 — whichever actually resolves against the
  // bundled airport DB wins. Returns null if nothing matches.
  //
  // This is a cross-check, not the source of truth — see handleAudioFile:
  // the ICAO input is the one authoritative way the airport gets set
  // (matches spec's original recommendation to never infer it from the
  // filename); a filename-derived guess only flags a likely mismatch
  // ("did the right file get dropped?") or pre-fills the input when it's
  // still empty.
  function guessIcaoFromFilename(filename) {
    const prefix = (filename.split('-')[0] || '').toUpperCase();
    if (findAirportByIcao(prefix)) return prefix;
    for (let len = 4; len >= 3; len--) {
      const candidate = prefix.slice(0, len);
      if (candidate.length === len && findAirportByIcao(candidate)) return candidate;
    }
    // Renamed files with extra words in front ("1_1_N967PT_KBDL-App-..."):
    // the first 4-letter token that is a known airport.
    for (const token of prefix.split(/[_ ]+/)) {
      if (/^[A-Z]{4}$/.test(token) && findAirportByIcao(token)) return token;
    }
    return null;
  }

  // ---- ICAO airport lookup (offline, from the bundled OurAirports data) ----
  // The one authoritative way the airport gets set (map recenter, range
  // rings, runway overlay fetch — see applyConfig) — always via the ICAO
  // input (doIcaoLookup), never as a side effect of dropping an mp3 (see
  // guessIcaoFromFilename above). Marks the airport user-confirmed so a
  // queued auto traffic-fetch (see maybeFetchTrafficForLoadedAudio) is
  // allowed to fire.
  function applyAirport(airport) {
    const cfg = state.config;
    cfg.airport = cfg.airport || {};
    cfg.airport.icao = airport.icao;
    cfg.airport.lat = airport.lat;
    cfg.airport.lon = airport.lon;
    applyConfig(cfg);
    state.airportReady = true;

    updateSteps();
    updateAirportMismatch();

    // Audio already loaded (airport changed afterwards) or queued before
    // the airport was set — (re)load traffic for the new airport.
    if (state.pendingTrafficFetch || state.fileStartUtcMs != null) {
      state.pendingTrafficFetch = false;
      state.loadedRadiusNm = null;
      maybeFetchTrafficForLoadedAudio();
    } else if (state.replayRange) {
      state.loadedRadiusNm = null;
      fetchTrafficForRange(state.replayRange.startMs, state.replayRange.endMs);
    }
  }

  // Heads-up when the loaded file's name points at a different airport
  // than the one set in step 1 (wrong file, or a typo in the ICAO).
  function updateAirportMismatch() {
    const guessedCode = state.audioFileName ? guessIcaoFromFilename(state.audioFileName) : null;
    const mismatch = guessedCode && state.airportReady && guessedCode !== state.config.airport.icao;
    airportMismatchEl.textContent = mismatch
      ? `This file looks like ${guessedCode}, but the airport is set to ${state.config.airport.icao}.`
      : '';
    airportMismatchEl.classList.toggle('hidden', !mismatch);
  }

  // Step cards in the panel: 1 Airport → 2 Recording. Step 2 stays locked
  // until an airport is set, so the order is obvious without instructions.
  function updateSteps() {
    stepAirportEl.dataset.state = state.airportReady ? 'done' : 'active';
    stepAudioEl.dataset.state = !state.airportReady ? 'locked' : (state.logReady ? 'done' : 'active');
    el('media-input').disabled = !state.airportReady;
    el('replay-load-btn').disabled = !state.airportReady;
  }

  // "KBOS" or "KBOS KBED, KOWD": the first code is the traffic airport
  // (center, radius, runways); the rest only get pins.
  function doIcaoLookup() {
    const codes = [...new Set(icaoLookupInput.value.toUpperCase().split(/[\s,]+/).filter(Boolean))];
    if (!codes.length) return;

    const airport = findAirportByIcao(codes[0]);
    if (!airport) {
      icaoLookupStatus.textContent = `No airport found for “${codes[0]}”`;
      icaoLookupStatus.className = 'step-note status-error';
      airportCoverageEl.classList.add('hidden');
      return;
    }
    const extras = [];
    const unknown = [];
    for (const code of codes.slice(1)) {
      const ap = findAirportByIcao(code);
      if (ap && ap.icao !== airport.icao) extras.push(ap.icao);
      else if (!ap) unknown.push(code);
    }

    icaoLookupInput.value = [airport.icao, ...extras].join(' ');
    icaoLookupStatus.textContent = airport.name
      + (extras.length ? ` + ${extras.length} more pinned` : '')
      + (unknown.length ? ` (not found: ${unknown.join(', ')})` : '');
    icaoLookupStatus.className = `step-note ${unknown.length ? 'status-warn' : 'status-ok'}`;

    // Same traffic airport, only the extra pins changed: just redraw pins
    // (no recentering, no traffic re-fetch).
    if (state.airportReady && state.config.airport && state.config.airport.icao === airport.icao) {
      state.config.airport.extraIcaos = extras;
      refreshAirportPins(state.config);
      return;
    }
    state.config.airport = state.config.airport || {};
    state.config.airport.extraIcaos = extras;
    applyAirport(airport);
    updateAirportCoverage(airport);
  }

  icaoLookupBtn.addEventListener('click', () => doIcaoLookup());
  icaoLookupInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doIcaoLookup();
  });

  // ---- Auto-sync -----------------------------------------------------------
  // Splits a target total offset (seconds) into the coarse (whole-minute)
  // + fine (<=60s remainder, clamped to the fine slider's range) parts and
  // applies it to both state and the UI controls. Shared by auto-sync
  // (which resets to 0) and dragging the data bar (which sets a specific
  // value to re-sync data against a fixed audio position).
  function setOffsetSeconds(totalSec) {
    const coarseSec = Math.round(totalSec / 60) * 60;
    const fineRange = ATSEE_CONSTANTS.FINE_OFFSET_RANGE_SEC;
    const fineSec = Math.max(-fineRange, Math.min(fineRange, Math.round(totalSec - coarseSec)));

    state.coarseOffsetSec = coarseSec;
    state.fineOffsetSec = fineSec;
    coarseOffsetMinInput.value = String(coarseSec / 60);
    fineOffsetSlider.value = String(fineSec);
    fineOffsetValue.textContent = fineSec;
    coarseOffsetValue.textContent = coarseSec;
    updateTotalOffsetReadout();
    renderFrame();
  }

  // Seeks playback (audio or the virtual clock) to wherever the log's own
  // first snapshot actually falls within the audio's timeline, so Play
  // starts right where there's traffic to show instead of at audio 0:00.
  // This is a SEEK, not an offset: offset is a constant added at every
  // instant (t_abs = fileStart + (currentTime + offset)), so a large
  // offset only lines things up at the moment it's set and drifts apart
  // for the rest of playback — audio position T always represents real
  // time fileStart+T regardless of offset, since offset's derivative is
  // zero. The gap between "audio started recording" and "logger started
  // polling" is a real gap in the *log*, not an error in the audio's
  // start-time label, so it has to be closed by moving the playhead, not
  // by feeding it into the offset meant for small clock-drift correction.
  // Red border on the dropzone = "these two don't overlap" — a much
  // more visible signal than red readout text alone, right where the
  // files were just dropped.
  function setSyncErrorState(isError, message) {
    dropMediaEl.classList.toggle('sync-error', isError);
    syncStatus.textContent = isError ? message || '' : '';
    syncStatus.classList.toggle('hidden', !isError);
  }

  function maybeAutoSyncPlayback() {
    if (!state.snapshots.length || state.fileStartUtcMs == null) {
      setSyncErrorState(false);
      return;
    }

    // Offset is reset to 0 here — it's for fine-tuning by ear afterward,
    // not for encoding this gap.
    setOffsetSeconds(0);

    const logStartMs = state.snapshots[0].t;
    const logEndMs = state.snapshots[state.snapshots.length - 1].t;
    const seekSec = (logStartMs - state.fileStartUtcMs) / 1000;
    // How far the log's own END falls before this audio's start — if
    // that's still positive, the whole log predates the whole audio and
    // no seek/offset can ever bring up traffic (different recording
    // days are the usual cause — the log and the audio just aren't the
    // same event), so say so explicitly instead of the vaguer
    // "starts before" message, which reads as "harmless, just seeking".
    const logEndBeforeAudioSec = (state.fileStartUtcMs - logEndMs) / 1000;

    const applySeek = () => {
      const dur = playback.duration || Math.max(0, seekSec);
      const clampedSeekSec = Math.max(0, Math.min(dur, seekSec));
      playback.currentTime = clampedSeekSec;
      if (!scrubDragging) scrubBar.value = String(clampedSeekSec);
      renderFrame();

      // Only a real problem is worth a line in the panel — a normal
      // auto-seek is silent.
      if ((seekSec < 0 && logEndBeforeAudioSec > 0) || seekSec > dur) {
        setSyncErrorState(true, 'Traffic and audio don\u2019t overlap in time — check the file\u2019s date/time.');
      } else {
        setSyncErrorState(false);
      }
    };

    // Audio metadata (duration) may not be loaded yet right after src is
    // assigned — wait for it so the seek/clamp uses the real duration.
    if (playback.usingAudio && audioEl.readyState < 1) {
      audioEl.addEventListener('loadedmetadata', applySeek, { once: true });
    } else {
      applySeek();
    }
  }

  // ---- Waveform seek bar --------------------------------------------------
  // Decodes the loaded audio once (Web Audio API) into a per-pixel-column
  // peak array, drawn as a fixed full-width bar at the bottom of the
  // viewport. This is purely a seek/visualization UI on top of the
  // existing model — audio.currentTime (via `playback`) stays the master
  // clock; clicking/dragging the bar just sets it, same as the old
  // range-input scrub bar did.
  function getAudioContext() {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    return audioCtx;
  }

  const WAVEFORM_FINE_PER_SEC = 20;      // zoomed-in waveform resolution (50 ms)
  // 16-bit PCM WAV (the converted files, and joined recordings) read
  // straight from the bytes: decodeAudioData would resample a long joined
  // recording to the sound card's rate as floats — over a GB for 2 hours.
  function readPcm16Wav(arrayBuffer) {
    const v = new DataView(arrayBuffer);
    const tag = (o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
    if (arrayBuffer.byteLength < 44 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
    let o = 12;
    let fmt = null;
    while (o + 8 <= arrayBuffer.byteLength) {
      const id = tag(o);
      const size = v.getUint32(o + 4, true);
      if (id === 'fmt ') {
        fmt = { format: v.getUint16(o + 8, true), channels: v.getUint16(o + 10, true),
          sampleRate: v.getUint32(o + 12, true), bits: v.getUint16(o + 22, true) };
      } else if (id === 'data' && fmt) {
        if (fmt.format !== 1 || fmt.bits !== 16) return null;
        const count = Math.floor(Math.min(size, arrayBuffer.byteLength - o - 8) / 2);
        return { ...fmt, samples: new Int16Array(arrayBuffer, o + 8, count) };
      }
      o += 8 + size + (size & 1);
    }
    return null;
  }

  async function computeWaveform(file, bins) {
    const arrayBuffer = await file.arrayBuffer();
    let numChannels, length, duration, channelData;
    const wav = readPcm16Wav(arrayBuffer);
    if (wav) {
      numChannels = wav.channels;
      length = Math.floor(wav.samples.length / numChannels);
      duration = length / wav.sampleRate;
      // interleaved int16 -> per-channel accessors
      channelData = [];
      for (let c = 0; c < numChannels; c++) {
        const ch = c;
        channelData.push({ at: (i) => wav.samples[i * numChannels + ch] / 32768 });
      }
    } else {
      const ctx = getAudioContext();
      const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
      numChannels = audioBuffer.numberOfChannels;
      length = audioBuffer.length;
      duration = audioBuffer.duration;
      channelData = [];
      for (let c = 0; c < numChannels; c++) {
        const data = audioBuffer.getChannelData(c);
        channelData.push({ at: (i) => data[i] });
      }
    }

    const binCount = Math.max(200, bins);
    const samplesPerBin = Math.max(1, Math.floor(length / binCount));
    const peaks = new Float32Array(binCount);
    let maxPeak = 0;

    for (let bin = 0; bin < binCount; bin++) {
      const start = bin * samplesPerBin;
      const end = Math.min(length, start + samplesPerBin);
      let peak = 0;
      for (let i = start; i < end; i++) {
        let sample = 0;
        for (let c = 0; c < numChannels; c++) sample += channelData[c].at(i);
        sample = Math.abs(sample / numChannels);
        if (sample > peak) peak = sample;
      }
      peaks[bin] = peak;
      if (peak > maxPeak) maxPeak = peak;
    }

    // Normalize to 0..1 so the drawn waveform always uses the full bar
    // height regardless of the recording's absolute loudness.
    if (maxPeak > 0) {
      for (let i = 0; i < binCount; i++) peaks[i] /= maxPeak;
    }

    // Finer peaks for the zoomed-in waveform (the coarse ones above, one per
    // pixel column, stay what the whole-recording view and the transmission
    // skip use).
    const fineCount = Math.max(binCount, Math.ceil(duration * WAVEFORM_FINE_PER_SEC));
    const samplesPerFine = length / fineCount;
    const fine = new Float32Array(fineCount);
    for (let b = 0; b < fineCount; b++) {
      const start = Math.floor(b * samplesPerFine);
      const end = Math.min(length, Math.floor((b + 1) * samplesPerFine));
      let peak = 0;
      for (let i = start; i < end; i++) {
        let sample = 0;
        for (let c = 0; c < numChannels; c++) sample += channelData[c].at(i);
        sample = Math.abs(sample / numChannels);
        if (sample > peak) peak = sample;
      }
      fine[b] = maxPeak > 0 ? peak / maxPeak : 0;
    }

    return { peaks, fine, duration };
  }

  // ---- Waveform zoom: wheel = zoom around the cursor, Shift+wheel (or a
  // sideways trackpad swipe) = pan, double-click = whole recording. While
  // zoomed and playing, the view pages along to keep the playhead in sight.
  const WAVEFORM_MIN_SPAN_SEC = 5;
  function waveformRange() {
    const dur = playback.duration || state.waveformDuration || 0;
    const v = state.waveformView;
    return v ? { start: v.start, end: v.end, dur } : { start: 0, end: dur, dur };
  }
  function waveformTimeToX(t, w) {
    const { start, end } = waveformRange();
    return end > start ? ((t - start) / (end - start)) * w : 0;
  }
  function waveformClientXToTime(clientX) {
    const rect = waveformCanvas.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const { start, end } = waveformRange();
    return start + frac * (end - start);
  }
  function setWaveformView(start, end) {
    const dur = playback.duration || state.waveformDuration || 0;
    if (!(dur > 0)) return;
    const span = Math.max(WAVEFORM_MIN_SPAN_SEC, Math.min(dur, end - start));
    if (span >= dur - 0.01) {
      state.waveformView = null;
    } else {
      const s0 = Math.max(0, Math.min(dur - span, start));
      state.waveformView = { start: s0, end: s0 + span };
    }
    updateWaveformZoomBadge();
    drawWaveform();
  }
  function updateWaveformZoomBadge() {
    const zoomEl = el('waveform-zoom');
    if (!zoomEl) return;
    const v = state.waveformView;
    const dur = playback.duration || state.waveformDuration || 0;
    zoomEl.classList.toggle('hidden', !v);
    if (v) {
      const z = dur / (v.end - v.start);
      zoomEl.textContent = `×${z.toFixed(z < 10 ? 1 : 0)} · ${formatDuration(v.start)}–${formatDuration(v.end)} · double-click for all`;
    }
  }
  waveformBarEl.addEventListener('wheel', (e) => {
    if (!state.waveformPeaks) return;
    e.preventDefault();
    const { start, end, dur } = waveformRange();
    if (!(dur > 0)) return;
    const span = end - start;
    const sideways = e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY);
    if (sideways) {
      if (!state.waveformView) return;          // nothing to pan at full width
      // Shift+wheel: most browsers report it as deltaY (some as deltaX)
      const delta = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      const shift = (delta / waveformCanvas.getBoundingClientRect().width) * span;
      setWaveformView(start + shift, end + shift);
      return;
    }
    const factor = Math.exp(e.deltaY * 0.002);    // wheel up = zoom in
    const anchor = waveformClientXToTime(e.clientX);
    const newSpan = Math.max(WAVEFORM_MIN_SPAN_SEC, Math.min(dur, span * factor));
    const frac = span > 0 ? (anchor - start) / span : 0;
    setWaveformView(anchor - frac * newSpan, anchor - frac * newSpan + newSpan);
  }, { passive: false });
  waveformBarEl.addEventListener('dblclick', () => setWaveformView(0, Infinity));

  // Peak (0..1) per pixel column of the zoomed view, from the fine peaks.
  function zoomedPeaks(w) {
    const fine = state.waveformFine;
    const { start, end, dur } = waveformRange();
    const out = new Float32Array(w);
    if (!fine || !(dur > 0)) return out;
    const perSec = fine.length / dur;
    for (let x = 0; x < w; x++) {
      const a = Math.floor((start + ((end - start) * x) / w) * perSec);
      const b = Math.max(a + 1, Math.floor((start + ((end - start) * (x + 1)) / w) * perSec));
      let peak = 0;
      for (let i = Math.max(0, a); i < Math.min(fine.length, b); i++) if (fine[i] > peak) peak = fine[i];
      out[x] = peak;
    }
    return out;
  }

  function drawWaveform() {
    if (!state.waveformPeaks) return;
    const w = waveformCanvas.width;
    const h = waveformCanvas.height;
    const mid = h / 2;

    const dur = playback.duration || state.waveformDuration;
    // zoomed in and playing: page along so the playhead stays in view
    if (state.waveformView && !playback.paused) {
      const v = state.waveformView;
      if (playback.currentTime > v.end || playback.currentTime < v.start) {
        const span = v.end - v.start;
        setWaveformView(playback.currentTime - span * 0.1, playback.currentTime + span * 0.9);
        return;                                 // (setWaveformView redrew)
      }
    }
    const peaks = state.waveformView ? zoomedPeaks(w) : state.waveformPeaks;
    const n = peaks.length;
    const playedPx = waveformTimeToX(playback.currentTime, w);
    const threshold = state.waveformThreshold;

    waveformCtx.clearRect(0, 0, w, h);
    for (let x = 0; x < n; x++) {
      const peak = peaks[x];
      const barH = Math.max(1, peak * h * 0.88);
      const isPlayed = x <= playedPx;
      const hasSignal = state.showTransmissionTint && peak >= threshold;

      // Played/unplayed here is generic playback-progress UI (not the
      // green/pink highlight-callsign feature), so it uses --ui-accent's
      // blue (matches style.css — canvas can't read CSS vars, so this is
      // just kept in sync by hand), not the neon green that's reserved
      // for the highlight feature elsewhere. hasSignal (amber) is a
      // separate, unrelated signal — real ATC transmission detected —
      // untouched.
      let color;
      if (isPlayed && hasSignal) color = '#2563eb';
      else if (isPlayed) color = 'rgba(37, 99, 235, 0.32)';
      else if (hasSignal) color = 'rgba(255, 183, 3, 0.55)';
      else color = '#c7cdd6'; // unplayed, no signal — muted-looking against the light bar background (matches --panel-border-ish)

      waveformCtx.fillStyle = color;
      waveformCtx.fillRect(x, mid - barH / 2, 1, barH);
    }

    drawBookmarks(w, h, dur);
    if (state.audioParts && dur > 0) {
      waveformCtx.save();
      waveformCtx.strokeStyle = 'rgba(26, 29, 35, 0.35)';
      waveformCtx.setLineDash([3, 3]);
      for (const part of state.audioParts.slice(1)) {
        const x = Math.round(waveformTimeToX(part.offsetSec, w)) + 0.5;
        waveformCtx.beginPath();
        waveformCtx.moveTo(x, 0);
        waveformCtx.lineTo(x, h);
        waveformCtx.stroke();
      }
      waveformCtx.restore();
    }
    if (subtitles) subtitles.drawWaveformMarks(waveformCtx, w, h, dur, (t) => waveformTimeToX(t, w));

    waveformCtx.strokeStyle = '#1a1d23'; // playhead — matches --text; was white, which vanished once the bar background went light
    waveformCtx.lineWidth = 1;
    waveformCtx.beginPath();
    waveformCtx.moveTo(playedPx + 0.5, 0);
    waveformCtx.lineTo(playedPx + 0.5, h);
    waveformCtx.stroke();
  }

  // Shows/hides the two bottom bars independently: the data bar needs
  // only a log (works even without audio, mirroring the log-only virtual
  // clock), the waveform bar needs audio. The wrapper is visible if
  // either is, and its rendered height naturally shrinks to whichever
  // sub-bar(s) are actually present since a hidden one takes no space.
  function updateBottomBarsVisibility() {
    const anyVisible = state.logReady || state.audioReady;
    bottomBarsEl.classList.toggle('hidden', !anyVisible);
    dataBarEl.classList.toggle('hidden', !state.logReady);
    waveformBarEl.classList.toggle('hidden', !state.audioReady);
    document.body.classList.toggle('has-bottom-bar', anyVisible);
  }

  async function loadWaveform(file) {
    const loadId = state.audioLoadId;
    updateBottomBarsVisibility();
    waveformCanvas.width = waveformBarEl.clientWidth || window.innerWidth;
    waveformCanvas.height = waveformCanvas.clientHeight || 48;
    state.waveformPeaks = null;
    waveformStatusEl.textContent = 'Decoding waveform…';

    try {
      const { peaks, fine, duration } = await computeWaveform(file, waveformCanvas.width);
      if (loadId !== state.audioLoadId) return; // a different file (or none) since
      state.waveformPeaks = peaks;
      state.waveformFine = fine;
      state.waveformView = null;
      state.waveformDuration = duration;
      updateWaveformZoomBadge();
      state.waveformThreshold = ATSEE_CONSTANTS.WAVEFORM_SIGNAL_THRESHOLD_FRACTION;
      waveformStatusEl.textContent = '';
      drawWaveform();
      updateRecordingGapNotice();
    } catch (err) {
      waveformStatusEl.textContent = `Waveform unavailable: ${err.message}`;
    }
  }

  function seekFromWaveformClientX(clientX) {
    playback.currentTime = waveformClientXToTime(clientX);
    if (!playback.usingAudio) renderFrame();
  }

  let waveformDragging = false;
  waveformBarEl.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return; // right-click is for bookmarks, not seeking
    waveformDragging = true;
    scrubDragging = true;
    seekFromWaveformClientX(e.clientX);
  });
  window.addEventListener('mousemove', (e) => {
    if (waveformDragging) seekFromWaveformClientX(e.clientX);
  });
  window.addEventListener('mouseup', () => {
    waveformDragging = false;
    scrubDragging = false;
  });
  waveformBarEl.addEventListener('touchstart', (e) => {
    waveformDragging = true;
    scrubDragging = true;
    seekFromWaveformClientX(e.touches[0].clientX);
  });
  waveformBarEl.addEventListener('touchmove', (e) => {
    if (waveformDragging) seekFromWaveformClientX(e.touches[0].clientX);
  });
  window.addEventListener('touchend', () => {
    waveformDragging = false;
    scrubDragging = false;
  });

  waveformTintToggle.addEventListener('change', (e) => {
    state.showTransmissionTint = e.target.checked;
    drawWaveform();
  });

  // ---- Data timeline bar ---------------------------------------------
  // Shows where in the *log's own* start->end span the currently-displayed
  // instant falls — the data equivalent of the audio elapsed/total
  // readout. Dragging it doesn't touch audio.currentTime: with audio
  // loaded, it solves the sync formula for the offset that would put the
  // dragged-to log position at the CURRENT audio position (i.e. "keep the
  // audio where it is, re-sync the data to it"); with no audio (log-only
  // virtual clock), there's no separate audio position to hold fixed, so
  // it just seeks the virtual clock directly, same as the data bar's own
  // played-position readout would then show.
  function drawDataBar() {
    dataBarEl.classList.toggle('no-lock', !dataBarLockApplies());
    const w = dataBarCanvas.width, h = dataBarCanvas.height;
    dataBarCtx.clearRect(0, 0, w, h);

    if (!state.snapshots.length) {
      dataBarStatusEl.textContent = 'No traffic log loaded';
      return;
    }

    const logStart = state.snapshots[0].t;
    const logEnd = state.snapshots[state.snapshots.length - 1].t;
    const span = logEnd - logStart;

    const fileStart = state.fileStartUtcMs != null ? state.fileStartUtcMs : logStart;
    const totalOffset = state.fineOffsetSec + state.coarseOffsetSec;
    const tAbsMs = computeAbsTimeMs(fileStart, playback.currentTime, totalOffset);

    const frac = span > 0 ? Math.max(0, Math.min(1, (tAbsMs - logStart) / span)) : 0;
    const playedPx = frac * w;

    dataBarCtx.fillStyle = '#c7cdd6'; // unplayed base fill — same muted light gray as the waveform bar's unplayed color
    dataBarCtx.fillRect(0, 0, w, h);
    dataBarCtx.fillStyle = 'rgba(37, 99, 235, 0.35)'; // played progress — same --ui-accent blue as the waveform bar, not the highlight-feature green
    dataBarCtx.fillRect(0, 0, playedPx, h);
    dataBarCtx.strokeStyle = '#2563eb';
    dataBarCtx.lineWidth = 2;
    dataBarCtx.beginPath();
    dataBarCtx.moveTo(playedPx, 0);
    dataBarCtx.lineTo(playedPx, h);
    dataBarCtx.stroke();

    const elapsedInLog = Math.max(0, (tAbsMs - logStart) / 1000);
    dataBarStatusEl.textContent =
      `Data: ${formatUtcClock(tAbsMs)}  (${formatDuration(elapsedInLog)} / ${formatDuration(span / 1000)} into log)`;
  }

  function seekFromDataBarClientX(clientX) {
    if (!state.snapshots.length) return;
    const rect = dataBarCanvas.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const logStart = state.snapshots[0].t;
    const logEnd = state.snapshots[state.snapshots.length - 1].t;
    const targetAbsMs = logStart + frac * (logEnd - logStart);

    if (playback.usingAudio && state.fileStartUtcMs != null) {
      // Hold audio position fixed; solve for the offset that puts the
      // dragged-to log instant there. t_abs = fileStart + (currentTime + offset)
      const totalOffsetSec = (targetAbsMs - state.fileStartUtcMs) / 1000 - playback.currentTime;
      setOffsetSeconds(totalOffsetSec);
    } else {
      // No audio anchor to hold fixed — just seek the virtual clock to
      // that point in the log's own timeline.
      playback.currentTime = (targetAbsMs - logStart) / 1000;
      renderFrame();
    }
  }

  // Lock: with audio loaded, dragging the data bar changes the audio<->traffic
  // sync, so it's locked against stray clicks. The lock button unlocks it;
  // it locks itself again after DATA_BAR_RELOCK_MS without being dragged.
  // (Without audio it's just the replay's scrub bar and is never locked.)
  const DATA_BAR_RELOCK_MS = 10000;
  const dataBarLockBtn = el('data-bar-lock');
  let dataBarLocked = true;
  let dataBarRelockTimer = null;
  function dataBarLockApplies() { return playback.usingAudio && state.fileStartUtcMs != null; }
  function setDataBarLocked(locked) {
    dataBarLocked = locked;
    clearTimeout(dataBarRelockTimer);
    if (!locked) dataBarRelockTimer = setTimeout(() => { if (!dataBarDragging) setDataBarLocked(true); }, DATA_BAR_RELOCK_MS);
    dataBarEl.classList.toggle('locked', locked);
    dataBarLockBtn.title = locked
      ? 'Locked — click to unlock, then drag to re-sync (locks again after 10 s untouched)'
      : 'Unlocked — drag the bar to re-sync; click to lock (locks by itself after 10 s untouched)';
  }
  function touchDataBar() { if (!dataBarLocked) setDataBarLocked(false); } // restart the 10 s
  dataBarLockBtn.addEventListener('mousedown', (e) => e.stopPropagation());
  dataBarLockBtn.addEventListener('touchstart', (e) => e.stopPropagation());
  dataBarLockBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setDataBarLocked(!dataBarLocked);
  });
  function dataBarCanDrag() {
    if (!dataBarLockApplies() || !dataBarLocked) return true;
    dataBarLockBtn.classList.remove('nudge');
    void dataBarLockBtn.offsetWidth;          // restart the hint animation
    dataBarLockBtn.classList.add('nudge');
    return false;
  }

  let dataBarDragging = false;
  dataBarEl.addEventListener('mousedown', (e) => {
    if (!dataBarCanDrag()) return;
    dataBarDragging = true;
    seekFromDataBarClientX(e.clientX);
    touchDataBar();
  });
  window.addEventListener('mousemove', (e) => {
    if (dataBarDragging) { seekFromDataBarClientX(e.clientX); touchDataBar(); }
  });
  window.addEventListener('mouseup', () => { if (dataBarDragging) touchDataBar(); dataBarDragging = false; });
  dataBarEl.addEventListener('touchstart', (e) => {
    if (!dataBarCanDrag()) return;
    dataBarDragging = true;
    seekFromDataBarClientX(e.touches[0].clientX);
    touchDataBar();
  });
  dataBarEl.addEventListener('touchmove', (e) => {
    if (dataBarDragging) { seekFromDataBarClientX(e.touches[0].clientX); touchDataBar(); }
  });
  window.addEventListener('touchend', () => { if (dataBarDragging) touchDataBar(); dataBarDragging = false; });

  // ---- Audio WAV conversion (fix mp3 seek drift) --------------------------
  // LiveATC archive downloads are VBR MP3 stream dumps with no real seek
  // table, so browsers estimate a seek position from a linear
  // bitrate*time guess that drifts from the true position — which
  // quietly misaligns the audio<->traffic sync this whole app depends
  // on. Re-encoding to CBR only mitigates this (still a bitrate*time
  // estimate, and some CBR files still confuse players' duration/seek
  // logic). Converting to WAV (in the browser, see js/audio-wav.js)
  // removes the estimate
  // entirely: PCM samples map linearly to byte offsets, so seeking is
  // exact. This never touches state.fileStartUtcMs/offset — only the
  // audio *source* is swapped, with position preserved, so sync stays
  // intact, and the waveform is redrawn from the WAV data too.

  // Loads a file into the <audio> element (+ waveform). `parseFilename`
  // is false when swapping in a converted-to-WAV replacement, so the
  // already-established fileStartUtcMs/sync isn't clobbered by the
  // "converted" filename (which wouldn't match the LiveATC pattern
  // anyway).
  function loadAudioFile(file, { parseFilename }) {
    const url = URL.createObjectURL(file);
    audioEl.src = url;
    state.audioReady = true;
    updateAttributionFooter();

    if (parseFilename) {
      const parsedMs = parseLiveAtcFilenameUtcMs(file.name);
      state.fileStartUtcMs = parsedMs;
      state.audioStartDetected = parsedMs != null ? 'filename' : 'none';
      state.waveformDuration = null; // the previous file's length; re-measured by loadWaveform
      updateRecordingGapNotice();
      maybeAutoSyncPlayback();
    }

    maybeStartLoop();
    loadWaveform(file); // decoded once here; not awaited so file loading UI doesn't block on it
  }

  // Swaps in a replacement audio source (the WAV-converted file) without
  // resetting playback position — setting .src always resets
  // currentTime, so this saves/restores it across the swap.
  function swapAudioSource(file) {
    const savedTime = audioEl.currentTime;
    const wasPlaying = !audioEl.paused;
    audioEl.addEventListener('loadedmetadata', () => {
      audioEl.currentTime = savedTime;
      if (wasPlaying) audioEl.play();
    }, { once: true });
    loadAudioFile(file, { parseFilename: false });
  }

  // No UI for this at all — it's not an optional/visible feature, it's
  // just how audio loading works when the browser can decode audio. Failures are
  // console-only; the app keeps using the original file (seeking may
  // drift) rather than surfacing an error the user can't act on anyway.
  // ATSee Web: converted in the browser (js/audio-wav.js) instead of by
  // the original server's ffmpeg endpoint — same 16-bit PCM WAV output.
  async function convertToWavAndSwapAudio(file) {
    const loadId = state.audioLoadId;
    try {
      const wavFile = await AudioWav.convertToWav(file);
      if (loadId !== state.audioLoadId || !state.audioReady) return; // replaced/unloaded meanwhile
      if (wavFile) swapAudioSource(wavFile);
    } catch (err) {
      console.warn(`ATSee: WAV conversion failed (${err.message}) — using original file, seeking may drift`);
    }
  }

  state.wavConvertAvailable = AudioWav.isSupported();

  // ---- Traffic fetch (static tiles, see js/traffic-store.js) -------------
  // Snapshots are built directly as objects in the browser now — there's
  // no big ndjson string to parse, so the original server version's
  // "payload too large for JSON.parse" guard no longer applies.

  function utcDateAndHHMM(ms) {
    const d = new Date(ms);
    return {
      date: `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`,
      hhmm: `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`,
    };
  }

  function loadSnapshots(snapshots, statusLabel) {
    clearSelectedPath(); // the old path belongs to the previous data
    state.adsbSnapshots = snapshots;
    state.snapshots = state.tracklog ? Tracklog.mergeIntoSnapshots(snapshots, state.tracklog) : snapshots;
    state.logReady = state.snapshots.length > 0;
    clearAlert();
    trafficStatus.textContent = statusLabel;
    trafficStatus.className = 'dz-status status-ok';

    if (state.logReady) {
      const first = state.snapshots[0].t;
      const last = state.snapshots[state.snapshots.length - 1].t;
      virtualClock.reset((last - first) / 1000);
      if (!playback.usingAudio) scrubBar.max = String(virtualClock.durationSec);
    }

    maybeAutoSyncPlayback();
    maybeStartLoop();
    updateBottomBarsVisibility();
    renderSpeedButtons();
    updateSteps();
    dataBarCanvas.width = dataBarEl.clientWidth || window.innerWidth;
    dataBarCanvas.height = dataBarCanvas.clientHeight || 22;
    drawDataBar();

    // IFR finder "Replay this flight": draw that aircraft's full path once its data is in
    if (state.pendingPathHex) {
      const pending = state.pendingPathHex;
      state.pendingPathHex = null;
      if (state.snapshots.some((snap) => snap.ac.some((a) => a.hex === pending.hex))) {
        toggleSelectedPath(pending);
        const { segments } = buildFullPath(pending.hex);
        if (segments.length && mapView.map) {
          const panelW = el('panel').offsetWidth || 0; // the panel sits over the right side of the map
          mapView.map.fitBounds(L.latLngBounds(segments.flat()), { paddingTopLeft: [40, 60], paddingBottomRight: [panelW + 40, 120] });
        }
      }
    }
  }

  // Loads traffic (static tiles via js/traffic-store.js) for a fixed window around the mp3's filename-derived
  // start time — LIVEATC_PRE_ROLL_MIN before, LIVEATC_POST_ROLL_MIN after
  // (config.js), not the audio's own duration. The extra slack on both
  // sides is deliberate room to fix audio/data sync by ear (fine/coarse
  // offset) without the data window itself running out. One-shot: the
  // whole window loads into state.snapshots up front, same as the old
  // manually-extracted-ndjson model — scrubbing/seeking within it is free,
  // no re-query per seek (see docs/hosted-service-spec.md's pan-to-requery
  // discussion for why that's explicitly not what this does).
  function clampRadiusNm(value, fallback) {
    return Math.min(ATSEE_CONSTANTS.MAX_QUERY_RADIUS_NM, Math.max(1, Number.isFinite(value) ? value : fallback));
  }

  function fetchTrafficForWindow(mp3StartMs) {
    // joined recordings: through the end of the last one, plus the same 15 min margin
    const postRollMin = state.audioSpanSec
      ? Math.max(ATSEE_CONSTANTS.LIVEATC_POST_ROLL_MIN, Math.ceil(state.audioSpanSec / 60) + 15)
      : ATSEE_CONSTANTS.LIVEATC_POST_ROLL_MIN;
    return fetchTrafficForRange(
      mp3StartMs - ATSEE_CONSTANTS.LIVEATC_PRE_ROLL_MIN * 60 * 1000,
      mp3StartMs + postRollMin * 60 * 1000,
    );
  }

  // Shared by the recording (window around the mp3's start) and the
  // replay-without-audio (window the user picked) paths.
  async function fetchTrafficForRange(startMs, endMs) {
    const fetchId = ++state.fetchId;
    const cfg = state.config;
    const radiusNm = clampRadiusNm(parseFloat(radiusSelect.value), 50);
    cfg.airport.radiusNm = radiusNm;

    const { date, hhmm: start } = utcDateAndHHMM(startMs);
    const { hhmm: end } = utcDateAndHHMM(endMs); // parse_window rolls this to the next day server-side if end <= start numerically

    trafficStatus.textContent = 'Fetching traffic…';
    trafficStatus.className = 'dz-status dz-loading';

    try {
      // ATSee Web: tiles are read straight from object storage and
      // resampled here (js/traffic-store.js) instead of POSTing to the
      // original server's /api/extract-traffic. The window is floored to
      // whole minutes, same as the server's HH:MM-based parse_window.
      const airport = findAirportByIcao(cfg.airport.icao);
      if (!airport) throw new Error(`ICAO "${cfg.airport.icao}" not found in the bundled airport dataset`);
      const data = await TrafficStore.extractTraffic({
        airport,
        radiusNm,
        startMs: Math.floor(startMs / 60000) * 60000,
        endMs: Math.floor(endMs / 60000) * 60000,
        onProgress: (done, total) => {
          if (total) trafficStatus.textContent = `Fetching traffic… ${done}/${total} tiles${radiusNm >= LARGE_RADIUS_NM ? ' (large radius, this may take a while)' : ''}`;
        },
      });

      if (fetchId !== state.fetchId) return; // superseded by a newer fetch

      // The query itself succeeded at this radius — whether or not it
      // found any aircraft, there's no need to re-fetch anything at or
      // under this radius again (see the radius <select> listener).
      state.loadedRadiusNm = radiusNm;

      if (!data.snapshotCount) {
        if (state.tracklog) {
          // No ADS-B in this window, but the track log can still play.
          loadSnapshots([], `Track log only · no ADS-B aircraft in ${start}–${end}Z`);
          return;
        }
        showAlert('No aircraft found', 'Nothing was tracked in this time window and radius. ADS-B coverage can be sparse at low altitudes and in remote areas — try a larger radius.', 'warn');
        return;
      }

      // Wait for WAV conversion (if it's running) before syncing — this
      // DB fetch usually resolves faster than the WAV round-trip, and
      // maybeAutoSyncPlayback's seek clamps against playback.duration
      // (audioEl.duration). Computed too early, that reads the original
      // MP3's duration, which VBR files can report inaccurately by a
      // few seconds (no proper seek table — the exact problem WAV
      // conversion exists to fix); swapAudioSource only copies the
      // numeric currentTime across the swap afterward, it doesn't
      // recompute it, so a seek clamped against the wrong MP3 duration
      // would otherwise stick even once the accurate WAV is in place.
      if (state.wavReadyPromise) await state.wavReadyPromise;
      if (fetchId !== state.fetchId) return;

      loadSnapshots(data.snapshots, `${data.aircraftCount} aircraft loaded · ${radiusNm} NM · ${start}–${end}Z`);
    } catch (err) {
      if (fetchId !== state.fetchId) return;
      showAlert('Couldn’t load traffic', `${err.message}. Check your connection and try again.`);
    }
  }

  // Fires the auto-fetch once both halves are ready (a parsed mp3 start
  // time, and a confirmed airport — set via the ICAO input, never as a
  // side effect of the mp3 drop itself). If the airport isn't confirmed
  // yet, queues it — applyAirport re-calls this once the user submits one.
  //
  // Also checks manifest.json's date list first: "no aircraft in this
  // window" (a real query that just found nothing) and "this date isn't
  // in the rolling data window at all" read identically otherwise, and
  // the second one is worth calling out distinctly since no radius/window
  // tweak will ever fix it.
  // ---- Coverage checks ------------------------------------------------------
  // The tiles only cover one region, one daily time window and the last few
  // UTC dates (manifest.json). These checks explain *why* a recording can't
  // show traffic before fetching anything, instead of a bare "no aircraft".
  const TZ_ABBR = { 'America/New_York': 'ET', 'America/Chicago': 'CT', 'America/Denver': 'MT', 'America/Los_Angeles': 'PT' };
  const LIVEATC_FILE_MIN = 30; // typical LiveATC archive file length

  function zonedParts(utcMs, tz) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(utcMs));
    const v = {};
    for (const p of parts) v[p.type] = p.value;
    return { y: +v.year, m: +v.month, d: +v.day, h: +v.hour % 24, mi: +v.minute, s: +v.second };
  }
  // UTC ms for a wall-clock time in an IANA time zone (DST-aware).
  function zonedToUtcMs(y, m, d, h, mi, tz) {
    const wall = Date.UTC(y, m - 1, d, h, mi);
    let guess = wall;
    for (let k = 0; k < 2; k++) {
      const z = zonedParts(guess, tz);
      guess = wall - (Date.UTC(z.y, z.m - 1, z.d, z.h, z.mi, z.s) - Math.floor(guess / 1000) * 1000);
    }
    return guess;
  }
  function utcDateStr(ms) { return new Date(ms).toISOString().slice(0, 10); }
  function fmtDay(dateStr) {
    return new Date(`${dateStr}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  }
  function fmtClock12(hhmm) {
    const [h, m] = hhmm.split(':').map(Number);
    return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
  }
  function fmtUtcHHMM(ms) { return new Date(ms).toISOString().slice(11, 16); }

  // Daily window from the manifest: new format {window:{start:{tz,time},end:{tz,time}}},
  // or the older East-only {localWindow:{tz,start,end}}.
  function manifestWindowSpec(m) {
    if (m && m.window && m.window.start) return { start: m.window.start, end: m.window.end };
    if (m && m.localWindow) {
      return { start: { tz: m.localWindow.tz, time: m.localWindow.start }, end: { tz: m.localWindow.tz, time: m.localWindow.end } };
    }
    return null;
  }
  // The daily window in UTC for the local day containing refMs — UTC
  // because LiveATC file names use UTC ("1600Z"); computed per day because
  // DST shifts it (12:30–00:30 UTC in winter, 11:30–23:30 UTC in summer).
  function windowLabelUtc(spec, refMs) {
    const z = zonedParts(refMs, spec.start.tz);
    const [a, b] = dayWindowMs(spec, z.y, z.m, z.d);
    return `${fmtUtcHHMM(a)}–${fmtUtcHHMM(b)} UTC`;
  }
  // Same window in the zones it's defined in, for a tooltip.
  function windowLabelLocal(spec) {
    const a = `${fmtClock12(spec.start.time)} ${TZ_ABBR[spec.start.tz] || spec.start.tz}`;
    const b = `${fmtClock12(spec.end.time)} ${TZ_ABBR[spec.end.tz] || spec.end.tz}`;
    return `${a} – ${b}`;
  }
  function dayWindowMs(spec, y, m, d) {
    const [sh, sm] = spec.start.time.split(':').map(Number);
    const [eh, em] = spec.end.time.split(':').map(Number);
    return [zonedToUtcMs(y, m, d, sh, sm, spec.start.tz), zonedToUtcMs(y, m, d, eh, em, spec.end.tz)];
  }
  function regionName(m) {
    if (m && m.regionName === 'CONUS') return 'Continental US (CONUS)';
    if (m && m.regionName) return m.regionName;
    return 'US East';
  }

  // How a recording starting at recStartMs relates to the data:
  //   {outside:true}                      — no part of it is inside the daily window
  //   {partial, needed:[dates], missing:[dates]} — otherwise
  function assessCoverage(manifest, recStartMs) {
    const spec = manifestWindowSpec(manifest);
    const qs = recStartMs - ATSEE_CONSTANTS.LIVEATC_PRE_ROLL_MIN * 60000;
    const qe = recStartMs + ATSEE_CONSTANTS.LIVEATC_POST_ROLL_MIN * 60000;
    const recEnd = recStartMs + LIVEATC_FILE_MIN * 60000;
    let ws = qs, we = qe, partial = false;
    if (spec) {
      const z = zonedParts(recStartMs, spec.start.tz);
      let best = null;
      for (const delta of [-1, 0, 1]) {
        const day = new Date(Date.UTC(z.y, z.m - 1, z.d + delta));
        const [a, b] = dayWindowMs(spec, day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate());
        const os = Math.max(a, recStartMs), oe = Math.min(b, recEnd);
        if (oe > os && (!best || oe - os > best.oe - best.os)) best = { a, b, os, oe };
      }
      if (!best) return { outside: true, spec };
      ws = best.a; we = best.b;
      partial = best.os > recStartMs || best.oe < recEnd;
    }
    const cs = Math.max(qs, ws), ce = Math.min(qe, we);
    const needed = [];
    for (let h = Math.floor(cs / 3600000); h <= Math.floor(ce / 3600000); h++) {
      const ds = utcDateStr(h * 3600000);
      if (!needed.includes(ds)) needed.push(ds);
    }
    const available = new Set(manifest.dates || []);
    return { spec, partial, needed, missing: needed.filter((ds) => !available.has(ds)) };
  }

  // manifest.dates = rolling last-N-days window + any pinned dates kept
  // outside it (manifest.pinnedDates, see _atsee_pipeline/pinned_dates.txt).
  // Describes them as "Nov 21 – Nov 27, plus Oct 15".
  function splitManifestDates(manifest) {
    const pinned = new Set(manifest.pinnedDates || []);
    const all = manifest.dates || [];
    return { rolling: all.filter((d) => !pinned.has(d)), pinned: all.filter((d) => pinned.has(d)) };
  }
  function availableDatesText(manifest, { withDays = false } = {}) {
    const { rolling, pinned } = splitManifestDates(manifest);
    const days = manifest.retentionDays || 7;
    let text = rolling.length
      ? `${fmtDay(rolling[0])} – ${fmtDay(rolling[rolling.length - 1])}${withDays ? ` (last ${days} days)` : ''}`
      : '';
    if (pinned.length) text += `${text ? ', plus ' : ''}${pinned.map(fmtDay).join(', ')}`;
    return text || 'none yet';
  }

  function missingDateMessage(ds, manifest) {
    const today = utcDateStr(Date.now());
    const yesterday = utcDateStr(Date.now() - 86400000);
    const { rolling } = splitManifestDates(manifest);
    const days = manifest.retentionDays || 7;
    const range = availableDatesText(manifest);
    if (ds > today) return { title: 'Recording date is in the future', body: `This recording is dated ${fmtDay(ds)}. Traffic is available for ${range}.` };
    if (ds === today) return { title: 'Today’s traffic isn’t available yet', body: `Each day’s traffic is added the next morning, around 4:30 AM ET. Available now: ${range}.` };
    if (ds === yesterday) return { title: `Traffic for ${fmtDay(ds)} isn’t ready yet`, body: `It’s usually added by about 4:30 AM ET the next morning. Available now: ${range}.` };
    if (!rolling.length || ds < rolling[0]) return { title: 'No traffic data for this date', body: `This recording is from ${fmtDay(ds)}. Traffic is only kept for the last ${days} days (${range}).` };
    return { title: 'No traffic data for this date', body: `There’s no traffic for ${fmtDay(ds)}. Available: ${range}.` };
  }

  function setCoverageNotice(text) {
    coverageNoticeEl.textContent = text || '';
    coverageNoticeEl.classList.toggle('hidden', !text);
  }

  // LiveATC archives are 30-minute blocks, but when the feed drops out the
  // missing minutes are simply absent from the file — and an MP3 carries no
  // timestamps, so there's no way to tell where the gap was. Everything after
  // a gap then plays early relative to the traffic. We can't fix that
  // automatically, but a recording that's clearly shorter than 30 minutes is
  // a reliable sign, so say so. Uses the decoded length (state.waveformDuration),
  // not <audio>.duration, which is only an estimate for these VBR files.
  const LIVEATC_BLOCK_SEC = 30 * 60;
  const RECORDING_GAP_NOTICE_MIN_SEC = 60;
  function formatMinSec(sec) {
    const m = Math.floor(sec / 60);
    const s = Math.round(sec % 60);
    return m > 0 ? `${m} min ${s} s` : `${s} s`;
  }
  function updateRecordingGapNotice() {
    if (state.audioParts) {
      // joined: each file is re-anchored at its own start, so a short one only
      // drifts until the next file begins
      const short = state.audioParts.filter((p) => LIVEATC_BLOCK_SEC - p.durationSec >= RECORDING_GAP_NOTICE_MIN_SEC);
      const notes = [...(state.audioJoinWarnings || [])];
      if (short.length) {
        notes.push(`${short.map((p) => `${p.name} is ${formatDuration(p.durationSec)}`).join('; ')} — shorter than the 30-minute block `
          + `(the feed dropped out), so within ${short.length > 1 ? 'those files' : 'that file'} the audio can run ahead of the traffic. `
          + 'It lines up again at the next file.');
      }
      recordingGapNoticeEl.textContent = notes.join(' ');
      recordingGapNoticeEl.classList.toggle('hidden', !notes.length);
      return;
    }
    const dur = state.waveformDuration;
    const missing = LIVEATC_BLOCK_SEC - dur;
    const show = state.audioReady && state.audioStartDetected === 'filename'
      && Number.isFinite(dur) && missing >= RECORDING_GAP_NOTICE_MIN_SEC;
    recordingGapNoticeEl.textContent = show
      ? `This recording is ${formatDuration(dur)} long, but LiveATC archives are 30-minute blocks — `
        + `about ${formatMinSec(missing)} of audio is missing (the feed dropped out). The file has no timestamps, `
        + `so after a gap the audio runs ahead of the traffic. If calls stop matching the aircraft, drag the data bar to re-align.`
      : '';
    recordingGapNoticeEl.classList.toggle('hidden', !show);
  }

  // Prominent alert box in step 2 for anything that stops traffic from
  // loading (kind 'error', red) or leaves it empty (kind 'warn', amber).
  function showAlert(title, body, kind = 'error') {
    trafficAlertEl.querySelector('.alert-title').textContent = title;
    trafficAlertEl.querySelector('.alert-body').textContent = body;
    trafficAlertEl.className = `alert alert-${kind}`;
    trafficStatus.textContent = '';
    trafficStatus.className = 'dz-status';
    dropMediaEl.classList.toggle('sync-error', kind === 'error');
  }
  function clearAlert() {
    trafficAlertEl.className = 'alert hidden';
    dropMediaEl.classList.remove('sync-error');
  }

  // Fires the auto-fetch once both halves are ready (a parsed recording
  // start time and a confirmed airport). Runs the coverage checks above
  // first: hard misses (outside the daily window, date not available)
  // stop with an explanation; soft ones (only part of the recording
  // covered) fetch anyway and add a note.
  async function maybeFetchTrafficForLoadedAudio() {
    if (state.fileStartUtcMs == null) return;
    if (!state.airportReady) {
      state.pendingTrafficFetch = true;
      return;
    }

    setCoverageNotice('');
    clearAlert();
    trafficStatus.textContent = 'Checking traffic data…';
    trafficStatus.className = 'dz-status dz-loading';
    let manifest = null;
    try {
      manifest = await TrafficStore.getManifest({ refresh: true });
    } catch (err) {
      // Coverage check itself failed (network, etc.) — don't block on it,
      // just proceed and let the real fetch below surface its own error.
    }

    if (manifest) {
      const a = assessCoverage(manifest, state.fileStartUtcMs);
      if (a.outside) {
        const z = new Date(state.fileStartUtcMs).toISOString().slice(11, 16);
        showAlert('Outside the hours with traffic data',
          `This recording starts at ${z} UTC. Traffic is only available ${windowLabelUtc(a.spec, state.fileStartUtcMs)} each day.`);
        return;
      }
      if (a.needed.length && a.missing.length === a.needed.length) {
        const msg = missingDateMessage(a.missing[0], manifest);
        showAlert(msg.title, msg.body);
        return;
      }
      const notes = [];
      if (a.partial && a.spec) notes.push(`Traffic covers only part of this recording (data window: ${windowLabelUtc(a.spec, state.fileStartUtcMs)}).`);
      if (a.missing.length) {
        const firstPresent = a.needed.find((ds) => !a.missing.includes(ds));
        const onlyLaterMissing = a.missing.every((ds) => ds > firstPresent);
        notes.push(onlyLaterMissing && a.missing[0] >= utcDateStr(Date.now() - 86400000)
          ? 'The last part of this recording’s traffic isn’t available yet — it will be added by tomorrow morning.'
          : `Part of this recording’s traffic is missing. ${missingDateMessage(a.missing[0], manifest).body}`);
      }
      setCoverageNotice(notes.join(' '));
    }

    fetchTrafficForWindow(state.fileStartUtcMs);
  }

  // Step 1 heads-up: an airport outside the covered region (Alaska, Hawaii,
  // abroad, …) can still be set, but no traffic will ever load for it.
  async function updateAirportCoverage(airport) {
    airportCoverageEl.classList.add('hidden');
    let manifest = null;
    try { manifest = await TrafficStore.getManifest(); } catch (e) { return; }
    const r = manifest && manifest.region;
    if (!r || !state.config || state.config.airport.icao !== airport.icao) return;
    const inside = airport.lat >= r.latMin && airport.lat <= r.latMax && airport.lon >= r.lonMin && airport.lon <= r.lonMax;
    if (!inside) {
      airportCoverageEl.textContent = `Outside traffic coverage — data is ${manifest.regionName || 'US East'} only, so no aircraft will load for this airport.`;
      airportCoverageEl.classList.remove('hidden');
    }
  }

  const LARGE_RADIUS_NM = 100;
  function updateRadiusNote() {
    const large = parseFloat(radiusSelect.value) >= LARGE_RADIUS_NM;
    radiusNoteEl.textContent = large ? 'Large radius — loading can take a while in busy airspace.' : '';
    radiusNoteEl.classList.toggle('hidden', !large);
  }
  radiusSelect.addEventListener('change', updateRadiusNote);
  updateRadiusNote();

  // Re-queries only when the newly selected radius is actually wider than
  // what's already loaded — a narrower radius is already covered by the
  // existing data (no DB round-trip needed), and once loadedRadiusNm has
  // hit the server-side cap there's nothing wider left to fetch anyway.
  radiusSelect.addEventListener('change', () => {
    const replaying = state.fileStartUtcMs == null && state.replayRange;
    if (state.loadedRadiusNm == null || (state.fileStartUtcMs == null && !replaying)) return;
    if (state.loadedRadiusNm >= ATSEE_CONSTANTS.MAX_QUERY_RADIUS_NM) return;
    const newRadius = clampRadiusNm(parseFloat(radiusSelect.value), 50);
    if (newRadius <= state.loadedRadiusNm) return;
    if (!replaying && state.audioSpanSec && state.audioSpanSec > maxReplayMinutes(newRadius) * 60) {
      trafficStatus.textContent = `The joined recordings are too long for ${newRadius} NM (up to ${maxReplayMinutes(newRadius) / 60} hours) — traffic stays at ${state.loadedRadiusNm} NM.`;
      trafficStatus.className = 'dz-status status-warn';
      return;
    }
    if (replaying && state.replayRange.endMs - state.replayRange.startMs > maxReplayMinutes(newRadius) * 60000) {
      // too long for this radius (see maxReplayMinutes) — the Length select
      // was just clamped; reload from there instead of widening in place
      trafficStatus.textContent = `${newRadius} NM replays up to ${maxReplayMinutes(newRadius) / 60} hours — press Load traffic again.`;
      trafficStatus.className = 'dz-status status-warn';
      return;
    }
    if (replaying) fetchTrafficForRange(state.replayRange.startMs, state.replayRange.endMs);
    else fetchTrafficForWindow(state.fileStartUtcMs);
  });

  // stitched: the result of joining several recordings (js/audio-stitch.js),
  // or null for a single file.
  function handleAudioFile(file, stitched = null) {
    state.audioLoadId++;
    state.replayRange = null;
    state.audioParts = stitched ? stitched.parts : null;
    state.audioSpanSec = stitched ? stitched.spanSec : null;
    state.audioJoinWarnings = stitched ? stitched.warnings : null;
    showSourcePane('recording');
    audioStatus.textContent = stitched
      ? `${stitched.parts[0].name} + ${stitched.parts.length - 1} more (${formatDuration(stitched.spanSec)} joined)`
      : file.name;
    audioStatus.className = 'dz-status dz-file';
    state.logReady = false;
    clearAlert();
    setCoverageNotice('');
    trafficStatus.textContent = '';
    updateSteps();
    loadAudioFile(file, { parseFilename: true });
    renderSpeedButtons();
    if (state.fileStartUtcMs == null) {
      showAlert('Can’t read the recording time', 'The file name needs a date like Nov-26-2026 and a UTC time like 1600Z (the LiveATC archive name has both).');
    }

    // Always convert when the browser can — raw LiveATC mp3 seeking drifts
    // badly enough that this isn't optional; the manual button next to
    // the status text is just a retry if this attempt fails. Stashed on
    // state so fetchTrafficForWindow can wait for it before syncing —
    // see the comment there.
    state.wavReadyPromise = state.wavConvertAvailable ? convertToWavAndSwapAudio(file) : null;

    // Cross-check only (see guessIcaoFromFilename) — never sets the
    // airport itself. A confirmed airport that disagrees with the
    // filename's guess is flagged (wrong file dropped?); an empty,
    // not-yet-confirmed field gets pre-filled as a convenience, not
    // auto-submitted.
    state.audioFileName = file.name;
    loadBookmarks();
    // callsigns written into the file name(s) -> green highlight
    const nameCallsigns = (stitched ? stitched.parts.map((p) => p.name) : [file.name]).flatMap(parseFilenameCallsigns);
    if (nameCallsigns.length) addHighlightTerms('green', nameCallsigns.join(','));
    if (subtitles) subtitles.onAudioChanged();
    updateAirportMismatch();

    maybeFetchTrafficForLoadedAudio();
  }

  // Drops the loaded recording (switching to replay-without-audio): the
  // virtual clock takes over as the time source (see `playback`).
  function unloadAudio() {
    if (!state.audioReady) return;
    state.audioLoadId++;
    audioEl.pause();
    audioEl.removeAttribute('src');
    audioEl.load();
    state.audioReady = false;
    state.fileStartUtcMs = null;
    state.audioStartDetected = 'none';
    state.audioFileName = null;
    state.audioParts = null;
    state.audioSpanSec = null;
    if (subtitles) subtitles.onAudioChanged();
    state.bookmarks = [];
    state.bookmarkViews = {};
    updateBookmarkButtons();
    state.wavReadyPromise = null;
    state.waveformPeaks = null;
    state.waveformFine = null;
    state.waveformView = null;
    state.waveformDuration = null;
    audioStatus.textContent = '';
    audioStatus.className = 'dz-status';
    dropMediaEl.classList.remove('loaded', 'sync-error');
    el('media-input').value = '';
    setSyncErrorState(false);
    updateRecordingGapNotice();
    updateAirportMismatch();
    updateAttributionFooter();
    updateBottomBarsVisibility();
    playPauseBtn.textContent = PLAY_ICON;
  }

  // ---- Step 2 source tabs: LiveATC recording | Replay without audio --------
  const sourceTabs = document.querySelectorAll('.source-tab');
  const sourcePanes = document.querySelectorAll('.source-pane');
  const replayDateSel = el('replay-date');
  const replayStartInput = el('replay-start');
  const replayLengthSel = el('replay-length');
  const replayLengthNoteEl = el('replay-length-note');
  const replayHoursEl = el('replay-hours');

  // Replay length limit by radius: every loaded aircraft is pre-resampled on
  // a 2 s grid and kept in memory, so length x busy-airspace radius is what
  // can stall the tab. 50 NM or less: up to 6 hours; wider: up to 2 hours.
  const LONG_REPLAY_MAX_RADIUS_NM = 50;
  function maxReplayMinutes(radiusNm) {
    return radiusNm <= LONG_REPLAY_MAX_RADIUS_NM ? 360 : 120;
  }
  function updateReplayLengthLimit() {
    const radius = parseFloat(radiusSelect.value);
    const maxMin = maxReplayMinutes(radius);
    let clamped = false;
    for (const opt of replayLengthSel.options) {
      const tooLong = parseInt(opt.value, 10) > maxMin;
      opt.disabled = tooLong;
      if (tooLong && opt.selected) clamped = true;
    }
    if (clamped) replayLengthSel.value = String(maxMin);
    const limited = maxMin < 360;
    replayLengthNoteEl.textContent = limited
      ? `Up to ${maxMin / 60} hours at ${radius} NM — choose ${LONG_REPLAY_MAX_RADIUS_NM} NM or less for up to 6 hours.`
      : '';
    replayLengthNoteEl.classList.toggle('hidden', !limited);
  }
  radiusSelect.addEventListener('change', updateReplayLengthLimit);
  updateReplayLengthLimit();
  const replayLoadBtn = el('replay-load-btn');
  let replayManifest = null;

  function showSourcePane(name) {
    sourceTabs.forEach((t) => {
      const on = t.dataset.source === name;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', String(on));
    });
    sourcePanes.forEach((p) => { p.hidden = p.dataset.pane !== name; });
    if (name === 'replay') refreshReplayDates();
  }
  sourceTabs.forEach((t) => t.addEventListener('click', () => showSourcePane(t.dataset.source)));

  async function refreshReplayDates() {
    try {
      replayManifest = await TrafficStore.getManifest({ refresh: true });
    } catch (e) {
      return;
    }
    const dates = ((replayManifest && replayManifest.dates) || []).slice().reverse(); // newest first
    const prev = replayDateSel.value;
    replayDateSel.innerHTML = '';
    for (const ds of dates) {
      const opt = document.createElement('option');
      opt.value = ds;
      opt.textContent = ds; // YYYY-MM-DD (UTC date)
      replayDateSel.appendChild(opt);
    }
    if (dates.includes(prev)) replayDateSel.value = prev;
    if (!dates.length) replayHoursEl.textContent = 'No traffic data available yet.';
    else updateReplayHours();
  }

  // Start-time choices: every 15 minutes inside that UTC date's traffic
  // hours (a <select> rather than <input type=time>, which shows the
  // browser's local 12/24-hour format — confusing for a UTC field).
  const REPLAY_STEP_MIN = 15;
  function updateReplayHours() {
    const spec = replayManifest && manifestWindowSpec(replayManifest);
    const ds = replayDateSel.value;
    replayHoursEl.textContent = spec && ds
      ? `Traffic hours that day: ${windowLabelUtc(spec, Date.parse(`${ds}T18:00:00Z`))}`
      : '';
    if (!ds) return;
    const dayStart = Date.parse(`${ds}T00:00:00Z`);
    const prev = replayStartInput.value;
    const times = [];
    for (let m = 0; m < 24 * 60; m += REPLAY_STEP_MIN) {
      const t = dayStart + m * 60000;
      if (!spec || replayCoveredMs(spec, t, t + REPLAY_STEP_MIN * 60000) > 0) times.push(fmtUtcHHMM(t));
    }
    replayStartInput.innerHTML = times.map((hm) => `<option value="${hm}">${hm}Z</option>`).join('');
    replayStartInput.value = times.includes(prev) ? prev : (times.includes('15:00') ? '15:00' : (times[0] || ''));
  }
  replayDateSel.addEventListener('change', updateReplayHours);

  // Milliseconds of [startMs, endMs) inside the daily data window(s).
  function replayCoveredMs(spec, startMs, endMs) {
    const z = zonedParts(startMs, spec.start.tz);
    let covered = 0;
    for (const delta of [-1, 0, 1]) {
      const day = new Date(Date.UTC(z.y, z.m - 1, z.d + delta));
      const [a, b] = dayWindowMs(spec, day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate());
      covered += Math.max(0, Math.min(b, endMs) - Math.max(a, startMs));
    }
    return covered;
  }

  async function loadReplay() {
    if (!state.airportReady) return;
    const ds = replayDateSel.value;
    const hhmm = replayStartInput.value;
    if (!ds || !/^\d{2}:\d{2}$/.test(hhmm)) return;
    const startMs = Date.parse(`${ds}T${hhmm}:00Z`);
    const lengthMin = Math.min(parseInt(replayLengthSel.value, 10), maxReplayMinutes(parseFloat(radiusSelect.value)));
    const endMs = startMs + lengthMin * 60000;

    unloadAudio();
    clearAlert();
    setCoverageNotice('');
    setOffsetSeconds(0);
    state.replayRange = { startMs, endMs };
    state.logReady = false;
    state.loadedRadiusNm = null;
    updateSteps();
    renderSpeedButtons();

    const spec = replayManifest && manifestWindowSpec(replayManifest);
    if (spec) {
      const covered = replayCoveredMs(spec, startMs, endMs);
      if (!covered) {
        showAlert('Outside the hours with traffic data',
          `Traffic is only available ${windowLabelUtc(spec, startMs)} each day — pick a start time in that range.`);
        return;
      }
      if (covered < endMs - startMs) setCoverageNotice('Part of this time range is outside the daily traffic hours, so that part will be empty.');
    }
    fetchTrafficForRange(startMs, endMs);
  }
  replayLoadBtn.addEventListener('click', loadReplay);

  // One drop / selection can hold several recordings: they're collected and,
  // when there's more than one, joined into one timeline (js/audio-stitch.js).
  let droppedAudio = [];
  wireMultiDropzone(dropMediaEl, el('media-input'), (file) => {
    if (subtitles && subtitles.isSubtitleFile(file)) { subtitles.loadFile(file); return; } // an .srt dropped with the mp3
    if (!state.airportReady) return; // step 2 unlocks once an airport is set
    const name = (file.name || '').toLowerCase();
    const looksLikeAudio = /\.(mp3|wav|m4a|aac|ogg)$/.test(name) || (file.type || '').startsWith('audio/');
    if (!looksLikeAudio) {
      showAlert('Not an audio file', `“${file.name}” isn’t an audio file. Drop the LiveATC .mp3 recording.`);
      return;
    }
    droppedAudio.push(file);
    if (droppedAudio.length === 1) {
      setTimeout(() => {   // after the rest of this drop's files have been handed over
        const files = droppedAudio;
        droppedAudio = [];
        if (files.length > 1 && audioStitch) handleSeveralAudioFiles(files);
        else handleAudioFile(files[0]);
      }, 0);
    }
  });

  async function handleSeveralAudioFiles(files) {
    const loadId = ++state.audioLoadId;
    clearAlert();
    audioStatus.textContent = `Joining ${files.length} recordings…`;
    audioStatus.className = 'dz-status dz-loading';
    let stitched;
    try {
      stitched = await audioStitch.stitch(files, (done, total) => {
        if (loadId === state.audioLoadId) audioStatus.textContent = `Joining ${total} recordings… ${done}/${total}`;
      });
    } catch (err) {
      if (loadId !== state.audioLoadId) return;
      audioStatus.textContent = '';
      audioStatus.className = 'dz-status';
      showAlert('Couldn’t join the recordings', err.message);
      return;
    }
    if (loadId !== state.audioLoadId) return; // something else was loaded meanwhile
    const spanMin = stitched.spanSec / 60;
    const maxMin = maxReplayMinutes(parseFloat(radiusSelect.value));
    if (spanMin > maxMin) {
      audioStatus.textContent = '';
      audioStatus.className = 'dz-status';
      showAlert('Too long for this traffic radius',
        `The recordings span ${formatDuration(stitched.spanSec)}. At ${radiusSelect.value} NM traffic can cover up to ${maxMin / 60} hours — `
        + `choose ${LONG_REPLAY_MAX_RADIUS_NM} NM or less (up to 6 hours), or fewer files.`);
      return;
    }
    handleAudioFile(stitched.file, stitched);
  }

  // ---- Transport ------------------------------------------------------
  playPauseBtn.addEventListener('click', () => {
    if (playback.paused) playback.play(); else playback.pause();
  });
  audioEl.addEventListener('play', () => playPauseBtn.textContent = PAUSE_ICON);
  audioEl.addEventListener('pause', () => playPauseBtn.textContent = PLAY_ICON);

  audioEl.addEventListener('loadedmetadata', () => {
    scrubBar.max = String(audioEl.duration || 0);
  });

  scrubBar.addEventListener('mousedown', () => scrubDragging = true);
  scrubBar.addEventListener('touchstart', () => scrubDragging = true);
  window.addEventListener('mouseup', () => scrubDragging = false);
  window.addEventListener('touchend', () => scrubDragging = false);
  scrubBar.addEventListener('input', () => {
    playback.currentTime = parseFloat(scrubBar.value);
    if (!playback.usingAudio) renderFrame();
  });

  // ---- ForeFlight track log (CSV) -----------------------------------------
  // Your own flight from a ForeFlight track log: merged into the snapshots as
  // one more aircraft, replacing that airplane's ADS-B entries (matched by
  // the ICAO address derived from the tail number, or by callsign = tail).
  // Times are GPS UTC on both sides, so no sync step is needed.
  const tracklogInfoEl = el('tracklog-info');
  const tracklogActionsEl = el('tracklog-actions');
  const dropTracklogEl = el('drop-tracklog');

  function remergeTracklog() {
    const base = state.adsbSnapshots || [];
    if (!base.length && !state.logReady) return; // nothing loaded yet — merges on the next load
    clearSelectedPath();
    state.snapshots = state.tracklog ? Tracklog.mergeIntoSnapshots(base, state.tracklog) : base;
    state.logReady = state.snapshots.length > 0;
    if (!state.logReady) virtualClock.reset(0);
    updateBottomBarsVisibility();
    updateSteps();
    renderFrame();
    drawDataBar();
  }

  // Breadcrumb: the track log's route from its start up to the current
  // playback time, like ForeFlight's track display — the whole flight once
  // playback reaches the end. Points are thinned to one per 2 s and the line
  // is only rebuilt when "now" crosses into a new point.
  const breadcrumbToggle = el('toggle-tracklog-breadcrumb');
  let breadcrumbPts = null;     // { t: [...ms], ll: [[lat, lon], ...] } for the loaded track log
  let breadcrumbShownIdx = -1;

  function prepareBreadcrumb(log) {
    breadcrumbPts = null;
    breadcrumbShownIdx = -1;
    if (!log) { mapView.setTracklogBreadcrumb(null); return; }
    const t = [], ll = [];
    let lastT = -Infinity;
    for (const p of log.points) {
      if (p.t - lastT < 2000) continue;
      t.push(p.t); ll.push([p.lat, p.lon]); lastT = p.t;
    }
    breadcrumbPts = { t, ll };
  }

  function updateTracklogBreadcrumb(tAbsMs) {
    if (!breadcrumbPts || !breadcrumbToggle.checked || !state.logReady) {
      if (breadcrumbShownIdx !== -1) { mapView.setTracklogBreadcrumb(null); breadcrumbShownIdx = -1; }
      return;
    }
    const ts = breadcrumbPts.t;
    let lo = 0, hi = ts.length; // first index with t > tAbsMs
    while (lo < hi) { const mid = (lo + hi) >> 1; if (ts[mid] <= tAbsMs) lo = mid + 1; else hi = mid; }
    if (lo === breadcrumbShownIdx) return;
    breadcrumbShownIdx = lo;
    mapView.setTracklogBreadcrumb(lo >= 2 ? breadcrumbPts.ll.slice(0, lo) : null);
  }
  breadcrumbToggle.addEventListener('change', () => { breadcrumbShownIdx = -2; renderFrame(); });

  function showTracklogInfo(log) {
    const day = utcDateStr(log.startMs);
    const span = `${fmtUtcHHMM(log.startMs)}–${fmtUtcHHMM(log.endMs)}Z`;
    const replaces = log.hex ? ` · replaces ADS-B ${log.hex.toUpperCase()}` : '';
    tracklogInfoEl.innerHTML = '';
    const sw = document.createElement('span');
    sw.className = 'tracklog-swatch';
    const txt = document.createElement('span');
    txt.textContent = `${log.tail || 'Track log'} · ${day} ${span} · ${log.points.length.toLocaleString()} points${replaces}`;
    tracklogInfoEl.append(sw, txt);
    tracklogInfoEl.className = 'step-note';
    tracklogActionsEl.classList.remove('hidden');
    el('tracklog-breadcrumb-row').classList.remove('hidden');
  }

  async function handleTracklogFile(file) {
    try {
      const log = Tracklog.parseForeFlightCsv(await readFileAsText(file));
      state.tracklog = log;
      prepareBreadcrumb(log);
      showTracklogInfo(log);
      remergeTracklog();
    } catch (err) {
      tracklogInfoEl.textContent = `Couldn’t read “${file.name}”: ${err.message}.`;
      tracklogInfoEl.className = 'step-note status-error';
    }
  }

  function removeTracklog() {
    state.tracklog = null;
    prepareBreadcrumb(null);
    tracklogInfoEl.className = 'step-note hidden';
    tracklogActionsEl.classList.add('hidden');
    el('tracklog-breadcrumb-row').classList.add('hidden');
    dropTracklogEl.classList.remove('loaded');
    el('tracklog-input').value = '';
    remergeTracklog();
  }

  // Loads the flight's whole time span: with ADS-B traffic when that date is
  // in the data, otherwise the track log on its own.
  async function replayTracklogFlight() {
    const log = state.tracklog;
    if (!log) return;
    if (!state.airportReady) {
      if (!log.origin || !findAirportByIcao(log.origin)) {
        tracklogInfoEl.textContent = 'Set an airport first (step 1).';
        tracklogInfoEl.className = 'step-note status-warn';
        return;
      }
      icaoLookupInput.value = log.origin;
      doIcaoLookup();
    }
    let manifest = null;
    try { manifest = await TrafficStore.getManifest({ refresh: true }); } catch (e) { /* treat as no data */ }
    const day = utcDateStr(log.startMs);
    const STEP = 15 * 60000;
    const startMs = Math.floor(log.startMs / STEP) * STEP;
    const endMs = Math.ceil(log.endMs / STEP) * STEP;

    showSourcePane('replay');
    unloadAudio();
    clearAlert();
    setCoverageNotice('');
    setOffsetSeconds(0);
    state.loadedRadiusNm = null;
    renderSpeedButtons();
    if (manifest && (manifest.dates || []).includes(day)) {
      state.replayRange = { startMs, endMs };
      state.logReady = false;
      updateSteps();
      fetchTrafficForRange(startMs, endMs);
    } else {
      state.replayRange = null;
      loadSnapshots([], `Track log only · ${day} ${fmtUtcHHMM(log.startMs)}–${fmtUtcHHMM(log.endMs)}Z`);
      setCoverageNotice(`There’s no ADS-B traffic data for ${day}, so only your track log is shown.`);
    }
  }

  wireMultiDropzone(dropTracklogEl, el('tracklog-input'), (file) => {
    if (!/\.csv$/i.test(file.name || '')) {
      tracklogInfoEl.textContent = `“${file.name}” isn’t a CSV. Use ForeFlight’s CSV track log download.`;
      tracklogInfoEl.className = 'step-note status-error';
      return;
    }
    handleTracklogFile(file);
  });
  el('tracklog-replay-btn').addEventListener('click', replayTracklogFlight);

  // IFR flight finder → "Replay this flight": replay-only mode over the
  // flight's time (15-min steps, 5 min of margin) and draw its full path.
  function replayFoundFlight({ hex, flight, startMs, endMs }) {
    if (!state.airportReady) return;
    const STEP = 15 * 60000;
    let from = Math.floor((startMs - 5 * 60000) / STEP) * STEP;
    let to = Math.ceil((endMs + 5 * 60000) / STEP) * STEP;
    const maxMs = maxReplayMinutes(parseFloat(radiusSelect.value)) * 60000;
    if (to - from > maxMs) to = from + maxMs;

    showSourcePane('replay');
    unloadAudio();
    clearAlert();
    setCoverageNotice('');
    setOffsetSeconds(0);
    state.loadedRadiusNm = null;
    state.replayRange = { startMs: from, endMs: to };
    state.logReady = false;
    state.pendingPathHex = { hex, flight };
    updateSteps();
    renderSpeedButtons();
    fetchTrafficForRange(from, to);
  }
  el('tracklog-remove-btn').addEventListener('click', removeTracklog);

  // ---- Full flight path for one clicked aircraft ------------------------
  // Clicking an aircraft draws everything the loaded data has for it (the
  // whole window, before and after "now"); clicking it again, the chip's ×
  // or Esc clears it. One aircraft at a time.
  const pathChipEl = el('path-chip');
  const PATH_GAP_MS = 60 * 1000; // break the line where the track has a gap
  let selectedPathHex = null;

  function buildFullPath(hex) {
    const segments = [];
    let current = [];
    let lastT = null;
    let flight = '';
    for (const snap of state.snapshots) {
      const ac = snap.ac.find((a) => a.hex === hex);
      if (!ac || ac.lat == null || ac.lon == null) continue;
      if (lastT != null && snap.t - lastT > PATH_GAP_MS) {
        if (current.length > 1) segments.push(current);
        current = [];
      }
      current.push([ac.lat, ac.lon]);
      lastT = snap.t;
      if (ac.flight && ac.flight.trim()) flight = ac.flight.trim();
    }
    if (current.length > 1) segments.push(current);
    return { segments, flight };
  }

  function clearSelectedPath() {
    selectedPathHex = null;
    mapView.setSelectedPath(null);
    pathChipEl.classList.add('hidden');
  }

  function toggleSelectedPath(ac) {
    if (!ac || selectedPathHex === ac.hex) { clearSelectedPath(); return; }
    const { segments, flight } = buildFullPath(ac.hex);
    selectedPathHex = ac.hex;
    mapView.setSelectedPath(segments);
    pathChipEl.querySelector('.path-chip-name').textContent = flight || (ac.flight || '').trim() || ac.hex.toUpperCase();
    pathChipEl.classList.remove('hidden');
  }

  mapView.onAircraftClick = toggleSelectedPath;
  pathChipEl.querySelector('button').addEventListener('click', clearSelectedPath);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && selectedPathHex) clearSelectedPath();
  });

  // Speed choices depend on the time source: with audio only 0.5x/1x make
  // sense (ATC speech); replaying traffic alone can run much faster.
  const AUDIO_SPEEDS = [0.5, 1];
  const REPLAY_SPEEDS = [1, 20, 40, 50, 100];
  const speedControlsEl = el('speed-controls');
  let currentRate = 1;
  function renderSpeedButtons() {
    const speeds = playback.usingAudio ? AUDIO_SPEEDS : REPLAY_SPEEDS;
    if (!speeds.includes(currentRate)) currentRate = 1;
    playback.setRate(currentRate);
    speedControlsEl.innerHTML = speeds
      .map((r) => `<button class="speed-btn${r === currentRate ? ' active' : ''}" data-speed="${r}">${r}x</button>`)
      .join('');
  }
  speedControlsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('.speed-btn');
    if (!btn) return;
    currentRate = parseFloat(btn.dataset.speed);
    renderSpeedButtons();
  });
  renderSpeedButtons();

  // Skip buttons + keyboard shortcuts — work against `playback`, so they
  // apply equally to real audio and the log-only virtual clock. Clamped
  // to [0, duration]; audio's own 'seeked' listener (below) re-renders
  // the map for the audio case, so this only needs to nudge time + the
  // scrub bar for the virtual-clock case explicitly.
  function skipSeconds(deltaSec) {
    const dur = playback.duration || 0;
    const newTime = Math.max(0, Math.min(dur, playback.currentTime + deltaSec));
    playback.currentTime = newTime;
    if (!scrubDragging) scrubBar.value = String(newTime);
    if (!playback.usingAudio) renderFrame();
  }
  skipBack10Btn.addEventListener('click', () => skipSeconds(-10));
  skipBack3Btn.addEventListener('click', () => skipSeconds(-3));
  skipFwd3Btn.addEventListener('click', () => skipSeconds(3));
  skipFwd10Btn.addEventListener('click', () => skipSeconds(10));

  // "Next transmission" fast-forward — animates through the silent gap
  // instead of jumping straight to the target, so aircraft visibly move
  // across the map the whole way.
  const FAST_SEEK_MS = 600; // wall-clock duration of the animated skip, regardless of how much playback time it covers

  // Next index >= startIdx in state.waveformPeaks where peak crosses
  // *up* through state.waveformThreshold (a transmission's start), at a
  // playback time strictly after afterSec — a bare "peak >= threshold"
  // scan would immediately re-match the transmission already playing
  // under the playhead instead of advancing to the next one.
  function findNextTransmissionTime(afterSec) {
    const peaks = state.waveformPeaks;
    const dur = playback.duration || state.waveformDuration;
    if (!peaks || !peaks.length || !dur) return null;
    const threshold = state.waveformThreshold;
    const secPerBin = dur / peaks.length;
    const startIdx = Math.max(0, Math.floor(afterSec / secPerBin));
    let prevHas = startIdx > 0 ? peaks[startIdx - 1] >= threshold : false;
    for (let i = startIdx; i < peaks.length; i++) {
      const has = peaks[i] >= threshold;
      const t = i * secPerBin;
      if (has && !prevHas && t > afterSec) return t;
      prevHas = has;
    }
    return null;
  }

  // Start of the transmission before the playhead, like a media player's
  // "previous": more than PREV_RESTART_SEC into a transmission jumps back to
  // its own start; otherwise (silence, or right at a start) to the start of
  // the one before. Same upward-threshold-crossing definition of a
  // transmission start as findNextTransmissionTime.
  const PREV_RESTART_SEC = 1.5;
  function findPrevTransmissionTime(beforeSec) {
    const peaks = state.waveformPeaks;
    const dur = playback.duration || state.waveformDuration;
    if (!peaks || !peaks.length || !dur) return null;
    const threshold = state.waveformThreshold;
    const secPerBin = dur / peaks.length;
    const limit = beforeSec - PREV_RESTART_SEC;
    let found = null;
    let prevHas = false;
    for (let i = 0; i < peaks.length; i++) {
      const t = i * secPerBin;
      if (t >= limit) break;
      const has = peaks[i] >= threshold;
      if (has && !prevHas) found = t;
      prevHas = has;
    }
    return found;
  }

  function seekToPrevTransmission() {
    const target = findPrevTransmissionTime(playback.currentTime);
    if (target != null) animateSeekTo(target);
  }
  // +NEXT_EPSILON_SEC: right after a skip the audio element can report a
  // position a hair *before* the start it was sent to, which would make
  // the same start count as "next" again and pin the button in place.
  const NEXT_EPSILON_SEC = 0.3;
  function seekToNextTransmission() {
    const target = findNextTransmissionTime(playback.currentTime + NEXT_EPSILON_SEC);
    if (target != null) animateSeekTo(target);
  }

  let fastSeekRunning = false;
  function animateSeekTo(target) {
    if (fastSeekRunning) return;
    fastSeekRunning = true;
    const startTime = playback.currentTime;
    const span = target - startTime;
    const startWall = performance.now();
    function step(now) {
      const frac = Math.min(1, (now - startWall) / FAST_SEEK_MS);
      const t = startTime + span * frac;
      playback.currentTime = t;
      if (!scrubDragging) scrubBar.value = String(t);
      if (!playback.usingAudio) renderFrame();
      if (frac < 1) {
        requestAnimationFrame(step);
      } else {
        fastSeekRunning = false;
      }
    }
    requestAnimationFrame(step);
  }

  skipNextTransmissionBtn.addEventListener('click', seekToNextTransmission);
  skipPrevTransmissionBtn.addEventListener('click', seekToPrevTransmission);

  // ---- Waveform bookmarks ----------------------------------------------------
  // Right-click the waveform to drop a bookmark at that spot (right-click
  // near an existing one removes it); the bookmark buttons / { } keys then
  // skip between them with the same animated fast-forward as the
  // transmission skip. Saved per recording file name, so they come back
  // when the same file is loaded again.
  const BOOKMARK_COLOR = '#e11d48';
  const BOOKMARK_HIT_PX = 6;            // right-click this close to a bookmark removes it
  const BOOKMARK_STORE_PREFIX = 'atsee.bookmarks.';

  function bookmarkStoreKey() {
    return state.audioFileName ? BOOKMARK_STORE_PREFIX + state.audioFileName : null;
  }
  // Views linked to bookmarks are looked up by the time rounded to 0.1 s.
  // They live in memory only (not saved with the bookmarks), so a reload
  // or loading the audio again starts with none.
  function bookmarkKey(sec) { return (Math.round(sec * 10) / 10).toFixed(1); }
  function loadBookmarks() {
    state.bookmarks = [];
    state.bookmarkViews = {};
    const key = bookmarkStoreKey();
    if (key) {
      try {
        const saved = JSON.parse(localStorage.getItem(key) || '[]');
        if (Array.isArray(saved)) {
          // { t, view } entries were written by an earlier version that
          // saved the linked views; keep the time, drop the view, and
          // rewrite the list as plain numbers.
          let hadViews = false;
          for (const item of saved) {
            if (Number.isFinite(item)) state.bookmarks.push(item);
            else if (item && Number.isFinite(item.t)) { state.bookmarks.push(item.t); hadViews = true; }
          }
          state.bookmarks.sort((a, b) => a - b);
          if (hadViews) localStorage.setItem(key, JSON.stringify(state.bookmarks));
        }
      } catch (e) { /* storage unavailable */ }
    }
    // Bookmarks written into the file name ("...-1400Z_0501_0937.mp3") are
    // added on top of the saved ones (not saved themselves, so removing one
    // only lasts until the file is loaded again — rename the file to drop it).
    const fromName = state.audioParts
      ? state.audioParts.flatMap((part) => parseFilenameBookmarksSec(part.name).map((sec) => sec + part.offsetSec))
      : parseFilenameBookmarksSec(state.audioFileName);
    if (fromName.length) {
      state.bookmarks = [...new Set([...state.bookmarks, ...fromName])].sort((a, b) => a - b);
    }
    updateBookmarkButtons();
    drawWaveform();
  }
  function saveBookmarks() {
    const key = bookmarkStoreKey();
    if (!key) return;
    try {
      if (state.bookmarks.length) localStorage.setItem(key, JSON.stringify(state.bookmarks));
      else localStorage.removeItem(key);
    } catch (e) { /* storage full/disabled — bookmarks still work for this session */ }
  }
  function updateBookmarkButtons() {
    const none = !state.audioReady || !state.bookmarks.length;
    skipNextBookmarkBtn.disabled = none;
    skipPrevBookmarkBtn.disabled = none;
  }

  function drawBookmarks(w, h, dur) {
    if (!state.bookmarks.length || !(dur > 0)) return;
    waveformCtx.save();
    waveformCtx.font = '600 10px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    waveformCtx.textBaseline = 'top';
    for (const sec of state.bookmarks) {
      const x = Math.round(waveformTimeToX(sec, w)) + 0.5;
      if (x < -60 || x > w + 1) continue;     // outside the zoomed view
      waveformCtx.strokeStyle = BOOKMARK_COLOR;
      waveformCtx.lineWidth = 2;
      waveformCtx.beginPath();
      waveformCtx.moveTo(x, 0);
      waveformCtx.lineTo(x, h);
      waveformCtx.stroke();
      // flag with the mm:ss label (◎ = jumps the map to a saved view)
      const label = formatDuration(sec) + (state.bookmarkViews[bookmarkKey(sec)] ? ' \u25CE' : '');
      const tw = waveformCtx.measureText(label).width + 6;
      const lx = Math.min(x + 1, w - tw);
      waveformCtx.fillStyle = BOOKMARK_COLOR;
      waveformCtx.fillRect(lx, 0, tw, 13);
      waveformCtx.fillStyle = '#fff';
      waveformCtx.fillText(label, lx + 3, 1.5);
    }
    waveformCtx.restore();
  }

  function toggleBookmarkAtClientX(clientX) {
    const dur = playback.duration || state.waveformDuration;
    if (!state.audioReady || !(dur > 0)) return;
    const rect = waveformCanvas.getBoundingClientRect();
    const sec = waveformClientXToTime(clientX);
    const { start, end } = waveformRange();
    const hitSec = (BOOKMARK_HIT_PX / rect.width) * (end - start);
    const near = state.bookmarks.findIndex((b) => Math.abs(b - sec) <= hitSec);
    if (near >= 0) {
      delete state.bookmarkViews[bookmarkKey(state.bookmarks[near])];
      state.bookmarks.splice(near, 1);
    } else state.bookmarks = [...state.bookmarks, Math.round(sec * 10) / 10].sort((a, b) => a - b);
    saveBookmarks();
    updateBookmarkButtons();
    drawWaveform();
  }
  waveformBarEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (e.shiftKey) openBookmarkViewPicker(e.clientX, e.clientY);
    else toggleBookmarkAtClientX(e.clientX);
  });

  // ---- Bookmark -> saved view ----------------------------------------------
  // Shift+right-click a bookmark (or an empty spot, which drops a new one
  // there) opens a small picker of the saved views 1-9. The chosen view is
  // copied into the bookmark — later changes to that slot don't touch it.
  // The link is in memory only and is gone after a reload. When playback
  // runs over the bookmark, or { } jumps to it, the map moves to that view.
  let bookmarkPickerEl = null;
  function closeBookmarkViewPicker() {
    if (bookmarkPickerEl) bookmarkPickerEl.remove();
    bookmarkPickerEl = null;
  }
  function linkBookmarkView(sec, slot) {
    const key = bookmarkKey(sec);
    if (slot == null) delete state.bookmarkViews[key];
    else {
      const view = state.savedViews[slot];
      if (!view) return;
      state.bookmarkViews[key] = { ...view, slot: slot + 1 };
    }
    drawWaveform();
    closeBookmarkViewPicker();
  }
  function openBookmarkViewPicker(clientX, clientY) {
    closeBookmarkViewPicker();
    const dur = playback.duration || state.waveformDuration;
    if (!state.audioReady || !(dur > 0)) return;
    const rect = waveformCanvas.getBoundingClientRect();
    const clicked = waveformClientXToTime(clientX);
    const { start, end } = waveformRange();
    const hitSec = (BOOKMARK_HIT_PX / rect.width) * (end - start);
    let sec = state.bookmarks.find((b) => Math.abs(b - clicked) <= hitSec);
    if (sec == null) {
      sec = Math.round(clicked * 10) / 10;
      state.bookmarks = [...state.bookmarks, sec].sort((a, b) => a - b);
      saveBookmarks();
      updateBookmarkButtons();
      drawWaveform();
    }
    const linked = state.bookmarkViews[bookmarkKey(sec)];
    const box = document.createElement('div');
    box.id = 'bookmark-view-picker';
    const anySaved = state.savedViews.some(Boolean);
    box.innerHTML = `
      <h4>Bookmark ${formatDuration(sec)} → map view</h4>
      <div class="bvp-note">${linked ? `Linked (copied from view ${linked.slot || '?'}).` : 'Not linked.'}
        ${anySaved ? 'Pick a saved view (or press 1–9):' : 'No saved views yet — Ctrl+1–9 saves the current view.'}</div>
      <div class="bvp-slots">${state.savedViews.map((v, i) =>
        `<button type="button" data-slot="${i}" ${v ? '' : 'disabled'} title="${v ? formatSavedViewSummary(v) : 'empty'}">${i + 1}</button>`).join('')}</div>
      ${linked ? '<button type="button" class="bvp-unlink">Unlink</button>' : ''}`;
    box.addEventListener('click', (e) => {
      e.stopPropagation();
      const btn = e.target.closest('button');
      if (!btn || btn.disabled) return;
      if (btn.classList.contains('bvp-unlink')) linkBookmarkView(sec, null);
      else linkBookmarkView(sec, parseInt(btn.dataset.slot, 10));
    });
    box.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); });
    box.dataset.sec = String(sec);
    document.body.appendChild(box);
    const bw = box.offsetWidth, bh = box.offsetHeight;
    box.style.left = `${Math.max(8, Math.min(clientX - bw / 2, window.innerWidth - bw - 8))}px`;
    box.style.top = `${Math.max(8, clientY - bh - 12)}px`;
    bookmarkPickerEl = box;
  }
  document.addEventListener('click', closeBookmarkViewPicker);
  // Capture phase and registered before the global shortcut handler, so
  // while the picker is open 1-9 link a view instead of moving the map.
  window.addEventListener('keydown', (e) => {
    if (!bookmarkPickerEl) return;
    if (e.key === 'Escape') {
      closeBookmarkViewPicker();
    } else if (/^[1-9]$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
      linkBookmarkView(parseFloat(bookmarkPickerEl.dataset.sec), parseInt(e.key, 10) - 1);
    } else return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);

  // Moves the map to the view linked to the bookmark at sec, if any. The
  // same bookmark isn't applied twice within a couple of seconds (a { }
  // jump that lands on it is also seen as playback reaching it).
  let lastBookmarkView = { key: null, at: 0 };
  function applyBookmarkView(sec) {
    const key = bookmarkKey(sec);
    const view = state.bookmarkViews[key];
    if (!view) return;
    const now = performance.now();
    if (lastBookmarkView.key === key && now - lastBookmarkView.at < 2000) return;
    lastBookmarkView = { key, at: now };
    applySavedView(view);
  }
  // On the audio's timeupdate (~4 per second): playback that runs normally
  // over a linked bookmark (not a seek, not the animated skip) moves the
  // map. Bookmarks only exist with audio, so the audio clock is the one.
  let bookmarkViewPrevTime = null;
  function checkBookmarkViewCrossing(t) {
    const prev = bookmarkViewPrevTime;
    bookmarkViewPrevTime = t;
    if (prev == null || playback.paused || fastSeekRunning) return;
    if (!(t > prev) || t - prev > 1.5) return;
    for (const b of state.bookmarks) {
      if (b > t) break;
      if (b > prev) applyBookmarkView(b);
    }
  }
  audioEl.addEventListener('timeupdate', () => checkBookmarkViewCrossing(audioEl.currentTime));

  function seekToNextBookmark() {
    const now = playback.currentTime + NEXT_EPSILON_SEC;
    const target = state.bookmarks.find((b) => b > now);
    if (target != null) { applyBookmarkView(target); animateSeekTo(target); }
  }
  function seekToPrevBookmark() {
    // Like "previous": more than PREV_RESTART_SEC past a bookmark goes back
    // to it; otherwise to the one before.
    const limit = playback.currentTime - PREV_RESTART_SEC;
    let target = null;
    for (const b of state.bookmarks) { if (b < limit) target = b; else break; }
    if (target != null) { applyBookmarkView(target); animateSeekTo(target); }
  }
  skipNextBookmarkBtn.addEventListener('click', seekToNextBookmark);
  skipPrevBookmarkBtn.addEventListener('click', seekToPrevBookmark);

  muteToggleBtn.addEventListener('click', () => {
    audioEl.muted = !audioEl.muted;
    muteToggleBtn.textContent = audioEl.muted ? '\u{1F507}' : '\u{1F50A}';
    muteToggleBtn.classList.toggle('active', audioEl.muted);
  });

  // ---- Manual offset ----------------------------------------------------
  fineOffsetSlider.addEventListener('input', () => {
    state.fineOffsetSec = parseFloat(fineOffsetSlider.value);
    fineOffsetValue.textContent = state.fineOffsetSec;
    updateTotalOffsetReadout();
    renderFrame();
  });
  el('coarse-minus').addEventListener('click', () => adjustCoarseOffset(-ATSEE_CONSTANTS.COARSE_OFFSET_STEP_SEC));
  el('coarse-plus').addEventListener('click', () => adjustCoarseOffset(ATSEE_CONSTANTS.COARSE_OFFSET_STEP_SEC));
  el('coarse-reset').addEventListener('click', () => {
    state.coarseOffsetSec = 0;
    coarseOffsetMinInput.value = '0';
    coarseOffsetValue.textContent = '0';
    updateTotalOffsetReadout();
    renderFrame();
  });
  coarseOffsetMinInput.addEventListener('input', () => {
    const minutes = parseFloat(coarseOffsetMinInput.value);
    state.coarseOffsetSec = Number.isFinite(minutes) ? Math.round(minutes * 60) : 0;
    coarseOffsetValue.textContent = state.coarseOffsetSec;
    updateTotalOffsetReadout();
    renderFrame();
  });
  function adjustCoarseOffset(deltaSec) {
    state.coarseOffsetSec += deltaSec;
    coarseOffsetMinInput.value = String(state.coarseOffsetSec / 60);
    coarseOffsetValue.textContent = state.coarseOffsetSec;
    updateTotalOffsetReadout();
    renderFrame();
  }
  function updateTotalOffsetReadout() {
    totalOffsetValue.textContent = state.fineOffsetSec + state.coarseOffsetSec;
  }

  // ---- Layer toggles ------------------------------------------------
  el('toggle-labels').addEventListener('change', (e) => mapView.setLabelsVisible(e.target.checked));
  el('toggle-trails').addEventListener('change', (e) => mapView.setTrailsVisible(e.target.checked));
  el('toggle-base').addEventListener('change', (e) => mapView.setBaseLayerVisible(e.target.checked));
  el('basemap-style-select').addEventListener('change', (e) => {
    state.config.baseLayer.urlTemplate = `https://{s}.basemaps.cartocdn.com/${e.target.value}/{z}/{x}/{y}{r}.png?key={apiKey}`;
    mapView.setBaseLayer(state.config.baseLayer);
  });

  // ---- Airport marker / range rings ----------------------------------
  el('toggle-airport-marker').addEventListener('change', (e) => mapView.setAirportMarkerVisible(e.target.checked));
  el('toggle-range-rings').addEventListener('change', (e) => mapView.setRangeRingsVisible(e.target.checked));
  el('toggle-airport-marker-others').addEventListener('change', (e) => mapView.setHideOtherAirports(!e.target.checked));
  el('toggle-airport-codes').addEventListener('change', (e) => mapView.setAirportCodesVisible(e.target.checked));
  el('toggle-runways').addEventListener('change', (e) => mapView.setRunwaysVisible(e.target.checked));
  el('toggle-runway-labels').addEventListener('change', (e) => mapView.setRunwayLabelsVisible(e.target.checked));
  el('toggle-taxiways').addEventListener('change', (e) => mapView.setTaxiwaysVisible(e.target.checked));
  el('toggle-ingest-coverage').addEventListener('change', (e) => mapView.setIngestCoverageVisible(e.target.checked));

  // ATSee Web: the tiles cover one fixed region box (manifest.json's
  // `region`, set in _atsee_pipeline/build_tiles.py) instead of circles around a
  // list of ingest airports — drawn as a rectangle. Fetched once; the
  // checkbox above just toggles visibility of what's already loaded.
  (async function loadDataCoverage() {
    try {
      const manifest = await TrafficStore.getManifest();
      if (manifest && manifest.region) mapView.setDataCoverageRegion(manifest.region);
      if (manifest) {
        const spec = manifestWindowSpec(manifest);
        const dates = manifest.dates || [];
        el('coverage-area').textContent = regionName(manifest);
        const timeEl = el('coverage-time');
        if (spec && dates.length) {
          // Shown for the latest date; the UTC hours shift by one with DST.
          const ref = Date.parse(`${dates[dates.length - 1]}T18:00:00Z`);
          timeEl.textContent = `${windowLabelUtc(spec, ref)}, daily`;
          timeEl.title = `${windowLabelLocal(spec)} (US daytime, coast to coast)`;
        } else {
          timeEl.textContent = '—';
        }
        el('coverage-dates').textContent = availableDatesText(manifest, { withDays: true });
      }
    } catch (err) {
      console.warn(`ATSee: could not load data coverage (${err.message})`);
    }
  })();

  // ---- Aircraft / label display size ---------------------------------
  // Slider is a % of the app's default visual size; applied as a CSS
  // custom property multiplier (see --ac-icon-scale/--ac-label-scale +
  // their -highlight counterparts in style.css) rather than touching
  // ICON_SIZE_PX, so the marker's position/anchor math is untouched —
  // only the rendered glyph/text grows. Normal and highlighted aircraft
  // each get their own independent pair (Settings > Aircraft display),
  // so a highlighted aircraft can be made to stand out without resizing
  // everything else.
  const aircraftSizeSlider = el('aircraft-size');
  const aircraftSizeValue = el('aircraft-size-value');
  function applyAircraftSizePct(pct) {
    aircraftSizeSlider.value = pct;
    aircraftSizeValue.textContent = `${pct}%`;
    document.documentElement.style.setProperty('--ac-icon-scale', pct / 100);
  }
  aircraftSizeSlider.addEventListener('input', () => {
    applyAircraftSizePct(parseInt(aircraftSizeSlider.value, 10));
  });

  const labelSizeSlider = el('label-size');
  const labelSizeValue = el('label-size-value');
  function applyLabelSizePct(pct) {
    labelSizeSlider.value = pct;
    labelSizeValue.textContent = `${pct}%`;
    document.documentElement.style.setProperty('--ac-label-scale', pct / 100);
  }
  labelSizeSlider.addEventListener('input', () => {
    applyLabelSizePct(parseInt(labelSizeSlider.value, 10));
  });

  const aircraftSizeHighlightSlider = el('aircraft-size-highlight');
  const aircraftSizeHighlightValue = el('aircraft-size-highlight-value');
  function applyAircraftSizeHighlightPct(pct) {
    aircraftSizeHighlightSlider.value = pct;
    aircraftSizeHighlightValue.textContent = `${pct}%`;
    document.documentElement.style.setProperty('--ac-icon-scale-highlight', pct / 100);
  }
  aircraftSizeHighlightSlider.addEventListener('input', () => {
    applyAircraftSizeHighlightPct(parseInt(aircraftSizeHighlightSlider.value, 10));
  });

  const labelSizeHighlightSlider = el('label-size-highlight');
  const labelSizeHighlightValue = el('label-size-highlight-value');
  function applyLabelSizeHighlightPct(pct) {
    labelSizeHighlightSlider.value = pct;
    labelSizeHighlightValue.textContent = `${pct}%`;
    document.documentElement.style.setProperty('--ac-label-scale-highlight', pct / 100);
  }
  labelSizeHighlightSlider.addEventListener('input', () => {
    applyLabelSizeHighlightPct(parseInt(labelSizeHighlightSlider.value, 10));
  });

  // Zoom-tiered size defaults: icon/text size steps down as the map
  // zooms out, so a wide-out view declutters automatically. Normal and
  // highlighted aircraft each have their own tier table (highlighted
  // stays larger/more legible at every tier, since the whole point of
  // highlighting is to stand out) rather than sharing one pair. Re-
  // applied on every zoom change below (wheel, +/- buttons, drag) — a
  // manual slider tweak holds until the next zoom change. Restoring a
  // saved view slot (see gotoViewSlot) also changes zoom, which fires
  // this same auto-size — but a saved slot's own captured size
  // percentages then get re-applied right after, deliberately
  // overriding whatever tier this landed on.
  function sizeDefaultsForZoomLevel(displayZoom) {
    if (displayZoom >= 22) return { normal: { icon: 80, text: 90 }, highlighted: { icon: 100, text: 100 } };
    if (displayZoom >= 20) return { normal: { icon: 80, text: 90 }, highlighted: { icon: 100, text: 100 } };
    if (displayZoom >= 18) return { normal: { icon: 70, text: 90 }, highlighted: { icon: 90, text: 100 } };
    if (displayZoom >= 16) return { normal: { icon: 60, text: 80 }, highlighted: { icon: 80, text: 100 } };
    return { normal: { icon: 50, text: 80 }, highlighted: { icon: 70, text: 100 } };
  }

  // ---- Zoom-tiered sizes ------------------------------------------------
  // Leaflet zoom keeps its real 8-16/0.25-step scale; zoomToDisplay
  // relabels it 1..33 for the size tiers above and the view-slot summary.
  const MAP_ZOOM_BASE = 8;     // Leaflet zoom that maps to displayed level 1
  const MAP_ZOOM_STEP = 0.25;  // Leaflet zoom per +1 displayed level
  const zoomToDisplay = (z) => (z - MAP_ZOOM_BASE) / MAP_ZOOM_STEP + 1;

  // Re-applies the zoom-tiered icon/text size defaults on every zoom
  // change (wheel, +/- buttons, drag).
  mapView.onZoomChange = (zoom) => {
    const displayZoom = zoomToDisplay(zoom);
    if (Number.isFinite(displayZoom)) {
      const { normal, highlighted } = sizeDefaultsForZoomLevel(displayZoom);
      applyAircraftSizePct(normal.icon);
      applyLabelSizePct(normal.text);
      applyAircraftSizeHighlightPct(highlighted.icon);
      applyLabelSizeHighlightPct(highlighted.text);
    }
  };
  mapView.onZoomChange(mapView.getZoom());

  // ---- Save / restore map view (center + zoom), 9 slots ---------------
  // In-memory only (state.savedViews, not persisted). Reuses
  // setAirportView (a plain map.setView wrapper despite the name — see
  // mapview.js) rather than adding a second identical method. Primary
  // trigger is the keyboard (1-9 to go, Ctrl+1-9 to save — see the
  // global keydown handler below); each row is also click-to-go as a
  // mouse fallback, since not everyone will remember/want the shortcut.
  const viewSlotRows = document.querySelectorAll('.view-slot-row');

  function formatSavedViewSummary(view) {
    if (!view) return 'empty';
    return `${view.lat.toFixed(3)}, ${view.lon.toFixed(3)} · z${Math.round(zoomToDisplay(view.zoom))} · `
      + `N ${view.iconPct}/${view.textPct} · H ${view.iconHighlightPct}/${view.textHighlightPct}`;
  }

  function refreshViewSlotSummary(slot) {
    const row = viewSlotRows[slot];
    const view = state.savedViews[slot];
    el(`view-slot-summary-${slot}`).textContent = formatSavedViewSummary(view);
    row.classList.toggle('view-slot-empty', !view);
  }

  // Icon/text size (normal + highlighted, both pairs) are captured
  // alongside center+zoom so a saved view restores its own framing
  // exactly, not whatever the zoom-tiered auto-size default
  // (sizeDefaultsForZoomLevel above) happens to pick for that zoom level
  // — see gotoViewSlot, which re-applies all four *after* setAirportView
  // so they win over the auto-size that setting zoom triggers via
  // mapView.onZoomChange.
  function saveViewSlot(slot) {
    const center = mapView.getCenter();
    state.savedViews[slot] = {
      lat: center.lat, lon: center.lon, zoom: mapView.getZoom(),
      iconPct: parseInt(aircraftSizeSlider.value, 10),
      textPct: parseInt(labelSizeSlider.value, 10),
      iconHighlightPct: parseInt(aircraftSizeHighlightSlider.value, 10),
      textHighlightPct: parseInt(labelSizeHighlightSlider.value, 10),
    };
    refreshViewSlotSummary(slot);
  }

  const VIEW_FLY_SEC = 1.0;
  function gotoViewSlot(slot) {
    const saved = state.savedViews[slot];
    if (saved) applySavedView(saved);
  }
  function applySavedView(saved) {
    // Animated (Leaflet's default) — previously forced animate:false
    // because the zoom-tiered auto-size (mapView.onZoomChange) listens
    // for 'zoom', which Leaflet fires repeatedly *during* an animated
    // transition, not just once at the end; applying the saved sizes
    // immediately after an animated setView meant those later mid-
    // animation 'zoom' events would silently overwrite them with the
    // tier default. Deferring the size-restore to onceViewSettled
    // ('moveend', which only fires once the transition has fully
    // settled) guarantees it's the *last* thing applied instead.
    // flyTo (one smooth ~1 s pan+zoom) rather than setView, which snaps
    // whenever the zoom changes by more than a few levels or the target
    // is off screen.
    mapView.flyToView(saved.lat, saved.lon, saved.zoom, VIEW_FLY_SEC);
    mapView.onceViewSettled(() => {
      if (Number.isFinite(saved.iconPct)) applyAircraftSizePct(saved.iconPct);
      if (Number.isFinite(saved.textPct)) applyLabelSizePct(saved.textPct);
      if (Number.isFinite(saved.iconHighlightPct)) applyAircraftSizeHighlightPct(saved.iconHighlightPct);
      if (Number.isFinite(saved.textHighlightPct)) applyLabelSizeHighlightPct(saved.textHighlightPct);
    });
  }

  // × at the end of a saved row (shown on hover) empties that slot.
  // Bookmarks linked to a view keep their own copy, so they're unaffected.
  viewSlotRows.forEach((row) => {
    const slot = parseInt(row.dataset.slot, 10);
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'view-slot-clear';
    clearBtn.title = `Clear view ${slot + 1}`;
    clearBtn.textContent = '\u00D7';
    clearBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      state.savedViews[slot] = null;
      refreshViewSlotSummary(slot);
    });
    row.appendChild(clearBtn);
    refreshViewSlotSummary(slot);
    row.addEventListener('click', () => gotoViewSlot(slot));
  });

  // ---- Label fields -----------------------------------------------------
  function readLabelFields() {
    return {
      callsign: el('label-field-callsign').checked,
      altitude: el('label-field-altitude').checked,
      gs: el('label-field-gs').checked,
      type: el('label-field-type').checked,
    };
  }
  ['label-field-callsign', 'label-field-altitude', 'label-field-gs', 'label-field-type'].forEach((id) => {
    el(id).addEventListener('change', () => mapView.setLabelFields(readLabelFields()));
  });

  // ---- Filters (non-destructive — narrow what's rendered only) ------
  // Great-circle distance in NM, only needed here for the distance
  // filter (nothing else in the frontend computes aircraft-to-airport
  // range).
  function haversineNm(lat1, lon1, lat2, lon2) {
    const R_NM = 3440.065;
    const toRad = (d) => d * Math.PI / 180;
    const dphi = toRad(lat2 - lat1);
    const dlambda = toRad(lon2 - lon1);
    const a = Math.sin(dphi / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dlambda / 2) ** 2;
    return 2 * R_NM * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function filterAircraft(list) {
    const f = state.filters;
    const airport = state.config && state.config.airport;
    const needsDistance = (f.distMinNm != null || f.distMaxNm != null) && airport;

    return list.filter((ac) => {
      if (ac.tracklog) return true; // your own airplane is never filtered out
      if (f.hideGround && ac.alt === 0) return false;

      if (f.gaOnly && classifyAircraft(ac.category, ac.type) !== 'ga-prop') return false;

      if (f.altMinFt != null || f.altMaxFt != null) {
        if (ac.alt == null) return false;
        if (f.altMinFt != null && ac.alt < f.altMinFt) return false;
        if (f.altMaxFt != null && ac.alt > f.altMaxFt) return false;
      }

      if (f.gsMinKt != null || f.gsMaxKt != null) {
        if (ac.gs == null) return false;
        if (f.gsMinKt != null && ac.gs < f.gsMinKt) return false;
        if (f.gsMaxKt != null && ac.gs > f.gsMaxKt) return false;
      }

      if (needsDistance) {
        const distNm = haversineNm(airport.lat, airport.lon, ac.lat, ac.lon);
        if (f.distMinNm != null && distNm < f.distMinNm) return false;
        if (f.distMaxNm != null && distNm > f.distMaxNm) return false;
      }

      return true;
    });
  }

  function readFilterNumber(id) {
    const v = parseFloat(el(id).value);
    return Number.isFinite(v) ? v : null;
  }
  function applyFiltersFromUi() {
    state.filters.altMinFt = readFilterNumber('filter-alt-min');
    state.filters.altMaxFt = readFilterNumber('filter-alt-max');
    state.filters.distMinNm = readFilterNumber('filter-dist-min');
    state.filters.distMaxNm = readFilterNumber('filter-dist-max');
    state.filters.gsMinKt = readFilterNumber('filter-gs-min');
    state.filters.gsMaxKt = readFilterNumber('filter-gs-max');
    state.filters.hideGround = el('filter-hide-ground').checked;
    state.filters.gaOnly = el('filter-ga-only').checked;
    renderFrame();
  }
  [
    'filter-alt-min', 'filter-alt-max', 'filter-dist-min', 'filter-dist-max',
    'filter-gs-min', 'filter-gs-max', 'filter-hide-ground', 'filter-ga-only',
  ].forEach((id) => el(id).addEventListener('input', applyFiltersFromUi));

  // ---- Highlight (two-color multi-select pills) -------------------------
  // state.highlightGreen/highlightPink are the source of truth (plain
  // arrays); the text input only ever adds to green — pink is reached by
  // clicking an aircraft on the map, or by dragging a pill from green
  // over to the pink box. Matching itself lives in mapView (suffix match
  // — flight.endsWith(term) — per term).
  const highlightGroupEls = {
    green: el('highlight-tags-green'),
    pink: el('highlight-tags-pink'),
  };
  const highlightClearBtns = {
    green: el('highlight-clear-green'),
    pink: el('highlight-clear-pink'),
  };
  const highlightDeclutterToggle = el('highlight-declutter-toggle');
  const highlightDimToggle = el('highlight-dim-toggle');

  function highlightArr(color) { return color === 'pink' ? state.highlightPink : state.highlightGreen; }

  // ---- Undo/redo (Cmd/Ctrl+Z, Cmd/Ctrl+Shift+Z) --------------------------
  // A plain history array + cursor, capped at 10 snapshots. History starts
  // seeded with the empty state so undoing all the way back always lands
  // on "nothing highlighted" rather than a no-op.
  const HIGHLIGHT_HISTORY_MAX = 10;
  let highlightHistory = [{ green: [], pink: [] }];
  let highlightHistoryIndex = 0;

  function snapshotHighlight() {
    return { green: [...state.highlightGreen], pink: [...state.highlightPink] };
  }

  // Call after every user-driven change (add/remove/move/clear) instead
  // of syncHighlight() directly. Undo/redo themselves restore a snapshot
  // and call syncHighlight() only — never this — so replaying history
  // doesn't also record new history entries.
  function commitHighlight() {
    syncHighlight();
    // A change made after undoing discards the redo branch, same as any
    // standard undo stack.
    highlightHistory = highlightHistory.slice(0, highlightHistoryIndex + 1);
    highlightHistory.push(snapshotHighlight());
    if (highlightHistory.length > HIGHLIGHT_HISTORY_MAX) highlightHistory.shift();
    highlightHistoryIndex = highlightHistory.length - 1;
  }

  function undoHighlight() {
    if (highlightHistoryIndex <= 0) return;
    highlightHistoryIndex--;
    const snap = highlightHistory[highlightHistoryIndex];
    state.highlightGreen = [...snap.green];
    state.highlightPink = [...snap.pink];
    syncHighlight();
  }

  function redoHighlight() {
    if (highlightHistoryIndex >= highlightHistory.length - 1) return;
    highlightHistoryIndex++;
    const snap = highlightHistory[highlightHistoryIndex];
    state.highlightGreen = [...snap.green];
    state.highlightPink = [...snap.pink];
    syncHighlight();
  }

  // Only .highlight-pill children are torn down/rebuilt — each group's
  // clear button is a static sibling in the markup, always pinned after
  // the pills via insertBefore.
  function renderHighlightPills(color) {
    const containerEl = highlightGroupEls[color];
    const clearBtn = highlightClearBtns[color];
    containerEl.querySelectorAll('.highlight-pill').forEach((p) => p.remove());
    for (const term of highlightArr(color)) {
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
  }

  function syncHighlight() {
    renderHighlightPills('green');
    renderHighlightPills('pink');
    const hasGreen = state.highlightGreen.length > 0;
    const hasPink = state.highlightPink.length > 0;
    highlightGroupEls.green.classList.toggle('hidden', !hasGreen);
    highlightGroupEls.pink.classList.toggle('hidden', !hasPink);
    // #highlight-declutter-label/#highlight-dim-label (Settings > Aircraft
    // display > Highlighted, in index.html) are always shown, unlike the
    // pill boxes above — both are settable ahead of adding any callsign,
    // they just have no visible effect until a highlight (manual or
    // auto tag-based) is actually active.
    renderFrame();
  }

  function addHighlightTerms(color, rawText) {
    const seen = new Set([...state.highlightGreen, ...state.highlightPink]);
    const arr = highlightArr(color);
    // Comma / semicolon / space / newline separated; "C-GIPZ" -> "CGIPZ"
    // (registrations are written with a hyphen, ADS-B callsigns have none).
    for (const piece of rawText.split(/[,;\s]+/)) {
      const term = piece.replace(/-/g, '').trim().toUpperCase();
      if (term && !seen.has(term)) {
        seen.add(term);
        arr.push(term);
      }
    }
    commitHighlight();
  }

  // Right-click an aircraft on the map -> add its callsign to the green
  // highlight group, same as typing it into the green input.
  mapView.onAircraftContextMenu = (ac) => {
    const flight = (ac && ac.flight || '').trim();
    if (flight) addHighlightTerms('green', flight);
  };

  function removeHighlightTerm(color, term) {
    const arr = highlightArr(color);
    const idx = arr.indexOf(term);
    if (idx >= 0) arr.splice(idx, 1);
    commitHighlight();
  }

  function moveHighlightTerm(term, toColor) {
    state.highlightGreen = state.highlightGreen.filter((t) => t !== term);
    state.highlightPink = state.highlightPink.filter((t) => t !== term);
    highlightArr(toColor).push(term);
    commitHighlight();
  }

  // A drop landing on the *text input* (not the pill box) would
  // otherwise fall through to the browser's native "insert dropped text
  // into this field" behavior — which just leaves raw unconfirmed text
  // sitting in the box, needing an extra Enter. Wired on the whole
  // column (input + pill box + any empty space between/around them),
  // not just those two elements individually — dragover/drop bubble up
  // from whichever one a drop actually lands on, so one listener here
  // catches all of them, including drops on the pill box's own empty
  // space, which previously only had a drop target once it already held
  // at least one pill (it's display:none while its color has none —
  // see syncHighlight's `hidden` toggle — so there was nothing there to
  // drop *onto* until then).
  function wireHighlightDrop(targetEl, color) {
    targetEl.addEventListener('dragover', (e) => e.preventDefault());
    targetEl.addEventListener('drop', (e) => {
      e.preventDefault();
      const term = e.dataTransfer.getData('text/plain');
      if (term) moveHighlightTerm(term, color);
    });
  }

  for (const color of ['green', 'pink']) {
    const containerEl = highlightGroupEls[color];
    const inputEl = highlightInputs[color];

    highlightClearBtns[color].addEventListener('click', () => {
      if (color === 'pink') state.highlightPink = []; else state.highlightGreen = [];
      commitHighlight();
    });

    containerEl.addEventListener('click', (e) => {
      const xEl = e.target.closest('.highlight-pill-x');
      if (xEl) { removeHighlightTerm(color, xEl.closest('.highlight-pill').dataset.term); return; }
      const textEl = e.target.closest('.highlight-pill-text');
      if (textEl) mapView.flashTerm(textEl.closest('.highlight-pill').dataset.term);
    });

    containerEl.addEventListener('dragstart', (e) => {
      const pillEl = e.target.closest('.highlight-pill');
      if (pillEl) e.dataTransfer.setData('text/plain', pillEl.dataset.term);
    });
    wireHighlightDrop(inputEl.parentElement, color);

    // Callsigns are plain alphanumeric — block anything else (symbols,
    // non-English IME text) right as it's typed, pasted, or composed,
    // rather than letting it appear and stripping it after the fact.
    // Comma and space stay allowed even though neither is callsign
    // content itself: comma is the multi-add delimiter below, and space
    // has to be let through alongside it or pasting a whole
    // "N123, N456, N789"-style list (the actual use case for commas
    // here) gets rejected outright — beforeinput's e.data for a paste is
    // the *entire* inserted string, so one disallowed character anywhere
    // in it blocks the whole paste, not just that character. Deletions
    // have no e.data and always pass through.
    // Hyphens ("C-GIPZ"), semicolons and line breaks are let through too
    // so a pasted list isn't rejected; the input handler below drops the
    // hyphens and turns the other separators into commas.
    inputEl.addEventListener('beforeinput', (e) => {
      if (e.data != null && /[^A-Za-z0-9,;\s-]/.test(e.data)) e.preventDefault();
    });
    // Fallback for anything beforeinput doesn't catch (e.g. a drag-drop
    // of text, or an IME quirk) — cheap enough to run unconditionally.
    inputEl.addEventListener('input', () => {
      const clean = inputEl.value.replace(/-/g, '').replace(/[;\s]+/g, ',').replace(/[^A-Za-z0-9,]/g, '');
      if (clean !== inputEl.value) inputEl.value = clean;
    });

    // Each input adds directly to its own color group.
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addHighlightTerms(color, inputEl.value);
        inputEl.value = '';
      }
    });
    inputEl.addEventListener('input', () => {
      // A typed comma commits everything before it as pills immediately
      // (Gmail-"To:"-field style), leaving whatever's after it — usually
      // nothing — in the box to keep typing.
      if (!inputEl.value.includes(',')) return;
      const segments = inputEl.value.split(',');
      const remainder = segments.pop();
      addHighlightTerms(color, segments.join(','));
      inputEl.value = remainder;
    });
  }

  highlightDeclutterToggle.addEventListener('change', (e) => {
    mapView.setDeclutterNonHighlighted(e.target.checked);
    renderFrame();
  });
  highlightDimToggle.addEventListener('change', (e) => {
    mapView.setDimNonHighlighted(e.target.checked);
    renderFrame();
  });

  // #map's CSS `right` (and so its actual container size) changes under
  // both toggles below, animated over 0.15s (see #map's transition) — the
  // timeout lets that finish before Leaflet re-measures, so invalidateSize
  // picks up the settled size rather than a mid-transition one.
  function invalidateMapSizeAfterTransition() {
    setTimeout(() => mapView.invalidateSize(), 160);
  }

  // ---- Presentation mode ----------------------------------------------
  function togglePresentation() {
    document.body.classList.toggle('presentation');
    document.body.classList.remove('presentation-pointer');
    invalidateMapSizeAfterTransition();
  }
  presentationToggle.addEventListener('click', togglePresentation);

  // One-click way back out: the "Exit presentation" button shows while the
  // mouse is moving (or hovering it) and hides after POINTER_IDLE_MS idle.
  const presentationExitBtn = el('presentation-exit');
  const POINTER_IDLE_MS = 2000;
  let pointerIdleTimer = null;
  let pointerOverExit = false;
  function showPresentationExit() {
    if (!document.body.classList.contains('presentation')) return;
    document.body.classList.add('presentation-pointer');
    clearTimeout(pointerIdleTimer);
    pointerIdleTimer = setTimeout(() => {
      if (!pointerOverExit) document.body.classList.remove('presentation-pointer');
    }, POINTER_IDLE_MS);
  }
  document.addEventListener('mousemove', showPresentationExit, { passive: true });
  document.addEventListener('touchstart', showPresentationExit, { passive: true });
  presentationExitBtn.addEventListener('mouseenter', () => { pointerOverExit = true; });
  presentationExitBtn.addEventListener('mouseleave', () => { pointerOverExit = false; showPresentationExit(); });
  presentationExitBtn.addEventListener('click', () => {
    pointerOverExit = false;
    if (document.body.classList.contains('presentation')) togglePresentation();
  });

  // ---- Control panel show/hide -----------------------------------------
  panelToggleBtn.addEventListener('click', () => {
    document.body.classList.toggle('panel-hidden');
    invalidateMapSizeAfterTransition();
  });

  // ---- Screen recording ---------------------------------------------------
  // Records this tab via getDisplayMedia and crops it live to the map area
  // (above the bottom bars): each captured frame is drawn into a canvas the
  // size of the map box, and MediaRecorder records that canvas plus the tab
  // audio. Saved as mp4 where the browser supports it (recent Chrome), webm
  // otherwise. If the crop can't be set up, the full capture is saved.
  const RECORD_IDLE_TITLE = recordToggleBtn.title;
  let mediaRecorder = null;
  let displayStream = null;
  let recordedChunks = [];
  let recordCropRect = null;
  let cropPipeline = null; // { video, canvasStream, active } while a cropped recording runs

  async function buildCroppedStream(stream, rect) {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    await video.play();
    if (!video.videoWidth) await new Promise((r) => video.addEventListener('loadedmetadata', r, { once: true }));

    // rect is the map box as fractions of the tab's viewport. The capture
    // frame is the viewport, but Chrome doesn't always capture it at
    // CSS px x devicePixelRatio (it may scale the frame down), so the box
    // is mapped onto whatever size the frame really has. The box is taken
    // once at the start; resizing the window mid-recording isn't handled.
    const srcW = video.videoWidth, srcH = video.videoHeight;
    const fx = Math.max(0, Math.min(rect.fx, 1)), fy = Math.max(0, Math.min(rect.fy, 1));
    const fw = Math.max(0.01, Math.min(rect.fw, 1 - fx)), fh = Math.max(0.01, Math.min(rect.fh, 1 - fy));
    const w = Math.max(2, Math.round(fw * srcW)), h = Math.max(2, Math.round(fh * srcH));

    const canvas = document.createElement('canvas');
    canvas.width = w - (w % 2); // even dimensions for h264
    canvas.height = h - (h % 2);
    const ctx = canvas.getContext('2d', { alpha: false });

    const pipeline = { video, canvasStream: null, active: true };
    const draw = () => {
      if (!pipeline.active) return;
      const vw = video.videoWidth, vh = video.videoHeight;
      if (vw && vh) ctx.drawImage(video, fx * vw, fy * vh, fw * vw, fh * vh, 0, 0, canvas.width, canvas.height);
      if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(draw);
      else requestAnimationFrame(draw);
    };
    draw();

    const canvasStream = canvas.captureStream(60);
    stream.getAudioTracks().forEach((t) => canvasStream.addTrack(t));
    pipeline.canvasStream = canvasStream;
    cropPipeline = pipeline;
    return canvasStream;
  }

  function stopCropPipeline() {
    if (!cropPipeline) return;
    cropPipeline.active = false;
    cropPipeline.canvasStream.getVideoTracks().forEach((t) => t.stop());
    cropPipeline.video.srcObject = null;
    cropPipeline = null;
  }

  if (navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia && window.MediaRecorder) {
    recordToggleBtn.classList.remove('hidden');
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function startRecording() {
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { cursor: 'never' },
        // Tab audio is only captured if "Share tab audio" is checked. The
        // voice-call DSP Chrome applies by default degrades recorded ATC
        // audio, so it's turned off.
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        // Chrome: offer this tab itself straight away (the crop below
        // assumes the capture is this tab, not a window or screen).
        preferCurrentTab: true,
      });
    } catch (e) {
      return; // picker cancelled
    }

    // The map's on-screen box as fractions of the viewport, stopping at
    // the top of the bottom bars when they're showing.
    const rect = mapEl.getBoundingClientRect();
    const bottomEdge = bottomBarsEl.classList.contains('hidden') ? rect.bottom : bottomBarsEl.getBoundingClientRect().top;
    const vw = window.innerWidth, vh = window.innerHeight;
    recordCropRect = {
      fx: rect.left / vw,
      fy: rect.top / vh,
      fw: rect.width / vw,
      fh: (bottomEdge - rect.top) / vh,
    };

    displayStream = stream;
    recordedChunks = [];
    let recordStream = stream;
    try {
      recordStream = await buildCroppedStream(stream, recordCropRect);
    } catch (err) {
      console.warn(`ATSee: live crop unavailable (${err.message}) — recording the uncropped capture`);
      stopCropPipeline();
      recordCropRect = null;
      recordStream = stream;
    }

    const mimeType = [
      'video/mp4;codecs=avc1.640028,opus',
      'video/mp4;codecs=avc1,opus',
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ].find((t) => MediaRecorder.isTypeSupported(t));
    // Explicit bitrates: MediaRecorder's defaults are tuned for live calls
    // and noticeably degrade the radio audio.
    mediaRecorder = new MediaRecorder(recordStream, {
      ...(mimeType ? { mimeType } : {}),
      audioBitsPerSecond: 256000,
      videoBitsPerSecond: 12000000,
    });
    mediaRecorder.addEventListener('dataavailable', (e) => {
      if (e.data && e.data.size) recordedChunks.push(e.data);
    });
    mediaRecorder.addEventListener('stop', handleRecordingStopped);
    // Also stop when the browser's own "Stop sharing" bar is used.
    stream.getVideoTracks()[0].addEventListener('ended', stopRecording);
    mediaRecorder.start();

    recordToggleBtn.classList.add('active'); // red dot -> pulsing stop square (CSS)
    recordToggleBtn.title = 'Stop recording';
    recordStatus.textContent = '';
  }

  function stopRecording() {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop();
    if (displayStream) displayStream.getTracks().forEach((t) => t.stop());
    displayStream = null;
    stopCropPipeline();
    recordToggleBtn.classList.remove('active');
    recordToggleBtn.title = RECORD_IDLE_TITLE;
  }

  function handleRecordingStopped() {
    const mime = (mediaRecorder && mediaRecorder.mimeType) || 'video/webm';
    const blob = new Blob(recordedChunks, { type: mime.split(';')[0] });
    recordedChunks = [];
    if (!blob.size) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const ext = mime.startsWith('video/mp4') ? 'mp4' : 'webm';
    if (recordCropRect) {
      downloadBlob(blob, `atsee-recording-${stamp}.${ext}`);
      recordStatus.textContent = '';
    } else {
      downloadBlob(blob, `atsee-recording-uncropped-${stamp}.${ext}`);
      recordStatus.textContent = 'Crop unavailable — saved the full tab instead.';
    }
  }

  recordToggleBtn.addEventListener('click', () => {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') stopRecording();
    else startRecording();
  });

  // ---- Manual offset popover (opens near the gear button in the media
  // bar; closes on a second click or a click anywhere else) -------------
  offsetGearBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    offsetPopover.classList.toggle('hidden');
  });
  offsetPopover.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => offsetPopover.classList.add('hidden'));
  // Capture phase (the `true` below), not bubble — so this always sees
  // Left/Right first, no matter what's focused (e.g. a Leaflet marker or
  // any other element), before anything downstream gets a chance to
  // stopPropagation() on it. The audio -3/+3s skip has to work from
  // literally anywhere in the app.
  window.addEventListener('keydown', (e) => {
    // Free-text fields (ICAO lookup, file-start UTC, highlight callsign,
    // ...) swallow the remaining shortcuts below (P, Space) so typing in
    // them works normally — but NOT Left/Right, which is checked ahead of
    // this guard: the audio -3/+3s skip must fire from anywhere,
    // including mid-typing, even at the cost of overriding that field's
    // native arrow-key cursor movement. Number inputs (coarse offset, ...)
    // are deliberately excluded from the guard entirely — arrow-key
    // cursor movement there is rarely needed, and leaving them in meant
    // shortcuts went silently dead any time focus merely lingered on one
    // of those fields, not just while actively typing in it.
    const target = e.target;
    const tag = (target.tagName || '').toLowerCase();
    const isFreeTextField = tag === 'textarea' || (tag === 'input' && target.type === 'text');
    // Cmd+Z / Ctrl+Z undoes the last highlight-pill change (add, remove,
    // move between colors, or "clear all"); adding Shift redoes it. This
    // one shortcut is checked ahead of the free-text guard below because
    // it needs to work even while focused in the highlight pill inputs
    // themselves — right after Enter commits a term, focus is still
    // sitting in that (now empty) box, and undoing a just-added callsign
    // is exactly the case this is for. Every *other* free-text field
    // (ICAO lookup, file-start UTC, ...) still falls through untouched,
    // deferring entirely to native browser text-undo.
    const isHighlightInput = target === highlightInputs.green || target === highlightInputs.pink;
    if ((e.metaKey || e.ctrlKey) && (e.key === 'z' || e.key === 'Z') && (!isFreeTextField || isHighlightInput)) {
      e.preventDefault();
      if (e.shiftKey) redoHighlight(); else undoHighlight();
      return;
    }
    // Left/Right skip is checked ahead of the free-text guard, unlike
    // everything below it — it must fire no matter what's focused,
    // including while actively typing in a text field (this deliberately
    // overrides that field's native arrow-key cursor movement).
    if (e.key === 'ArrowLeft') { skipSeconds(e.shiftKey ? -10 : -3); e.preventDefault(); return; }
    if (e.key === 'ArrowRight') { skipSeconds(e.shiftKey ? 10 : 3); e.preventDefault(); return; }
    // View slots: 1-9 go to a saved view, Ctrl+1-9 save the current
    // one there — from literally anywhere except while typing/focused in
    // a form field (isFreeTextField only covers text inputs/textareas;
    // checked broader here since number inputs and <select>s, e.g. Zoom
    // level or Radius, would otherwise still eat these digit presses).
    // Deliberately e.ctrlKey only, not e.metaKey — on Mac this is the
    // literal Ctrl key, not Cmd (Cmd+1-9 is left alone, e.g. browser tab
    // switching).
    if (/^[1-9]$/.test(e.key)) {
      const isAnyFormField = tag === 'input' || tag === 'textarea' || tag === 'select';
      if (!isAnyFormField && !e.metaKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        const slot = parseInt(e.key, 10) - 1;
        if (e.ctrlKey) saveViewSlot(slot); else gotoViewSlot(slot);
        return;
      }
    }
    if (isFreeTextField) return;
    // [ / ] — previous / next transmission (not while typing in a field).
    if (e.key === '[') { seekToPrevTransmission(); e.preventDefault(); return; }
    if (e.key === ']') { seekToNextTransmission(); e.preventDefault(); return; }
    // { / } (Shift+[ / Shift+]) — previous / next bookmark.
    if (e.key === '{') { seekToPrevBookmark(); e.preventDefault(); return; }
    if (e.key === '}') { seekToNextBookmark(); e.preventDefault(); return; }
    if (e.key === 'p' || e.key === 'P') { togglePresentation(); return; }
    if (e.key === ' ' || e.code === 'Space') {
      e.preventDefault(); // stop page scroll / re-clicking whatever button happens to be focused
      if (playback.paused) playback.play(); else playback.pause();
      return;
    }
  }, true);

  // ---- Render loop ------------------------------------------------------
  let loopStarted = false;
  function ensureLoopStarted() {
    if (loopStarted) return;
    loopStarted = true;
    renderFrame();
    requestAnimationFrame(tick);
  }
  // A loaded traffic log is playable on its own (virtual clock) — audio is
  // optional, only needed to hear the corresponding ATC transmission.
  function maybeStartLoop() {
    if (state.logReady) ensureLoopStarted();
  }

  // Recomputes t_abs_ms and re-renders the map for the current instant.
  // Driven by the rAF loop below (smooth ~60fps while the tab is visible)
  // AND by the audio's native 'timeupdate'/'seeked' events (spec §6.3) —
  // the latter keep sync correct even if rAF is throttled (e.g. a
  // backgrounded/occluded browser tab), since media playback events are
  // not subject to the same visibility throttling as rAF.
  function renderFrame() {
    // No audio (and no manually-typed/detected File start UTC) — fall
    // back to the log's own first snapshot time, so a log loaded alone
    // still plays through its own natural timespan.
    const effectiveFileStartUtcMs = state.fileStartUtcMs != null
      ? state.fileStartUtcMs
      : (state.snapshots.length ? state.snapshots[0].t : null);
    const subtitleFlags = subtitles ? subtitles.frame(playback.currentTime) : null; // also updates the caption

    if (effectiveFileStartUtcMs != null) {
      const totalOffset = state.fineOffsetSec + state.coarseOffsetSec;
      const tAbsMs = computeAbsTimeMs(effectiveFileStartUtcMs, playback.currentTime, totalOffset);

      mapView.setHighlight(state.highlightGreen, state.highlightPink);
      if (subtitleFlags) mapView.setSubtitleFlagTerms(subtitleFlags);
      let aircraft = resolveAircraftAt(state.snapshots, tAbsMs, ATSEE_CONSTANTS);
      if (altimeter) aircraft = altimeter.apply(aircraft); // pressure altitude -> ~MSL when an altimeter is set
      const trails = buildTrails(state.snapshots, tAbsMs, ATSEE_CONSTANTS);
      const filtered = filterAircraft(aircraft);
      const filteredHexes = new Set(filtered.map(a => a.hex));
      for (const hex of trails.keys()) {
        if (!filteredHexes.has(hex)) trails.delete(hex);
      }
      mapView.render(filtered, trails);
      updateTracklogBreadcrumb(tAbsMs);

      utcClockEl.textContent = formatUtcClock(tAbsMs);
    }

    audioElapsedEl.textContent = `${formatDuration(playback.currentTime)} / ${formatDuration(playback.duration)}`;
    if (!scrubDragging) scrubBar.value = String(playback.currentTime || 0);
    if (state.waveformPeaks) drawWaveform();
    if (state.snapshots.length) drawDataBar();
  }

  audioEl.addEventListener('timeupdate', renderFrame);
  audioEl.addEventListener('seeked', renderFrame);

  // Frame budget. Playing: redraw at up to PLAY_FPS (aircraft move a few
  // pixels per second, so 30 is visually smooth). Paused: redraw only when
  // something could have changed what's on screen — the playhead moved, or
  // the user touched a control / the map. Seeks, scrubbing and the audio's
  // own 'seeked'/'timeupdate' events also call renderFrame() directly.
  // Redrawing the whole map + waveform 60 times a second even while paused
  // was keeping the CPU (and the laptop) busy for nothing.
  const PLAY_FPS = 30;
  let lastFrameAt = 0;
  let lastRenderedTime = null;
  let renderDirty = true;
  const markRenderDirty = () => { renderDirty = true; };
  ['input', 'change', 'click', 'keydown', 'pointerup', 'wheel', 'drop'].forEach((type) =>
    document.addEventListener(type, markRenderDirty, true));
  if (mapView.map) mapView.map.on('zoomend moveend resize', markRenderDirty);

  if (altimeter) altimeter.init({ redraw: markRenderDirty });
  if (fixes && mapView.map) fixes.init({ map: mapView.map });
  if (approachChart && mapView.map) approachChart.init({ map: mapView.map, fixesNear: fixes ? fixes.near : null });
  if (ifrFinder) {
    ifrFinder.init({
      getAirport: () => (state.airportReady && state.config && state.config.airport ? state.config.airport : null),
      replayFlight: replayFoundFlight,
    });
  }

  if (subtitles) {
    subtitles.init({
      mapView,
      getTime: () => playback.currentTime,
      seekTo: animateSeekTo,
      redraw: () => { markRenderDirty(); if (state.waveformPeaks) drawWaveform(); },
      getAudioFileName: () => state.audioFileName,
      getAudioParts: () => state.audioParts,
    });
  }

  // ---- Remember checkboxes ---------------------------------------------
  // Every checkbox in the side panel that the user flips away from its
  // default is kept in localStorage and put back on the next visit (by
  // setting it and firing 'change', so it takes effect exactly as a click
  // would). Only differences from the defaults are stored, so a default
  // changed in the HTML later still reaches untouched boxes. "Reset to
  // defaults" (end of Settings) clears them.
  const CHECKBOX_STORE_KEY = 'atsee.checkboxes.v1';
  (function rememberCheckboxes() {
    const panelEl = el('panel');
    const boxes = [...panelEl.querySelectorAll('input[type="checkbox"][id]')];
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(CHECKBOX_STORE_KEY) || '{}') || {}; } catch (e) { saved = {}; }
    for (const box of boxes) {
      if (typeof saved[box.id] === 'boolean' && saved[box.id] !== box.checked) {
        box.checked = saved[box.id];
        box.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    panelEl.addEventListener('change', (e) => {
      const t = e.target;
      if (!(t instanceof HTMLInputElement) || t.type !== 'checkbox' || !t.id) return;
      const diffs = {};
      for (const box of boxes) if (box.checked !== box.defaultChecked) diffs[box.id] = box.checked;
      try { localStorage.setItem(CHECKBOX_STORE_KEY, JSON.stringify(diffs)); } catch (err) { /* storage off */ }
    });
    el('settings-reset').addEventListener('click', () => {
      try { localStorage.removeItem(CHECKBOX_STORE_KEY); } catch (err) { /* storage off */ }
      window.location.reload();
    });
  })();

  function tick(now) {
    if (!playback.usingAudio && !playback.paused && playback.currentTime >= playback.duration) {
      playback.pause(); // replay reached the end of the loaded window
    }
    const t = playback.currentTime;
    const due = playback.paused
      ? renderDirty || t !== lastRenderedTime
      : now - lastFrameAt >= 1000 / PLAY_FPS - 2;
    if (due) {
      lastFrameAt = now;
      lastRenderedTime = t;
      renderDirty = false;
      renderFrame();
    }
    requestAnimationFrame(tick);
  }
})();
