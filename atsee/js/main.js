// ATSee — app wiring. Ties together file loading, the time-sync model,
// and the map renderer.

(function () {
  const state = {
    snapshots: [],
    subtitles: [],             // [{startSec, endSec, text}], parsed from an uploaded .srt — see parseSrt
    // "Flash callsign" — two pill groups, matched differently (see
    // activeFlaggedCallsigns/mapView.setSubtitleFlagTerms):
    // inHighlight holds ATC's spoken *abbreviation* of a callsign
    // ("258"), resolved against the Highlight callsign (green/pink)
    // terms; trafficAlert holds a *full* callsign, matched by exact
    // equality against the aircraft on screen.
    subtitleCallsignsInHighlight: [],
    subtitleCallsignsTrafficAlert: [],
    fileStartUtcMs: null,       // set only via LiveATC filename auto-detection (parseLiveAtcFilenameUtcMs) — no manual-entry fallback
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
    showTransmissionTint: true,
    wavConvertAvailable: false, // true when the browser can decode audio for in-browser WAV conversion (js/audio-wav.js)
    savedViews: [null, null, null], // 3 slots, each { lat, lon, zoom, iconPct, textPct, iconHighlightPct, textHighlightPct } or null — in-memory only, not persisted
    airportReady: false,       // true once an airport has been confirmed via the ICAO input (Enter/Lookup) — DEFAULT_CONFIG's seed airport does NOT count, so an auto traffic-fetch never silently queries the wrong (stale default) airport
    pendingTrafficFetch: false, // true when an mp3 was registered before airportReady — re-fires the fetch once applyAirport runs
    wavReadyPromise: null,     // set by handleAudioFile when WAV conversion kicks off — see fetchTrafficForWindow for why the auto-sync seek waits on it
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
  const dropMediaEl = el('drop-media');
  const trafficStatus = el('traffic-status');
  const audioStatus = el('audio-status');
  const radiusSelect = el('radius-nm-select');
  const subtitlesStatus = el('subtitles-status');
  const captionOverlay = el('caption-overlay');
  const captionOverlayText = el('caption-overlay-text');
  const logRangeReadout = el('log-range-readout');
  const audioStartReadout = el('audio-start-readout');
  const syncOffsetReadout = el('sync-offset-readout');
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
  const recordToggleBtn = el('record-toggle');
  const recordStatus = el('record-status');
  const mapEl = el('map');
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
      virtualClock.rate = r;
      if (this.usingAudio) audioEl.playbackRate = r;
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
      // Heliports are excluded from the nearby-pins clutter (there are a
      // lot of them, mostly private) — but never drop the primary/
      // searched airport itself, even on the off chance it is one.
      const pins = nearby.filter((ap) => ap.type !== 'heliport' || ap.icao === cfg.airport.icao);
      mapView.setAirportPins(pins, cfg.airport.icao);
      mapView.loadAirportFeaturesFor(cfg.airport.icao);
    }
    updateAttributionFooter();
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

    if (state.pendingTrafficFetch) {
      state.pendingTrafficFetch = false;
      maybeFetchTrafficForLoadedAudio();
    }
  }

  function doIcaoLookup() {
    const code = icaoLookupInput.value.trim().toUpperCase();
    if (!code) return;

    const airport = findAirportByIcao(code);
    if (!airport) {
      icaoLookupStatus.textContent = `"${code}" not found`;
      icaoLookupStatus.className = 'status-error';
      return;
    }

    applyAirport(airport);
    icaoLookupStatus.textContent = `${airport.name} (${airport.country}) — ${airport.lat}, ${airport.lon}`;
    icaoLookupStatus.className = 'status-ok';
  }

  icaoLookupBtn.addEventListener('click', () => doIcaoLookup());
  icaoLookupInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doIcaoLookup();
  });

  // ---- Log/audio time-range readouts + auto-sync -------------------------
  function updateSyncReadouts() {
    if (state.snapshots.length) {
      const first = state.snapshots[0].t;
      const last = state.snapshots[state.snapshots.length - 1].t;
      logRangeReadout.textContent = `${formatUtcDateTime(first)} → ${formatUtcDateTime(last)}`;
    } else {
      logRangeReadout.textContent = '—';
    }

    if (state.fileStartUtcMs != null) {
      const note = state.audioStartDetected === 'filename' ? ' (auto-detected from filename)' : '';
      audioStartReadout.textContent = `${formatUtcDateTime(state.fileStartUtcMs)}${note}`;
    } else {
      audioStartReadout.textContent = '—';
    }
  }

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
  function setSyncErrorState(isError) {
    dropMediaEl.classList.toggle('sync-error', isError);
  }

  function maybeAutoSyncPlayback() {
    if (!state.snapshots.length || state.fileStartUtcMs == null) {
      syncOffsetReadout.textContent = '—';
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

      if (seekSec < 0 && logEndBeforeAudioSec > 0) {
        syncOffsetReadout.textContent =
          `NO OVERLAP — this log ends ${formatDuration(logEndBeforeAudioSec)} before this audio even starts ` +
          `(check the log and audio are from the same date/time — a log extracted for a different day than ` +
          `the recording won't show any traffic no matter the offset)`;
        syncOffsetReadout.className = 'status-error';
        setSyncErrorState(true);
      } else if (seekSec < 0) {
        syncOffsetReadout.textContent = `log already starts ${formatDuration(-seekSec)} before this audio — playing from 0:00`;
        syncOffsetReadout.className = '';
        setSyncErrorState(false);
      } else if (seekSec > dur) {
        syncOffsetReadout.textContent = `log doesn't start until after this audio ends (${formatDuration(seekSec)} in) — no overlap`;
        syncOffsetReadout.className = 'status-error';
        setSyncErrorState(true);
      } else {
        syncOffsetReadout.textContent = `seeked to ${formatDuration(clampedSeekSec)} — log start lines up there; use Fine offset to tune by ear`;
        syncOffsetReadout.className = '';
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

  async function computeWaveform(file, bins) {
    const arrayBuffer = await file.arrayBuffer();
    const ctx = getAudioContext();
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);

    const numChannels = audioBuffer.numberOfChannels;
    const length = audioBuffer.length;
    const channelData = [];
    for (let c = 0; c < numChannels; c++) channelData.push(audioBuffer.getChannelData(c));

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
        for (let c = 0; c < numChannels; c++) sample += channelData[c][i];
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

    return { peaks, duration: audioBuffer.duration };
  }

  function drawWaveform() {
    const peaks = state.waveformPeaks;
    if (!peaks) return;
    const w = waveformCanvas.width;
    const h = waveformCanvas.height;
    const mid = h / 2;
    const n = peaks.length;

    const dur = playback.duration || state.waveformDuration;
    const playedFrac = dur > 0 ? playback.currentTime / dur : 0;
    const playedPx = playedFrac * w;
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
    updateBottomBarsVisibility();
    waveformCanvas.width = waveformBarEl.clientWidth || window.innerWidth;
    waveformCanvas.height = waveformCanvas.clientHeight || 48;
    state.waveformPeaks = null;
    waveformStatusEl.textContent = 'Decoding waveform…';

    try {
      const { peaks, duration } = await computeWaveform(file, waveformCanvas.width);
      state.waveformPeaks = peaks;
      state.waveformDuration = duration;
      state.waveformThreshold = ATSEE_CONSTANTS.WAVEFORM_SIGNAL_THRESHOLD_FRACTION;
      waveformStatusEl.textContent = '';
      drawWaveform();
    } catch (err) {
      waveformStatusEl.textContent = `Waveform unavailable: ${err.message}`;
    }
  }

  function seekFromWaveformClientX(clientX) {
    const rect = waveformCanvas.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const dur = playback.duration || state.waveformDuration;
    playback.currentTime = frac * dur;
    if (!playback.usingAudio) renderFrame();
  }

  let waveformDragging = false;
  waveformBarEl.addEventListener('mousedown', (e) => {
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

  let dataBarDragging = false;
  dataBarEl.addEventListener('mousedown', (e) => {
    dataBarDragging = true;
    seekFromDataBarClientX(e.clientX);
  });
  window.addEventListener('mousemove', (e) => {
    if (dataBarDragging) seekFromDataBarClientX(e.clientX);
  });
  window.addEventListener('mouseup', () => dataBarDragging = false);
  dataBarEl.addEventListener('touchstart', (e) => {
    dataBarDragging = true;
    seekFromDataBarClientX(e.touches[0].clientX);
  });
  dataBarEl.addEventListener('touchmove', (e) => {
    if (dataBarDragging) seekFromDataBarClientX(e.touches[0].clientX);
  });
  window.addEventListener('touchend', () => dataBarDragging = false);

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
      updateSyncReadouts();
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
    try {
      const wavFile = await AudioWav.convertToWav(file);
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

  // Explains an empty result in terms of what the tiles actually cover
  // (region box, a fixed daytime window, the last few days) — shown
  // after "no matching aircraft" so it doesn't read like a bug.
  async function coverageHint() {
    try {
      const m = await TrafficStore.getManifest();
      if (!m) return '';
      if (m.window && m.window.text) return ` (data covers ${m.window.text}, ${m.regionName || 'CONUS'} only)`;
      if (m.localWindow) return ` (data covers ${m.localWindow.start}–${m.localWindow.end} ${m.localWindow.tz.replace('_', ' ')}, US East only)`;
      return '';
    } catch (e) {
      return '';
    }
  }

  function utcDateAndHHMM(ms) {
    const d = new Date(ms);
    return {
      date: `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`,
      hhmm: `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`,
    };
  }

  function loadSnapshots(snapshots, statusLabel) {
    state.snapshots = snapshots;
    state.logReady = state.snapshots.length > 0;
    trafficStatus.textContent = statusLabel;
    trafficStatus.className = 'dz-status';

    if (state.logReady) {
      const first = state.snapshots[0].t;
      const last = state.snapshots[state.snapshots.length - 1].t;
      virtualClock.reset((last - first) / 1000);
      if (!playback.usingAudio) scrubBar.max = String(virtualClock.durationSec);
    }

    updateSyncReadouts();
    maybeAutoSyncPlayback();
    maybeStartLoop();
    updateBottomBarsVisibility();
    dataBarCanvas.width = dataBarEl.clientWidth || window.innerWidth;
    dataBarCanvas.height = dataBarCanvas.clientHeight || 22;
    drawDataBar();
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

  async function fetchTrafficForWindow(mp3StartMs) {
    const cfg = state.config;
    const radiusNm = clampRadiusNm(parseFloat(radiusSelect.value), 30);
    cfg.airport.radiusNm = radiusNm;

    const startMs = mp3StartMs - ATSEE_CONSTANTS.LIVEATC_PRE_ROLL_MIN * 60 * 1000;
    const endMs = mp3StartMs + ATSEE_CONSTANTS.LIVEATC_POST_ROLL_MIN * 60 * 1000;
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
          if (total) trafficStatus.textContent = `Fetching traffic… ${done}/${total} tiles`;
        },
      });

      // The query itself succeeded at this radius — whether or not it
      // found any aircraft, there's no need to re-fetch anything at or
      // under this radius again (see the radius <select> listener).
      state.loadedRadiusNm = radiusNm;

      if (!data.snapshotCount) {
        trafficStatus.textContent = `Traffic: no matching aircraft in this window${await coverageHint()}`;
        trafficStatus.className = 'dz-status status-error';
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

      loadSnapshots(data.snapshots, `Traffic: ${data.snapshotCount} snapshots (${radiusNm}NM, ${start}-${end}Z)`);
    } catch (err) {
      trafficStatus.textContent = `Traffic fetch failed: ${err.message}`;
      trafficStatus.className = 'dz-status status-error';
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
  async function maybeFetchTrafficForLoadedAudio() {
    if (state.fileStartUtcMs == null) return;
    if (!state.airportReady) {
      state.pendingTrafficFetch = true;
      trafficStatus.textContent = 'Traffic: waiting for airport — enter ICAO above and confirm';
      trafficStatus.className = 'dz-status status-error';
      return;
    }

    const { date } = utcDateAndHHMM(state.fileStartUtcMs);
    trafficStatus.textContent = 'Checking traffic data coverage…';
    trafficStatus.className = 'dz-status dz-loading';
    try {
      const manifest = await TrafficStore.getManifest({ refresh: true });
      const dates = (manifest && manifest.dates) || [];
      if (!dates.includes(date)) {
        const range = dates.length ? `available: ${dates[0]} – ${dates[dates.length - 1]}` : 'no dates available yet';
        trafficStatus.textContent = `Traffic: no data for ${date} (${range})`;
        trafficStatus.className = 'dz-status status-error';
        return;
      }
    } catch (err) {
      // Coverage check itself failed (network, etc.) — don't block on it,
      // just proceed and let the real fetch below surface its own error.
    }

    fetchTrafficForWindow(state.fileStartUtcMs);
  }

  // Re-queries only when the newly selected radius is actually wider than
  // what's already loaded — a narrower radius is already covered by the
  // existing data (no DB round-trip needed), and once loadedRadiusNm has
  // hit the server-side cap there's nothing wider left to fetch anyway.
  radiusSelect.addEventListener('change', () => {
    if (state.loadedRadiusNm == null || state.fileStartUtcMs == null) return;
    if (state.loadedRadiusNm >= ATSEE_CONSTANTS.MAX_QUERY_RADIUS_NM) return;
    const newRadius = clampRadiusNm(parseFloat(radiusSelect.value), 30);
    if (newRadius <= state.loadedRadiusNm) return;
    fetchTrafficForWindow(state.fileStartUtcMs);
  });

  function handleAudioFile(file) {
    audioStatus.textContent = file.name;
    loadAudioFile(file, { parseFilename: true });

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
    const guessedCode = guessIcaoFromFilename(file.name);
    if (guessedCode && state.airportReady) {
      if (guessedCode === state.config.airport.icao) {
        icaoLookupStatus.textContent = `${state.config.airport.icao} — filename matches`;
        icaoLookupStatus.className = 'status-ok';
      } else {
        icaoLookupStatus.textContent =
          `⚠ this file's name looks like ${guessedCode}, but the airport is set to ${state.config.airport.icao} — check you dropped the right file`;
        icaoLookupStatus.className = 'status-error';
      }
    } else if (guessedCode && !icaoLookupInput.value.trim()) {
      icaoLookupInput.value = guessedCode;
      icaoLookupStatus.textContent = `Filename suggests ${guessedCode} — press Lookup/Enter to confirm`;
      icaoLookupStatus.className = '';
    }

    maybeFetchTrafficForLoadedAudio();
  }

  async function handleSubtitlesFile(file) {
    const text = await readFileAsText(file);
    try {
      state.subtitles = parseSrt(text);
      subtitlesStatus.textContent = `Subtitles: ${file.name} (${state.subtitles.length} lines)`;
    } catch (e) {
      state.subtitles = [];
      subtitlesStatus.textContent = 'Subtitles: invalid .srt';
    }
  }

  // One combined dropzone for audio + subtitles — routes each dropped
  // file by extension/mime type, same idea guessIcaoFromFilename already
  // uses for ICAO cross-checking. wireMultiDropzone invokes this once per
  // file, in drop order, so a single drag covering both is fine.
  wireMultiDropzone(dropMediaEl, el('media-input'), (file) => {
    const name = (file.name || '').toLowerCase();
    if (name.endsWith('.srt')) {
      handleSubtitlesFile(file);
      return;
    }
    const looksLikeAudio = /\.(mp3|wav|m4a|aac|ogg)$/.test(name) || (file.type || '').startsWith('audio/');
    if (!looksLikeAudio) {
      console.warn(`ATSee: dropped file "${file.name}" doesn't look like audio or .srt — ignored`);
      return;
    }
    handleAudioFile(file);
  });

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

  document.querySelectorAll('.speed-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      playback.setRate(parseFloat(btn.dataset.speed));
      document.querySelectorAll('.speed-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
    });
  });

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
  // across the map the whole way (and, since #caption-overlay/the
  // subtitle-flag blink are both driven live off playback.currentTime,
  // whatever's on screen at every intermediate instant is still
  // correct) — this is exactly why using it mid-recording is fine, see
  // #caption-overlay's comment in style.css.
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

  skipNextTransmissionBtn.addEventListener('click', () => {
    const target = findNextTransmissionTime(playback.currentTime);
    if (target != null) animateSeekTo(target);
  });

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
  el('toggle-runways').addEventListener('change', (e) => mapView.setRunwaysVisible(e.target.checked));
  el('toggle-taxiways').addEventListener('change', (e) => mapView.setTaxiwaysVisible(e.target.checked));
  el('toggle-taxiway-labels').addEventListener('change', (e) => mapView.setTaxiwaySignsVisible(e.target.checked));
  el('toggle-ingest-coverage').addEventListener('change', (e) => mapView.setIngestCoverageVisible(e.target.checked));

  // ATSee Web: the tiles cover one fixed region box (manifest.json's
  // `region`, set in _atsee_pipeline/build_tiles.py) instead of circles around a
  // list of ingest airports — drawn as a rectangle. Fetched once; the
  // checkbox above just toggles visibility of what's already loaded.
  (async function loadDataCoverage() {
    try {
      const manifest = await TrafficStore.getManifest();
      if (manifest && manifest.region) mapView.setDataCoverageRegion(manifest.region);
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

  const captionSizeSlider = el('caption-size');
  const captionSizeValue = el('caption-size-value');
  function applyCaptionSizePct(pct) {
    captionSizeSlider.value = pct;
    captionSizeValue.textContent = `${pct}%`;
    document.documentElement.style.setProperty('--caption-font-scale', pct / 100);
  }
  captionSizeSlider.addEventListener('input', () => {
    applyCaptionSizePct(parseInt(captionSizeSlider.value, 10));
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

  // ---- Map zoom (shown as a plain 1-based level, Leaflet's own 8-16
  // scale underneath is unchanged) --------------------------------------
  // Leaflet zoom keeps its real 8-16/0.25-step scale (setZoom/getZoom
  // below always speak that scale) — the input just relabels it 1..33 so
  // "zoom level" reads as a plain integer count instead of a raw map
  // zoom number. displayToZoom/zoomToDisplay are the only place this
  // mapping lives.
  const mapZoomInput = el('map-zoom-input');
  const MAP_ZOOM_BASE = 8;     // Leaflet zoom that maps to displayed level 1
  const MAP_ZOOM_STEP = 0.25;  // Leaflet zoom per +1 displayed level
  const MAP_ZOOM_DISPLAY_MIN = parseFloat(mapZoomInput.min);
  const MAP_ZOOM_DISPLAY_MAX = parseFloat(mapZoomInput.max);
  const displayToZoom = (d) => MAP_ZOOM_BASE + (d - 1) * MAP_ZOOM_STEP;
  const zoomToDisplay = (z) => (z - MAP_ZOOM_BASE) / MAP_ZOOM_STEP + 1;

  mapZoomInput.addEventListener('input', () => {
    const d = parseFloat(mapZoomInput.value);
    if (Number.isFinite(d)) {
      const clamped = Math.min(MAP_ZOOM_DISPLAY_MAX, Math.max(MAP_ZOOM_DISPLAY_MIN, d));
      mapView.setZoom(displayToZoom(clamped));
    }
  });
  // Keeps the field in sync with zoom changes from any other source
  // (scroll wheel, +/- buttons, drag) — skipped while the user has this
  // field focused so it doesn't fight their typing mid-entry. Also
  // re-applies the zoom-tiered icon/text size defaults on every change.
  mapView.onZoomChange = (zoom) => {
    const displayZoom = zoomToDisplay(zoom);
    if (document.activeElement !== mapZoomInput) {
      mapZoomInput.value = Number.isFinite(zoom) ? Math.round(displayZoom) : '';
    }
    if (Number.isFinite(displayZoom)) {
      const { normal, highlighted } = sizeDefaultsForZoomLevel(displayZoom);
      applyAircraftSizePct(normal.icon);
      applyLabelSizePct(normal.text);
      applyAircraftSizeHighlightPct(highlighted.icon);
      applyLabelSizeHighlightPct(highlighted.text);
    }
  };
  mapView.onZoomChange(mapView.getZoom()); // seed the field — applyConfig's initial setView already fired before this listener was wired

  // ---- Save / restore map view (center + zoom), 3 slots ---------------
  // In-memory only (state.savedViews, not persisted). Reuses
  // setAirportView (a plain map.setView wrapper despite the name — see
  // mapview.js) rather than adding a second identical method. Primary
  // trigger is the keyboard (1/2/3 to go, Ctrl+1/2/3 to save — see the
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

  function gotoViewSlot(slot) {
    const saved = state.savedViews[slot];
    if (!saved) return;
    // Animated (Leaflet's default) — previously forced animate:false
    // because the zoom-tiered auto-size (mapView.onZoomChange) listens
    // for 'zoom', which Leaflet fires repeatedly *during* an animated
    // transition, not just once at the end; applying the saved sizes
    // immediately after an animated setView meant those later mid-
    // animation 'zoom' events would silently overwrite them with the
    // tier default. Deferring the size-restore to onceViewSettled
    // ('moveend', which only fires once the transition has fully
    // settled) guarantees it's the *last* thing applied instead.
    mapView.setAirportView(saved.lat, saved.lon, saved.zoom);
    mapView.onceViewSettled(() => {
      applyAircraftSizePct(saved.iconPct);
      applyLabelSizePct(saved.textPct);
      applyAircraftSizeHighlightPct(saved.iconHighlightPct);
      applyLabelSizeHighlightPct(saved.textHighlightPct);
    });
  }

  viewSlotRows.forEach((row) => {
    const slot = parseInt(row.dataset.slot, 10);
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
    for (const piece of rawText.split(',')) {
      const term = piece.trim().toUpperCase();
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
    inputEl.addEventListener('beforeinput', (e) => {
      if (e.data != null && /[^A-Za-z0-9, ]/.test(e.data)) e.preventDefault();
    });
    // Fallback for anything beforeinput doesn't catch (e.g. a drag-drop
    // of text, or an IME quirk) — cheap enough to run unconditionally.
    inputEl.addEventListener('input', () => {
      const clean = inputEl.value.replace(/[^A-Za-z0-9, ]/g, '');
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

  // ---- Flash callsign — two differently-matched pill groups, same
  // input+pill UX as the Highlight callsign section above (drag between
  // columns, click-x to remove, click text to flash-locate, clear-all),
  // minus the parts specific to that other feature (no undo/redo, no
  // right-click-from-map-add — these lists are populated by hand while
  // reading subtitles). Unlike Highlight callsign's green/pink, these
  // two are NOT interchangeable — inHighlight terms are ATC's spoken
  // *abbreviation* of a callsign, resolved against the Highlight
  // callsign (green/pink) terms; trafficAlert terms are *full*
  // callsigns, matched by exact equality — see
  // activeFlaggedCallsigns/mapView's render() for the actual matching.
  const subtitleFlagGroupEls = {
    highlight: el('subtitle-flag-tags-highlight'),
    alert: el('subtitle-flag-tags-alert'),
  };
  const subtitleFlagClearBtns = {
    highlight: el('subtitle-flag-clear-highlight'),
    alert: el('subtitle-flag-clear-alert'),
  };
  const subtitleFlagInputs = {
    highlight: el('subtitle-flag-input-highlight'),
    alert: el('subtitle-flag-input-alert'),
  };

  function subtitleFlagArr(kind) { return kind === 'alert' ? state.subtitleCallsignsTrafficAlert : state.subtitleCallsignsInHighlight; }

  function renderSubtitleFlagPills(kind) {
    const containerEl = subtitleFlagGroupEls[kind];
    const clearBtn = subtitleFlagClearBtns[kind];
    containerEl.querySelectorAll('.highlight-pill').forEach((p) => p.remove());
    for (const term of subtitleFlagArr(kind)) {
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

  function syncSubtitleFlag() {
    renderSubtitleFlagPills('highlight');
    renderSubtitleFlagPills('alert');
    subtitleFlagGroupEls.highlight.classList.toggle('hidden', !state.subtitleCallsignsInHighlight.length);
    subtitleFlagGroupEls.alert.classList.toggle('hidden', !state.subtitleCallsignsTrafficAlert.length);
  }

  function addSubtitleFlagTerms(kind, rawText) {
    const seen = new Set([...state.subtitleCallsignsInHighlight, ...state.subtitleCallsignsTrafficAlert]);
    const arr = subtitleFlagArr(kind);
    for (const piece of rawText.split(',')) {
      const term = piece.trim().toUpperCase();
      if (term && !seen.has(term)) {
        seen.add(term);
        arr.push(term);
      }
    }
    syncSubtitleFlag();
  }

  function removeSubtitleFlagTerm(kind, term) {
    const arr = subtitleFlagArr(kind);
    const idx = arr.indexOf(term);
    if (idx >= 0) arr.splice(idx, 1);
    syncSubtitleFlag();
  }

  function moveSubtitleFlagTerm(term, toKind) {
    state.subtitleCallsignsInHighlight = state.subtitleCallsignsInHighlight.filter((t) => t !== term);
    state.subtitleCallsignsTrafficAlert = state.subtitleCallsignsTrafficAlert.filter((t) => t !== term);
    subtitleFlagArr(toKind).push(term);
    syncSubtitleFlag();
  }

  function wireSubtitleFlagDrop(targetEl, kind) {
    targetEl.addEventListener('dragover', (e) => e.preventDefault());
    targetEl.addEventListener('drop', (e) => {
      e.preventDefault();
      const term = e.dataTransfer.getData('text/plain');
      if (term) moveSubtitleFlagTerm(term, kind);
    });
  }

  for (const kind of ['highlight', 'alert']) {
    const containerEl = subtitleFlagGroupEls[kind];
    const inputEl = subtitleFlagInputs[kind];

    subtitleFlagClearBtns[kind].addEventListener('click', () => {
      if (kind === 'alert') state.subtitleCallsignsTrafficAlert = []; else state.subtitleCallsignsInHighlight = [];
      syncSubtitleFlag();
    });

    containerEl.addEventListener('click', (e) => {
      const xEl = e.target.closest('.highlight-pill-x');
      if (xEl) { removeSubtitleFlagTerm(kind, xEl.closest('.highlight-pill').dataset.term); return; }
      const textEl = e.target.closest('.highlight-pill-text');
      if (textEl) mapView.flashTerm(textEl.closest('.highlight-pill').dataset.term);
    });

    containerEl.addEventListener('dragstart', (e) => {
      const pillEl = e.target.closest('.highlight-pill');
      if (pillEl) e.dataTransfer.setData('text/plain', pillEl.dataset.term);
    });
    wireSubtitleFlagDrop(inputEl.parentElement, kind);

    inputEl.addEventListener('beforeinput', (e) => {
      if (e.data != null && /[^A-Za-z0-9, ]/.test(e.data)) e.preventDefault();
    });
    inputEl.addEventListener('input', () => {
      const clean = inputEl.value.replace(/[^A-Za-z0-9, ]/g, '');
      if (clean !== inputEl.value) inputEl.value = clean;
      if (!inputEl.value.includes(',')) return;
      const segments = inputEl.value.split(',');
      const remainder = segments.pop();
      addSubtitleFlagTerms(kind, segments.join(','));
      inputEl.value = remainder;
    });
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addSubtitleFlagTerms(kind, inputEl.value);
        inputEl.value = '';
      }
    });
  }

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
    invalidateMapSizeAfterTransition();
  }
  presentationToggle.addEventListener('click', togglePresentation);

  // ---- Control panel show/hide -----------------------------------------
  panelToggleBtn.addEventListener('click', () => {
    document.body.classList.toggle('panel-hidden');
    invalidateMapSizeAfterTransition();
  });

  // ---- Screen recording (prototype) ------------------------------------
  // Captures the whole tab/window via getDisplayMedia (cursor omitted).
  // ATSee Web: the crop to the map's on-screen box happens live in the
  // browser — every captured frame is drawn into a canvas sized to the
  // crop box, and MediaRecorder records that canvas (+ the tab audio) —
  // instead of uploading the full recording to the original server's
  // ffmpeg /api/record-crop. Records mp4/h264 where the browser supports
  // it (recent Chrome), webm otherwise. If the canvas crop can't be set
  // up, the raw uncropped capture is recorded instead.
  let mediaRecorder = null;
  let displayStream = null;
  let recordedChunks = [];
  let recordCropRect = null;
  let cropPipeline = null; // { video, canvasStream, active } while a cropped recording runs

  // Same clamping + fraction-of-frame approach the server's ffmpeg crop
  // used: the box is clamped against the real capture size, then kept as
  // fractions of the *current* frame so a mid-recording window resize
  // (capture resolution change) still crops the same region.
  async function buildCroppedStream(stream, rect) {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    await video.play();
    if (!video.videoWidth) await new Promise((r) => video.addEventListener('loadedmetadata', r, { once: true }));

    const srcW = video.videoWidth, srcH = video.videoHeight;
    const x = Math.max(0, Math.min(rect.x, srcW - 2));
    const y = Math.max(0, Math.min(rect.y, srcH - 2));
    const w = Math.max(2, Math.min(rect.w, srcW - x));
    const h = Math.max(2, Math.min(rect.h, srcH - y));
    const fx = x / srcW, fy = y / srcH, fw = w / srcW, fh = h / srcH;

    const canvas = document.createElement('canvas');
    canvas.width = w - (w % 2); // even dimensions for h264 (yuv420p)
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

  if (navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia) {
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
        // Only actually captured if "Share tab audio" is checked —
        // silently absent otherwise, which is fine, not an error. The
        // three constraints below matter more than the earlier
        // audioBitsPerSecond bump did: echoCancellation/noiseSuppression/
        // autoGainControl are voice-call-oriented DSP Chrome applies by
        // default to *any* captured audio track, tab audio included —
        // appropriate for a live mic feeding a call, actively harmful to
        // existing recorded playback (ATC radio audio) run back through
        // it, which is what kept sounding "processed"/degraded even
        // after the bitrate fix.
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
        // Chrome-only: without this, Chrome's "Chrome Tab" picker
        // doesn't offer the calling tab itself as an option (it's built
        // for sharing some *other* tab, e.g. into a video call) — this
        // app always wants to record itself, so skip the picker's tab
        // list entirely and go straight to self-capture. Browsers that
        // don't recognize this option just ignore it and fall back to
        // their normal picker (still usable — just remember to pick
        // "This Tab" there, see the crop-rect comment below).
        preferCurrentTab: true,
      });
    } catch (e) {
      return; // picker cancelled/denied — nothing to report
    }

    // Snapshot the map's on-screen box now, scaled from CSS pixels into
    // the captured stream's own pixel space via window.devicePixelRatio.
    // A previous version derived the scale from the track's own
    // settings (settings.width / window.innerWidth) instead, reasoning
    // that self-capture might not scale by dpr consistently — but that
    // measurement turned out to be the actual bug: for self-capture,
    // track.getSettings() reports dimensions tied to the *display's*
    // full native resolution (screen.width/height * dpr), not the
    // browser window's actual size, so settings.width/height only
    // happens to line up with window.innerWidth/innerHeight when the
    // window is maximized/fullscreen (external monitor) — anywhere the
    // window is smaller than the screen (e.g. an unmaximized window on
    // a laptop's built-in display), that ratio way overshoots the real
    // scale, stretching the crop box down into #bottom-bars. Plain
    // devicePixelRatio has no such dependency on window state. Only
    // accurate if "This Tab"/self-capture was used — Window/Screen
    // capture includes browser chrome or other content at an offset
    // this has no way to know. buildCroppedStream also clamps the crop
    // box to the actual capture's dimensions as a second line of
    // defense.
    const track = stream.getVideoTracks()[0];
    const settings = track.getSettings();
    const rect = mapEl.getBoundingClientRect();
    // #map's own box runs the full height, underneath #bottom-bars (a
    // fixed-position sibling drawn on top via z-index, not actually
    // excluded from #map's box) — cropping to rect as-is bled the
    // data/waveform bar strip into the bottom of the recording. When
    // #bottom-bars is actually visible, its own top edge is the real
    // bottom of the "clean map view" instead of #map's.
    const bottomEdge = bottomBarsEl.classList.contains('hidden')
      ? rect.bottom
      : bottomBarsEl.getBoundingClientRect().top;
    const dpr = window.devicePixelRatio || 1;
    const scaleX = dpr;
    const scaleY = dpr;
    recordCropRect = {
      x: Math.round(rect.left * scaleX),
      y: Math.round(rect.top * scaleY),
      w: Math.round(rect.width * scaleX),
      h: Math.round((bottomEdge - rect.top) * scaleY),
    };
    // Temporary diagnostic, kept one more round to confirm the
    // devicePixelRatio fix above actually resolves the unmaximized-
    // window crop bug it was added to chase down.
    console.log('ATSee: record crop debug', {
      dpr,
      mapRect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      bottomBarsHidden: bottomBarsEl.classList.contains('hidden'),
      bottomEdge,
      trackSettings: { width: settings.width, height: settings.height },
      windowInner: { width: window.innerWidth, height: window.innerHeight },
      screen: { width: window.screen.width, height: window.screen.height },
      recordCropRect,
    });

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
    ].find((t) => window.MediaRecorder && MediaRecorder.isTypeSupported(t));
    // Explicit bitrates — MediaRecorder's unstated default (observed
    // well under 128kbps for audio in Chrome) is tuned for bandwidth-
    // constrained live calls, not archival quality, and was the actual
    // source of the "audio quality lost" complaints in the original
    // project. Video gets a generous ceiling too — this is the final
    // encode now (no later server-side re-encode), so more headroom
    // means more detail in the saved file.
    mediaRecorder = new MediaRecorder(recordStream, {
      ...(mimeType ? { mimeType } : {}),
      audioBitsPerSecond: 256000,
      videoBitsPerSecond: 12000000,
    });
    mediaRecorder.addEventListener('dataavailable', (e) => {
      if (e.data && e.data.size) recordedChunks.push(e.data);
    });
    mediaRecorder.addEventListener('stop', handleRecordingStopped);
    // Covers ending the capture via the browser's own "Stop sharing" bar
    // instead of our button.
    stream.getVideoTracks()[0].addEventListener('ended', stopRecording);
    mediaRecorder.start();

    // Icon-only button — the dot-vs-stop-square swap and pulse are pure
    // CSS off this .active class (see #record-toggle in style.css), no
    // text label to update.
    recordToggleBtn.classList.add('active');
    recordToggleBtn.title = 'Stop recording';
    recordStatus.textContent = '';
  }

  function stopRecording() {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop();
    if (displayStream) displayStream.getTracks().forEach((t) => t.stop());
    displayStream = null;
    stopCropPipeline();
    recordToggleBtn.classList.remove('active');
    recordToggleBtn.title = 'Record the map area — pick "This Tab" in the picker for the crop to line up, and check "Share tab audio" if you want sound';
  }

  // The recording is already cropped (see buildCroppedStream) — just
  // save it. mp4 when the browser recorded mp4, webm otherwise.
  async function handleRecordingStopped() {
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
      recordStatus.textContent = 'Crop unavailable — downloaded the uncropped recording instead.';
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
    // View slots: 1/2/3 go to a saved view, Ctrl+1/2/3 save the current
    // one there — from literally anywhere except while typing/focused in
    // a form field (isFreeTextField only covers text inputs/textareas;
    // checked broader here since number inputs and <select>s, e.g. Zoom
    // level or Radius, would otherwise still eat these digit presses).
    // Deliberately e.ctrlKey only, not e.metaKey — on Mac this is the
    // literal Ctrl key, not Cmd (Cmd+1/2/3 is left alone, e.g. browser tab
    // switching).
    if (e.key === '1' || e.key === '2' || e.key === '3') {
      const isAnyFormField = tag === 'input' || tag === 'textarea' || tag === 'select';
      if (!isAnyFormField && !e.metaKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        const slot = parseInt(e.key, 10) - 1;
        if (e.ctrlKey) saveViewSlot(slot); else gotoViewSlot(slot);
        return;
      }
    }
    if (isFreeTextField) return;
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

    const activeSubtitle = findActiveSubtitle();

    if (effectiveFileStartUtcMs != null) {
      const totalOffset = state.fineOffsetSec + state.coarseOffsetSec;
      const tAbsMs = computeAbsTimeMs(effectiveFileStartUtcMs, playback.currentTime, totalOffset);

      mapView.setHighlight(state.highlightGreen, state.highlightPink);
      mapView.setSubtitleFlagTerms(activeFlaggedCallsigns(activeSubtitle));
      const aircraft = resolveAircraftAt(state.snapshots, tAbsMs, ATSEE_CONSTANTS);
      const trails = buildTrails(state.snapshots, tAbsMs, ATSEE_CONSTANTS);
      const filtered = filterAircraft(aircraft);
      const filteredHexes = new Set(filtered.map(a => a.hex));
      for (const hex of trails.keys()) {
        if (!filteredHexes.has(hex)) trails.delete(hex);
      }
      mapView.render(filtered, trails);

      utcClockEl.textContent = formatUtcClock(tAbsMs);
    }

    audioElapsedEl.textContent = `${formatDuration(playback.currentTime)} / ${formatDuration(playback.duration)}`;
    if (!scrubDragging) scrubBar.value = String(playback.currentTime || 0);
    if (state.waveformPeaks) drawWaveform();
    if (state.snapshots.length) drawDataBar();
    updateCaptionOverlay(activeSubtitle);
  }

  // The .srt line active at the current audio-elapsed time, or null.
  // Shared by updateCaptionOverlay (shows it as-is, no highlighting) and
  // activeFlaggedCallsigns below (decides which map aircraft should
  // blink).
  function findActiveSubtitle() {
    if (!state.subtitles.length) return null;
    const t = playback.currentTime;
    return state.subtitles.find(s => t >= s.startSec && t <= s.endSec) || null;
  }

  // Shows the active subtitle line over the map, plain text — no
  // in-caption highlighting; flagging happens on the map aircraft
  // instead, see activeFlaggedCallsigns. Burned into the recording
  // deliberately, not left as an externally-synced .srt track — see the
  // #caption-overlay comment in style.css for why.
  function updateCaptionOverlay(active) {
    if (!active) {
      captionOverlay.classList.add('hidden');
      return;
    }
    captionOverlayText.textContent = active.text;
    captionOverlay.classList.remove('hidden');
  }

  // Which "Flash callsign" terms are actually mentioned (case-
  // insensitive substring) in the currently active subtitle line, split
  // by group — mapView.setSubtitleFlagTerms matches each group
  // differently (see its render()).
  function activeFlaggedCallsigns(active) {
    if (!active) return { inHighlight: [], trafficAlert: [] };
    const textUpper = active.text.toUpperCase();
    const mentioned = (arr) => arr.filter(c => textUpper.includes(c.toUpperCase()));
    return {
      inHighlight: mentioned(state.subtitleCallsignsInHighlight),
      trafficAlert: mentioned(state.subtitleCallsignsTrafficAlert),
    };
  }

  audioEl.addEventListener('timeupdate', renderFrame);
  audioEl.addEventListener('seeked', renderFrame);

  function tick() {
    renderFrame();
    requestAnimationFrame(tick);
  }
})();
