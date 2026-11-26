import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture } from './helpers.mjs'

let registerTaskflowQuery
try { ({ registerTaskflowQuery } = await import('../lib/query-service.js')) } catch {}

test('Taskflow Remote query binds its endpoint to one registered workspace resource', t => {
  assert.equal(typeof registerTaskflowQuery, 'function', 'the DSH client needs a registered Taskflow Remote service')
  const f = fixture(t), seen = [], registrations = []
  const registry = { get(id) { seen.push(id); return id === 'workspace-1' ? { id, title: 'Project', path: f.root } : undefined } }
  class TypertRemoteService { constructor(ctx, key) { this.ctx = ctx; this.serviceKey = key } }
  const Remote = options => (method, context) => { registrations.push({ options, context }); return method }
  const ctx = { get(name) { assert.equal(name, 'workspaceRegistry'); return registry } }

  const service = registerTaskflowQuery(ctx, { Remote, TypertRemoteService })
  assert.equal(service.serviceKey, 'taskflow')
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].options.name, 'query')
  assert.equal(registrations[0].options.resources.workspace({ workspaceId: 'workspace-1' }), 'workspace-1')
  const result = service.query({ workspaceId: 'workspace-1' })
  assert.equal(result.ok, true)
  assert.equal(result.workspace.id, 'workspace-1')
  assert.deepEqual(seen, ['workspace-1'])
})
