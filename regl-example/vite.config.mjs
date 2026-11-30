/**
 * Vite dev server for the original regl examples.
 *
 * The upstream examples are CommonJS (`require('../regl')`), so Vite cannot
 * execute them directly as ESM. Instead this plugin bundles each requested
 * example on demand with esbuild and serves the result in memory. No `build`
 * step or generated `.html` file is needed while iterating.
 */
import { defineConfig } from 'vite'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  bundleExample,
  bundleReglNext,
  exampleDir,
  repoRoot
} from './bundle.mjs'

const REGL_RUNTIME = path.join(
  exampleDir,
  'node_modules',
  'regl',
  'dist',
  'regl.js'
)

let nextRuntime = null
let reglRuntime = null

const pkg = JSON.parse(
  await readFile(path.join(repoRoot, 'package.json'), 'utf8')
)

function send(res, status, type, body) {
  res.statusCode = status
  res.setHeader('Content-Type', type)
  res.setHeader('Cache-Control', 'no-store')
  res.end(body)
}

function sendJs(res, body) {
  send(res, 200, 'application/javascript; charset=utf-8', body)
}

function sendError(res, error) {
  const message = String((error && error.message) || error)
  send(
    res,
    500,
    'application/javascript; charset=utf-8',
    `document.body.innerHTML = '<pre style="color:#f88;white-space:pre-wrap;padding:20px">' + ${JSON.stringify(
      message
    )} + '</pre>'; console.error(${JSON.stringify(message)});`
  )
}

async function exampleNames() {
  return (await readdir(exampleDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => entry.name.slice(0, -3))
    .filter((name) => name !== 'buffer-shim')
    .sort()
}

function devExampleHtml(name, impl) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="icon" href="data:," />
    <title>regl example: ${name}</title>
    <style>
      html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #000; }
      canvas { display: block; }
    </style>
  </head>
  <body>
    <script>
      (function () {
        var query = new URLSearchParams(location.search)
        var impl = query.get('impl') === 'regl' ? 'regl' : 'regl-next'
        window.__REGL_IMPL__ = impl
        document.write('<script src="/dev-runtime/' + impl + '.js"><\\/script>')
      })()
    </script>
    <script>window.__REGL_FACTORY__ = window.createREGL</script>
    <script src="/dev-bundle.js?example=${encodeURIComponent(
      name
    )}&impl=${encodeURIComponent(impl)}"></script>
  </body>
</html>`
}

export default defineConfig({
  root: exampleDir,
  define: {
    __REGL_VERSION__: JSON.stringify(pkg.version)
  },
  server: {
    host: '127.0.0.1',
    port: 8080,
    strictPort: false
  },
  plugins: [
    {
      name: 'regl-example-dev',
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (!req.url) return next()
          const url = new URL(req.url, 'http://regl-next.local')
          const pathname = url.pathname

          try {
            if (pathname === '/dev-examples') {
              return send(
                res,
                200,
                'application/json; charset=utf-8',
                JSON.stringify(await exampleNames())
              )
            }

            if (pathname === '/dev-example.html') {
              const name = url.searchParams.get('example') || 'basic'
              const impl =
                url.searchParams.get('impl') === 'regl' ? 'regl' : 'regl-next'
              if (!/^[a-z0-9_-]+$/i.test(name)) {
                return send(res, 400, 'text/plain; charset=utf-8', 'bad example')
              }
              return send(
                res,
                200,
                'text/html; charset=utf-8',
                devExampleHtml(name, impl)
              )
            }

            if (pathname === '/dev-runtime/regl-next.js') {
              if (!nextRuntime) nextRuntime = await bundleReglNext()
              return sendJs(res, nextRuntime)
            }

            if (pathname === '/dev-runtime/regl.js') {
              if (!reglRuntime) reglRuntime = await readFile(REGL_RUNTIME, 'utf8')
              return sendJs(res, reglRuntime)
            }

            if (pathname === '/dev-bundle.js') {
              const name = url.searchParams.get('example') || 'basic'
              if (!/^[a-z0-9_-]+$/i.test(name)) {
                return send(res, 400, 'text/plain; charset=utf-8', 'bad example')
              }
              const result = await bundleExample(name, { sourcemap: false })
              return sendJs(res, result.outputFiles[0].text)
            }
          } catch (error) {
            return sendError(res, error)
          }

          next()
        })

        server.watcher.on('change', (file) => {
          const absolute = path.resolve(file)
          const inExamples = absolute.startsWith(exampleDir + path.sep)
          const inSource = absolute.startsWith(path.join(repoRoot, 'src') + path.sep)
          if (!inExamples && !inSource) return
          if (/\.[cm]?[jt]sx?$/.test(absolute) || absolute.endsWith('.html')) {
            if (inSource) {
              nextRuntime = null
              reglRuntime = null
            }
            server.ws.send({ type: 'full-reload' })
          }
        })
      }
    }
  ]
})
