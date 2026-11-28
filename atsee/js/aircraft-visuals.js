// Aircraft classification (icon shape) and altitude→color mapping.
//
// classifyAircraft() picks one of 'helicopter' | 'ga-prop' | 'small-jet' |
// 'heavy-jet' from the ADS-B emitter `category` (e.g. "A1".."A7") plus the
// ICAO type designator (`type`, e.g. "C172", "B38M"). Returns null when
// neither field gives enough signal — callers fall back to a generic icon.
//
// category is the primary, reliable signal for rotorcraft (A7) and rough
// weight tier (A1 light .. A5 heavy); `type` is a secondary refinement for
// the aircraft you'd actually see near a GA field (small piston/turboprop
// singles, common bizjets, common helicopters) where a bare weight tier
// would otherwise be ambiguous. Neither signal is exhaustive — this is a
// pragmatic heuristic, not an aircraft database.

const HELICOPTER_TYPES = new Set([
  'R22', 'R44', 'R66', 'EC20', 'EC25', 'EC30', 'EC35', 'EC45', 'EC55', 'EC75',
  'AS50', 'AS55', 'AS65', 'AS32', 'AS35', 'AS3B', 'H125', 'H130', 'H145', 'H160',
  'B06', 'B06T', 'B407', 'B412', 'B429', 'B430', 'B505',
  'H60', 'UH60', 'S76', 'S92', 'MD52', 'MD60', 'MD90', 'A109', 'A119', 'A139', 'A169',
]);

const GA_PROP_TYPES = new Set([
  // Cessna piston singles/twins + Caravan/Conquest turboprops
  'C152', 'C150', 'C172', 'C177', 'C182', 'C185', 'C206', 'C207', 'C208', 'C210', 'C337',
  'C310', 'C320', 'C335', 'C340', 'C401', 'C402', 'C414', 'C421', 'C425', 'C441',
  // Piper (all GA, no Piper jets in common circulation)
  'PA28', 'PA31', 'PA32', 'PA34', 'PA44', 'PA46', 'P28A', 'P28B', 'P32R', 'P46T',
  // Beechcraft piston + King Air turboprops
  'BE23', 'BE33', 'BE35', 'BE36', 'BE55', 'BE58', 'BE60', 'BE9L', 'BE20', 'B350', 'BE99',
  // Cirrus, Mooney, Diamond, TBM, Pilatus PC-12
  'SR20', 'SR22', 'M20P', 'M20T', 'DA40', 'DA42', 'DA62', 'TBM7', 'TBM8', 'TBM9', 'PC12',
  'AA5', 'GA7',
]);

const SMALL_JET_TYPES = new Set([
  // Citation family
  'C25A', 'C25B', 'C25C', 'C500', 'C501', 'C525', 'C550', 'C551', 'C560', 'C56X', 'C650', 'C680', 'C700', 'C750',
  // Learjet
  'LJ23', 'LJ24', 'LJ25', 'LJ31', 'LJ35', 'LJ40', 'LJ45', 'LJ55', 'LJ60', 'LJ75',
  // Embraer regional/bizjet
  'E135', 'E145', 'E170', 'E175', 'E190', 'E195', 'E290', 'E295', 'EA50', 'E50P', 'E55P',
  // Bombardier CRJ + Challenger
  'CRJ1', 'CRJ2', 'CRJ7', 'CRJ9', 'CRJX', 'CL30', 'CL35', 'CL60',
  // Small/mid Gulfstream, Falcon, Hawker, Pilatus PC-24
  'G150', 'G200', 'G280', 'H25B', 'H25C', 'F2TH', 'F900', 'FA7X', 'FA8X', 'PRM1', 'PC24',
]);

const HEAVY_JET_TYPES = new Set([
  // Narrow-body mainline
  'A319', 'A320', 'A321', 'A19N', 'A20N', 'A21N', 'B734', 'B735', 'B736', 'B737', 'B738', 'B739',
  'B37M', 'B38M', 'B39M', 'B3XM', 'MD82', 'MD83', 'MD88', 'MD90', 'B717', 'BCS1', 'BCS3',
  // Wide-body
  'A332', 'A333', 'A338', 'A339', 'A342', 'A343', 'A345', 'A346', 'A359', 'A35K', 'A388',
  'B752', 'B753', 'B762', 'B763', 'B764', 'B772', 'B773', 'B77L', 'B77W', 'B788', 'B789', 'B78X', 'B744', 'B748',
  // Large-cabin Gulfstream/Global
  'GLF4', 'GLF5', 'GLF6', 'GL5T', 'GL7T', 'GLEX',
]);

function classifyAircraft(category, type) {
  const cat = (category || '').toUpperCase();
  const t = (type || '').toUpperCase();

  if (cat === 'A7' || HELICOPTER_TYPES.has(t)) return 'helicopter';
  if (GA_PROP_TYPES.has(t)) return 'ga-prop';
  if (HEAVY_JET_TYPES.has(t)) return 'heavy-jet';
  if (SMALL_JET_TYPES.has(t)) return 'small-jet';

  // Fall back to the ADS-B weight-tier category when the specific type
  // isn't in our (necessarily incomplete) lists above.
  if (cat === 'A1') return 'ga-prop';
  if (cat === 'A2') return 'small-jet';
  if (cat === 'A3' || cat === 'A4' || cat === 'A5') return 'heavy-jet';

  return null;
}

// ---- Aircraft icon resolution -------------------------------------
// Real aircraft-silhouette icons (icons/aircraft/*.svg — see the Readme
// and Attribution.rtf in that folder: icons by ADS-B Radar for macOS,
// https://adsb-radar.com, credited in the app footer and README per its
// license). Every icon in the bundled set is a top-down silhouette with
// the nose pointing up (0deg = north) — verified individually against
// each file's actual artwork, not assumed — which is the same convention
// this app already rotates aircraft markers with, so no per-icon offset
// is needed anywhere.
//
// resolveAircraftIcon(category, type) picks a file in four tiers, first
// match wins:
//   1. exact ICAO type code -> its own dedicated icon
//   2. type family -> a close relative's icon (e.g. A321 -> a320.svg)
//   3. the aircraft's own reported ADS-B category -> that category's icon
//   4. classifyAircraft()'s coarse bucket -> a representative category
//      icon (only reached once category itself is missing/unrecognized)
//
// Two files in the bundle are deliberately unused: cessna.svg is a
// side-profile silhouette (nose pointing left), not top-down like every
// other icon here — rotating a side view by track wouldn't read as
// "viewed from above" at any heading, so GA singles fall back through to
// a1.svg (ADS-B category A1, light aircraft) instead, which *is*
// top-down. f11.svg/f15.svg/f5.svg turned out not to be the fighter jets
// their filenames suggest (F-111/F-15/F-5) — they're a hot-air balloon, a
// propeller/spinner glyph, and a circular avatar badge respectively, none
// of which are usable as rotating map markers.
const TYPE_ICON_EXACT = {
  A320: 'a320.svg', A330: 'a330.svg', A340: 'a340.svg', A380: 'a380.svg',
  B737: 'b737.svg', B747: 'b747.svg', B767: 'b767.svg', B777: 'b777.svg', B787: 'b787.svg',
  C130: 'c130.svg', CRJX: 'crjx.svg', DH8A: 'dh8a.svg', E195: 'e195.svg',
  F100: 'f100.svg', FA7X: 'fa7x.svg', GLF5: 'glf5.svg', MD11: 'md11.svg',
};

const TYPE_ICON_FAMILY = {
  A319: 'a320.svg', A321: 'a320.svg', A19N: 'a320.svg', A20N: 'a320.svg', A21N: 'a320.svg',
  A332: 'a330.svg', A333: 'a330.svg', A338: 'a330.svg', A339: 'a330.svg',
  A342: 'a340.svg', A343: 'a340.svg', A345: 'a340.svg', A346: 'a340.svg',
  // A350 — twin-engine widebody, closer to A330's silhouette than the
  // quad-engine A380.
  A359: 'a330.svg', A35K: 'a330.svg',
  B734: 'b737.svg', B735: 'b737.svg', B736: 'b737.svg', B738: 'b737.svg', B739: 'b737.svg',
  B37M: 'b737.svg', B38M: 'b737.svg', B39M: 'b737.svg', B3XM: 'b737.svg',
  B744: 'b747.svg', B748: 'b747.svg',
  B752: 'b767.svg', B753: 'b767.svg', B762: 'b767.svg', B763: 'b767.svg', B764: 'b767.svg',
  B772: 'b777.svg', B773: 'b777.svg', B77L: 'b777.svg', B77W: 'b777.svg',
  B788: 'b787.svg', B789: 'b787.svg', B78X: 'b787.svg',
  CRJ1: 'crjx.svg', CRJ2: 'crjx.svg', CRJ7: 'crjx.svg', CRJ9: 'crjx.svg',
  E190: 'e195.svg',
  E135: 'erj.svg', E145: 'erj.svg', E170: 'erj.svg', E175: 'erj.svg',
  E290: 'erj.svg', E295: 'erj.svg', EA50: 'erj.svg', E50P: 'erj.svg', E55P: 'erj.svg',
  F2TH: 'fa7x.svg', F900: 'fa7x.svg', FA8X: 'fa7x.svg',
  GLF4: 'glf5.svg', GLF6: 'glf5.svg', GL5T: 'glf5.svg', GL7T: 'glf5.svg', GLEX: 'glf5.svg',
  LJ23: 'learjet.svg', LJ24: 'learjet.svg', LJ25: 'learjet.svg', LJ31: 'learjet.svg', LJ35: 'learjet.svg',
  LJ40: 'learjet.svg', LJ45: 'learjet.svg', LJ55: 'learjet.svg', LJ60: 'learjet.svg', LJ75: 'learjet.svg',
};

// The bundle only actually has a0-a7, b0-b4, c0 — any other reported
// category (B5-B7, C1-C7, D*, ...) has no icon and falls through to
// CLASSIFY_BUCKET_ICON below.
const CATEGORY_ICON_FILES = new Set([
  'a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'b0', 'b1', 'b2', 'b3', 'b4', 'c0',
]);

const CLASSIFY_BUCKET_ICON = {
  helicopter: 'a7.svg',
  'ga-prop': 'a1.svg',
  'small-jet': 'a2.svg',
  'heavy-jet': 'a3.svg',
};

const AIRCRAFT_ICON_DEFAULT = 'a0.svg'; // ADS-B A0: no emitter category info

function resolveAircraftIcon(category, type) {
  const t = (type || '').toUpperCase();
  if (TYPE_ICON_EXACT[t]) return TYPE_ICON_EXACT[t];
  if (TYPE_ICON_FAMILY[t]) return TYPE_ICON_FAMILY[t];

  const catKey = (category || '').toLowerCase();
  if (CATEGORY_ICON_FILES.has(catKey)) return `${catKey}.svg`;

  return CLASSIFY_BUCKET_ICON[classifyAircraft(category, type)] || AIRCRAFT_ICON_DEFAULT;
}

// Symmetric or heading-irrelevant icons — never rotated by track.
// a7.svg (rotorcraft) matches the app's pre-existing helicopter policy;
// b2.svg (lighter-than-air), b3.svg (parachutist), and c0.svg (ground
// vehicle/obstacle) genuinely have no meaningful "nose" to point.
const AIRCRAFT_ICON_NO_ROTATE = new Set(['a7.svg', 'b2.svg', 'b3.svg', 'c0.svg']);

/**
 * Low->high altitude color ramp: muted teal (ground) -> olive -> ochre ->
 * terracotta (high). Deliberately desaturated compared to a vivid/neon
 * version — this is every non-highlighted aircraft's color, so if it's
 * as punchy as --accent/--highlight-pink, an actual highlight stops
 * reading as special. Still holds a clear per-band hue progression, and
 * each consecutive pair sits close on the color wheel (teal is
 * green-leaning, ochre is orange-leaning) so the per-channel RGB lerp
 * between them stays smooth rather than passing through a dull grayish-
 * brown at the midpoint, same reasoning as the more vivid version this
 * replaced.
 * @param {number|null} altFt
 * @returns {string|null} CSS color, or null if altFt is unknown.
 */
function altitudeToColor(altFt) {
  if (altFt == null || Number.isNaN(altFt)) return null;

  const stops = [
    { alt: 0, rgb: [95, 179, 163] },      // muted teal — ground level
    { alt: 12000, rgb: [130, 171, 110] }, // muted olive — climbing
    { alt: 25000, rgb: [199, 154, 75] },  // muted ochre — mid altitude
    { alt: 40000, rgb: [189, 107, 100] }, // muted terracotta — high altitude
  ];

  const clamped = Math.max(stops[0].alt, Math.min(stops[stops.length - 1].alt, altFt));
  let lo = stops[0], hi = stops[stops.length - 1];
  for (let i = 0; i < stops.length - 1; i++) {
    if (clamped >= stops[i].alt && clamped <= stops[i + 1].alt) {
      lo = stops[i];
      hi = stops[i + 1];
      break;
    }
  }
  const span = hi.alt - lo.alt || 1;
  const f = (clamped - lo.alt) / span;
  const rgb = lo.rgb.map((c, i) => Math.round(c + (hi.rgb[i] - c) * f));
  return `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
}
