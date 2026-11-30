/**
 * Shared esbuild helpers for the upstream regl examples.
 * Used by both the static build and the Vite dev middleware.
 */
import { build } from 'esbuild'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const exampleDir = path.dirname(fileURLToPath(import.meta.url))
export const repoRoot = path.resolve(exampleDir, '..')
const shim = path.join(exampleDir, 'regl-shim.cjs')
const nodeStub = path.join(exampleDir, 'node-stub.cjs')

export const DEV_MARKER = '__REGL_DEV__'

const commonPlugin = {
  name: 'regl-next-alias',
  setup(build) {
    build.onResolve({ filter: /^\.\.\/regl$/ }, () => ({ path: shim }))
    build.onResolve({ filter: /^(fs|path)$/ }, () => ({ path: nodeStub }))
    // ammo.js is a browserified Emscripten bundle. Its UMD wrapper assigns
    // `this["Ammo"]`, which is undefined inside esbuild's CommonJS wrapper;
    // publish it on globalThis instead.
    build.onLoad({ filter: /util[\\/]ammo\.js$/ }, async (args) => ({
      contents: (await readFile(args.path, 'utf8')).replace(
        /this\[["']Ammo["']\]\s*=\s*Module/g,
        'globalThis.Ammo = Module'
      ),
      loader: 'js'
    }))
  }
}

function commonOptions() {
  return {
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: ['es2018'],
    logLevel: 'silent',
    define: {
      global: 'globalThis',
      [DEV_MARKER]: 'false',
      'process.env.NODE_ENV': '"production"'
    },
    banner: {
      js: [
        'var cwrap = globalThis.cwrap;',
        'var process = globalThis.process || { env: { NODE_ENV: "production" }, browser: true, nextTick: function (f) { setTimeout(f, 0) } };',
        'globalThis.process = process;'
      ].join('\n')
    },
    inject: [path.join(exampleDir, 'buffer-shim.js')],
    plugins: [commonPlugin]
  }
}

/** Bundle one upstream example. */
export async function bundleExample(name, options = {}) {
  const entry = path.join(exampleDir, `${name}.js`)
  return build({
    ...commonOptions(),
    entryPoints: [entry],
    sourcemap: options.sourcemap ?? false,
    write: options.write ?? false,
    ...(options.outfile ? { outfile: options.outfile } : {})
  })
}

/** Bundle the current regl-next source as an IIFE for the dev runtime. */
export async function bundleReglNext() {
  const pkg = JSON.parse(
    await readFile(path.join(repoRoot, 'package.json'), 'utf8')
  )
  const result = await build({
    entryPoints: [path.join(repoRoot, 'src', 'index.ts')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    globalName: 'REGLNext',
    target: ['es2018'],
    write: false,
    logLevel: 'silent',
    define: {
      __REGL_DEV__: 'true',
      __REGL_VERSION__: JSON.stringify(pkg.version)
    },
    footer: {
      js: 'window.createREGL = REGLNext.createREGL; window.createWEBGPU = REGLNext.createWEBGPU; window.createGPU = REGLNext.createGPU; window.reglNext = REGLNext;'
    }
  })
  return result.outputFiles[0].text
}
