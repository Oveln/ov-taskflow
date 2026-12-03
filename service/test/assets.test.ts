import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { serveAsset } from '../src/server/assets.ts'

test('static_routes_use_only_the_packaged_allowlist_and_apply_browser_policy', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'taskflow-assets-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'index.html'), '<h1>Packaged dashboard</h1>')
  await writeFile(join(directory, 'secret.txt'), 'must not be served')
  const base = pathToFileURL(directory + '/')
  const server = createServer((request, response) => {
    void serveAsset(request, response, new URL(request.url!, 'http://localhost').pathname, base).then(served => { if (!served) { response.writeHead(404); response.end() } })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const origin = 'http://127.0.0.1:' + address.port
  try {
    const response = await fetch(origin)
    assert.equal(response.status, 200)
    assert.equal(await response.text(), '<h1>Packaged dashboard</h1>')
    assert.match(response.headers.get('content-security-policy')!, /script-src 'self'/)
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
    assert.equal((await fetch(origin, { method: 'HEAD' })).headers.get('content-length'), String(Buffer.byteLength('<h1>Packaged dashboard</h1>')))
    for (const path of ['/secret.txt', '/assets/secret.txt', '/assets/%2e%2e/secret.txt']) assert.equal((await fetch(origin + path)).status, 404)
    assert.equal((await fetch(origin + '/assets/main.js')).status, 503)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})
