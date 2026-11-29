/**
 * Build the original regl examples against regl-next.
 *
 * The original regl repo loads these files through browserify with
 * `require('../regl')`. Here esbuild bundles each example and resolves that
 * path to regl-example/regl-shim.cjs, which exports createREGL.
 */
import { build } from 'esbuild'
import { readdir, readFile, writeFile, mkdir, copyFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const outDir = path.join(__dirname, 'build')
const runtimeDir = path.join(__dirname, 'runtime')
const shim = path.join(__dirname, 'regl-shim.cjs')
const nodeStub = path.join(__dirname, 'node-stub.cjs')

await mkdir(outDir, { recursive: true })
await mkdir(runtimeDir, { recursive: true })

// Both runtimes are shared by every example page. They are not bundled into
// each example, so changing implementations costs one script load, not 48
// copies of the renderer.
await copyFile(
  path.join(root, 'dist', 'regl-next.iife.js'),
  path.join(runtimeDir, 'regl-next.js')
)
await copyFile(
  path.join(__dirname, 'node_modules', 'regl', 'dist', 'regl.js'),
  path.join(runtimeDir, 'regl.js')
)

const files = (await readdir(__dirname, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
  .map((entry) => entry.name)
  .filter((name) => name !== 'buffer-shim.js')
  .sort()

const failures = []
for (const file of files) {
  const name = file.slice(0, -3)
  try {
    await build({
      entryPoints: [path.join(__dirname, file)],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: ['es2018'],
      sourcemap: true,
      outfile: path.join(outDir, `${name}.js`),
      logLevel: 'silent',
      define: {
        global: 'globalThis',
        'process.env.NODE_ENV': '"production"'
      },
      banner: {
        js: [
          'var cwrap = globalThis.cwrap;',
          'var process = globalThis.process || { env: { NODE_ENV: "production" }, browser: true, nextTick: function (f) { setTimeout(f, 0) } };',
          'globalThis.process = process;'
        ].join('\n')
      },
      inject: [path.join(__dirname, 'buffer-shim.js')],
      plugins: [
        {
          name: 'regl-next-alias',
          setup(build) {
            build.onResolve({ filter: /^\.\.\/regl$/ }, () => ({
              path: shim
            }))
            build.onResolve({ filter: /^(fs|path)$/ }, () => ({
              path: nodeStub
            }))
            // ammo.js is a browserified Emscripten bundle. Its UMD wrapper
            // assigns `this["Ammo"]`, which is undefined inside esbuild's
            // CommonJS wrapper; publish it on globalThis instead.
            build.onLoad({ filter: /util[\\/]ammo\.js$/ }, async (args) => ({
              contents: (await readFile(args.path, 'utf8')).replace(
                /this\[["']Ammo["']\]\s*=\s*Module/g,
                'globalThis.Ammo = Module'
              ),
              loader: 'js'
            }))
          }
        }
      ]
    })
    await writeFile(
      path.join(__dirname, `${name}.html`),
      `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>regl example: ${name}</title>
    <style>
      html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #000; }
      canvas { display: block; }
      #impl-switch {
        position: fixed; right: 14px; top: 14px; z-index: 10000;
        display: flex; gap: 2px; padding: 3px; border-radius: 4px;
        background: rgba(8, 16, 28, .82); border: 1px solid rgba(120, 190, 255, .28);
        font: 11px/1.4 Consolas, monospace; letter-spacing: .04em;
      }
      #impl-switch a {
        color: #83b8d8; text-decoration: none; padding: 4px 8px; border-radius: 3px;
      }
      #impl-switch a.active { color: #06111c; background: #67d7ff; }
    </style>
  </head>
  <body>
    <div id="impl-switch">
      <a data-impl="regl-next" href="?impl=regl-next">regl-next</a>
      <a data-impl="regl" href="?impl=regl">regl</a>
      <a id="compare-link" href="compare.html?example=${name}">compare</a>
    </div>
    <script>
      (function () {
        var query = new URLSearchParams(location.search)
        var impl = query.get('impl') === 'regl' ? 'regl' : 'regl-next'
        window.__REGL_IMPL__ = impl
        document.querySelectorAll('#impl-switch a').forEach(function (link) {
          if (link.getAttribute('data-impl') === impl) link.classList.add('active')
        })
        document.write('<script src="runtime/' + impl + '.js"><\\/script>')
      })()
    </script>
    <script>window.__REGL_FACTORY__ = window.createREGL</script>
    <script src="build/${name}.js"></script>
  </body>
</html>
`,
      'utf8'
    )
    console.log(`built ${name}`)
  } catch (error) {
    failures.push(`${name}: ${error.message}`)
    console.error(`FAILED ${name}: ${error.message}`)
  }
}

if (failures.length) {
  console.error(`\n${failures.length} example(s) failed to bundle`)
  process.exitCode = 1
} else {
  const names = files.map((file) => file.slice(0, -3))
  await writeFile(
    path.join(__dirname, 'compare.html'),
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>regl / regl-next comparison</title>
    <style>
      html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #05080e; color: #cde7ff; font: 12px Consolas, monospace; }
      header { height: 44px; display: flex; align-items: center; gap: 12px; padding: 0 14px; box-sizing: border-box; border-bottom: 1px solid #183047; }
      header strong { letter-spacing: .08em; color: #e8f7ff; }
      select { background: #0b1725; color: #cde7ff; border: 1px solid #27516e; padding: 4px 6px; }
      main { display: grid; grid-template-columns: 1fr 1fr; height: calc(100% - 44px); }
      section { display: flex; flex-direction: column; min-width: 0; border-right: 1px solid #183047; }
      section:last-child { border-right: 0; }
      .label { padding: 5px 10px; color: #79b6d6; background: #07111c; letter-spacing: .08em; }
      iframe { border: 0; width: 100%; height: 100%; background: #000; }
    </style>
  </head>
  <body>
    <header>
      <strong>REGL COMPARE</strong>
      <select id="example">
        ${names.map((name) => `<option value="${name}">${name}</option>`).join('\n        ')}
      </select>
      <span id="hint">left: regl-next / right: regl</span>
    </header>
    <main>
      <section><div class="label">regl-next</div><iframe id="left" title="regl-next"></iframe></section>
      <section><div class="label">regl</div><iframe id="right" title="regl"></iframe></section>
    </main>
    <script>
      (function () {
        var select = document.getElementById('example')
        var left = document.getElementById('left')
        var right = document.getElementById('right')
        function update () {
          var name = select.value
          left.src = name + '.html?impl=regl-next'
          right.src = name + '.html?impl=regl'
          history.replaceState(null, '', '?example=' + encodeURIComponent(name))
        }
        select.addEventListener('change', update)
        var requested = new URLSearchParams(location.search).get('example')
        if (requested) select.value = requested
        update()
      })()
    </script>
  </body>
</html>
`,
    'utf8'
  )
  console.log(`\n${files.length} examples built into regl-example/build`)
  console.log('open regl-example/compare.html for side-by-side comparison')
}
