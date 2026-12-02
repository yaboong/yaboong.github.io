#!/usr/bin/env python3
"""Local preview of the ATSee page, same URL layout as the live blog:

    http://127.0.0.1:8000/atsee/        -> atsee/ (the static app)
    http://127.0.0.1:8000/local-data/   -> traffic tiles built locally

atsee/js/site-config.js reads tiles from /local-data on localhost. Either
serve the live data from R2 (no local build needed — the server fetches it
for the page, so R2's CORS rule doesn't matter):

    python3 _atsee_pipeline/dev_server.py --r2

or build some tiles locally first (from the blog repo root):

    python3 _atsee_pipeline/build_tiles.py --date 2026-11-27 --out-dir _atsee_local_data
    python3 _atsee_pipeline/dev_server.py

_atsee_local_data/ is gitignored and, starting with "_", never published by
Jekyll.
"""

import argparse
import os
import re
import urllib.error
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP_DIR = os.path.join(REPO_ROOT, "atsee")


def _r2_public_url():
    """PRODUCTION_DATA_BASE_URL from atsee/js/site-config.js."""
    with open(os.path.join(APP_DIR, "js", "site-config.js"), encoding="utf-8") as f:
        m = re.search(r"PRODUCTION_DATA_BASE_URL\s*=\s*'([^']+)'", f.read())
    return m.group(1).rstrip("/") if m else None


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
    # tells js/site-config.js to read /local-data (served below) instead of R2
    html = html.replace('<script src="js/site-config.js"></script>',
                        '<script>window.ATSEE_DEV_SERVER = true;</script>\n<script src="js/site-config.js"></script>', 1)
    return html.encode("utf-8")


class Handler(SimpleHTTPRequestHandler):
    data_dir = None
    r2_url = None   # --r2: /local-data/* is fetched from here instead of data_dir

    def _proxy_r2(self, rel):
        url = f"{self.r2_url}/{rel}"
        # Cloudflare answers 403 to Python's default User-Agent.
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (atsee dev_server)"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                body = r.read()
                status, ctype, cenc = r.status, r.headers.get("Content-Type"), r.headers.get("Content-Encoding")
        except urllib.error.HTTPError as e:
            body, status, ctype, cenc = e.read(), e.code, e.headers.get("Content-Type"), None
        except urllib.error.URLError as e:
            body, status, ctype, cenc = str(e.reason).encode(), 502, "text/plain", None
        self.send_response(status)
        self.send_header("Content-Type", ctype or "application/octet-stream")
        if cenc:
            self.send_header("Content-Encoding", cenc)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _map(self, path):
        clean = path.split("?", 1)[0].split("#", 1)[0]
        for prefix, base in (("/atsee", APP_DIR), ("/local-data", self.data_dir)):
            if clean == prefix or clean.startswith(prefix + "/"):
                rel = clean[len(prefix):].lstrip("/")
                return os.path.join(base, *[p for p in rel.split("/") if p not in ("", ".", "..")])
        return None

    def do_GET(self):
        clean = self.path.split("?", 1)[0]
        if self.r2_url and clean.startswith("/local-data/"):
            self._proxy_r2(clean[len("/local-data/"):])
            return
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
    ap.add_argument("--r2", action="store_true", help="serve /local-data from the live R2 bucket (no local build needed)")
    args = ap.parse_args()

    Handler.data_dir = os.path.abspath(args.data)
    if args.r2:
        Handler.r2_url = _r2_public_url()
        if not Handler.r2_url:
            raise SystemExit("couldn't find PRODUCTION_DATA_BASE_URL in atsee/js/site-config.js")
    source = Handler.r2_url or Handler.data_dir
    print(f"ATSee (local): http://{args.host}:{args.port}/atsee/  (data from {source})")
    ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
