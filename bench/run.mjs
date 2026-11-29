/**
 * WebGL benchmark runner.
 *
 * Usage:
 *   node bench/run.mjs [chromePath]
 *
 * The numbers are CPU submission timings under SwiftShader by default.
 * For meaningful GPU timings run the benchmark with a real GPU or Chrome
 * without the SwiftShader flags.
 */
import { chromium } from 'playwright-core'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')

const candidates = [
  process.argv[2],
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
].filter(Boolean)

const chrome = candidates.find((candidate) => existsSync(candidate))
if (!chrome) {
  console.error('No Chrome/Edge executable found. Pass a path as the first argument.')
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
    '--disable-dev-shm-usage'
  ]
})

const page = await browser.newPage({
  viewport: { width: 800, height: 600 }
})
const errors = []
page.on('pageerror', (error) => errors.push(error.message))

await page.goto(pathToFileURL(path.join(__dirname, 'index.html')).href)
await page.waitForFunction(() => window.__benchReady === true, null, {
  timeout: 10000
})
const results = await page.evaluate(() => window.runBench())
await browser.close()

if (errors.length) {
  console.error(errors.join('\n'))
  process.exit(1)
}

console.log('\nWebGL CPU benchmark (SwiftShader)')
console.log('='.repeat(78))
console.log(
  'scenario'.padEnd(28),
  'ops'.padStart(7),
  'ms'.padStart(9),
  'us/op'.padStart(10),
  'ops/s'.padStart(12)
)
for (const result of results) {
  console.log(
    result.name.padEnd(28),
    String(result.iterations).padStart(7),
    result.ms.toFixed(2).padStart(9),
    result.perOpUs.toFixed(3).padStart(10),
    Math.round(result.opsPerSecond).toString().padStart(12)
  )
}
console.log('='.repeat(78))
console.log(JSON.stringify(results, null, 2))
