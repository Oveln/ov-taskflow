import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { TestContext } from 'node:test'
import { readFileSync } from 'node:fs'

export async function platformFixture(t: TestContext, handle: (request: IncomingMessage, response: ServerResponse) => void) {
  const requests: { method: string; path: string }[] = []
  const server = createServer((request, response) => {
    requests.push({ method: request.method ?? '', path: request.url ?? '' })
    handle(request, response)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fixture has no loopback address')
  return { origin: 'http://127.0.0.1:' + address.port, requests }
}

export const forgejoSchema = (JSON.parse(readFileSync(new URL('./fixtures/forgejo/openapi.json', import.meta.url), 'utf8')) as { openapi: Record<string, unknown> }).openapi
export const forgejoVersion = JSON.parse(readFileSync(new URL('./fixtures/forgejo/version.json', import.meta.url), 'utf8')) as { version: string }
export function forgejoPlatformFixture(t: TestContext, handle: (request: IncomingMessage, response: ServerResponse) => void) {
  return platformFixture(t, (request, response) => {
    const path = new URL(request.url!, 'http://fixture').pathname
    if (path.endsWith('/api/v1/version')) { response.end(JSON.stringify(forgejoVersion)); return }
    if (path.endsWith('/swagger.v1.json')) { response.end(JSON.stringify(forgejoSchema)); return }
    handle(request, response)
  })
}

export const platformTime = '2026-12-02T00:00:00.000Z'
export const githubIssue = { id: 101, number: 7, title: 'Native issue', body: 'Requirements', state: 'open', updated_at: platformTime, labels: [{ id: 50, name: 'bug' }] }
export const githubPull = {
  id: 202, number: 7, title: 'Native PR', state: 'open', draft: false, merged: false, merge_commit_sha: null, updated_at: platformTime,
  head: { ref: 'feature', sha: 'a'.repeat(40), repo: { id: 20, full_name: 'contributor/fork' } },
  base: { ref: 'main', sha: 'b'.repeat(40), repo: { id: 10, full_name: 'Owner/Project' } },
}
