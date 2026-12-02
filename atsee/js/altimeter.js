// Altimeter correction for ATSee's altitude labels.
//
// ADS-B reports pressure altitude (altimeter set to 29.92), so on a high-
// pressure day every aircraft shows lower than it really is (A3074: ~820 ft
// low; a Warrior climbing out of an 18 ft field reads "-300ft"). Enter the
// local altimeter setting from the METAR / ATIS and the labels, altitude
// colors and altitude filters use the corrected (approximately MSL) value:
//     MSL ≈ pressure altitude + (altimeter − 29.92) × 1000
// Good to roughly ±100 ft (1 inHg is a bit under 1000 ft down low, and
// temperature isn't accounted for).
//
// Left alone: aircraft with no altitude, on the ground (0 — the tiles store
// ADS-B's "ground" as 0), and the ForeFlight track log (already GPS MSL).
//
// Self-contained: main.js only calls apply() through a guarded hook, so
// removing this file's <script> tag (and the #altimeter-row / #altimeter-note HTML in
// the Airport step) turns it off.
const ATSeeAltimeter = (() => {
  const STANDARD_INHG = 29.92;
  const MIN_INHG = 28.0;
  const MAX_INHG = 31.5;
  let correctionFt = 0;
  const $ = (id) => document.getElementById(id);

  // "3074", "30.74", "A3074", "a 3074" -> 30.74; null if empty/invalid
  function parseInHg(raw) {
    const s = String(raw || '').trim().toUpperCase().replace(/^A\s*/, '');
    if (!s) return null;
    let v = null;
    if (/^\d{4}$/.test(s)) v = parseInt(s, 10) / 100;
    else if (/^\d{2}(\.\d{1,2})?$/.test(s)) v = parseFloat(s);
    return v != null && v >= MIN_INHG && v <= MAX_INHG ? v : NaN;
  }

  function apply(aircraftList) {
    if (!correctionFt) return aircraftList;
    return aircraftList.map((ac) =>
      (ac.alt == null || ac.alt === 0 || ac.tracklog) ? ac : { ...ac, alt: ac.alt + correctionFt });
  }

  function update(onChange) {
    const inputEl = $('altimeter-input');
    const noteEl = $('altimeter-note');
    const v = parseInHg(inputEl.value);
    if (v == null) {
      correctionFt = 0;
      noteEl.textContent = 'Empty: raw ADS-B altitudes (pressure altitude, 29.92).';
      noteEl.className = 'altimeter-note';
    } else if (Number.isNaN(v)) {
      correctionFt = 0;
      noteEl.textContent = 'Enter it like the METAR: 3074 or 30.74.';
      noteEl.className = 'altimeter-note status-warn';
    } else {
      correctionFt = Math.round((v - STANDARD_INHG) * 1000);
      const sign = correctionFt >= 0 ? '+' : '−';
      noteEl.textContent = `${v.toFixed(2)} inHg: altitudes shown ${sign}${Math.abs(correctionFt)} ft (≈ MSL).`;
      noteEl.className = 'altimeter-note status-ok';
    }
    if (onChange) onChange();
  }

  function init({ redraw }) {
    const inputEl = $('altimeter-input');
    inputEl.addEventListener('input', () => update(redraw));
    $('altimeter-clear').addEventListener('click', () => {
      inputEl.value = '';
      update(redraw);
    });
    update(null);
  }

  return { init, apply };
})();
