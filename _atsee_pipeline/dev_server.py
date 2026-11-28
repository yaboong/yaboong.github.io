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
import re
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP_DIR = os.path.join(REPO_ROOT, "atsee")


def _site_navigation():
    """(text, url) pairs from _config.yml's `navigation:` list — a tiny
    parser for that one block, so this needs no PyYAML."""
    with open(os.path.join(REPO_ROOT, "_config.yml"), encoding="utf-8") as f:
        cfg = f.read()
    block = re.search(r"^navigation:\n((?:[ #-].*\n|\n)+)", cfg, re.M)
    items = re.findall(r"^- text:\s*(.+?)\s*\n\s+url:\s*(\S+)", block.group(1) if block else "", re.M)
    return [(t.strip().strip('"'), u.strip().strip('"')) for t, u in items]


def render_app_index():
    """atsee/index.html as Jekyll would serve it: front matter dropped and
    the blog-navigation Liquid filled in (the only Liquid on the page)."""
    with open(os.path.join(APP_DIR, "index.html"), encoding="utf-8") as f:
        html = f.read()
    if html.startswith("---"):
        html = html.split("---", 2)[2].lstrip("\n")
    items = "\n".join(
        f'      <li{" class=\"current\"" if url == "/atsee/" else ""}><a href="{url}">{text}</a></li>'
        for text, url in _site_navigation()
    )
    html = re.sub(r"\{%-? for link in site\.navigation %\}.*?\{%-? endfor %\}", items, html, flags=re.S)
    html = re.sub(r"\{\{\s*'([^']+)'\s*\|\s*relative_url\s*\}\}", r"\1", html)
    return html.encode("utf-8")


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
        if clean in ("/atsee/", "/atsee/index.html"):
            body = render_app_index()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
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
