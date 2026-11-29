# Upstream regl examples

This folder keeps the original regl example modules (`basic.js`, `camera.js`,
...) and runs them through either regl or regl-next.

```bash
npm install
npm run build   # bundle examples into build/ + copy shared runtimes
npm run serve   # open http://127.0.0.1:8080/compare.html?example=basic
npm test        # serve examples over HTTP and compare both implementations
```

Result: **48 examples × 2 implementations = 96/96 pass**.

## Switch runtime

Each generated page has a small switch in the top-right corner:

```text
regl-next | regl | compare
```

- `?impl=regl-next` / `?impl=regl` selects the runtime;
- `compare.html?example=basic` shows both runtimes side by side;
- renderers are loaded once from `runtime/regl-next.js` or `runtime/regl.js`;
  they are **not** embedded into every example bundle.

## Compatibility notes

- `require('../regl')` is replaced with `regl-shim.cjs`, which resolves the
  factory selected by the page at runtime;
- both runtimes use WebGL1 for a fair comparison with the upstream examples;
- esbuild bundles the examples and their npm dependencies;
- a Buffer polyfill is injected for browserified dependencies;
- assets are served over HTTP to avoid `file://` CORS;
- a WebM fallback is used for the original Theora Ogg video, which current
  Chromium cannot decode.
