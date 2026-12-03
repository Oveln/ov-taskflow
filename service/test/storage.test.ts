import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { GitProjectStore, initializeProject } from '../src/infrastructure/git/store.ts'
import * as storage from '../src/infrastructure/git/store.ts'
import { createLocalTask } from '../src/backends/local/index.ts'
import { repoFixture } from './helpers.ts'
import { actor, config, createEnvelope } from './local-fixture.ts'
import { startFileProcess, waitForFile } from './process-fixture.ts'

for (const objectFormat of ['sha1', 'sha256'] as const) {
  test('one_commit_contains_task_workflow_and_operation_' + objectFormat, async t => {
    const f = await repoFixture(t, { objectFormat, name: '空间 任务' })
    const repo = await locateRepository(f.root)
    assert.equal(repo.objectFormat, objectFormat)
    await initializeProject(repo, config, actor)
    const store = await GitProjectStore.open(repo)
    const before = await store.read()
    const result = await createLocalTask(store, createEnvelope(), actor)
    assert.equal(result.ok, true)
    const after = await store.read()
    assert.equal(f.git(['rev-list', '--count', before.tip + '..' + after.tip, '--']), '1')
    assert.equal(after.tip, f.git(['rev-parse', 'refs/heads/ov-taskflow']))
    assert.equal(f.git(['symbolic-ref', '--short', 'HEAD']), 'main')
    assert.equal(f.git(['rev-parse', 'HEAD']), f.base)
    assert.equal(f.git(['status', '--porcelain', '--untracked-files=no']), '')
    assert.equal(Object.keys(after.localTasks).length, 1)
    assert.equal(Object.keys(after.workflows).length, 1)
    assert.equal(Object.values(after.operations)[0]?.state, 'confirmed')
    assert.equal(Object.keys(after.requests).length, 1)
    assert.equal(Object.keys(after.events).length, 1)
    assert.equal(Object.values(after.events)[0]?.type, 'task.created')
    const paths = f.git(['diff-tree', '--no-commit-id', '--name-only', '-r', after.tip]).split('\n')
    for (const path of ['tasks/1.json', 'workflow/task-1/state.json']) assert.ok(paths.includes(path), path)
    assert.ok(paths.some(p => p.startsWith('operations/')))
    assert.equal(f.git(['rev-list', '--max-parents=0', '--count', 'ov-taskflow']), '1')
    assert.notEqual(f.git(['rev-list', '--max-parents=0', 'ov-taskflow']), f.base)
    const reopened = await GitProjectStore.open(await locateRepository(f.root))
    assert.deepEqual(await reopened.read(), after)
  })

  test('batched_metadata_roundtrip_preserves_unicode_multiple_batches_and_existing_objects_' + objectFormat, async t => {
    const f = await repoFixture(t, { objectFormat })
    const repo = await locateRepository(f.root)
    await initializeProject(repo, config, actor)
    const store = await GitProjectStore.open(repo), initial = await store.read()
    const body = '多字节材料\n原始反馈 '.repeat(200)
    for (let index = 0; index < 3; index++) {
      const envelope = createEnvelope('batch-' + index, '任务 ' + index)
      if (envelope.command.kind !== 'task.create') throw new Error('fixture')
      envelope.command.body = body
      assert.equal((await createLocalTask(store, envelope, actor)).ok, true)
    }
    const after = await store.read()
    assert.ok(f.git(['ls-tree', '-r', '--name-only', after.tip]).split('\n').length > 16)
    assert.equal(Object.keys(after.localTasks).length, 3)
    assert.ok(Object.values(after.localTasks).every(task => task.body === body))
    assert.deepEqual(await (await GitProjectStore.open(repo)).read(), after)
    assert.equal(f.git(['rev-parse', after.tip + ':config.json']), f.git(['rev-parse', initial.tip + ':config.json']))
  })
}

test('batched_metadata_rejects_an_oversized_individual_blob_before_parsing_it', async t => {
  const f = await repoFixture(t), repo = await locateRepository(f.root)
  await initializeProject(repo, config, actor)
  const store = await GitProjectStore.open(repo), before = await store.read()
  f.git(['switch', 'ov-taskflow'])
  f.write('project.json', JSON.stringify(before.project) + ' '.repeat(2 * 1024 * 1024))
  f.commit('ov-taskflow service v1 ' + before.project.writerId)
  f.git(['switch', 'main'])
  await assert.rejects(store.read(), /corrupt_metadata|git_output_limit/)
})

test('linked_worktree_shares_common_dir', async t => {
  const f = await repoFixture(t)
  const linked = f.root + '-linked'
  t.after(() => rmSync(linked, { recursive: true, force: true }))
  f.git(['worktree', 'add', '--detach', linked, 'HEAD'])
  const main = await locateRepository(f.root)
  const other = await locateRepository(linked)
  assert.equal(other.commonDir, main.commonDir)
  await initializeProject(main, config, actor)
  const after = await (await GitProjectStore.open(main)).read()
  const reopenedFromLinked = await (await GitProjectStore.open(other)).read()
  assert.equal(reopenedFromLinked.project.projectId, after.project.projectId)
  assert.notEqual(other.gitDir, main.gitDir)
})

test('checked_out_metadata_branch_refuses_write', async t => {
  const f = await repoFixture(t)
  const repo = await locateRepository(f.root)
  await initializeProject(repo, config, actor)
  const store = await GitProjectStore.open(repo)
  const before = await store.read()
  const linked = f.root + '-metadata'
  f.git(['worktree', 'add', linked, 'ov-taskflow'])
  t.after(() => rmSync(linked, { recursive: true, force: true }))
  await assert.rejects(store.transact(before.tip, () => {}), /metadata_branch_checked_out/)
  assert.equal(f.git(['rev-parse', 'ov-taskflow']), before.tip)
})

for (const mode of ['config', 'task-create']) test('two_process_writers_do_not_lose_updates_' + mode, async t => {
  const f = await repoFixture(t)
  const repo = await locateRepository(f.root)
  await initializeProject(repo, config, actor)
  const barrier = mkdtempSync(join(tmpdir(), 'taskflow-barrier-'))
  t.after(() => rmSync(barrier, { recursive: true, force: true }))
  const worker = fileURLToPath(new URL('./writer-fixture.ts', import.meta.url))
  const children = ['a', 'b'].map(id => startFileProcess(process.execPath, [worker, f.root, barrier, id, mode], resolve('.')))
  t.after(() => { for (const c of children) if (c.child.exitCode === null) c.child.kill() })
  await Promise.all(['a', 'b'].map(id => waitForFile(join(barrier, id + '.ready'))))
  const a = JSON.parse(readFileSync(join(barrier, 'a.ready'), 'utf8')) as { pid: number; tip: string }
  const b = JSON.parse(readFileSync(join(barrier, 'b.ready'), 'utf8')) as { pid: number; tip: string }
  assert.notEqual(a.pid, b.pid)
  assert.equal(a.tip, b.tip)
  t.diagnostic(JSON.stringify({ mode, barrierPids: [a.pid, b.pid], sharedTip: a.tip, bothAlive: children.every(c => c.child.exitCode === null) }))
  assert.ok(children.every(c => c.child.exitCode === null), 'both writers are alive at the shared-tip barrier')
  writeFileSync(join(barrier, 'go'), 'release both')
  const results = await Promise.all(children.map(c => c.result))
  for (const r of results) assert.equal(r.status, 0, r.stderr)
  const after = await (await GitProjectStore.open(repo)).read()
  if (mode === 'config') {
    assert.ok(results.some(r => r.stdout.includes('stale_version')), 'one stale CAS must be observed')
    t.diagnostic('CAS revalidation observed: ' + results.map(r => r.stdout.trim().replaceAll('\n', ', ')).join(' | '))
    assert.deepEqual(after.config.workflow.checks.map(c => c.id).sort(), ['a', 'b'])
  } else {
    assert.deepEqual(Object.values(after.localTasks).map(task => task.taskId).sort(), [1, 2])
    assert.deepEqual(Object.values(after.localTasks).map(task => task.title).sort(), ['writer-a', 'writer-b'])
    assert.equal(Object.keys(after.operations).length, 2)
    assert.equal(Object.keys(after.events).length, 2)
    assert.equal(Object.keys(after.requests).length, 2)
  }
  assert.equal(after.project.revision, 2)
})

test('init_ignores_legacy_ledger_and_refuses_missing_target', async t => {
  const f = await repoFixture(t)
  const legacyTip = f.git(['rev-parse', 'main'])
  f.git(['branch', 'taskflow-ledger'])
  const result = await initializeProject(await locateRepository(f.root), config, actor)
  assert.equal(result.initialized, true)
  assert.equal(f.git(['rev-parse', 'refs/heads/taskflow-ledger']), legacyTip, 'the old ledger ref is left untouched')
  assert.notEqual(f.git(['rev-parse', 'refs/heads/ov-taskflow']), legacyTip)
  const g = await repoFixture(t, { name: 'missing-target' })
  await assert.rejects(initializeProject(await locateRepository(g.root), { ...config, repository: { targetBranch: 'missing' } }, actor), /target/)
})

test('external_commit_refuses_writes', async t => {
  const f = await repoFixture(t)
  const repo = await locateRepository(f.root)
  await initializeProject(repo, config, actor)
  const store = await GitProjectStore.open(repo)
  const before = await store.read()
  f.git(['switch', 'ov-taskflow'])
  f.write('config.json', JSON.stringify({ ...config, schemaVersion: 999 }))
  const bad = f.commit('external edit')
  f.git(['switch', 'main'])
  await assert.rejects(store.transact(before.tip, () => {}), /external_metadata_change|invalid_config/)
  assert.equal(f.git(['rev-parse', 'ov-taskflow']), bad)
})

for (const corruption of ['unknown-schema', 'broken-json', 'future-writer']) {
  test('service_marked_' + corruption + '_refuses_read_and_write', async t => {
    const f = await repoFixture(t)
    const repo = await locateRepository(f.root)
    await initializeProject(repo, config, actor)
    const store = await GitProjectStore.open(repo), before = await store.read()
    f.git(['switch', 'ov-taskflow'])
    if (corruption === 'broken-json') f.write('project.json', '{broken')
    else if (corruption === 'future-writer') f.write('project.json', JSON.stringify({ ...before.project, writerProtocol: 999 }))
    else f.write('config.json', JSON.stringify({ ...config, schemaVersion: 999 }))
    const bad = f.commit('ov-taskflow service v1 ' + before.project.writerId)
    f.git(['switch', 'main'])
    await assert.rejects(store.read())
    await assert.rejects(store.transact(bad, () => {}))
    assert.equal(f.git(['rev-parse', 'ov-taskflow']), bad)
  })
}

test('update_ref_cas_preserves_uncooperative_winner', async t => {
  const f = await repoFixture(t)
  const repo = await locateRepository(f.root)
  await initializeProject(repo, config, actor)
  const store = await GitProjectStore.open(repo), before = await store.read()
  const tree = f.git(['rev-parse', 'ov-taskflow^{tree}'])
  const winner = f.git(['commit-tree', tree, '-p', before.tip, '-m', 'external winner'])
  await assert.rejects(store.transact(before.tip, draft => {
    draft.config.workflow.maxActiveTasks = 7
    f.git(['update-ref', 'refs/heads/ov-taskflow', winner, before.tip])
  }), /stale_version/)
  assert.equal(f.git(['rev-parse', 'ov-taskflow']), winner)
})

test('ledger_is_read_only_without_machine_owner', async t => {
  const f = await repoFixture(t), repo = await locateRepository(f.root)
  await initializeProject(repo, config, actor)
  rmSync(join(repo.commonDir, 'ov-taskflow', 'owner.json'))
  const store = await GitProjectStore.open(repo), snapshot = await store.read()
  await assert.rejects(store.transact(snapshot.tip, () => {}), /read-only/)
  assert.equal(f.git(['rev-parse', 'ov-taskflow']), snapshot.tip)
})

test('repository_paths_remain_distinct_on_case_sensitive_filesystems', async t => {
  const f = await repoFixture(t)
  mkdirSync(join(f.root, 'CaseProbe'))
  if (existsSync(join(f.root, 'caseprobe'))) { t.skip('host filesystem is case-insensitive; case-sensitive run remains required on Linux CI'); return }
  mkdirSync(join(f.root, 'caseprobe'))
  const { fileProcess } = await import('./process-fixture.ts')
  for (const name of ['CaseProbe', 'caseprobe']) assert.equal(fileProcess('git', ['init', '--quiet'], join(f.root, name)).status, 0)
  const upper = await locateRepository(join(f.root, 'CaseProbe'))
  const lower = await locateRepository(join(f.root, 'caseprobe'))
  assert.notEqual(upper.commonDir, lower.commonDir)
})

test('metadata_branch_guard_parses_git_231_porcelain_lines', () => {
  assert.ok('metadataBranchCheckedOut' in storage, 'line-based worktree guard must be available')
  const parse = storage.metadataBranchCheckedOut
  if (typeof parse !== 'function') throw new Error('expected worktree guard parser')
  const oid = 'a'.repeat(40)
  const attached = ['worktree opaque path with spaces', 'HEAD ' + oid, 'branch refs/heads/main', '']
  const otherRecords = ['worktree opaque bare', 'bare', '', 'worktree opaque detached', 'HEAD ' + oid, 'detached', 'locked branch refs/heads/ov-taskflow', 'prunable refs/heads/ov-taskflow', '']
  assert.equal(parse([...attached, ...otherRecords, ''].join('\r\n')), false)
  assert.equal(parse(['worktree opaque metadata', 'HEAD ' + oid, 'branch refs/heads/ov-taskflow', ''].join('\r\n')), true)
  assert.equal(parse(['worktree opaque extra', 'HEAD ' + oid, 'branch refs/heads/ov-taskflow-extra', ''].join('\n')), false)
  for (const output of ['', 'unknown output', 'worktree opaque\nHEAD ' + oid, 'worktree opaque\nbare\nunexpected field', 'worktree opaque\nHEAD not-an-oid\ndetached', 'worktree opaque\nHEAD ' + oid + '\nbranch refs/heads/main\0']) {
    assert.throws(() => parse(output), /worktree_porcelain_unparseable/)
  }
})

for (const targetBranch of ['missing-target', 'release']) {
  test('transact_refuses_target_branch_change_without_publishing_' + targetBranch, async t => {
    const f = await repoFixture(t), repo = await locateRepository(f.root)
    f.git(['branch', 'release'])
    await initializeProject(repo, config, actor)
    const store = await GitProjectStore.open(repo), before = await store.read()
    await assert.rejects(store.transact(before.tip, draft => { draft.config.repository.targetBranch = targetBranch }), /capability_missing:.*explicit retarget.*migration/)
    assert.equal(f.git(['rev-parse', 'refs/heads/ov-taskflow']), before.tip)
    assert.deepEqual(await store.read(), before)
    assert.deepEqual(await (await GitProjectStore.open(repo)).read(), before)
  })
}
