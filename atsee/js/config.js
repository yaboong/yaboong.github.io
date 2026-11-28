// ATSee — tunable constants. Keep defaults sensible; author can tweak here.
const ATSEE_CONSTANTS = {
  TRAIL_WINDOW_SEC: 90,        // how far back trails extend
  TRAIL_SEGMENTS_MAX: 40,      // cap segments per trail for perf
  GRACE_WINDOW_SEC: 15,        // how long a disappeared aircraft stays visible (faded)
  FINE_OFFSET_RANGE_SEC: 120,  // manual offset slider range (+/-)
  COARSE_OFFSET_STEP_SEC: 60,  // 1 min coarse nudge — one audio file is usually a single 30min block, so 30min steps were too coarse to be useful
  ACCENT_COLOR: '#3bff00',     // brand accent (highlight color)
  NORMAL_COLOR: '#000000',     // default (non-highlighted) trail color — matches --ac-default in style.css
  DEFAULT_ZOOM: 11,
  // How wide a window to auto-query the traffic DB for when a LiveATC mp3
  // is registered, relative to the audio's filename-derived start time —
  // e.g. a 16:00Z file queries 15:45Z-16:45Z. Deliberately wider than a
  // typical ~30min LiveATC segment so there's slack to fix audio/data sync
  // by ear (see setOffsetSeconds) without the data window itself running out.
  LIVEATC_PRE_ROLL_MIN: 15,
  LIVEATC_POST_ROLL_MIN: 45,
  MAX_QUERY_RADIUS_NM: 150,   // matches server.py's MAX_RADIUS_NM
  ICON_SIZE_PX: 26,
  AIRPORT_ICON_SIZE_PX: 32,     // a bit bigger than aircraft icons so the pin reads clearly, but no bigger — there can be a lot of them on screen at once
  AIRPORT_PIN_RADIUS_NM: 100,   // how far out to plot other airports' pins around the searched one
  // Waveform seek bar: bins with peak amplitude at or above this fraction
  // of the file's loudest peak are treated as "has transmission" for the
  // tint overlay — long silence between transmissions reads near-zero on
  // an ATC feed, so a fraction-of-max threshold separates them cleanly
  // without needing a fixed absolute level.
  WAVEFORM_SIGNAL_THRESHOLD_FRACTION: 0.15,
};

const DEFAULT_CONFIG = {
  airport: { icao: 'KBDL', lat: 41.93856, lon: -72.68802, radiusNm: 50 },
  baseLayer: {
    // Default: Carto basemap tiles (attribution required). As of 2025 CARTO
    // requires a free API key on every tile request (get one at
    // https://carto.com/basemaps/apikey — free up to 5M tiles/month) or
    // tiles render with an "API KEY REQUIRED" watermark. Paste it into
    // apiKey below. Swap for MapTiler/Stadia by changing
    // type/urlTemplate/apiKey; NEVER point this at tile.openstreetmap.org.
    type: 'tile',
    urlTemplate: 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png?key={apiKey}',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>',
    apiKey: 'cb1_2j50_1_1a068c52e28baef7d67786cf'
  },
  // Aircraft icons (icons/aircraft/*.svg) are licensed free for personal/
  // commercial use in exchange for crediting the source — see icons/
  // aircraft/Readme and Attribution.rtf — so this line stays as-is
  // regardless of what else changes here.
  attribution: 'Data: adsb.lol | Map: CARTO | Icons: adsb-radar.com',
  // Prepended to the footer only once an audio file is loaded (see
  // main.js updateAttributionFooter): the page itself never serves LiveATC
  // audio, but a screen recording made with audio loaded contains it, and
  // LiveATC's terms ask for credit on any derived work.
  audioAttribution: 'Audio: liveatc.net'
};
