#!/usr/bin/env python3
"""Local preview of the ATSee page, same URL layout as the live blog:

    http://127.0.0.1:8000/atsee/        -> atsee/ (the static app)
    http://127.0.0.1:8000/local-data/   -> traffic tiles built locally

atsee/js/site-config.js reads tiles from /local-data on localhost. Build some
first (from the blog repo root):

    python3 _atsee_pipeline/build_tiles.py --date 2026-11-27 --out-dir _atsee_local_data
    python3 _atsee_pipeline/dev_server.py

_atsee_local_data/ is gitignored and, starting with "_", never published by
Jekyll.
"""

import argparse
import os
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP_DIR = os.path.join(REPO_ROOT, "atsee")


class Handler(SimpleHTTPRequestHandler):
    data_dir = None

    def _map(self, path):
        clean = path.split("?", 1)[0].split("#", 1)[0]
        for prefix, base in (("/atsee", APP_DIR), ("/local-data", self.data_dir)):
            if clean == prefix or clean.startswith(prefix + "/"):
                rel = clean[len(prefix):].lstrip("/")
                return os.path.join(base, *[p for p in rel.split("/") if p not in ("", ".", "..")])
        return None

    def do_GET(self):
        clean = self.path.split("?", 1)[0]
        if clean in ("/", "/atsee"):
            self.send_response(302)
            self.send_header("Location", "/atsee/")
            self.end_headers()
            return
        super().do_GET()

    def translate_path(self, path):
        mapped = self._map(path)
        return mapped if mapped else os.path.join(REPO_ROOT, "__not_served__")

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--data", default=os.path.join(REPO_ROOT, "_atsee_local_data"))
    args = ap.parse_args()

    Handler.data_dir = os.path.abspath(args.data)
    print(f"ATSee (local): http://{args.host}:{args.port}/atsee/  (tiles from {Handler.data_dir})")
    ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
