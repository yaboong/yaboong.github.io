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
const LIVEATC_FILENAME_RE = /([A-Za-z]{3})-(\d{1,2})-(\d{4})-(\d{4})Z\.mp3$/i;

/**
 * LiveATC archive downloads always end "MMM-DD-YYYY-HHmmZ.mp3"
 * (e.g. "KJFK-Twr-Aug-21-2026-1600Z.mp3") — extract the recording's
 * start time in UTC from that suffix. Returns epoch ms, or null if the
 * filename doesn't match — sync/traffic-fetch then simply has no
 * fileStartUtcMs to work from (no manual-entry fallback).
 */
function parseLiveAtcFilenameUtcMs(filename) {
  const m = LIVEATC_FILENAME_RE.exec(filename || '');
  if (!m) return null;
  const monthIdx = LIVEATC_FILENAME_MONTHS[m[1].toLowerCase()];
  if (monthIdx == null) return null;
  const day = parseInt(m[2], 10);
  const year = parseInt(m[3], 10);
  const hh = parseInt(m[4].slice(0, 2), 10);
  const mm = parseInt(m[4].slice(2, 4), 10);
  if (hh > 23 || mm > 59) return null;
  const ms = Date.UTC(year, monthIdx, day, hh, mm, 0, 0);
  return Number.isNaN(ms) ? null : ms;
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
