/**
 * Smoke-run every original regl example against regl-next.
 *
 * These are the upstream regl example modules, bundled by build.mjs.
 * Usage: node regl-example/run.mjs
 */
import { chromium } from 'playwright-core'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pages = (await readdir(__dirname))
  .filter(
    (name) =>
      name.endsWith('.html') &&
      name !== 'compare.html' &&
      name !== 'dev.html'
  )
  .sort()

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.dds': 'application/octet-stream',
  '.mp3': 'audio/mpeg',
  '.ogv': 'video/ogg'
}

const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, 'http://x').pathname)
    if (pathname === '/favicon.ico') {
      response.writeHead(204)
      response.end()
      return
    }
    // Chromium in this harness cannot decode the original Theora Ogg asset.
    // Serve a small WebM fallback for the video example.
    const compatVideo = pathname.endsWith('/assets/doggie-chromakey.ogv')
    const file = compatVideo
      ? path.join(__dirname, 'assets', 'doggie-chromakey.webm')
      : path.join(__dirname, pathname)
    if (!file.startsWith(__dirname)) throw new Error('forbidden')
    const data = await readFile(file)
    response.writeHead(200, {
      'Content-Type': compatVideo
        ? 'video/webm'
        : MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': data.length
    })
    response.end(data)
  } catch {
    response.writeHead(404)
    response.end('not found')
  }
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

const candidates = [
  process.argv[2],
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
].filter(Boolean)
const chrome = candidates.find((candidate) => existsSync(candidate))
if (!chrome) {
  console.error('No Chrome/Edge executable found.')
  process.exit(2)
}

const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: [
    '--headless=new',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--disable-gpu-sandbox',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--autoplay-policy=no-user-gesture-required'
  ]
})

const results = []
for (const pageName of pages) {
  const name = pageName.slice(0, -5)
  for (const impl of ['regl-next', 'regl']) {
    const page = await browser.newPage({
      viewport: { width: 900, height: 600 }
    })
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text())
    })
    let canvas = false
    try {
      await page.goto(
        `http://127.0.0.1:${port}/${pageName}?impl=${impl}`,
        { waitUntil: 'load', timeout: 30000 }
      )
      await page.waitForTimeout(name === 'physics' || name === 'matrix_code' ? 5000 : 2500)
      canvas = await page.evaluate(() => {
        const element = document.querySelector('canvas')
        return !!element && element.width > 0 && element.height > 0
      })
    } catch (error) {
      errors.push(error.message)
    }
    await page.close()
    const ok = canvas && errors.length === 0
    results.push({ name, impl, ok, canvas, errors })
    console.log(
      `${ok ? 'PASS' : 'FAIL'}  ${name} [${impl}]${ok ? '' : `  canvas=${canvas} ${errors.slice(0, 2).join(' | ')}`}`
    )
  }
}

await browser.close()
server.close()
const failed = results.filter((result) => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} regl examples passed`)
if (failed.length) {
  console.error(JSON.stringify(failed, null, 2))
  process.exitCode = 1
}
