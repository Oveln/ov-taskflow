import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fixture } from './helpers.mjs'
import { Taskflow } from '../lib/taskflow.js'
import { buildPresetDefinition } from '../lib/compaction.js'

let registerTaskflowRemote, prepareWorkspace
try { ({ registerTaskflowRemote, prepareWorkspace } = await import('../lib/query-service.js')) } catch {}

/** The stub Typert pair every service test shares: Remote records decorator options. */
function makeTypert() {
  const registrations = []
  const Remote = options => (method, context) => { registrations.push({ options, method }); return method }
  class TypertRemoteService { constructor(ctx, key) { this.ctx = ctx; this.serviceKey = key } }
  return { registrations, Remote, TypertRemoteService }
}

test('Taskflow Remote binds query AND prepare to one registered workspace resource', async t => {
  assert.equal(typeof registerTaskflowRemote, 'function', 'the DSH client needs a registered Taskflow Remote service')
  assert.equal(typeof prepareWorkspace, 'function', 'prepareWorkspace must be exported for the bounded prepare endpoint')
  const f = fixture(t), seen = [], { registrations, Remote, TypertRemoteService } = makeTypert()
  const registry = { get(id) { seen.push(id); return id === 'workspace-1' ? { id, title: 'Project', path: f.root } : undefined } }
  const restoreCalls = []
  const restoreRepo = async repo => { restoreCalls.push(repo); return { ensured: [], leadPreset: null, alreadyReady: true } }
  const ctx = { get(name) { assert.equal(name, 'workspaceRegistry'); return registry } }

  const service = registerTaskflowRemote(ctx, { Remote, TypertRemoteService, restoreRepo })
  assert.equal(service.serviceKey, 'taskflow')
  assert.deepEqual(registrations.map(entry => entry.options.name).sort(), ['prepare', 'query'], 'both query and prepare carry the Remote marker')
  for (const entry of registrations) {
    assert.equal(entry.options.resources.workspace({ workspaceId: 'workspace-1' }), 'workspace-1', 'every method exposes the same workspace resource reader')
  }
  const query = service.query({ workspaceId: 'workspace-1' })
  assert.equal(query.ok, true)
  assert.equal(query.workspace.id, 'workspace-1')
  const prepared = await service.prepare({ workspaceId: 'workspace-1' })
  assert.equal(prepared.ok, true)
  assert.equal(prepared.alreadyReady, true)
  assert.equal(restoreCalls.length, 1)
  assert.equal(restoreCalls[0].replace(/\\/g, '/'), f.root.replace(/\\/g, '/'), 'prepare hands the RESOLVED repo root to restoreRepo')
  assert.deepEqual(seen, ['workspace-1', 'workspace-1'])
})

test('prepare rejects unregistered workspace ids before any path resolution', async t => {
  const touched = []
  const registry = { get(id) { return id === 'w1' ? { id, path: join(tmpdir(), 'taskflow-never-read-') } : undefined } }
  const restoreRepo = async () => { touched.push('restore'); return { ensured: [], leadPreset: null, alreadyReady: true } }
  // An unregistered id resolves to NO workspace: restoreRepo must never run, and the failure
  // must be the workspace-level rejection, not any filesystem message.
  const result = await prepareWorkspace(registry, { workspaceId: 'ghost' }, restoreRepo)
  assert.equal(result.ok, false)
  assert.equal(touched.length, 0, 'unregistered ids must not reach restoreRepo')
  assert.doesNotMatch(String(result.error), /ENOENT|no such file|git/i)
  for (const bad of [undefined, '', '   ', 7]) {
    const rejected = await prepareWorkspace(registry, { workspaceId: bad }, restoreRepo)
    assert.equal(rejected.ok, false, 'workspaceId ' + JSON.stringify(bad) + ' is rejected')
  }
})

test('prepare refuses a registered non-Git directory without restoring anything', async t => {
  const plain = mkdtempSync(join(tmpdir(), 'taskflow-nogit-'))
  t.after(() => rmSync(plain, { recursive: true, force: true }))
  let restored = false
  const result = await prepareWorkspace({ get: () => ({ id: 'plain', title: 'Not git', path: plain }) }, { workspaceId: 'plain' }, async () => { restored = true; return { ensured: [], leadPreset: null, alreadyReady: false } })
  assert.equal(result.ok, false, 'a directory without a Git repository cannot be prepared')
  assert.equal(restored, false, 'restoreRepo must not run for a non-Git workspace')
})

test('prepare restores stored definitions idempotently and query stays ledger read-only', async t => {
  const f = fixture(t)
  const lead = buildPresetDefinition({ kind: 'lead', thresholdRatio: 0.6 })
  new Taskflow(f.root).definePreset(lead)
  const ledgerRef = () => execFileSync('git', ['rev-parse', 'refs/heads/taskflow-ledger'], { cwd: f.root, encoding: 'utf8' }).trim()
  let ready = false, restoreRuns = 0
  const restoreRepo = async repo => {
    assert.equal(repo.replace(/\\/g, '/'), f.root.replace(/\\/g, '/'))
    restoreRuns++
    const alreadyReady = ready
    ready = true
    return { ensured: [lead.id], leadPreset: lead.id, alreadyReady }
  }
  const registry = { get: id => id === 'w1' ? { id, title: '项目一', path: f.root } : undefined }
  const refBefore = ledgerRef()

  const first = await prepareWorkspace(registry, { workspaceId: 'w1' }, restoreRepo)
  assert.deepEqual(first, {
    ok: true,
    workspace: { id: 'w1', title: '项目一' },
    repo: first.repo,
    ensured: [lead.id],
    leadPreset: lead.id,
    alreadyReady: false,
  }, 'the first prepare reports exactly the bounded result shape')
  assert.equal(first.repo.replace(/\\/g, '/'), f.root.replace(/\\/g, '/'))
  const second = await prepareWorkspace(registry, { workspaceId: 'w1' }, restoreRepo)
  assert.equal(second.ok, true)
  assert.equal(second.alreadyReady, true, 'a repeated prepare reports alreadyReady')
  assert.equal(restoreRuns, 2, 'each prepare runs the idempotent restore exactly once')

  // query before and after prepare: the ledger ref must never move (zero side effects).
  const { Remote, TypertRemoteService } = makeTypert()
  const service = registerTaskflowRemote({ get: () => registry }, { Remote, TypertRemoteService, restoreRepo })
  const q1 = service.query({ workspaceId: 'w1' })
  const prepared = await service.prepare({ workspaceId: 'w1' })
  const q2 = service.query({ workspaceId: 'w1' })
  assert.equal(q1.ok && q2.ok, true)
  assert.equal(q1.leadPreset, lead.id, 'query surfaces the persisted lead preset without preparing it')
  assert.equal(prepared.ok, true)
  assert.equal(ledgerRef(), refBefore, 'query and prepare must leave the ledger ref unchanged')
})

test('a partial restore failure reports ok:false with the succeeded ensured and writes nothing', async t => {
  const f = fixture(t)
  const lead = buildPresetDefinition({ kind: 'lead', thresholdRatio: 0.6 })
  const implement = buildPresetDefinition({ kind: 'implement', thresholdRatio: 0.8 })
  const flow = new Taskflow(f.root)
  flow.definePreset(lead)
  flow.definePreset(implement)
  const ledgerRef = () => execFileSync('git', ['rev-parse', 'refs/heads/taskflow-ledger'], { cwd: f.root, encoding: 'utf8' }).trim()
  const refBefore = ledgerRef()
  const registry = { get: id => id === 'w1' ? { id, title: '项目一', path: f.root } : undefined }
  // The REAL restoreRepo contract under a half-failing registry: the lead definition registered
  // (ensured), the implement definition's registration failed (non-Duplicate). prepareWorkspace
  // must carry the partial ensured through the FAILURE result (spec §4.1) without writing.
  const restoreRepo = async repo => ({
    ensured: [lead.id],
    leadPreset: lead.id,
    alreadyReady: false,
    error: new Error('注册 agent preset 失败：' + implement.id),
  })
  const result = await prepareWorkspace(registry, { workspaceId: 'w1' }, restoreRepo)
  assert.equal(result.ok, false, 'a failed registration must fail the prepare')
  assert.match(String(result.error), new RegExp(implement.id), 'the error names the failed definition')
  assert.deepEqual(result.ensured, [lead.id], 'the already-succeeded id is carried on the failure result')
  assert.equal(ledgerRef(), refBefore, 'a failed prepare must not write the ledger')
})