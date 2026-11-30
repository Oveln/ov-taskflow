import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { repoFixture, unwrap } from './helpers.ts'
import { fileProcess } from './process-fixture.ts'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { GitProjectStore, initializeProject } from '../src/infrastructure/git/store.ts'
import { createLocalTask } from '../src/backends/local/index.ts'
import { acceptHandover, exportHandover, recoverHandover } from '../src/migration/handover.ts'
import type { HandoverReceipt } from '../src/migration/handover.ts'
import type { Operation } from '../src/contracts/model.ts'
import { actor, config, createEnvelope } from './local-fixture.ts'

const METADATA_REF = 'refs/heads/ov-taskflow'
const now = '2026-11-30T00:00:00Z'

function git(cwd: string, argv: string[]): string {
  const result = fileProcess('git', argv, cwd)
  if (result.status !== 0) throw new Error('git ' + argv.join(' ') + ' failed: ' + result.stderr)
  return result.stdout
}

async function initialized(t: TestContext, name = 'handover') {
  const f = await repoFixture(t, { name })
  const repo = await locateRepository(f.root)
  await initializeProject(repo, config, actor)
  const store = await GitProjectStore.open(repo)
  unwrap(await createLocalTask(store, createEnvelope('req-1', 'ledger task'), actor))
  return { f, repo, store }
}

async function seedUnknown(store: GitProjectStore, operationId = 'unknown-operation'): Promise<string> {
  const snapshot = await store.read(), task = snapshot.localTasks['1']!
  const op: Operation = {
    operationId,
    requestDigest: 'a'.repeat(64),
    requestId: 'lost-request',
    taskId: task.taskId,
    taskKey: task.taskKey,
    stamp: { ...snapshot.workflows[task.taskKey]!.stamp },
    target: { kind: 'task', nativeRef: task.backendRef, branchRef: null },
    state: 'uncertain',
    attempts: 1,
    receipt: null,
    owner: actor.principalId,
    createdAt: now,
    updatedAt: now,
  }
  await store.transact(snapshot.tip, draft => { draft.operations[operationId] = op })
  return operationId
}

async function seedExternalEffect(store: GitProjectStore, operationId = 'external-operation'): Promise<string> {
  const snapshot = await store.read(), task = snapshot.localTasks['1']!
  const op: Operation = {
    operationId,
    requestDigest: 'b'.repeat(64),
    requestId: 'external-request',
    taskId: task.taskId,
    taskKey: task.taskKey,
    stamp: { ...snapshot.workflows[task.taskKey]!.stamp },
    target: { kind: 'task', nativeRef: { type: 'github', instance: 'github.com', project: 'acme/repo', objectType: 'issue', nativeId: '12' }, branchRef: null },
    state: 'confirmed',
    attempts: 1,
    receipt: { status: 'confirmed', evidence: { source: 'native', detail: 'remote issue created', evidenceLevel: 'host-verified', observedAt: now } },
    owner: actor.principalId,
    createdAt: now,
    updatedAt: now,
  }
  await store.transact(snapshot.tip, draft => { draft.operations[operationId] = op })
  return operationId
}

/**
 * A fresh clone for handover purposes: same objects and refs, its own common-dir and no local
 * writer identity. The host sandbox denies git's local transport pipes, so the copy is explicit.
 */
function cloneRepository(t: TestContext, sourceRoot: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'taskflow-handover-clone-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = join(parent, 'repo')
  cpSync(sourceRoot, root, { recursive: true })
  const local = join(root, '.git', 'ov-taskflow')
  rmSync(join(local, 'owner.json'), { force: true })
  rmSync(join(local, 'handover.json'), { force: true })
  return root
}

function ownerFile(repo: Awaited<ReturnType<typeof locateRepository>>): string {
  return join(repo.commonDir, 'ov-taskflow', 'owner.json')
}

test('handover_manifest_freezes_final_tip_and_unknown_operations', async t => {
  const { repo, store } = await initialized(t)
  const unknown = await seedUnknown(store)
  const before = await store.read()
  const manifest = await exportHandover(repo)
  assert.equal(manifest.finalTip, before.tip)
  assert.equal(manifest.refs[METADATA_REF], before.tip)
  assert.equal(manifest.owner, before.project.writerId)
  assert.ok(manifest.uncertainOperations.includes(unknown), 'every uncertain operation is carried in the manifest')
  assert.ok(manifest.operations.some(operation => operation.operationId === unknown && operation.state === 'uncertain'))
  assert.ok(manifest.uncertainOperations.every(id => manifest.operations.some(operation => operation.operationId === id)))

  // Export freezes the tip at export time; later commits are not part of this manifest.
  unwrap(await createLocalTask(store, createEnvelope('req-2', 'later task'), actor))
  const after = await store.read()
  assert.notEqual(after.tip, before.tip)
  assert.equal(manifest.finalTip, before.tip)
  assert.equal(manifest.refs[METADATA_REF], before.tip)
  assert.ok(!manifest.history.includes(after.tip))
})

test('history_revisions_and_artifacts_survive_handover', async t => {
  const { f, store } = await initialized(t)
  unwrap(await createLocalTask(store, createEnvelope('req-2', 'second ledger task'), actor))
  const finalTip = (await store.read()).tip
  const manifest = await exportHandover(await locateRepository(f.root))
  assert.ok(manifest.history.length >= 3, 'metadata commits stay in the exported chain')
  assert.equal(manifest.history[0], finalTip)
  assert.ok(manifest.requiredArtifacts.length >= 3)
  assert.equal(new Set(manifest.requiredArtifacts.map(artifact => artifact.path)).size, manifest.requiredArtifacts.length)

  const cloned = cloneRepository(t, f.root)
  const cloneRepo = await locateRepository(cloned)
  const sourceTask = f.git(['show', finalTip + ':tasks/1.json'])
  const receipt = await acceptHandover(cloneRepo, manifest)
  assert.equal(receipt.status, 'accepted')
  assert.equal(receipt.finalTip, finalTip)
  assert.equal(git(cloned, ['rev-parse', receipt.handoverTip + '^']), finalTip)

  for (const artifact of manifest.requiredArtifacts) {
    assert.equal(git(cloned, ['rev-parse', finalTip + ':' + artifact.path]), artifact.hash)
    assert.equal(git(cloned, ['cat-file', '-s', artifact.hash]), String(artifact.bytes))
  }
  assert.equal(git(cloned, ['show', finalTip + ':tasks/1.json']), sourceTask)
  assert.equal(git(cloned, ['rev-list', '--count', finalTip]), String(manifest.history.length))

  // Acceptance enables exactly one new writer, and the frozen final tip stays an ancestor.
  const cloneStore = await GitProjectStore.open(cloneRepo)
  unwrap(await createLocalTask(cloneStore, createEnvelope('req-3', 'after handover'), actor))
  assert.equal(git(cloned, ['merge-base', '--is-ancestor', finalTip, METADATA_REF]), '')
  assert.equal(git(cloned, ['show', finalTip + ':tasks/1.json']), sourceTask)
})

test('stale_clone_cannot_take_over_without_final_tip', async t => {
  const { f, store } = await initialized(t)
  const staleTip = (await store.read()).tip
  unwrap(await createLocalTask(store, createEnvelope('req-2', 'final task'), actor))
  const manifest = await exportHandover(await locateRepository(f.root))
  assert.notEqual(manifest.finalTip, staleTip)

  const cloned = cloneRepository(t, f.root)
  git(cloned, ['update-ref', METADATA_REF, staleTip])
  const cloneRepo = await locateRepository(cloned)

  await assert.rejects(acceptHandover(cloneRepo, manifest), /final_ledger_required/)
  assert.equal(existsSync(ownerFile(cloneRepo)), false, 'a refused takeover must not claim the writer identity')
  assert.equal(git(cloned, ['rev-parse', METADATA_REF]), staleTip)

  const cloneStore = await GitProjectStore.open(cloneRepo)
  assert.equal((await cloneStore.read()).tip, staleTip, 'the stale clone stays readable')
  await assert.rejects(createLocalTask(cloneStore, createEnvelope('req-3', 'blocked write'), actor), /authorization_required/)
})

test('handover_cas_owner_and_refuses_partial_manifest', async t => {
  const { f, store } = await initialized(t)
  const manifest = await exportHandover(await locateRepository(f.root))
  assert.ok(manifest.operations.length >= 1)
  const cloned = cloneRepository(t, f.root)
  const cloneRepo = await locateRepository(cloned)

  const missingOperation = structuredClone(manifest)
  missingOperation.operations = missingOperation.operations.slice(1)
  await assert.rejects(acceptHandover(cloneRepo, missingOperation), /final_ledger_required/)
  const missingArtifact = structuredClone(manifest)
  missingArtifact.requiredArtifacts = missingArtifact.requiredArtifacts.slice(1)
  await assert.rejects(acceptHandover(cloneRepo, missingArtifact), /final_ledger_required/)
  assert.equal(existsSync(ownerFile(cloneRepo)), false)
  assert.equal(git(cloned, ['rev-parse', METADATA_REF]), manifest.finalTip)

  const receipt = await acceptHandover(cloneRepo, manifest)
  assert.equal(receipt.status, 'accepted')
  assert.equal(receipt.previousOwner, manifest.owner)
  assert.notEqual(receipt.owner, manifest.owner)
  assert.equal(git(cloned, ['rev-parse', METADATA_REF]), receipt.handoverTip)
  assert.equal(git(cloned, ['rev-parse', receipt.handoverTip + '^']), manifest.finalTip)
  assert.deepEqual(JSON.parse(readFileSync(ownerFile(cloneRepo), 'utf8')), { writerId: receipt.owner })

  const cloneStore = await GitProjectStore.open(cloneRepo)
  assert.equal((await cloneStore.read()).project.writerId, receipt.owner)
  unwrap(await createLocalTask(cloneStore, createEnvelope('req-3', 'owned by new writer'), actor))
  const ownedTip = (await cloneStore.read()).tip

  // CAS: replaying the old manifest after the owner moved cannot reset the ledger to finalTip.
  await assert.rejects(acceptHandover(cloneRepo, manifest), /final_ledger_required|handover_/)
  assert.equal(git(cloned, ['rev-parse', METADATA_REF]), ownedTip)
  assert.deepEqual(JSON.parse(readFileSync(ownerFile(cloneRepo), 'utf8')), { writerId: receipt.owner })
  assert.equal(store.repository.worktree !== cloneRepo.worktree, true)
})

test('rollback_after_external_effect_needs_reconciliation', async t => {
  const { rollbackHandover } = await import('../src/migration/handover.ts')
  const { f, repo, store } = await initialized(t)
  const external = await seedExternalEffect(store)
  const manifest = await exportHandover(repo)
  assert.ok(manifest.uncertainOperations.length === 0)
  const cloned = cloneRepository(t, f.root)
  const cloneRepo = await locateRepository(cloned)
  const receipt: HandoverReceipt = await acceptHandover(cloneRepo, manifest)
  const beforeRef = git(cloned, ['rev-parse', METADATA_REF])
  const beforeOwner = readFileSync(ownerFile(cloneRepo), 'utf8')

  const refused = await rollbackHandover(cloneRepo, receipt)
  assert.equal(refused.status, 'needs_reconciliation')
  assert.ok(refused.externalEffects.includes(external))
  assert.match(refused.message, /not undone|reconcil/i)
  assert.equal(git(cloned, ['rev-parse', METADATA_REF]), beforeRef)
  assert.equal(readFileSync(ownerFile(cloneRepo), 'utf8'), beforeOwner)

  // A ledger with no external effect can release ownership back to the frozen final tip.
  const clean = await initialized(t, 'handover-clean')
  const cleanManifest = await exportHandover(clean.repo)
  const cleanClone = cloneRepository(t, clean.f.root)
  const cleanRepo = await locateRepository(cleanClone)
  const cleanReceipt = await acceptHandover(cleanRepo, cleanManifest)
  const rolled = await rollbackHandover(cleanRepo, cleanReceipt)
  assert.equal(rolled.status, 'rolled_back')
  assert.deepEqual(rolled.externalEffects, [])
  assert.equal(git(cleanClone, ['rev-parse', METADATA_REF]), cleanManifest.finalTip)
  assert.equal(existsSync(ownerFile(cleanRepo)), false)
})

test('recover_reports_read_only_until_a_final_ledger_is_accepted', async t => {
  const { f, repo } = await initialized(t)
  const ready = await recoverHandover(repo)
  assert.equal(ready.status, 'ready')
  assert.equal(ready.readOnly, false)

  const cloned = cloneRepository(t, f.root)
  const cloneRepo = await locateRepository(cloned)
  const pending = await recoverHandover(cloneRepo)
  assert.equal(pending.status, 'final_ledger_required')
  assert.equal(pending.readOnly, true)
})
