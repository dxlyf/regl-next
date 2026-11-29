/**
 * Static server for manually browsing the upstream examples.
 * Usage: node regl-example/serve.mjs [port]
 */
import { createServer } from 'node:http'
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const port = Number(process.argv[2] || process.env.PORT || 8080)

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.dds': 'application/octet-stream',
  '.mp3': 'audio/mpeg',
  '.ogv': 'video/ogg',
  '.webm': 'video/webm'
}

const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, 'http://x').pathname)
    if (pathname === '/favicon.ico') {
      response.writeHead(204)
      response.end()
      return
    }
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

server.listen(port, '127.0.0.1', () => {
  console.log(`examples: http://127.0.0.1:${port}/basic.html?impl=regl-next`)
  console.log(`compare:  http://127.0.0.1:${port}/compare.html?example=basic`)
})
