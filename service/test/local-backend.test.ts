import test from 'node:test'
import assert from 'node:assert/strict'
import { LocalTaskBackend, createLocalTask } from '../src/backends/local/index.ts'
import { GitProjectStore, initializeProject } from '../src/infrastructure/git/store.ts'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { projectQuery, readProtectedDiff } from '../src/application/query.ts'
import { repoFixture } from './helpers.ts'
import { actor, config, createEnvelope } from './local-fixture.ts'
import { main } from '../src/cli/main.ts'
import { createApplication } from '../src/application/service.ts'

test('local_plan_is_pure_and_uses_snapshot_allocator', async t => {
  const f = await repoFixture(t)
  const repo = await locateRepository(f.root)
  await initializeProject(repo, config, actor)
  const store = await GitProjectStore.open(repo)
  const snapshot = await store.read()
  const backend = new LocalTaskBackend(snapshot, { now: () => '2026-11-30T00:00:00Z' })
  const plan = backend.planMutation({ kind: 'task.create', target: { type: 'local', instance: snapshot.project.projectId, project: snapshot.project.projectId }, title: 'planned', body: '正文' }, { ref: null, expectedRevision: null, expectedHead: null })
  assert.equal(plan.mode, 'local')
  if (plan.mode !== 'local') throw new Error('local plan required')
  assert.equal(plan.changes[0]?.entity, 'task')
  assert.equal((await store.read()).tip, snapshot.tip)
  assert.equal(Object.keys(snapshot.localTasks).length, 0)
})

test('create_is_idempotent_and_status_has_no_side_effects', async t => {
  const f = await repoFixture(t)
  const repo = await locateRepository(f.root)
  await initializeProject(repo, config, actor)
  const store = await GitProjectStore.open(repo)
  const first = await createLocalTask(store, createEnvelope(), actor)
  assert.equal(first.ok, true)
  const before = await store.read()
  assert.deepEqual(await createLocalTask(store, createEnvelope(), actor), first)
  assert.equal((await store.read()).tip, before.tip)
  const application = createApplication({ store, repository: repo, clock: { now: () => '2026-12-02T00:00:00Z' }, ids: { next: prefix => prefix + '-unused' }, workspace: null, executor: null, backends: { get: () => { throw new Error('unused') } } })
  assert.deepEqual(await application.execute(createEnvelope(), actor), first)
  const changedThroughService = await application.execute(createEnvelope('req-1', 'changed'), actor)
  assert.equal(changedThroughService.ok, false)
  if (!changedThroughService.ok) assert.equal(changedThroughService.error.code, 'request_digest_mismatch')
  assert.equal((await store.read()).tip, before.tip)
  const changed = await createLocalTask(store, createEnvelope('req-1', 'changed'), actor)
  assert.equal(changed.ok, false)
  if (!changed.ok) assert.equal(changed.error.code, 'request_digest_mismatch')
  const result = projectQuery(before, { kind: 'status', taskId: 1, cursor: null, limit: 10 }, actor)
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.projection.workflowPhase, 'awaiting_design')
    assert.equal(result.projection.waitingFor, 'harness_dispatch')
  }
  assert.equal((await store.read()).tip, before.tip)
  const backend = new LocalTaskBackend(before)
  const task = Object.values(before.localTasks)[0]!
  assert.equal((await backend.getTask(task.backendRef)).title, '真实任务')
  assert.throws(() => backend.planMutation({ kind: 'task.update', ref: task.backendRef, title: 'wrong', body: null }, { ref: task.backendRef, expectedRevision: '0', expectedHead: null }), /stale_version/)
})

test('authorization_and_remote_backend_fail_closed', async t => {
  const f = await repoFixture(t)
  const repo = await locateRepository(f.root)
  await initializeProject(repo, config, actor)
  const store = await GitProjectStore.open(repo)
  const result = await createLocalTask(store, createEnvelope(), { ...actor, role: 'review', scopes: [] })
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.error.code, 'authorization_required')
  assert.equal(Object.keys((await store.read()).localTasks).length, 0)
  const before = await store.read()
  await assert.rejects(store.transact(before.tip, draft => { draft.config.backend = { type: 'github', owner: 'o', repository: 'r', credentialRef: 'c' } }), /capability_missing.*migration/)
  await assert.rejects(initializeProject(repo, { ...config, backend: { type: 'github', owner: 'o', repository: 'r', credentialRef: 'c' } }, actor), /already initialized with different configuration/)
  assert.equal((await store.read()).tip, before.tip)
})

test('diff_reads_protected_commits_and_bounds_binary_large_paths', async t => {
  const f = await repoFixture(t)
  const repo = await locateRepository(f.root)
  f.write('空间.txt', 'old\n')
  f.write('binary.bin', '\0old')
  const base = f.commit('before')
  f.write('空间.txt', 'new\n')
  f.write('binary.bin', '\0new')
  f.write('large.txt', 'x'.repeat(400_000))
  const head = f.commit('after')
  const diff = await readProtectedDiff(repo, base, head, { limit: 10, maxBytes: 1000 })
  assert.equal(diff.files.length, 3)
  assert.ok(diff.files.some(file => file.path === 'binary.bin' && file.binary))
  assert.ok(diff.files.some(file => file.path === 'large.txt' && file.truncated))
  assert.ok(diff.files.some(file => file.path === '空间.txt' && file.patch.includes('+new')))
  await assert.rejects(readProtectedDiff(repo, base, head, { limit: 10, path: '../escape' }), /path/)
  await assert.rejects(readProtectedDiff(repo, 'main', head, { limit: 10 }), /object id/)
})

test('cli_init_create_status_and_metadata_refusal', async t => {
  const f = await repoFixture(t)
  const out: string[] = [], err: string[] = []
  const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s) }
  assert.equal(await main(['init', '--repo', f.root, '--backend', 'local'], io), 0, err.join('\n'))
  assert.equal(await main(['task', 'create', '--repo', f.root, '--title', 'CLI 任务', '--request-id', 'cli-1'], io), 0, err.join('\n'))
  const tip = f.git(['rev-parse', 'ov-taskflow'])
  assert.equal(await main(['status', '--repo', f.root], io), 0, err.join('\n'))
  assert.match(out.join('\n'), /CLI 任务/)
  assert.equal(f.git(['rev-parse', 'ov-taskflow']), tip)
  f.git(['switch', 'ov-taskflow'])
  assert.equal(await main(['task', 'create', '--repo', f.root, '--title', 'refused'], io), 1)
  assert.equal(f.git(['rev-parse', 'ov-taskflow']), tip)
})

test('opaque_request_ids_cannot_bypass_idempotency', async t => {
  const f = await repoFixture(t)
  const repo = await locateRepository(f.root)
  await initializeProject(repo, config, actor)
  const store = await GitProjectStore.open(repo)
  const first = await createLocalTask(store, createEnvelope('__proto__'), actor)
  assert.equal(first.ok, true)
  const before = await store.read()
  assert.deepEqual(await createLocalTask(store, createEnvelope('__proto__'), actor), first)
  assert.equal((await store.read()).tip, before.tip)
  assert.equal(Object.keys((await store.read()).localTasks).length, 1)
})

test('oversized_entity_cannot_publish_an_unreadable_snapshot', async t => {
  const f = await repoFixture(t), repo = await locateRepository(f.root)
  await initializeProject(repo, config, actor)
  const store = await GitProjectStore.open(repo), before = await store.read()
  const envelope = createEnvelope('large-request')
  if (envelope.command.kind !== 'task.create') throw new Error('wrong fixture')
  envelope.command.body = 'x'.repeat(2 * 1024 * 1024)
  await assert.rejects(createLocalTask(store, envelope, actor), /metadata_entity_too_large/)
  assert.equal(f.git(['rev-parse', 'ov-taskflow']), before.tip)
  assert.equal((await store.read()).tip, before.tip)
})

test('local_ref_identity_is_independent_of_json_field_order', async t => {
  const f = await repoFixture(t), repo = await locateRepository(f.root)
  await initializeProject(repo, config, actor)
  const store = await GitProjectStore.open(repo)
  await createLocalTask(store, createEnvelope(), actor)
  const snapshot = await store.read(), backend = new LocalTaskBackend(snapshot)
  const task = Object.values(snapshot.localTasks)[0]!
  const ref = { nativeId: task.backendRef.nativeId, objectType: task.backendRef.objectType, project: task.backendRef.project, instance: task.backendRef.instance, type: task.backendRef.type }
  assert.equal((await backend.getTask(ref)).title, '真实任务')
})

test('diff_path_is_literal_and_does_not_expand_git_pathspecs', async t => {
  const f = await repoFixture(t), repo = await locateRepository(f.root)
  f.write('literal[1].txt', 'one\n')
  f.write('literal1.txt', 'one\n')
  const base = f.commit('literal base')
  f.write('literal[1].txt', 'two\n')
  f.write('literal1.txt', 'two\n')
  const head = f.commit('literal head')
  const diff = await readProtectedDiff(repo, base, head, { limit: 10, path: 'literal[1].txt' })
  assert.deepEqual(diff.files.map(file => file.path), ['literal[1].txt'])
})

test('explicit_target_is_revalidated_inside_the_transaction', async t => {
  const f = await repoFixture(t), repo = await locateRepository(f.root)
  await initializeProject(repo, config, actor)
  const store = await GitProjectStore.open(repo), before = await store.read()
  const envelope = createEnvelope('target-race')
  if (envelope.command.kind !== 'task.create') throw new Error('wrong fixture')
  envelope.command.target = before.repository
  const transact = store.transact.bind(store)
  // At the real transaction boundary, advance only the business ref; metadata CAS still matches.
  store.transact = async (tip, update) => {
    f.write('advanced.txt', 'new target commit')
    f.commit('advance target')
    return transact(tip, update)
  }
  const result = await createLocalTask(store, envelope, actor)
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.error.code, 'stale_version')
  assert.equal((await store.read()).tip, before.tip)
})
