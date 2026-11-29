#!/usr/bin/env python3
"""Daily ADS-B tile builder for the blog's ATSee page (yaboong.github.io/atsee/).

Replaces the original project's manual "download tar parts -> cat into a
combined tar -> extract -> scripts/ingest_points.py -> local Postgres" flow
with one unattended step that GitHub Actions runs every day:

  1. Finds the adsblol globe_history release for a UTC date
     (https://github.com/adsblol/globe_history_<year>, tag
     v<YYYY>.<MM>.<DD>-planes-readsb-prod-0) and streams its split tar parts
     (.tar.aa, .tar.ab, ...) back-to-back straight into Python's tarfile in
     streaming mode. Nothing is written to disk: no combined tar, no
     extracted dump. A dropped connection resumes with an HTTP Range request.
  2. Parses every traces/*/trace_full_<hex>.json member (gzip'd JSON, one
     per aircraft) across all CPU cores and keeps only points that are
       - inside REGION (the CONUS box below), and
       - inside the daytime window WINDOW_START..WINDOW_END (07:30 Eastern
         to 16:30 Pacific, DST-aware) — see utc_intervals_ms().
     Field handling (callsign/category carry-forward, "ground" altitude -> 0,
     ms rounding) is identical to the original scripts/ingest_points.py.
  3. Writes the points as static gzip'd JSON tiles, one per UTC hour per
     1x1 degree cell:
         tiles/<YYYY-MM-DD>/<HH>/<latFloor>_<lonFloor>.json.gz
     plus tiles/<YYYY-MM-DD>/index.json (which tiles exist; written last, so
     its presence means "this date finished uploading") and a top-level
     manifest.json listing available dates. The web app reads these directly
     from object storage instead of querying a database.
  4. Keeps a rolling RETENTION_DAYS-day window: older dates are deleted,
     except dates listed in pinned_dates.txt (kept until removed there).

Output goes to Cloudflare R2 (S3 API) when R2_* env vars are set, or to a
local folder with --out-dir (for testing without any cloud account).

Examples (from the blog repo root):
    # what .github/workflows/atsee-tiles.yml runs: fill any missing dates of
    # the last 7 days, newest first, at most 2 per run
    python _atsee_pipeline/build_tiles.py --catch-up 2

    # one specific date from GitHub, written to a local folder
    python _atsee_pipeline/build_tiles.py --date 2026-11-27 --out-dir _atsee_local_data

    # an already-extracted dump on disk (no download), local output
    python _atsee_pipeline/build_tiles.py --date 2026-10-27 \\
        --source-dir ~/dev-workspace/flyb/yaboong-atsee/data/adsb-20261027 \\
        --out-dir _atsee_local_data
"""

import argparse
import glob
import gzip
import io
import json
import math
import os
import re
import shutil
import sys
import tarfile
import tempfile
import time
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, ThreadPoolExecutor, wait
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

# ---- Coverage settings (the web app reads these back from manifest.json) ----

# CONUS box: the lower 48, Florida Keys to the Canadian border, coast to coast.
REGION = {"latMin": 24.0, "latMax": 50.0, "lonMin": -125.0, "lonMax": -66.0}
REGION_NAME = "CONUS"

# Kept daytime window: from 07:30 on the East Coast to 16:30 on the West
# Coast of the same local calendar day (one continuous UTC span, about
# 12:30Z-00:30Z in winter, 11:30Z-23:30Z in summer). The app asks for
# [file start - 15 min, file start + 45 min] around a LiveATC recording, so
# this covers recordings starting 08:00 ET through 15:45 PT anywhere in CONUS.
WINDOW_START = ("America/New_York", 7, 30)
WINDOW_END = ("America/Los_Angeles", 16, 30)
WINDOW_TEXT = "07:30 ET – 16:30 PT"

RETENTION_DAYS = 7
# Extra dates kept outside the rolling window (one YYYY-MM-DD per line, #
# comments allowed). Add a date here *before* building it with --date, or
# retention deletes it again right after the build. Each CONUS day is
# ~0.7 GB of R2 storage (free tier: 10 GB).
PINNED_DATES_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "pinned_dates.txt")
FORMAT_VERSION = 1

GH_REPO_TMPL = "adsblol/globe_history_{year}"
# prod is the main feed; staging is a fallback for the rare day prod is missing.
POD_CANDIDATES = ["prod-0", "staging-0"]

TRACE_MEMBER_RE = re.compile(r"(^|/)traces/[^/]+/trace_full_[^/]+\.json$")
DATE_DIR_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
HOUR_MS = 3600 * 1000


def log(msg):
    print(f"[{datetime.now(timezone.utc).strftime('%H:%M:%S')}] {msg}", file=sys.stderr, flush=True)


def _local_window_ms(d):
    """[start_ms, end_ms] of the daytime window for *local* calendar day d."""
    tz_s, h_s, m_s = WINDOW_START
    tz_e, h_e, m_e = WINDOW_END
    start = datetime(d.year, d.month, d.day, h_s, m_s, tzinfo=ZoneInfo(tz_s))
    end = datetime(d.year, d.month, d.day, h_e, m_e, tzinfo=ZoneInfo(tz_e))
    return int(start.timestamp() * 1000), int(end.timestamp() * 1000)


def utc_intervals_ms(d):
    """Inclusive [start_ms, end_ms] intervals to keep from the dump of UTC day d.

    A dump holds exactly one UTC day, but the daytime window (07:30 ET to
    16:30 PT) can run past UTC midnight. So each UTC day keeps:
      - its own local day's window, cut at UTC midnight, and
      - the tail of the *previous* local day's window that spilled past
        midnight into this UTC day (e.g. 00:00-00:30Z in winter).
    Together, consecutive days cover every local day's full window, and every
    kept point stays inside its own UTC date (tiles are keyed by UTC date)."""
    day_start = int(datetime(d.year, d.month, d.day, tzinfo=timezone.utc).timestamp() * 1000)
    day_end = day_start + 24 * HOUR_MS - 1
    out = []
    _, prev_end = _local_window_ms(d - timedelta(days=1))
    if prev_end >= day_start:
        out.append((day_start, min(prev_end, day_end)))
    start, end = _local_window_ms(d)
    if start <= day_end:
        out.append((max(start, day_start), min(end, day_end)))
    return tuple(out)


def _fmt_intervals(intervals):
    return ", ".join(f"{datetime.fromtimestamp(a / 1000, timezone.utc):%H:%M}-"
                     f"{datetime.fromtimestamp((b + 1) / 1000, timezone.utc):%H:%M}Z" for a, b in intervals)


# ---- Worker: parse one trace file -> tile records -------------------------

def _process_trace(raw, win):
    """Parses one trace_full_<hex>.json (gzip'd) and returns
    (records, point_count, ok) where records is a list of
    (abs_hour, lat_floor, lon_floor, json_line).

    json_line is one aircraft's points inside one tile-hour:
        [hex, flight, category, type, [[t, lat, lon, alt, gs, track(, flight, category)], ...]]
    t is ms since the start of that UTC hour. The optional trailing
    flight/category appear only on points where either changed from the
    previous point of the same line (the reader carries values forward).
    """
    intervals, lat_min, lat_max, lon_min, lon_max = win
    try:
        d = json.loads(gzip.decompress(raw))
    except Exception:  # noqa: BLE001 — unreadable member, count and skip
        try:
            d = json.loads(raw)  # some tools leave members un-gzipped
        except Exception:  # noqa: BLE001
            return [], 0, False

    base_ms = d.get("timestamp")
    icao_hex = d.get("icao")
    trace = d.get("trace")
    if base_ms is None or not icao_hex or not trace:
        return [], 0, True
    base_ms *= 1000
    type_designator = d.get("t") or None

    groups = {}  # (abs_hour, lat_floor, lon_floor) -> [flight0, cat0, points, cur_f, cur_c]
    last_flight = None
    last_category = None
    count = 0
    for e in trace:
        if len(e) < 6:
            continue
        # Same carry-forward as the original ingest_points.py: updated from
        # *every* trace entry, before the time/region filter.
        extra = e[8] if len(e) > 8 else None
        if extra:
            flight = (extra.get("flight") or "").strip()
            if flight:
                last_flight = flight
            category = extra.get("category")
            if category:
                last_category = category

        lat, lon = e[1], e[2]
        if lat is None or lon is None:
            continue
        if not (lat_min <= lat <= lat_max and lon_min <= lon <= lon_max):
            continue
        t_ms = int(round(base_ms + e[0] * 1000))
        for a, b in intervals:
            if a <= t_ms <= b:
                break
        else:
            continue

        alt = e[3]
        alt = 0 if alt == "ground" else alt
        abs_hour = t_ms // HOUR_MS
        key = (abs_hour, math.floor(lat), math.floor(lon))
        g = groups.get(key)
        pt = [t_ms - abs_hour * HOUR_MS, round(lat, 5), round(lon, 5), alt, e[4], e[5]]
        if g is None:
            groups[key] = [last_flight, last_category, [pt], last_flight, last_category]
        else:
            if last_flight != g[3] or last_category != g[4]:
                pt.append(last_flight)
                pt.append(last_category)
                g[3], g[4] = last_flight, last_category
            g[2].append(pt)
        count += 1

    records = []
    for (abs_hour, lat_f, lon_f), (f0, c0, pts, _, _) in groups.items():
        line = json.dumps([icao_hex, f0, c0, type_designator, pts], separators=(",", ":"))
        records.append((abs_hour, lat_f, lon_f, line))
    return records, count, True


def _process_batch(raws, win):
    out = []
    points = 0
    bad = 0
    aircraft = 0
    for raw in raws:
        records, n, ok = _process_trace(raw, win)
        if not ok:
            bad += 1
        if n:
            aircraft += 1
        points += n
        out.extend(records)
    return out, len(raws), bad, points, aircraft


# ---- Inputs ----------------------------------------------------------------

def iter_traces_from_dir(source_dir):
    files = glob.glob(os.path.join(os.path.expanduser(source_dir), "traces", "*", "trace_full_*.json"))
    if not files:
        raise SystemExit(f"no trace files found under {source_dir}/traces")
    log(f"reading {len(files)} trace files from {source_dir}")
    for fp in files:
        with open(fp, "rb") as f:
            yield f.read()


def iter_traces_from_tar(fileobj):
    with tarfile.open(fileobj=fileobj, mode="r|*") as tf:
        for m in tf:
            if m.isfile() and TRACE_MEMBER_RE.search(m.name):
                f = tf.extractfile(m)
                if f is not None:
                    yield f.read()


class ConcatHttpReader(io.RawIOBase):
    """Reads several URLs back-to-back as one byte stream (= `cat a b`), with
    Range-based resume when a connection drops mid-part."""

    def __init__(self, urls, max_retries=10):
        import requests  # imported here so --source-dir runs need no extra deps
        self._requests = requests
        self.session = requests.Session()
        self.session.headers["User-Agent"] = "atsee-web-tiles/1.0"
        self.urls = list(urls)
        self.idx = 0
        self.pos = 0
        self.raw = None
        self.resp = None
        self.max_retries = max_retries
        self.total = 0

    def readable(self):
        return True

    def _close_part(self):
        if self.resp is not None:
            self.resp.close()
        self.resp = None
        self.raw = None

    def _open_part(self):
        url = self.urls[self.idx]
        for attempt in range(1, self.max_retries + 1):
            try:
                headers = {"Range": f"bytes={self.pos}-"} if self.pos else {}
                r = self.session.get(url, stream=True, headers=headers, timeout=(30, 120))
                if self.pos and r.status_code != 206:
                    r.close()
                    raise IOError(f"server ignored Range request (HTTP {r.status_code})")
                r.raise_for_status()
                self.resp, self.raw = r, r.raw
                if attempt > 1 or self.pos:
                    log(f"  resumed {os.path.basename(url)} at byte {self.pos}")
                return
            except Exception as e:  # noqa: BLE001
                if attempt == self.max_retries:
                    raise
                wait_s = min(60, 2 ** attempt)
                log(f"  open failed ({e}); retry {attempt}/{self.max_retries} in {wait_s}s")
                time.sleep(wait_s)

    def readinto(self, b):
        retries = 0
        while True:
            if self.idx >= len(self.urls):
                return 0
            if self.raw is None:
                self._open_part()
            try:
                n = self.raw.readinto(b)
            except Exception as e:  # noqa: BLE001 — network hiccup: reopen at current offset
                retries += 1
                self._close_part()
                if retries > self.max_retries:
                    raise
                log(f"  read error ({e}); reconnecting")
                time.sleep(min(60, 2 ** retries))
                continue
            if not n:
                self._close_part()
                log(f"  finished part {self.idx + 1}/{len(self.urls)} ({self.pos / 1e9:.2f} GB)")
                self.idx += 1
                self.pos = 0
                continue
            self.pos += n
            self.total += n
            return n


def find_release(d):
    """(tag, [asset download URLs in order]) for date d, or None if not published."""
    import requests
    repo = GH_REPO_TMPL.format(year=d.year)
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "atsee-web-tiles/1.0"}
    token = os.environ.get("GITHUB_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    for pod in POD_CANDIDATES:
        tag = f"v{d.year:04d}.{d.month:02d}.{d.day:02d}-planes-readsb-{pod}"
        r = requests.get(f"https://api.github.com/repos/{repo}/releases/tags/{tag}", headers=headers, timeout=30)
        if r.status_code == 404:
            continue
        r.raise_for_status()
        part_re = re.compile(re.escape(tag) + r"\.tar(\.[a-z]{2})?$")
        assets = sorted((a for a in r.json().get("assets", []) if part_re.match(a["name"])), key=lambda a: a["name"])
        if not assets:
            continue
        size = sum(a.get("size", 0) for a in assets)
        log(f"release {tag}: {len(assets)} part(s), {size / 1e9:.2f} GB")
        return tag, [a["browser_download_url"] for a in assets]
    return None


# ---- Outputs (local folder or R2) -----------------------------------------

class LocalSink:
    def __init__(self, root):
        self.root = os.path.abspath(os.path.expanduser(root))
        os.makedirs(self.root, exist_ok=True)

    def put(self, key, data, **_meta):
        path = os.path.join(self.root, key)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path + ".tmp", "wb") as f:
            f.write(data)
        os.replace(path + ".tmp", path)

    def get(self, key):
        path = os.path.join(self.root, key)
        if not os.path.exists(path):
            return None
        with open(path, "rb") as f:
            return f.read()

    def list_mtimes(self, prefix):
        """{key: modification time (epoch seconds)} for files under prefix/."""
        base = os.path.join(self.root, prefix)
        if not os.path.isdir(base):
            return {}
        return {f"{prefix}/{n}": os.path.getmtime(os.path.join(base, n))
                for n in os.listdir(base) if os.path.isfile(os.path.join(base, n))}

    def complete_dates(self):
        base = os.path.join(self.root, "tiles")
        if not os.path.isdir(base):
            return []
        return sorted(n for n in os.listdir(base)
                      if DATE_DIR_RE.match(n) and os.path.exists(os.path.join(base, n, "index.json")))

    def all_date_dirs(self):
        base = os.path.join(self.root, "tiles")
        return sorted(n for n in os.listdir(base) if DATE_DIR_RE.match(n)) if os.path.isdir(base) else []

    def delete_date(self, d):
        path = os.path.join(self.root, "tiles", d)
        if os.path.isdir(path):
            shutil.rmtree(path)


class R2Sink:
    def __init__(self, account_id, access_key, secret_key, bucket):
        import boto3
        from botocore.config import Config
        self.bucket = bucket
        self.s3 = boto3.client(
            "s3",
            endpoint_url=f"https://{account_id}.r2.cloudflarestorage.com",
            aws_access_key_id=access_key,
            aws_secret_access_key=secret_key,
            region_name="auto",
            config=Config(retries={"max_attempts": 10, "mode": "standard"}, max_pool_connections=32),
        )

    def put(self, key, data, content_type="application/json", content_encoding=None, cache_control=None):
        extra = {"ContentType": content_type}
        if content_encoding:
            extra["ContentEncoding"] = content_encoding
        if cache_control:
            extra["CacheControl"] = cache_control
        self.s3.put_object(Bucket=self.bucket, Key=key, Body=data, **extra)

    def get(self, key):
        try:
            return self.s3.get_object(Bucket=self.bucket, Key=key)["Body"].read()
        except self.s3.exceptions.NoSuchKey:
            return None

    def list_mtimes(self, prefix):
        out = {}
        for page in self.s3.get_paginator("list_objects_v2").paginate(Bucket=self.bucket, Prefix=prefix + "/"):
            for o in page.get("Contents", []):
                out[o["Key"]] = o["LastModified"].timestamp()
        return out

    def all_date_dirs(self):
        out = []
        for page in self.s3.get_paginator("list_objects_v2").paginate(Bucket=self.bucket, Prefix="tiles/", Delimiter="/"):
            for p in page.get("CommonPrefixes", []):
                name = p["Prefix"][len("tiles/"):].rstrip("/")
                if DATE_DIR_RE.match(name):
                    out.append(name)
        return sorted(out)

    def complete_dates(self):
        done = []
        for d in self.all_date_dirs():
            try:
                self.s3.head_object(Bucket=self.bucket, Key=f"tiles/{d}/index.json")
                done.append(d)
            except self.s3.exceptions.ClientError:
                pass
        return done

    def delete_date(self, d):
        keys = []
        for page in self.s3.get_paginator("list_objects_v2").paginate(Bucket=self.bucket, Prefix=f"tiles/{d}/"):
            keys.extend({"Key": o["Key"]} for o in page.get("Contents", []))
        for i in range(0, len(keys), 1000):
            self.s3.delete_objects(Bucket=self.bucket, Delete={"Objects": keys[i:i + 1000], "Quiet": True})
        if keys:
            log(f"  deleted {len(keys)} objects under tiles/{d}/")


# ---- Build one date --------------------------------------------------------

class TileWriter:
    """Appends tile records to per-tile temp files (one aircraft per line).
    Each aircraft has exactly one trace file per day, so a tile never gets
    two lines for the same aircraft — no merge step is needed."""

    def __init__(self, tmp_dir):
        self.tmp_dir = tmp_dir

    def write(self, records):
        by_file = {}
        for abs_hour, lat_f, lon_f, line in records:
            by_file.setdefault((abs_hour, lat_f, lon_f), []).append(line)
        for (abs_hour, lat_f, lon_f), lines in by_file.items():
            d = os.path.join(self.tmp_dir, str(abs_hour))
            os.makedirs(d, exist_ok=True)
            with open(os.path.join(d, f"{lat_f}_{lon_f}.jsonl"), "a", encoding="utf-8") as f:
                f.write("\n".join(lines))
                f.write("\n")


def scan(trace_iter, win, workers, writer):
    stats = {"files": 0, "bad": 0, "points": 0, "aircraft": 0}
    t0 = time.time()
    last_log = t0
    pending = set()
    batch, batch_bytes = [], 0

    def collect(done):
        nonlocal last_log
        for fut in done:
            records, files, bad, points, aircraft = fut.result()
            writer.write(records)
            stats["files"] += files
            stats["bad"] += bad
            stats["points"] += points
            stats["aircraft"] += aircraft
        if time.time() - last_log > 30:
            last_log = time.time()
            log(f"  scanned {stats['files']} trace files, {stats['points']} points kept, {time.time() - t0:.0f}s")

    with ProcessPoolExecutor(max_workers=workers) as ex:
        for raw in trace_iter:
            batch.append(raw)
            batch_bytes += len(raw)
            if len(batch) >= 256 or batch_bytes >= 16 * 1024 * 1024:
                pending.add(ex.submit(_process_batch, batch, win))
                batch, batch_bytes = [], 0
                # Backpressure: never read far ahead of the workers, so memory
                # stays flat no matter how big the download is.
                while len(pending) >= workers * 2:
                    done, pending = wait(pending, return_when=FIRST_COMPLETED)
                    collect(done)
        if batch:
            pending.add(ex.submit(_process_batch, batch, win))
        while pending:
            done, pending = wait(pending, return_when=FIRST_COMPLETED)
            collect(done)

    stats["seconds"] = round(time.time() - t0)
    return stats


def build_date(d, sink, source_dir=None, tar_paths=None, workers=None):
    """Builds and uploads all tiles for local date d. Returns True on success,
    False when the release isn't published yet."""
    workers = workers or os.cpu_count() or 2
    date_str = d.isoformat()
    intervals = utc_intervals_ms(d)
    win = (intervals, REGION["latMin"], REGION["latMax"], REGION["lonMin"], REGION["lonMax"])
    log(f"== {date_str}: keeping {REGION_NAME} {WINDOW_TEXT} = {_fmt_intervals(intervals)}, {workers} workers")

    source_label = None
    reader = None
    if source_dir:
        trace_iter = iter_traces_from_dir(source_dir)
        source_label = f"local:{os.path.basename(os.path.normpath(source_dir))}"
    elif tar_paths:
        files = [open(p, "rb") for p in tar_paths]

        class _Cat(io.RawIOBase):
            def readable(self):
                return True

            def readinto(self, b):
                while files:
                    n = files[0].readinto(b)
                    if n:
                        return n
                    files.pop(0).close()
                return 0

        trace_iter = iter_traces_from_tar(io.BufferedReader(_Cat(), buffer_size=4 * 1024 * 1024))
        source_label = "local-tar:" + ",".join(os.path.basename(p) for p in tar_paths)
    else:
        rel = find_release(d)
        if rel is None:
            log(f"  no release published for {date_str} yet — skipping")
            return False
        source_label, urls = rel
        reader = ConcatHttpReader(urls)
        trace_iter = iter_traces_from_tar(io.BufferedReader(reader, buffer_size=4 * 1024 * 1024))

    tmp_dir = tempfile.mkdtemp(prefix=f"atsee-tiles-{date_str}-")
    try:
        stats = scan(trace_iter, win, workers, TileWriter(tmp_dir))
        if reader is not None:
            stats["downloadedBytes"] = reader.total
        log(f"  scan done: {stats}")
        if stats["files"] == 0:
            raise RuntimeError("no trace files were read — wrong source?")

        # Clear any half-finished earlier attempt for this date before uploading.
        sink.delete_date(date_str)

        jobs = []
        index = {}
        for hour_dir in sorted(os.listdir(tmp_dir), key=int):
            abs_hour = int(hour_dir)
            hh = datetime.fromtimestamp(abs_hour * 3600, timezone.utc)
            if hh.date().isoformat() != date_str:
                # utc_intervals_ms() keeps everything inside this UTC date;
                # refuse rather than mislabel if that ever
                # are ever changed to something that does.
                raise RuntimeError(f"hour {hh:%Y-%m-%d %H}Z falls outside UTC date {date_str}")
            hh_key = f"{hh.hour:02d}"
            for fn in sorted(os.listdir(os.path.join(tmp_dir, hour_dir))):
                tile = fn[:-len(".jsonl")]
                index.setdefault(hh_key, []).append(tile)
                jobs.append((abs_hour, hh_key, tile, os.path.join(tmp_dir, hour_dir, fn)))

        total_bytes = 0

        def upload(job):
            abs_hour, hh_key, tile, path = job
            with open(path, "r", encoding="utf-8") as f:
                lines = [ln for ln in f.read().split("\n") if ln]
            body = ('{"v":%d,"hourStartMs":%d,"ac":[' % (FORMAT_VERSION, abs_hour * HOUR_MS)
                    + ",".join(lines) + "]}").encode("utf-8")
            gz = gzip.compress(body, compresslevel=9, mtime=0)
            sink.put(f"tiles/{date_str}/{hh_key}/{tile}.json.gz", gz,
                     content_type="application/json", content_encoding="gzip",
                     cache_control="public, max-age=3600")
            return len(gz)

        log(f"  uploading {len(jobs)} tiles")
        with ThreadPoolExecutor(max_workers=16) as pool:
            for n in pool.map(upload, jobs):
                total_bytes += n

        index_doc = {
            "v": FORMAT_VERSION,
            "date": date_str,
            "source": source_label,
            "utcIntervals": [list(iv) for iv in intervals],
            "tiles": index,
            "tileCount": len(jobs),
            "bytes": total_bytes,
            "aircraft": stats["aircraft"],
            "points": stats["points"],
            "builtAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }
        # Written last: its presence is what marks the date complete.
        sink.put(f"tiles/{date_str}/index.json", json.dumps(index_doc, separators=(",", ":")).encode("utf-8"),
                 content_type="application/json", cache_control="public, max-age=300")
        log(f"  {date_str} done: {len(jobs)} tiles, {total_bytes / 1e6:.1f} MB gzip, "
            f"{stats['points']} points, {stats['aircraft']} aircraft")
        return True
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def load_pinned_dates():
    pinned = set()
    if os.path.exists(PINNED_DATES_FILE):
        with open(PINNED_DATES_FILE, encoding="utf-8") as f:
            for line in f:
                line = line.split("#", 1)[0].strip()
                if line:
                    pinned.add(date.fromisoformat(line).isoformat())  # raises on a typo
    return pinned


def retention_cutoff():
    """Oldest date the rolling window keeps (yesterday is the newest buildable)."""
    yesterday = datetime.now(timezone.utc).date() - timedelta(days=1)
    return yesterday - timedelta(days=RETENTION_DAYS - 1)


def enforce_retention_and_write_manifest(sink):
    pinned = load_pinned_dates()
    complete = sink.complete_dates()
    rolling = [d for d in complete if d not in pinned]
    if rolling:
        newest = date.fromisoformat(rolling[-1])
        cutoff = newest - timedelta(days=RETENTION_DAYS - 1)
        for d in sink.all_date_dirs():
            if date.fromisoformat(d) < cutoff and d not in pinned:
                log(f"retention: deleting {d} (keeping {cutoff}..{newest} + pinned)")
                sink.delete_date(d)
        complete = sink.complete_dates()

    manifest = {
        "v": FORMAT_VERSION,
        "dates": complete,
        # Dates kept outside the rolling window (pinned_dates.txt).
        "pinnedDates": [d for d in complete if d in pinned],
        "region": REGION,
        "regionName": REGION_NAME,
        "window": {
            "text": WINDOW_TEXT,
            "start": {"tz": WINDOW_START[0], "time": f"{WINDOW_START[1]:02d}:{WINDOW_START[2]:02d}"},
            "end": {"tz": WINDOW_END[0], "time": f"{WINDOW_END[1]:02d}:{WINDOW_END[2]:02d}"},
        },
        "tileDeg": 1,
        "retentionDays": RETENTION_DAYS,
        "updatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }
    sink.put("manifest.json", json.dumps(manifest, indent=1).encode("utf-8"),
             content_type="application/json", cache_control="no-cache")
    log(f"manifest: {len(complete)} date(s): {', '.join(complete) or '(none)'}")


def make_sink(out_dir):
    if out_dir:
        return LocalSink(out_dir)
    env = {k: os.environ.get(k) for k in ("R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET")}
    missing = [k for k, v in env.items() if not v]
    if missing:
        raise SystemExit(f"set {', '.join(missing)} for R2 output, or pass --out-dir for local output")
    return R2Sink(env["R2_ACCOUNT_ID"], env["R2_ACCESS_KEY_ID"], env["R2_SECRET_ACCESS_KEY"], env["R2_BUCKET"])


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--date", help="build this date (YYYY-MM-DD, the UTC date of the dump)")
    ap.add_argument("--catch-up", type=int, metavar="N",
                    help=f"build up to N missing dates from the last {RETENTION_DAYS} days, newest first")
    ap.add_argument("--source-dir", help="already-extracted dump folder (contains traces/) instead of downloading")
    ap.add_argument("--tar", nargs="+", help="local tar part files (.tar.aa .tar.ab ...) instead of downloading")
    ap.add_argument("--out-dir", help="write to this local folder instead of R2")
    ap.add_argument("--workers", type=int, help="parser processes (default: CPU count)")
    ap.add_argument("--force", action="store_true", help="rebuild --date even if it is already complete")
    args = ap.parse_args()

    if not args.date and args.catch_up is None:
        ap.error("pass --date or --catch-up")
    if (args.source_dir or args.tar) and not args.date:
        ap.error("--source-dir/--tar need --date")

    sink = make_sink(args.out_dir)
    complete = set(sink.complete_dates())

    if args.date:
        targets = [date.fromisoformat(args.date)]
        if targets[0] < retention_cutoff() and args.date not in load_pinned_dates():
            raise SystemExit(f"{args.date} is older than the {RETENTION_DAYS}-day window and would be deleted "
                             f"right after building — add it to _atsee_pipeline/pinned_dates.txt first")
        if args.date in complete and not args.force:
            log(f"{args.date} is already complete (use --force to rebuild)")
            targets = []
    else:
        yesterday = datetime.now(timezone.utc).date() - timedelta(days=1)
        window = [yesterday - timedelta(days=i) for i in range(RETENTION_DAYS)]
        targets = [d for d in window if d.isoformat() not in complete][:args.catch_up]
        log(f"catch-up: {len(complete)} complete, building {[d.isoformat() for d in targets] or 'nothing'}")

    failures = 0
    for d in targets:
        try:
            if build_date(d, sink, source_dir=args.source_dir, tar_paths=args.tar, workers=args.workers):
                # Publish right away, so each finished date is usable on the
                # site without waiting for the rest of a multi-date run.
                enforce_retention_and_write_manifest(sink)
        except Exception as e:  # noqa: BLE001 — one bad date must not block the rest or the manifest
            failures += 1
            log(f"!! {d} failed: {e!r}")

    enforce_retention_and_write_manifest(sink)
    if failures:
        sys.exit(1)


if __name__ == "__main__":
    main()
