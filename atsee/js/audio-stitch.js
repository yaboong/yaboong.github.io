// Joins several LiveATC recordings into one continuous recording for ATSee,
// so consecutive 30-minute blocks play (and sync with the traffic) as one
// timeline instead of being opened one at a time.
//
// Each file is placed at its own start time from its name (…-1600Z,
// …-1630Z): a missing block becomes silence, and a block that came out short
// (the feed dropped out) doesn't push the following files late — every file
// is re-anchored to its own start, which keeps the sync better than one long
// file would. The result is a 16-bit mono WAV at 8 kHz (plenty for ATC voice,
// and small: about 58 MB per hour), named after the first file so the rest
// of the app reads its start time as usual.
//
// Self-contained: main.js only calls stitch() through a guarded hook, so
// removing this file's <script> tag turns multi-file joining off (dropping
// several mp3s then just loads the first, as before).
const ATSeeAudioStitch = (() => {
  const SAMPLE_RATE = 8000;
  const BLOCK_SEC = 1800;                 // LiveATC archive blocks

  function decode(arrayBuffer) {
    const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const ctx = new Ctx(1, 1, SAMPLE_RATE);   // decodeAudioData resamples to the context's rate
    return new Promise((resolve, reject) => {
      const p = ctx.decodeAudioData(arrayBuffer, resolve, reject);
      if (p && typeof p.then === 'function') p.then(resolve, reject);
    });
  }

  // "KHPN-NY-App-All-Nov-29-2026-2030Z_0501.mp3" -> "KHPN-NY-App-All"
  function feedName(name) {
    const m = /^(.*?)[-_ ]*[A-Za-z]{3}-\d{1,2}-\d{4}/.exec(name);
    return m ? m[1].replace(/^\d+_\d+_[A-Z0-9]+_/i, '') : name;
  }

  function wavHeader(view, frames) {
    const writeStr = (off, s) => { for (let k = 0; k < s.length; k++) view.setUint8(off + k, s.charCodeAt(k)); };
    const dataBytes = frames * 2;
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);              // PCM
    view.setUint16(22, 1, true);              // mono
    view.setUint32(24, SAMPLE_RATE, true);
    view.setUint32(28, SAMPLE_RATE * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataBytes, true);
  }

  // files: audio Files. onProgress(done, total). Resolves to
  //   { file, startMs, spanSec, parts: [{name, startMs, offsetSec, durationSec}], warnings: [] }
  // or throws with a message meant for the user.
  async function stitch(files, onProgress) {
    const items = files.map((f) => ({ file: f, startMs: parseLiveAtcFilenameUtcMs(f.name) }));
    const unnamed = items.filter((it) => it.startMs == null);
    if (unnamed.length) {
      throw new Error(`Can’t read the recording time from “${unnamed[0].file.name}” — every file name needs a date like Nov-26-2026 and a time like 1600Z.`);
    }
    items.sort((a, b) => a.startMs - b.startMs);
    for (let i = 1; i < items.length; i++) {
      if (items[i].startMs === items[i - 1].startMs) {
        throw new Error(`“${items[i - 1].file.name}” and “${items[i].file.name}” are the same time block — join recordings of one feed only.`);
      }
    }
    const warnings = [];
    const feeds = [...new Set(items.map((it) => feedName(it.file.name)))];
    if (feeds.length > 1) warnings.push(`These look like different feeds (${feeds.join(', ')}).`);

    // Decode one at a time (each 30-minute block is ~58 MB as floats at 8 kHz).
    const startMs = items[0].startMs;
    const decoded = [];
    for (let i = 0; i < items.length; i++) {
      if (onProgress) onProgress(i, items.length);
      const buf = await decode(await items[i].file.arrayBuffer());
      decoded.push({ samples: buf.getChannelData(0), durationSec: buf.duration });
    }
    if (onProgress) onProgress(items.length, items.length);

    const parts = items.map((it, i) => ({
      name: it.file.name,
      startMs: it.startMs,
      offsetSec: (it.startMs - startMs) / 1000,
      durationSec: decoded[i].durationSec,
    }));
    const last = parts[parts.length - 1];
    const spanSec = last.offsetSec + Math.max(last.durationSec, 1);
    const frames = Math.ceil(spanSec * SAMPLE_RATE);

    const buf = new ArrayBuffer(44 + frames * 2);
    wavHeader(new DataView(buf), frames);
    const out = new Int16Array(buf, 44, frames);      // zero = silence for missing blocks
    parts.forEach((part, i) => {
      const src = decoded[i].samples;
      const at = Math.round(part.offsetSec * SAMPLE_RATE);
      // a block longer than the gap to the next one is cut there
      const next = parts[i + 1] ? Math.round(parts[i + 1].offsetSec * SAMPLE_RATE) : frames;
      const n = Math.min(src.length, next - at, frames - at);
      for (let k = 0; k < n; k++) {
        let s = src[k];
        s = s > 1 ? 1 : s < -1 ? -1 : s;
        out[at + k] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
      }
      decoded[i].samples = null;
    });

    const missingBlocks = [];
    for (let i = 1; i < parts.length; i++) {
      const gap = parts[i].offsetSec - (parts[i - 1].offsetSec + BLOCK_SEC);
      if (gap >= BLOCK_SEC - 60) missingBlocks.push(Math.round(gap / BLOCK_SEC));
    }
    if (missingBlocks.length) {
      warnings.push(`${missingBlocks.reduce((a, b) => a + b, 0)} missing 30-minute block(s) are filled with silence.`);
    }

    const first = items[0].file.name.replace(/\.[^.]+$/, '');
    const name = `${first} (+${items.length - 1} more).wav`;
    return { file: new File([buf], name, { type: 'audio/wav' }), startMs, spanSec, parts, warnings };
  }

  return { stitch, feedName };
})();
