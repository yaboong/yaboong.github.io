// Small DOM/formatting helpers shared by main.js.

function pad2(n) {
  return String(Math.floor(n)).padStart(2, '0');
}

/** epoch ms -> "HH:MM:SSZ" */
function formatUtcClock(ms) {
  if (!Number.isFinite(ms)) return '--:--:--Z';
  const d = new Date(ms);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}Z`;
}

/** seconds -> "MM:SS" (or "H:MM:SS" past an hour) */
function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
}

/** epoch ms -> "2026-08-21 16:00:00Z" for readouts */
function formatUtcDateTime(ms) {
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ` +
    `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}Z`;
}

const LIVEATC_FILENAME_MONTHS = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};
// Date: "Nov-26-2026" (3-letter month, day, 4-digit year), anywhere in the name.
const LIVEATC_DATE_RE = /([A-Za-z]{3})-(\d{1,2})-(\d{4})(?!\d)/g;
// Time: "1600Z" (HHMM + Z), anywhere in the name, not part of a longer number.
const LIVEATC_TIME_RE = /(?<!\d)(\d{2})(\d{2})Z(?![A-Za-z])/gi;

/**
 * Recording start time (epoch ms, UTC) from a LiveATC archive file name, or
 * null if it can't be found. The date (e.g. "Nov-26-2026") and the time
 * (e.g. "1600Z") can sit anywhere in the name — the usual
 * "KJFK-Twr-Nov-26-2026-1600Z.mp3", but also renamed or re-saved files
 * like "Nov-26-2026-1600Z KJFK Tower (1).mp3" or "kjfk_twr_Nov-26-2026_1600Z.wav".
 * If several times appear, the first one after the date wins.
 */
function parseLiveAtcFilenameUtcMs(filename) {
  const name = String(filename || '');

  let date = null;
  for (const m of name.matchAll(LIVEATC_DATE_RE)) {
    const monthIdx = LIVEATC_FILENAME_MONTHS[m[1].toLowerCase()];
    const day = parseInt(m[2], 10);
    if (monthIdx == null || day < 1 || day > 31) continue;
    date = { monthIdx, day, year: parseInt(m[3], 10), end: m.index + m[0].length };
    break;
  }
  if (!date) return null;

  const times = [...name.matchAll(LIVEATC_TIME_RE)]
    .map((m) => ({ hh: parseInt(m[1], 10), mm: parseInt(m[2], 10), index: m.index }))
    .filter((t) => t.hh <= 23 && t.mm <= 59);
  if (!times.length) return null;
  const time = times.find((t) => t.index >= date.end) || times[0];

  const ms = Date.UTC(date.year, date.monthIdx, date.day, time.hh, time.mm, 0, 0);
  // Reject impossible dates like Feb-30 (Date.UTC would roll them over).
  if (Number.isNaN(ms) || new Date(ms).getUTCDate() !== date.day) return null;
  return ms;
}

// Bookmarks written into the file name after the time, as MMSS positions in
// the recording: "..._KBDL-App-Nov-30-2026-1400Z_0501_0937_1211.mp3" -> 05:01,
// 09:37, 12:11. Separators "_", "-" or " "; callsigns may sit among them
// (see parseFilenameCallsigns).

/** Bookmark positions (seconds, sorted) from the file name, or [] if none. */
function parseFilenameBookmarksSec(filename) {
  const name = String(filename || '').replace(/\.[^.]+$/, '');
  const m = /(?<!\d)\d{4}Z(?![A-Za-z])/i.exec(name);
  if (!m) return [];
  const out = [];
  for (const token of name.slice(m.index + m[0].length).split(/[_\- ]+/)) {
    if (!/^\d{4}$/.test(token)) continue;
    const mm = parseInt(token.slice(0, 2), 10);
    const ss = parseInt(token.slice(2), 10);
    if (ss <= 59) out.push(mm * 60 + ss);
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

// Callsigns written into the file name after the time (and any MMSS
// bookmarks): "..._1400Z_0501_0937_N967PT_BBA32.mp3" -> ["N967PT", "BBA32"].
// A token counts when it looks like a callsign: 3-8 letters/digits with at
// least one of each (N967PT, BBA32, JBU2087), or a hyphenated registration
// (C-GIPZ -> CGIPZ). Bookmarks (4 digits) and words like "copy" don't.
function parseFilenameCallsigns(filename) {
  const name = String(filename || '').replace(/\.[^.]+$/, '');
  const m = /(?<!\d)\d{4}Z(?![A-Za-z])/i.exec(name);
  if (!m) return [];
  const out = [];
  for (const token of name.slice(m.index + m[0].length).split(/[_ ]+/)) {
    const t = token.trim().toUpperCase();
    if (/^[A-Z0-9]{1,2}-[A-Z0-9]{3,5}$/.test(t)) { out.push(t.replace('-', '')); continue; } // C-GIPZ
    for (const part of t.split('-')) {
      if (/^[A-Z0-9]{3,8}$/.test(part) && /[A-Z]/.test(part) && /\d/.test(part)) out.push(part);
    }
  }
  return [...new Set(out)];
}

/**
 * Wire a dropzone div + its (multiple-capable) file input to a
 * per-file callback — accepts several files in one drop/selection at once
 * (the input must have the `multiple` attribute). The caller's onFile is
 * invoked once per file, in drop order, and decides what to do with each
 * based on its own classification (extension, mime type, etc.) since a
 * shared zone has no single status element to auto-fill.
 */
function wireMultiDropzone(zoneEl, inputEl, onFile) {
  const activate = (fileList) => {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    zoneEl.classList.add('loaded');
    for (const file of files) onFile(file);
  };

  zoneEl.addEventListener('click', () => inputEl.click());
  inputEl.addEventListener('change', () => activate(inputEl.files));

  ['dragenter', 'dragover'].forEach(evt =>
    zoneEl.addEventListener(evt, (e) => {
      e.preventDefault();
      zoneEl.classList.add('dragover');
    })
  );
  ['dragleave', 'drop'].forEach(evt =>
    zoneEl.addEventListener(evt, (e) => {
      e.preventDefault();
      zoneEl.classList.remove('dragover');
    })
  );
  zoneEl.addEventListener('drop', (e) => activate(e.dataTransfer.files));
}

function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

const SRT_TIMESTAMP_RE = /(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/;

/** "HH:MM:SS,mmm" -> seconds (float), or NaN if it doesn't match. */
function parseSrtTimestamp(str) {
  const m = SRT_TIMESTAMP_RE.exec(str || '');
  if (!m) return NaN;
  const [, hh, mm, ss, ms] = m;
  return parseInt(hh, 10) * 3600 + parseInt(mm, 10) * 60 + parseInt(ss, 10) + parseInt(ms, 10) / 1000;
}

/**
 * Parse standard SubRip (.srt) text into [{startSec, endSec, text}], one
 * entry per numbered block. Timestamps are audio-elapsed-time offsets —
 * see main.js's findActiveSubtitle. Tolerant of \r\n, a leading BOM, and
 * blocks missing their index line; skips anything it can't parse a
 * timestamp range from rather than throwing.
 */
function parseSrt(text) {
  const blocks = text.replace(/^﻿/, '').replace(/\r\n/g, '\n').split(/\n\s*\n/);
  const out = [];
  for (const block of blocks) {
    const lines = block.split('\n').map(l => l.trim()).filter(l => l.length);
    if (!lines.length) continue;
    const timeLineIdx = lines.findIndex(l => l.includes('-->'));
    if (timeLineIdx === -1) continue;
    const [startStr, endStr] = lines[timeLineIdx].split('-->');
    const startSec = parseSrtTimestamp(startStr);
    const endSec = parseSrtTimestamp(endStr);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) continue;
    const text2 = lines.slice(timeLineIdx + 1).join(' ');
    out.push({ startSec, endSec, text: text2 });
  }
  out.sort((a, b) => a.startSec - b.startSec);
  return out;
}
