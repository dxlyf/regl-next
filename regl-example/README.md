# Upstream regl examples

This folder keeps the original regl example modules (`basic.js`, `camera.js`,
...) and runs them through regl-next.

```bash
npm install
npm run build   # bundle examples into build/
npm test        # serve examples over HTTP and smoke-test all of them
```

The compatibility layer:

- aliases `require('../regl')` to `regl-shim.cjs`;
- forces WebGL1 by default, matching the upstream examples;
- bundles CommonJS examples and their npm dependencies with esbuild;
- injects a small Buffer polyfill for browserified dependencies;
- serves assets through a local HTTP server to avoid `file://` CORS;
- ships a WebM fallback for the original Theora Ogg video, which current
  Chromium cannot decode.

Current result: **48/48 examples pass**.
