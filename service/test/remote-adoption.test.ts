import assert from 'node:assert/strict'
import test from 'node:test'
import { createApplication } from '../src/application/service.ts'
import { ForgejoBackend } from '../src/backends/forgejo/index.ts'
import { AppClient } from '../src/cli/client.ts'
import type { CommandEnvelope } from '../src/contracts/commands.ts'
import type { BackendRef } from '../src/contracts/model.ts'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { GitProjectStore, initializeProject } from '../src/infrastructure/git/store.ts'
import { startService } from '../src/server/lifecycle.ts'
import { repoFixture } from './helpers.ts'
import { actor, config } from './local-fixture.ts'
import { forgejoPlatformFixture, platformTime } from './platform-fixture.ts'

test('adoption_reads_live_identity_and_atomically_registers_only_the_managed_binding', async t => {
  const repo = await repoFixture(t), repository = await locateRepository(repo.root)
  let offline = false, base = repo.base
  const remote = await forgejoPlatformFixture(t, (request, response) => {
    if (offline) { response.writeHead(503); response.end('{}'); return }
    const path = request.url ?? ''
    if (path.endsWith('/pulls/9')) {
      response.end(JSON.stringify({
        id: 202, number: 9, title: 'Closed PR', state: 'closed', merged: false, draft: false,
        updated_at: platformTime, merge_commit_sha: null,
        head: { ref: 'feature', sha: repo.base, repo: { id: 20, full_name: 'Contributor/Fork' } },
        base: { ref: 'main', sha: base, repo: { id: 10, full_name: 'Owner/Project' } },
      }))
      return
    }
    const issue = { id: 101, number: 7, title: 'Native title', body: 'Native requirements', state: 'closed', updated_at: platformTime, labels: [], pull_request: null }
    response.end(JSON.stringify(path.includes('/issues?') ? [issue] : issue))
  })
  const clock = { now: () => platformTime }
  const backend = await ForgejoBackend.connect({ baseUrl: remote.origin, owner: 'Owner', repository: 'Project', credential: async () => 'fixture-secret', clock })
  await initializeProject(repository, { ...config, backend: { type: 'forgejo', baseUrl: remote.origin, owner: 'Owner', repository: 'Project', credentialRef: 'fixture' } }, actor)
  const store = await GitProjectStore.open(repository)
  let sequence = 0
  const app = createApplication({ backends: { get: () => backend }, store, repository, workspace: null, executor: null, clock, ids: { next: kind => kind + '-' + ++sequence } })
  const issue: BackendRef = { type: 'forgejo', instance: remote.origin, project: 'owner/project', objectType: 'issue', nativeId: '101', nativeNumber: 7 }
  const pr: BackendRef = { ...issue, objectType: 'pr', nativeId: '202', nativeNumber: 9 }
  const envelope: CommandEnvelope = { schemaVersion: 1, requestId: 'adopt-issue', expectedVersion: null, command: { kind: 'task.adopt', nativeRef: issue, pullRequestRef: pr, target: null, acceptance: null, policy: null } }
  const before = await store.read()
  const discover = { kind: 'discover', state: 'all', cursor: null, limit: 10 } as const
  const discovery = await app.query(discover, actor)
  assert.equal(discovery.ok, true)
  assert.equal(discovery.ok && (discovery.data as { items: { managed: boolean }[] }).items[0]?.managed, false)
  assert.equal((await store.read()).tip, before.tip)
  const denied = await app.execute(envelope, { ...actor, scopes: ['task:1'] })
  assert.equal(denied.ok ? null : denied.error.code, 'authorization_required')
  base = 'b'.repeat(repo.base.length)
  const stale = await app.execute(envelope, actor)
  assert.equal(stale.ok ? null : stale.error.code, 'stale_version')
  assert.equal((await store.read()).tip, before.tip)
  base = repo.base
  const adopted = await app.execute(envelope, actor)
  assert.equal(adopted.ok, true)
  assert.equal(adopted.projection?.nativeState, 'closed')
  assert.deepEqual(adopted.projection?.nextActions, [])
  const after = await (await GitProjectStore.open(repository)).read()
  assert.deepEqual(after.localTasks, {})
  assert.deepEqual(after.localPullRequests, {})
  assert.equal(after.managedNativeTasks?.['1']?.issue.nativeId, issue.nativeId)
  assert.deepEqual(after.managedNativeTasks?.['1']?.pullRequest, pr)
  assert.equal(after.workflows['task-1']?.waitingFor, 'external')
  assert.ok(!JSON.stringify(after).includes('Native requirements'))
  assert.ok(!JSON.stringify(after).includes('Native title'))
  assert.equal(repo.git(['rev-list', '--count', before.tip + '..' + after.tip]), '1')
  assert.equal(repo.git(['rev-parse', 'refs/ov-taskflow/tasks/task-1/base']), repo.base)
  assert.equal(repo.git(['ls-tree', '-r', '--name-only', after.tip]).includes('native-tasks/1.json'), true)
  offline = true
  const reads = remote.requests.length
  assert.deepEqual(await app.execute(envelope, actor), adopted)
  assert.equal(remote.requests.length, reads)
  const failure = await app.execute({ ...envelope, requestId: 'adopt-offline' }, actor)
  assert.equal(failure.ok ? null : failure.error.code, 'service_unavailable')
  assert.equal((await store.read()).tip, after.tip)
  offline = false
  const repeated = await app.execute({ ...envelope, requestId: 'adopt-again' }, actor)
  assert.equal(repeated.projection?.taskId, adopted.projection?.taskId)
  const final = await store.read()
  assert.equal(Object.keys(final.managedNativeTasks ?? {}).length, 1)
  assert.equal(Object.keys(final.events).length, 1)

  const service = await startService({ repository, clock, remoteCredential: async () => 'fixture-secret' })
  try {
    const client = new AppClient(service)
    const listed = await client.query(discover)
    assert.equal(listed.ok && (listed.data as { items: { managed: boolean }[] }).items[0]?.managed, true)
    const status = { kind: 'status', taskId: 1, cursor: null, limit: 1 } as const
    const live = await client.query(status)
    assert.equal(live.ok, true)
    assert.equal(live.projection?.freshness.source, 'remote')
    assert.equal(live.projection?.blockers[0]?.code, 'closed_externally')
    offline = true
    const cached = await client.query(status)
    assert.equal(cached.ok, true)
    assert.equal(cached.projection?.freshness.source, 'cache')
    assert.equal(cached.projection?.freshness.stale, true)
    assert.deepEqual(cached.projection?.nextActions, [])
    if (!adopted.ok) throw new Error('fixture adoption failed')
    const { operationId } = adopted.data as { operationId: string }
    const receiptQuery = { kind: 'operation', taskId: 1, operationId } as const
    const requestCount = remote.requests.length
    const receipt = await client.query(receiptQuery)
    assert.equal(receipt.ok && (receipt.data as { state: string }).state, 'confirmed')
    assert.equal(remote.requests.length, requestCount, 'ledger operation queries do not contact the disconnected provider')
    const deniedReceipt = await app.query(receiptQuery, { ...actor, scopes: ['task:2'] })
    assert.equal(deniedReceipt.ok ? null : deniedReceipt.error.code, 'authorization_required')
    const list = await client.query({ kind: 'tasks', cursor: null, limit: 10 })
    assert.equal(list.ok && (list.data as { items: { projection: { taskId: number } }[] }).items[0]?.projection.taskId, 1)
    const hidden = await app.query({ kind: 'tasks', cursor: null, limit: 10 }, { ...actor, scopes: ['task:2'] })
    assert.deepEqual(hidden.ok && (hidden.data as { items: unknown[] }).items, [])
  } finally { await service.stop() }
  assert.equal((await store.read()).tip, final.tip)
  assert.ok(remote.requests.every(request => request.method === 'GET'))
})
