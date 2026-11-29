// ATSee time-sync model (spec §6.3/6.4):
//   t_abs_ms = fileStartUTC_ms + (audio.currentTime + manualOffsetSec) * 1000

/**
 * @param {number} fileStartUtcMs
 * @param {number} audioCurrentTimeSec
 * @param {number} manualOffsetSec
 */
function computeAbsTimeMs(fileStartUtcMs, audioCurrentTimeSec, manualOffsetSec) {
  return fileStartUtcMs + (audioCurrentTimeSec + manualOffsetSec) * 1000;
}

/** Shortest-path angular interpolation in degrees [0,360). */
function lerpAngleDeg(a, b, f) {
  const diff = (((b - a + 540) % 360) - 180);
  return (a + diff * f + 360) % 360;
}

function lerp(a, b, f) {
  return a + (b - a) * f;
}

/**
 * Resolve the set of aircraft to draw at t_abs_ms by bracketing snapshots
 * and interpolating shared aircraft (by hex). See spec §6.4.
 *
 * @param {{t:number, ac:Array}[]} snapshots sorted ascending
 * @param {number} tAbsMs
 * @param {object} constants ATSEE_CONSTANTS
 * @returns {Array<{hex,flight,lat,lon,alt,gs,track,state:'interp'|'stale'|'fresh'}>}
 */
function resolveAircraftAt(snapshots, tAbsMs, constants) {
  if (!snapshots.length) return [];

  const prevIdx = findPrevSnapshotIndex(snapshots, tAbsMs);
  const prevSnap = prevIdx >= 0 ? snapshots[prevIdx] : null;
  const nextSnap = prevIdx + 1 < snapshots.length ? snapshots[prevIdx + 1] : null;
  const graceMs = constants.GRACE_WINDOW_SEC * 1000;

  // Before the first snapshot: show the first snapshot's aircraft as-is.
  if (!prevSnap) {
    return nextSnap ? nextSnap.ac.map(a => ({ ...a, state: 'fresh' })) : [];
  }

  // After the last snapshot: freeze on the last known positions, fade out
  // once the grace window has elapsed.
  if (!nextSnap) {
    const age = tAbsMs - prevSnap.t;
    if (age > graceMs) return [];
    return prevSnap.ac.map(a => ({ ...a, state: 'stale' }));
  }

  const span = nextSnap.t - prevSnap.t;
  const frac = span > 0 ? Math.min(1, Math.max(0, (tAbsMs - prevSnap.t) / span)) : 0;

  const nextByHex = new Map(nextSnap.ac.map(a => [a.hex, a]));
  const seen = new Set();
  const result = [];

  for (const prevAc of prevSnap.ac) {
    const nextAc = nextByHex.get(prevAc.hex);
    seen.add(prevAc.hex);
    if (nextAc) {
      result.push({
        hex: prevAc.hex,
        flight: nextAc.flight || prevAc.flight || '',
        lat: lerp(prevAc.lat, nextAc.lat, frac),
        lon: lerp(prevAc.lon, nextAc.lon, frac),
        alt: numOrNull(nextAc.alt, prevAc.alt),
        gs: numOrNull(nextAc.gs, prevAc.gs),
        track: (prevAc.track != null && nextAc.track != null)
          ? lerpAngleDeg(prevAc.track, nextAc.track, frac)
          : (nextAc.track ?? prevAc.track ?? null),
        category: nextAc.category ?? prevAc.category ?? null,
        type: nextAc.type ?? prevAc.type ?? null,
        tracklog: !!(nextAc.tracklog || prevAc.tracklog), // ForeFlight track log aircraft (js/tracklog.js)
        state: 'interp',
      });
    } else {
      // Disappeared after prevSnap — hold position, fade within grace window.
      const age = tAbsMs - prevSnap.t;
      if (age <= graceMs) {
        result.push({ ...prevAc, state: 'stale' });
      }
    }
  }

  // Aircraft only present in nextSnap ("just appeared") — show at next position.
  for (const nextAc of nextSnap.ac) {
    if (!seen.has(nextAc.hex)) {
      result.push({ ...nextAc, state: 'fresh' });
    }
  }

  return result;
}

function numOrNull(a, b) {
  return (a ?? b ?? null);
}

/**
 * Build fading trail points per hex from snapshots within the trail window.
 * @returns {Map<string, {t:number, lat:number, lon:number}[]>}
 */
function buildTrails(snapshots, tAbsMs, constants) {
  const windowMs = constants.TRAIL_WINDOW_SEC * 1000;
  const startMs = tAbsMs - windowMs;
  const trails = new Map();

  const startIdx = Math.max(0, findPrevSnapshotIndex(snapshots, startMs));
  for (let i = startIdx; i < snapshots.length; i++) {
    const snap = snapshots[i];
    if (snap.t > tAbsMs) break;
    if (snap.t < startMs) continue;
    for (const ac of snap.ac) {
      if (!trails.has(ac.hex)) trails.set(ac.hex, []);
      trails.get(ac.hex).push({ t: snap.t, lat: ac.lat, lon: ac.lon });
    }
  }

  for (const pts of trails.values()) {
    if (pts.length > constants.TRAIL_SEGMENTS_MAX) {
      pts.splice(0, pts.length - constants.TRAIL_SEGMENTS_MAX);
    }
  }

  return trails;
}
