// Aircraft icons: a rotated icon + label, built as a Leaflet divIcon. The
// icon file (an ICAO-type or ADS-B-category silhouette from
// icons/aircraft/ — see resolveAircraftIcon() in aircraft-visuals.js) is
// resolved once per aircraft at marker creation; the inner elements are
// then mutated directly on update (not recreated) to keep playback smooth
// — see MapView._updateAircraftMarker. Every icon in the bundled set is a
// flat single-color top-down silhouette, nose pointing up (0deg = north),
// so it's applied as a CSS mask (not inlined as SVG markup) — that keeps
// the on-disk icon files untouched and lets .ac-plane-svg's
// background-color (set per-aircraft in MapView, same as the old inline
// <svg fill>) recolor it for the altitude ramp / highlight state.
function buildAircraftIconHtml(iconFile) {
  const url = `icons/aircraft/${iconFile}`;
  return `
    <div class="ac-plane" style="transform: rotate(0deg)">
      <div class="ac-plane-svg" style="-webkit-mask-image: url('${url}'); mask-image: url('${url}');"></div>
    </div>
    <div class="ac-label">
      <span class="ac-label-callsign"></span>
      <span class="ac-label-details"></span>
    </div>
  `;
}

function makeAircraftDivIcon(sizePx, iconFile) {
  return L.divIcon({
    className: 'ac-icon',
    html: buildAircraftIconHtml(iconFile),
    iconSize: [sizePx, sizePx],
    iconAnchor: [sizePx / 2, sizePx / 2],
  });
}

// Airport marker — a classic map-pin teardrop, deliberately unlike any
// aircraft shape (solid drop vs. thin winged silhouettes) and its own
// color (see --airport-pin in style.css) so it's never mistaken for
// traffic even at a glance.
const AIRPORT_PIN_PATH =
  'M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z';

// No standing label — with potentially 50-100+ pins on screen at once
// (every airport within radius, not just the one searched for), a
// permanent text badge per pin would bury the map. Identity (ICAO, name,
// state) is click-to-reveal instead, via a Leaflet popup bound in
// MapView.setAirportPins — Leaflet handles open/close-on-outside-click
// for free.
// `isPrimary` picks out the one airport that was actually searched for
// (vs. every other airport plotted just because it's nearby) with a
// distinct pink fill (--airport-pin-primary) instead of the default blue.
function makeAirportDivIcon(sizePx, isPrimary) {
  const size = sizePx || 30;
  return L.divIcon({
    className: isPrimary ? 'airport-icon airport-icon-primary' : 'airport-icon',
    html: `
      <svg viewBox="0 0 24 24" class="airport-pin-svg" xmlns="http://www.w3.org/2000/svg">
        <path d="${AIRPORT_PIN_PATH}" />
      </svg>
    `,
    iconSize: [size, size],
    // Anchor at the pin's point (bottom-center of the teardrop), not the
    // center — a map pin marks its location with its tip, not its middle.
    iconAnchor: [size / 2, size],
    popupAnchor: [0, -size],
  });
}
