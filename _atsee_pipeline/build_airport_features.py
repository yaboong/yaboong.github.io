#!/usr/bin/env python3
"""Prebuilt runway/taxiway overlay data for the blog's ATSee page.

The page draws runway and taxiway centerlines from OpenStreetMap. It used to
ask the public Overpass API for them straight from the browser, but the
public Overpass servers are often overloaded (HTTP 502 "at capacity", or no
answer at all), so most airports simply showed nothing. Runways and taxiways
barely change, so this script fetches them ahead of time — once a month, from
GitHub Actions — and stores one small file per airport next to the ADS-B
tiles in Cloudflare R2:

    airport-features/<ICAO>.json.gz   {"v", "icao", "fetchedAt", "runway", "taxiway"}
                                      (runway/taxiway are GeoJSON FeatureCollections
                                      of LineStrings, properties {ref, osmId})
    airport-features/index.json       {"v", "updatedAt", "queryRadiusNm",
                                       "airports": {"<ICAO>": [runways, taxiways], ...}}

The page reads index.json, then the airport's file. Airports that aren't in
the index (small fields) still fall back to live Overpass in the browser.

Which airports: inside the CONUS box, from the page's own bundled airport
list (atsee/data/airports.js, from OurAirports), every large_airport and
medium_airport plus every small_airport with a K + 3-letter ICAO code —
about 2,300. Use --icao to (re)build specific airports, which may be any
airport in that list (e.g. 7B2).

Overpass is queried in batches (one query covers several airports' boxes),
trying several public Overpass servers in turn with backoff, and pausing
between batches to stay polite. A batch that fails on every server is
skipped: its airports keep whatever files they had from the previous run,
and the script exits non-zero at the end so the failed run is visible.

Resumable: index.json is rewritten after every batch, and airports whose
file was uploaded in the last --max-age-days days (default 20) are skipped.
So re-running after a failed or timed-out run only fetches what's missing,
while the monthly run still refreshes everything. --force refetches all;
--icao always refetches the airports it names.

Data © OpenStreetMap contributors, ODbL — https://www.openstreetmap.org/copyright

Examples (from the blog repo root):
    # what .github/workflows/atsee-airport-features.yml runs
    python _atsee_pipeline/build_airport_features.py

    # just a few airports, into the local test folder used by dev_server.py
    python _atsee_pipeline/build_airport_features.py --icao KBOS KBDL --out-dir _atsee_local_data
"""

import argparse
import gzip
import json
import math
import os
import re
import sys
import time
from datetime import datetime, timezone

import requests

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from build_tiles import REGION, log, make_sink  # noqa: E402

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
AIRPORTS_JS = os.path.join(REPO_ROOT, "atsee", "data", "airports.js")

FORMAT_VERSION = 1
PREFIX = "airport-features"
# Same box the browser used to query: big hubs (DEN, DFW, ORD, ATL, ...)
# spread runways/taxiways 3+ NM from the airport reference point.
QUERY_RADIUS_NM = 4
NM_TO_METERS = 1852
DEFAULT_TYPES = ("large_airport", "medium_airport")
# OurAirports files some busy towered GA fields (KDVT, KFFZ, KSDL, ...) as
# small_airport, so small airports with a standard K + 3-letter ICAO code are
# included too — that covers nearly every towered field LiveATC carries,
# while leaving out the ~11,000 private strips with codes like "00AZ"/"7B2".
SMALL_ICAO_RE = re.compile(r"^K[A-Z]{3}$")

OVERPASS_URLS = [
    "https://overpass-api.de/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]
USER_AGENT = "ATSee airport-features builder (https://yaboong.github.io/atsee/)"
# A 15-airport batch normally answers in 10-25 s; a server still busy after
# 90 s is overloaded, and waiting longer just burns the job's time budget.
QUERY_TIMEOUT_S = 90            # Overpass-side [timeout:]
HTTP_TIMEOUT_S = 100            # client-side, a bit above the Overpass timeout
SAME_SERVER_RETRY_S = (15, 45)  # the last good server often 504s once, then works
ROUND_BACKOFF_S = (0, 60, 180)  # wait before each full pass over the servers
PAUSE_BETWEEN_BATCHES_S = 8
DEFAULT_MAX_AGE_DAYS = 20


def load_airports():
    with open(AIRPORTS_JS, encoding="utf-8") as f:
        src = f.read()
    marker = "const ATSEE_AIRPORTS = "
    rows, _ = json.JSONDecoder().raw_decode(src[src.index(marker) + len(marker):])
    # Row format: [icao, name, lat, lon, isoCountry, isoRegion, type]
    return {r[0].upper(): {"icao": r[0].upper(), "lat": r[2], "lon": r[3], "country": r[4], "type": r[6]}
            for r in rows}


def default_targets(airports):
    return sorted(
        code for code, a in airports.items()
        if a["country"] == "US"
        and (a["type"] in DEFAULT_TYPES or (a["type"] == "small_airport" and SMALL_ICAO_RE.match(code)))
        and REGION["latMin"] <= a["lat"] <= REGION["latMax"]
        and REGION["lonMin"] <= a["lon"] <= REGION["lonMax"]
    )


def bbox_for(a):
    d_lat = QUERY_RADIUS_NM * NM_TO_METERS / 111320
    d_lon = d_lat / math.cos(math.radians(a["lat"]))
    return (a["lat"] - d_lat, a["lon"] - d_lon, a["lat"] + d_lat, a["lon"] + d_lon)


def build_query(boxes):
    parts = []
    for s, w, n, e in boxes:
        bb = f"{s:.5f},{w:.5f},{n:.5f},{e:.5f}"
        parts.append(f'  way["aeroway"="runway"]({bb});\n  way["aeroway"="taxiway"]({bb});')
    return f"[out:json][timeout:{QUERY_TIMEOUT_S}];\n(\n" + "\n".join(parts) + "\n);\nout geom;"


class OverpassError(Exception):
    pass


_server_order = list(OVERPASS_URLS)
_answered = set()  # servers that have answered at least once this run


def run_overpass(query, session):
    """Returns the Overpass 'elements' list, trying each server in turn. The
    server that answered last is tried first next time, so an overloaded
    server only costs one timeout instead of one per batch."""
    errors = []
    for round_no, wait in enumerate(ROUND_BACKOFF_S):
        if wait:
            log(f"    all servers failed; waiting {wait}s before retry round {round_no + 1}")
            time.sleep(wait)
        # The server that answered last gets a couple of quick retries before
        # we fall back to the slower/less reliable ones.
        first = _server_order[0]
        retries = [(first, w) for w in SAME_SERVER_RETRY_S] if first in _answered else []
        attempts = [(first, 0)] + retries + [(u, 0) for u in _server_order[1:]]
        for url, pause in attempts:
            host = url.split("/")[2]
            if pause:
                log(f"    retrying {host} in {pause}s")
                time.sleep(pause)
            try:
                res = session.post(url, data={"data": query}, timeout=HTTP_TIMEOUT_S)
                if res.status_code != 200:
                    raise OverpassError(f"HTTP {res.status_code}")
                doc = res.json()
                # A busy server can answer 200 with a "runtime error" remark and
                # no (or partial) elements — that's a failure, not "no taxiways".
                remark = doc.get("remark") or ""
                if "error" in remark.lower() or "timed out" in remark.lower():
                    raise OverpassError(f"remark: {remark[:120]}")
                _answered.add(url)
                _server_order.remove(url)
                _server_order.insert(0, url)
                return doc.get("elements", []), host
            except (requests.RequestException, ValueError, OverpassError) as e:
                errors.append(f"{host}: {e}")
                log(f"    {host} failed: {str(e)[:160]}")
    raise OverpassError("; ".join(errors[-len(OVERPASS_URLS):]))


def split_by_airport(elements, codes, airports):
    """Assigns each returned way to every airport whose query box it touches."""
    boxes = {c: bbox_for(airports[c]) for c in codes}
    out = {c: {"runway": [], "taxiway": []} for c in codes}
    for el in elements:
        tags = el.get("tags") or {}
        kind = tags.get("aeroway")
        geom = el.get("geometry")
        if el.get("type") != "way" or kind not in ("runway", "taxiway") or not isinstance(geom, list) or len(geom) < 2:
            continue
        coords = [[round(p["lon"], 6), round(p["lat"], 6)] for p in geom]
        feature = None
        for c, (s, w, n, e) in boxes.items():
            if any(s <= lat <= n and w <= lon <= e for lon, lat in coords):
                if feature is None:
                    props = {"osmId": el.get("id")}
                    if tags.get("ref"):
                        props["ref"] = tags["ref"]
                    feature = {"type": "Feature", "properties": props,
                               "geometry": {"type": "LineString", "coordinates": coords}}
                out[c][kind].append(feature)
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--icao", nargs="+", help="only these airports (any airport in atsee/data/airports.js)")
    ap.add_argument("--out-dir", help="write to this local folder instead of R2")
    ap.add_argument("--batch-size", type=int, default=20, help="airports per Overpass query (default 20)")
    ap.add_argument("--max-age-days", type=float, default=DEFAULT_MAX_AGE_DAYS,
                    help=f"skip airports uploaded within this many days (default {DEFAULT_MAX_AGE_DAYS})")
    ap.add_argument("--force", action="store_true", help="refetch every airport, however recent")
    args = ap.parse_args()

    airports = load_airports()
    if args.icao:
        codes = [c.strip().upper() for c in args.icao]
        unknown = [c for c in codes if c not in airports]
        if unknown:
            raise SystemExit(f"not in atsee/data/airports.js: {', '.join(unknown)}")
    else:
        codes = default_targets(airports)
    sink = make_sink(args.out_dir)

    existing = sink.get(f"{PREFIX}/index.json")
    index = json.loads(existing) if existing else {}
    entries = dict(index.get("airports") or {})

    def write_index():
        index_doc = {
            "v": FORMAT_VERSION,
            "updatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "queryRadiusNm": QUERY_RADIUS_NM,
            "attribution": "© OpenStreetMap contributors (ODbL)",
            "airports": dict(sorted(entries.items())),
        }
        sink.put(f"{PREFIX}/index.json", json.dumps(index_doc, separators=(",", ":")).encode("utf-8"),
                 content_type="application/json", cache_control="no-cache")

    # Resume: skip airports whose file is recent (e.g. uploaded by a run that
    # failed or timed out partway). A file from such a run may be missing from
    # the index, so read it back to restore its entry.
    if not args.force and not args.icao:
        cutoff = time.time() - args.max_age_days * 86400
        mtimes = sink.list_mtimes(PREFIX)
        fresh = [c for c in codes if mtimes.get(f"{PREFIX}/{c}.json.gz", 0) >= cutoff]
        restored = 0
        for c in fresh:
            if c not in entries:
                raw = sink.get(f"{PREFIX}/{c}.json.gz")
                if raw[:2] == b"\x1f\x8b":
                    raw = gzip.decompress(raw)
                doc = json.loads(raw)
                entries[c] = [len(doc["runway"]["features"]), len(doc["taxiway"]["features"])]
                restored += 1
        if fresh:
            log(f"skipping {len(fresh)} airport(s) uploaded within {args.max_age_days:g} days"
                + (f" ({restored} restored to the index)" if restored else ""))
            if restored:
                write_index()
        fresh = set(fresh)
        codes = [c for c in codes if c not in fresh]

    session = requests.Session()
    session.headers["User-Agent"] = USER_AGENT
    batches = [codes[i:i + args.batch_size] for i in range(0, len(codes), args.batch_size)]
    log(f"{len(codes)} airport(s) in {len(batches)} Overpass batch(es)")

    failed = []
    total_bytes = 0
    for bi, batch in enumerate(batches, 1):
        if bi > 1:
            time.sleep(PAUSE_BETWEEN_BATCHES_S)
        t0 = time.time()
        try:
            elements, host = run_overpass(build_query([bbox_for(airports[c]) for c in batch]), session)
        except OverpassError as e:
            log(f"  batch {bi}/{len(batches)} FAILED on every server ({', '.join(batch)}): {e}")
            failed.extend(batch)
            continue
        fetched_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        per_airport = split_by_airport(elements, batch, airports)
        for c in batch:
            rw, tw = per_airport[c]["runway"], per_airport[c]["taxiway"]
            doc = {"v": FORMAT_VERSION, "icao": c, "fetchedAt": fetched_at,
                   "runway": {"type": "FeatureCollection", "features": rw},
                   "taxiway": {"type": "FeatureCollection", "features": tw}}
            gz = gzip.compress(json.dumps(doc, separators=(",", ":")).encode("utf-8"), compresslevel=9, mtime=0)
            sink.put(f"{PREFIX}/{c}.json.gz", gz, content_type="application/json",
                     content_encoding="gzip", cache_control="public, max-age=86400")
            entries[c] = [len(rw), len(tw)]
            total_bytes += len(gz)
        # Rewritten after every batch, so a run that dies partway still
        # leaves a usable index for everything uploaded so far.
        write_index()
        log(f"  batch {bi}/{len(batches)} ok via {host}: {len(elements)} ways, "
            f"{time.time() - t0:.0f}s ({batch[0]}..{batch[-1]})")

    write_index()
    no_runway = sorted(c for c in codes if c in entries and entries[c][0] == 0)
    log(f"done: wrote {len(codes) - len(failed)} airport file(s), {total_bytes / 1e6:.1f} MB; "
        f"index lists {len(entries)} airport(s)")
    if no_runway:
        log(f"  {len(no_runway)} airport(s) have no runways mapped in OSM: {', '.join(no_runway[:30])}"
            + (" ..." if len(no_runway) > 30 else ""))
    if failed:
        log(f"FAILED: {len(failed)} airport(s) not refreshed: {', '.join(failed)}")
        sys.exit(1)


if __name__ == "__main__":
    main()
