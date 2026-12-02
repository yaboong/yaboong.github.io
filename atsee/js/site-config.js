// Where the traffic tiles live (see _atsee_pipeline/build_tiles.py + README).
//
// PRODUCTION: set DATA_BASE_URL to your R2 bucket's public URL, e.g.
//   https://pub-xxxxxxxxxxxxxxxx.r2.dev   or   https://data.your-domain.com
// (no trailing slash). The bucket needs a CORS rule allowing GET from the
// site's origin (https://yaboong.github.io).
//
// LOCAL DEV:
// - `bundle exec jekyll serve` (localhost:4000): reads the live R2 data like
//   the published site. R2's CORS rule must allow http://localhost:4000 and
//   http://127.0.0.1:4000 next to https://yaboong.github.io.
// - _atsee_pipeline/dev_server.py: reads /local-data instead (the server sets
//   window.ATSEE_DEV_SERVER), which it maps to _atsee_local_data/ — tiles from
//   `build_tiles.py --out-dir _atsee_local_data` — or proxies to R2 with --r2.
//
// Override for a quick test without editing this file: add
// ?data=<url> to the page URL.
window.ATSEE_SITE = (() => {
  const PRODUCTION_DATA_BASE_URL = 'https://pub-270d845742364f7ab77bb8e984381444.r2.dev';

  const params = new URLSearchParams(window.location.search);
  return {
    DATA_BASE_URL: params.get('data') || (window.ATSEE_DEV_SERVER ? '/local-data' : PRODUCTION_DATA_BASE_URL),
  };
})();
