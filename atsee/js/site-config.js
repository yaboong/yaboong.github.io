// Where the traffic tiles live (see _atsee_pipeline/build_tiles.py + README).
//
// PRODUCTION: set DATA_BASE_URL to your R2 bucket's public URL, e.g.
//   https://pub-xxxxxxxxxxxxxxxx.r2.dev   or   https://data.your-domain.com
// (no trailing slash). The bucket needs a CORS rule allowing GET from the
// site's origin (https://yaboong.github.io).
//
// LOCAL DEV: on localhost the app reads /local-data instead, which
// _atsee_pipeline/dev_server.py maps to the _atsee_local_data/ folder that
// `_atsee_pipeline/build_tiles.py --out-dir _atsee_local_data` writes.
//
// Override for a quick test without editing this file: add
// ?data=<url> to the page URL.
window.ATSEE_SITE = (() => {
  const PRODUCTION_DATA_BASE_URL = 'https://pub-270d845742364f7ab77bb8e984381444.r2.dev';

  const params = new URLSearchParams(window.location.search);
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
  return {
    DATA_BASE_URL: params.get('data') || (isLocal ? '/local-data' : PRODUCTION_DATA_BASE_URL),
  };
})();
