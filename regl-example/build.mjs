/**
 * Build the original regl examples against regl-next.
 *
 * The original regl repo loads these files through browserify with
 * `require('../regl')`. Here esbuild bundles each example and resolves that
 * path to regl-example/regl-shim.cjs, which exports createREGL.
 */
import { build } from 'esbuild'
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const outDir = path.join(__dirname, 'build')
const shim = path.join(__dirname, 'regl-shim.cjs')
const nodeStub = path.join(__dirname, 'node-stub.cjs')

await mkdir(outDir, { recursive: true })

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
    </style>
  </head>
  <body>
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
  console.log(`\n${files.length} examples built into regl-example/build`)
}
