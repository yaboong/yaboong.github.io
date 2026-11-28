// ICAO airport lookup against the bundled OurAirports dataset
// (app/data/airports.js, loaded as a plain <script> global so this works
// from file:// with zero backend — see scripts/build-airports-data.js).
// Rows are sorted by icao, so exact lookup is a binary search.

function findAirportByIcao(icao) {
  if (!icao) return null;
  const code = icao.trim().toUpperCase();
  const arr = typeof ATSEE_AIRPORTS !== 'undefined' ? ATSEE_AIRPORTS : [];

  let lo = 0, hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const row = arr[mid];
    if (row[0] === code) {
      return { icao: row[0], name: row[1], lat: row[2], lon: row[3], country: row[4], isoRegion: row[5] || '', type: row[6] || '' };
    }
    if (row[0] < code) lo = mid + 1; else hi = mid - 1;
  }
  return null;
}

// isoRegion is OurAirports' "US-MA"-style code — the state/province is
// everything after the dash, for any country (not just the US).
function regionCode(isoRegion) {
  if (!isoRegion) return '';
  const dash = isoRegion.indexOf('-');
  return dash >= 0 ? isoRegion.slice(dash + 1) : isoRegion;
}

// Linear scan over ~22k rows is well under a millisecond in a browser —
// no spatial index needed at this scale. Used to plot every nearby
// airport as a pin, not just the one that was looked up.
function findAirportsWithinRadius(lat, lon, radiusNm) {
  const arr = typeof ATSEE_AIRPORTS !== 'undefined' ? ATSEE_AIRPORTS : [];
  const R_NM = 3440.065;
  const toRad = (d) => d * Math.PI / 180;
  const results = [];

  for (const row of arr) {
    const [icao, name, alat, alon, country, isoRegion, type] = row;
    const dphi = toRad(alat - lat);
    const dlambda = toRad(alon - lon);
    const a = Math.sin(dphi / 2) ** 2 + Math.cos(toRad(lat)) * Math.cos(toRad(alat)) * Math.sin(dlambda / 2) ** 2;
    const distNm = 2 * R_NM * Math.asin(Math.min(1, Math.sqrt(a)));
    if (distNm <= radiusNm) {
      results.push({ icao, name, lat: alat, lon: alon, country, isoRegion: isoRegion || '', type: type || '' });
    }
  }
  return results;
}
