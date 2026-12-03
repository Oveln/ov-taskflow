import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import test from 'node:test'
import type { Application } from '../src/contracts/commands.ts'
import type { ActorContext } from '../src/contracts/model.ts'
import { createHttpHandler } from '../src/server/http.ts'
import { actor, createEnvelope } from './local-fixture.ts'

test('host origin and scope are verified before commands and actors stay request scoped', async t => {
  const calls: ActorContext[] = []
  const role = { ...actor, principalId: 'role', role: 'implement' as const, scopes: ['task:1'] }
  let revoked = false
  const app: Application = {
    execute: async (_envelope, verified) => { calls.push(verified); return { ok: false, error: { code: 'not_found', message: 'fixture', detail: null }, projection: null } },
    query: async (_query, verified) => { calls.push(verified); return { ok: false, error: { code: 'not_found', message: 'fixture', detail: null }, projection: null } },
    advance: async () => { throw new Error('unused') },
  }
  let origin = ''
  const handler = createHttpHandler(app, { verifyBearer: async secret => secret === 'lead-secret' ? actor : secret === 'role-secret' && !revoked ? role : null }, { origin: () => origin, identity: { projectId: 'project', writerId: 'writer', instanceNonce: 'instance' } })
  const server = createServer((request, response) => { void handler(request, response) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  origin = 'http://127.0.0.1:' + address.port
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) })
  const command = (headers: Record<string, string>) => fetch(origin + '/commands', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(createEnvelope()) })
  assert.equal((await command({ Authorization: 'Bearer lead-secret', Origin: 'https://malicious.invalid' })).status, 403)
  const badHostStatus = await new Promise<number>((resolve, reject) => {
    const request = httpRequest(origin + '/commands', { method: 'POST', headers: { Authorization: 'Bearer lead-secret', Host: 'malicious.invalid', 'Content-Type': 'application/json' } }, response => { response.resume(); resolve(response.statusCode!) })
    request.on('error', reject)
    request.end(JSON.stringify(createEnvelope()))
  })
  assert.equal(badHostStatus, 403)
  assert.equal((await command({ Authorization: 'Bearer unknown' })).status, 401)
  assert.equal(calls.length, 0)
  await Promise.all([command({ Authorization: 'Bearer lead-secret' }), command({ Authorization: 'Bearer role-secret' })])
  assert.deepEqual(calls.map(value => value.principalId).sort(), [actor.principalId, role.principalId].sort())

  const issued = await fetch(origin + '/browser-ticket', { method: 'POST', headers: { Authorization: 'Bearer role-secret' } })
  assert.equal(issued.status, 200)
  const ticket = (await issued.json() as { ticket: string }).ticket
  const exchange = () => fetch(origin + '/browser-session', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ ticket }) })
  const session = await exchange()
  assert.equal(session.status, 200)
  const cookie = session.headers.get('set-cookie')!
  assert.match(cookie, /HttpOnly/)
  assert.match(cookie, /SameSite=Strict/)
  assert.equal((await exchange()).status, 403)
  const cookies = { Cookie: cookie.split(';')[0]! }
  assert.equal((await command(cookies)).status, 403)
  assert.equal((await fetch(origin + '/browser-ticket', { method: 'POST', headers: cookies })).status, 403)
  const query = encodeURIComponent(JSON.stringify({ kind: 'status', taskId: 1, cursor: null, limit: 1 }))
  assert.equal((await fetch(origin + '/api?query=' + query, { headers: cookies })).status, 200)
  assert.equal(calls.at(-1)?.principalId, role.principalId)
  revoked = true
  assert.equal((await fetch(origin + '/api?query=' + query, { headers: cookies })).status, 401)
  const health = await fetch(origin + '/health')
  assert.deepEqual(await health.json(), { projectId: 'project', writerId: 'writer', instanceNonce: 'instance' })
})
