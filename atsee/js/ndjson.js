// Parses the ATSee NDJSON traffic-log contract (one snapshot per line):
// { "t": <epoch ms UTC>, "ac": [ { hex, flight, lat, lon, alt, gs, track,
//                                  category, type }, ... ] }
// `category` (ADS-B emitter category, e.g. "A1".."A7") and `type` (ICAO
// type designator, e.g. "C172") are optional — null when the source
// doesn't report them (see app/js/aircraft-visuals.js for how they drive
// icon shape).

/**
 * @param {string} text raw file contents
 * @returns {{t:number, ac:Array}[]} snapshots sorted ascending by t
 */
function parseNdjson(text) {
  const lines = text.split('\n');
  const snapshots = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (e) {
      console.warn(`ATSee: skipping malformed NDJSON line ${i + 1}:`, e.message);
      continue;
    }
    if (typeof obj.t !== 'number' || !Array.isArray(obj.ac)) {
      console.warn(`ATSee: skipping line ${i + 1} — missing "t" or "ac"`);
      continue;
    }
    snapshots.push(obj);
  }
  snapshots.sort((a, b) => a.t - b.t);
  return snapshots;
}

/**
 * Binary search: index of the last snapshot with t <= target, or -1 if none.
 * @param {{t:number}[]} snapshots sorted ascending by t
 * @param {number} target
 */
function findPrevSnapshotIndex(snapshots, target) {
  let lo = 0, hi = snapshots.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (snapshots[mid].t <= target) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}
