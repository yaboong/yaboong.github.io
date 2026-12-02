#!/usr/bin/env python3
"""Fix / waypoint / reporting-point overlay data for the blog's ATSee page.

The FAA publishes every US fix (BODRE, ZIMMR, ... — RNAV waypoints, reporting
points, computer navigation fixes) with its coordinates in the 28-day NASR
subscription, as CSV:

    https://www.faa.gov/air_traffic/flight_info/aeronav/aero_data/NASR_Subscription/
    https://nfdc.faa.gov/webContent/28DaySub/extra/<DD>_<Mon>_<YYYY>_FIX_CSV.zip

This script downloads the FIX CSV of the current cycle, keeps the fixes inside
the CONUS box, and uploads them to Cloudflare R2 next to the ADS-B tiles, one
small file per 1x1 degree cell, so the page only loads the fixes around what
it is showing:

    fixes/<latFloor>_<lonFloor>.json.gz   {"v", "cycle", "fixes": [[id, lat, lon, use, charts], ...]}
    fixes/index.json                      {"v", "cycle", "updatedAt", "source",
                                           "cells": {"<lat>_<lon>": count, ...}}

`use` is NASR's FIX_USE_CODE (e.g. WP waypoint, RP reporting point, CN
computer navigation fix, MR military reporting point). `charts` says where
the fix is charted, one letter each: I approach (IAP), S STAR, D SID/DP,
E enroute/controller chart, V VFR chart. Both are kept so the page can style
or filter by them.

Cycles are 28 days apart; the current one is worked out from a known
effective date, falling back to the previous cycle if the FAA hasn't posted
the file yet. A run whose cycle is already on R2 does nothing (--force to
rebuild), so the workflow can simply run weekly.

Examples (from the blog repo root):
    # what .github/workflows/atsee-fixes.yml runs
    python _atsee_pipeline/build_fixes.py

    # a zip downloaded by hand, into the local test folder used by dev_server.py
    python _atsee_pipeline/build_fixes.py --zip ~/Downloads/26_Nov_2026_FIX_CSV.zip --out-dir _atsee_local_data
"""

import argparse
import csv
import gzip
import io
import json
import math
import os
import sys
import zipfile
from datetime import date, datetime, timedelta, timezone

import requests

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from build_tiles import REGION, log, make_sink  # noqa: E402

FORMAT_VERSION = 1
PREFIX = "fixes"
KNOWN_CYCLE = date(2026, 11, 26)   # any NASR effective date; cycles repeat every 28 days
CYCLE_DAYS = 28
URL_TEMPLATE = "https://nfdc.faa.gov/webContent/28DaySub/extra/{d:%d}_{d:%b}_{d:%Y}_FIX_CSV.zip"
HTTP_TIMEOUT_S = 120


def current_cycle(today):
    k = (today - KNOWN_CYCLE).days // CYCLE_DAYS
    return KNOWN_CYCLE + timedelta(days=k * CYCLE_DAYS)


def download_zip(cycle):
    """(bytes, cycle) for the newest cycle whose FIX zip exists (this one or up to 2 back)."""
    for back in range(3):
        d = cycle - timedelta(days=back * CYCLE_DAYS)
        url = URL_TEMPLATE.format(d=d)
        log(f"downloading {url}")
        r = requests.get(url, timeout=HTTP_TIMEOUT_S, headers={"User-Agent": "atsee-fixes (yaboong.github.io)"})
        if r.status_code == 200 and r.content[:2] == b"PK":
            return r.content, d
        log(f"  HTTP {r.status_code} — trying the previous cycle")
    raise SystemExit("no FIX CSV zip found for the last 3 cycles")


def pick(row, *names):
    for n in names:
        v = row.get(n)
        if v not in (None, ""):
            return v.strip()
    return None


def to_decimal(row, kind):
    """Decimal degrees from LAT_DECIMAL/LONG_DECIMAL, else from DEG/MIN/SEC/HEMIS."""
    dec = pick(row, f"{kind}_DECIMAL")
    if dec is not None:
        return float(dec)
    deg, mins, secs = (pick(row, f"{kind}_{p}") for p in ("DEG", "MIN", "SEC"))
    hemis = (pick(row, f"{kind}_HEMIS") or "").upper()
    if deg is None:
        return None
    v = float(deg) + float(mins or 0) / 60 + float(secs or 0) / 3600
    return -v if hemis in ("S", "W") else v


CHART_FLAGS = (("I", ("IAP",)), ("S", ("STAR",)), ("D", ("SID", " DP")),
               ("E", ("ENROUTE", "CONTROLLER")), ("V", ("SECTIONAL", "VFR")))


def chart_flags(charts):
    """'IAP,ENROUTE LOW,SPECIAL IAP' -> 'IE'"""
    parts = [" " + p.strip().upper() for p in (charts or "").split(",") if p.strip()]
    return "".join(flag for flag, words in CHART_FLAGS if any(w in p for p in parts for w in words))


def parse_fixes(zip_bytes):
    """[(id, lat, lon, use, charts)] from the FIX_BASE.csv in the zip."""
    zf = zipfile.ZipFile(io.BytesIO(zip_bytes))
    names = [n for n in zf.namelist() if n.upper().endswith("FIX_BASE.CSV")]
    if not names:
        raise SystemExit(f"FIX_BASE.csv not in the zip (has: {', '.join(zf.namelist())})")
    text = zf.read(names[0]).decode("utf-8-sig", errors="replace")
    out = []
    for row in csv.DictReader(io.StringIO(text)):
        row = {(k or "").strip().upper(): v for k, v in row.items()}
        fix_id = pick(row, "FIX_ID")
        try:
            lat, lon = to_decimal(row, "LAT"), to_decimal(row, "LONG")
        except ValueError:
            continue
        if not fix_id or lat is None or lon is None:
            continue
        out.append((fix_id.upper(), lat, lon, (pick(row, "FIX_USE_CODE") or "").upper(),
                    chart_flags(pick(row, "CHARTS"))))
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--zip", help="use this FIX CSV zip instead of downloading")
    ap.add_argument("--cycle", help="cycle effective date YYYY-MM-DD (default: current)")
    ap.add_argument("--out-dir", help="write to this local folder instead of R2")
    ap.add_argument("--force", action="store_true", help="rebuild even if this cycle is already uploaded")
    args = ap.parse_args()

    sink = make_sink(args.out_dir)
    cycle = date.fromisoformat(args.cycle) if args.cycle else current_cycle(datetime.now(timezone.utc).date())

    if args.zip:
        with open(os.path.expanduser(args.zip), "rb") as f:
            zip_bytes = f.read()
    else:
        try:
            old = json.loads(sink.get(f"{PREFIX}/index.json") or b"null")
        except Exception:  # noqa: BLE001 — no or unreadable index: build
            old = None
        if old and old.get("cycle") == cycle.isoformat() and not args.force:
            log(f"cycle {cycle} is already uploaded ({sum(old.get('cells', {}).values())} fixes) — nothing to do")
            return
        zip_bytes, cycle = download_zip(cycle)

    fixes = parse_fixes(zip_bytes)
    log(f"{len(fixes)} fixes in the file (cycle {cycle})")
    cells = {}
    for fix_id, lat, lon, use, charts in fixes:
        if not (REGION["latMin"] <= lat <= REGION["latMax"] and REGION["lonMin"] <= lon <= REGION["lonMax"]):
            continue
        cells.setdefault(f"{math.floor(lat)}_{math.floor(lon)}", []).append(
            [fix_id, round(lat, 5), round(lon, 5), use, charts])
    total = sum(len(v) for v in cells.values())
    log(f"{total} fixes inside CONUS in {len(cells)} cells — uploading")

    for key, items in sorted(cells.items()):
        items.sort()
        body = json.dumps({"v": FORMAT_VERSION, "cycle": cycle.isoformat(), "fixes": items},
                          separators=(",", ":")).encode("utf-8")
        sink.put(f"{PREFIX}/{key}.json.gz", gzip.compress(body, compresslevel=9, mtime=0),
                 content_type="application/json", content_encoding="gzip",
                 cache_control="public, max-age=86400")

    index_doc = {
        "v": FORMAT_VERSION,
        "cycle": cycle.isoformat(),
        "updatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "source": "FAA NASR 28-day subscription (FIX)",
        "cells": {k: len(v) for k, v in sorted(cells.items())},
    }
    # Written last: the page reads the cells it lists.
    sink.put(f"{PREFIX}/index.json", json.dumps(index_doc, separators=(",", ":")).encode("utf-8"),
             content_type="application/json", cache_control="no-cache")
    log("done")


if __name__ == "__main__":
    main()
