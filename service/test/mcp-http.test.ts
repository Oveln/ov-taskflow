import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { Application, CommandResult, ResultProjection } from '../src/contracts/commands.ts'
import type { ActorContext } from '../src/contracts/model.ts'
import { createMcpEndpoint } from '../src/mcp/http.ts'
import { toolOutputSchema } from '../src/mcp/tools.ts'
import { actor } from './local-fixture.ts'

const projection: ResultProjection = { projectId: 'fixture', taskId: null, taskVersion: null, configRevision: 1, nativeState: null, workflowPhase: null, freshness: { source: 'local', fetchedAt: null, stale: false }, waitingFor: 'none', blockers: [], needsDecision: [], nextActions: [] }
async function fixture(t: TestContext) {
  const calls: ActorContext[] = []
  const role = { ...actor, principalId: 'implementer', role: 'implement' as const, scopes: ['task:1'] }
  let revoked = false
  const app: Application = {
    query: async (_input, verified) => { calls.push(verified); return { ok: true, data: { principalId: verified.principalId, workflowPhase: 'implement' }, projection } },
    execute: async (_input, verified) => {
      calls.push(verified)
      return verified.role === 'coordinator'
        ? { ok: true, data: { accepted: true }, projection }
        : { ok: false, error: { code: 'authorization_required', message: 'coordinator required', detail: null }, projection: null }
    },
    advance: async () => { throw new Error('unused') },
  }
  let origin = ''
  const endpoint = createMcpEndpoint(app, { verifyBearer: async secret => secret === 'lead' ? actor : secret === 'role' && !revoked ? role : null }, () => origin)
  const server = createServer((request, response) => { void endpoint.handle(request, response) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  origin = 'http://127.0.0.1:' + address.port
  t.after(async () => { await endpoint.close(); server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) })
  async function connect(secret: string, version = '2026-07-28') {
    const client = new Client({ name: 'taskflow-http-test', version: '1.0.0' }, { supportedProtocolVersions: [version], versionNegotiation: { mode: version === '2025-11-25' ? 'legacy' : { pin: version } } })
    t.after(() => client.close())
    await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { authProvider: { token: async () => secret }, requestInit: { redirect: 'error' } }))
    return client
  }
  return { calls, origin, connect, revoke: () => { revoked = true } }
}

test('legacy_and_current_clients_negotiate_and_validate_real_tool_serialization', async t => {
  const f = await fixture(t)
  for (const version of ['2025-11-25', '2026-07-28']) {
    const client = await f.connect('lead', version)
    const tools = await client.listTools()
    assert.ok(tools.tools.some(tool => tool.name === 'taskflow_tasks' && tool.annotations?.readOnlyHint === true))
    assert.ok(tools.tools.some(tool => tool.name === 'taskflow_operation'))
    assert.ok(tools.tools.some(tool => tool.name === 'taskflow_diff'))
    const read = await client.callTool({ name: 'taskflow_tasks', arguments: { cursor: null, limit: 1 } })
    const result = toolOutputSchema.parse(read.structuredContent).result
    assert.equal(result.ok, true)
    const envelope = { requestId: 'stable-' + version, expectedVersion: null, command: { title: 'fixture', body: '', target: null, acceptance: null, policy: null } }
    const write = await client.callTool({ name: 'taskflow_task_create', arguments: envelope })
    assert.equal(toolOutputSchema.parse(write.structuredContent).result.ok, true)
    const before = f.calls.length
    const invalid = await client.callTool({ name: 'taskflow_task_create', arguments: { ...envelope, requestId: undefined } })
    assert.equal(invalid.isError, true)
    assert.equal(f.calls.length, before)
  }
})

test('per_request_actor_never_leaks_between_clients_and_revocation_is_rechecked', async t => {
  const f = await fixture(t), lead = await f.connect('lead'), role = await f.connect('role')
  await Promise.all([lead.listTools(), role.listTools()])
  const results = await Promise.all([lead, role, lead, role].map(client => client.callTool({ name: 'taskflow_status', arguments: { taskId: 1, cursor: null, limit: 1 } })))
  const principals = results.map(result => {
    const value = toolOutputSchema.parse(result.structuredContent).result
    assert.equal(value.ok, true)
    return value.ok ? (value.data as { principalId: string }).principalId : null
  })
  assert.deepEqual(principals, [actor.principalId, 'implementer', actor.principalId, 'implementer'])
  const denied = await role.callTool({ name: 'taskflow_task_create', arguments: { requestId: 'role-create', expectedVersion: null, command: { title: 'fixture', body: '', target: null, acceptance: null, policy: null } } })
  const result: CommandResult = toolOutputSchema.parse(denied.structuredContent).result
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.error.code, 'authorization_required')
  f.revoke()
  await assert.rejects(role.callTool({ name: 'taskflow_status', arguments: { taskId: 1, cursor: null, limit: 1 } }))
})

test('mcp_rejects_host_origin_and_unauthenticated_requests_before_application_access', async t => {
  const f = await fixture(t)
  assert.equal((await fetch(f.origin + '/mcp', { method: 'POST' })).status, 401)
  assert.equal((await fetch(f.origin + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer lead', Origin: 'https://malicious.invalid' } })).status, 403)
  assert.equal((await fetch(f.origin + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer lead', Origin: 'http://127.0.0.1:1' } })).status, 403)
  const status = await new Promise<number>((resolve, reject) => {
    const request = httpRequest(f.origin + '/mcp', { method: 'POST', headers: { Host: 'malicious.invalid', Authorization: 'Bearer lead' } }, response => { response.resume(); resolve(response.statusCode!) })
    request.on('error', reject); request.end('{}')
  })
  assert.equal(status, 403)
  assert.deepEqual(f.calls, [])
})
