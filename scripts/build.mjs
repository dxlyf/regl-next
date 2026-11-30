/**
 * 閺嬪嫬缂撻懘姘拱閿涙氨鏁?esbuild 閻㈢喐鍨?ESM / CJS / IIFE 娑撳顫掓禍褏澧块妴? *
 * - dist/regl-next.js    ESM
 * - dist/regl-next.cjs   CommonJS
 * - dist/regl-next.min.js IIFE閿涘牆鍙忕仦鈧?createREGL閿涘苯褰查惄瀛樺复閻?<script> 瀵洖鍙嗛敍? *
 * 缁鐎锋竟鐗堟閻?`tsc -p tsconfig.build.json` 閻㈢喐鍨氶崚?dist/types/閵? */

import { build } from 'esbuild'
import { mkdir } from 'node:fs/promises'
import { readFileSync } from 'node:fs'

const pkg = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8')
)

await mkdir('dist', { recursive: true })

const common = {
  entryPoints: ['src/index.ts'],
  bundle: true,
  sourcemap: true,
  target: ['es2020'],
  logLevel: 'info',
  define: {
    // 生产构建关闭开发期检查
    __REGL_DEV__: 'false',
    __REGL_VERSION__: JSON.stringify(pkg.version)
  }
}

await Promise.all([
  build({
    ...common,
    format: 'esm',
    outfile: 'dist/regl-next.js'
  }),
  build({
    ...common,
    format: 'cjs',
    outfile: 'dist/regl-next.cjs'
  }),
  build({
    ...common,
    format: 'iife',
    globalName: 'REGLNext',
    outfile: 'dist/regl-next.iife.js',
    footer: {
      js: 'window.createREGL = REGLNext.createREGL; window.createWEBGPU = REGLNext.createWEBGPU; window.createGPU = REGLNext.createGPU; window.reglNext = REGLNext;'
    }
  }),
  build({
    ...common,
    define: { ...common.define, __REGL_DEV__: 'true' },
    format: 'iife',
    globalName: 'REGLNext',
    outfile: 'dist/regl-next.dev.js',
    footer: {
      js: 'window.createREGL = REGLNext.createREGL; window.createWEBGPU = REGLNext.createWEBGPU; window.createGPU = REGLNext.createGPU; window.reglNext = REGLNext;'
    }
  }),
  build({
    ...common,
    format: 'iife',
    globalName: 'REGLNext',
    minify: true,
    outfile: 'dist/regl-next.min.js',
    footer: {
      js: 'window.createREGL = REGLNext.createREGL; window.createWEBGPU = REGLNext.createWEBGPU; window.createGPU = REGLNext.createGPU;'
    }
  }),
  build({
    ...common,
    entryPoints: ['src/webgpu/index.ts'],
    format: 'esm',
    outfile: 'dist/regl-next-webgpu.js'
  }),
  build({
    ...common,
    entryPoints: ['src/webgpu/index.ts'],
    format: 'cjs',
    outfile: 'dist/regl-next-webgpu.cjs'
  }),
  build({
    ...common,
    entryPoints: ['src/webgpu/index.ts'],
    format: 'iife',
    globalName: 'REGLNextWebGPU',
    outfile: 'dist/regl-next-webgpu.iife.js',
    footer: {
      js: 'window.createWEBGPU = REGLNextWebGPU.createWEBGPU; window.createGPU = REGLNextWebGPU.createGPU; window.reglNextWebGPU = REGLNextWebGPU;'
    }
  })
])

// Guard against a build path overriding `define` and silently falling back to
// the development placeholder version.
for (const file of [
  'dist/regl-next.js',
  'dist/regl-next.cjs',
  'dist/regl-next.iife.js',
  'dist/regl-next.dev.js',
  'dist/regl-next.min.js'
]) {
  if (!readFileSync(file, 'utf8').includes(pkg.version)) {
    throw new Error(`missing version ${pkg.version} in ${file}`)
  }
}
