import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'

const assets: Record<string, { path: string; type: string }> = {
  '/': { path: 'index.html', type: 'text/html; charset=utf-8' },
  '/assets/main.js': { path: 'main.js', type: 'text/javascript; charset=utf-8' },
  '/assets/styles.css': { path: 'styles.css', type: 'text/css; charset=utf-8' },
}
const defaultDirectory = new URL(import.meta.url.endsWith('.ts') ? '../../dist/web/' : '../../web/', import.meta.url)

/** Only named, packaged assets are served. Repository paths are never accepted. */
export async function serveAsset(request: IncomingMessage, response: ServerResponse, pathname: string, directory = defaultDirectory): Promise<boolean> {
  const asset = Object.hasOwn(assets, pathname) ? assets[pathname] : undefined
  if (!asset || request.method !== 'GET' && request.method !== 'HEAD') return false
  try {
    const contents = await readFile(new URL(asset.path, directory))
    response.writeHead(200, {
      'Content-Type': asset.type, 'Content-Length': contents.length, 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    })
    response.end(request.method === 'HEAD' ? undefined : contents)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    response.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
    response.end('网页资源尚未构建，请运行包构建命令')
  }
  return true
}
