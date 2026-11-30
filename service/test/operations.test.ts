import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { OperationJournal } from '../src/engine/operations.ts'
import { decide } from '../src/domain/decisions.ts'
import { BusinessError } from '../src/domain/review.ts'
import type { ApplicationDeps, CommandEnvelope } from '../src/contracts/commands.ts'
import type { ExternalOutcome, Operation } from '../src/contracts/model.ts'
import { createApplication } from '../src/application/service.ts'
import { GitProjectStore, initializeProject } from '../src/infrastructure/git/store.ts'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { repoFixture, unwrap } from './helpers.ts'
import { actor, config, createEnvelope } from './local-fixture.ts'
import { startFileProcess, waitForFile } from './process-fixture.ts'

const now = '2026-11-30T06:00:00Z'
function outcome(status: ExternalOutcome['status'], detail = 'test evidence'): ExternalOutcome { return { status, evidence: { source: 'operator', detail, evidenceLevel: 'operator-attested', observedAt: now } } }
async function setup(t: TestContext, executor: unknown = null) {
  const repo = await repoFixture(t), identity = await locateRepository(repo.root)
  await initializeProject(identity, config, actor)
  const store = await GitProjectStore.open(identity)
  let n = 0
  const deps: ApplicationDeps = { store, backends: { get: () => { throw new Error('no backend effects') } }, workspace: null, executor, clock: { now: () => now }, ids: { next: prefix => prefix + '-' + ++n } }
  const app = createApplication(deps)
  unwrap(await app.execute(createEnvelope(), actor))
  return { repo, store, app, deps }
}
async function seedInFlight(f: Awaited<ReturnType<typeof setup>>, receipt: ExternalOutcome | null = null) {
  const snapshot = await f.store.read(), task = snapshot.localTasks['1']!
  const op: Operation = { operationId: 'lost-operation', requestDigest: 'a'.repeat(64), stamp: { ...snapshot.workflows[task.taskKey]!.stamp }, target: { kind: 'task', nativeRef: task.backendRef, branchRef: null }, state: 'in_flight', attempts: 1, receipt, owner: actor.principalId, createdAt: '2026-11-29T00:00:00Z', updatedAt: '2026-11-29T00:00:00Z' }
  await f.store.transact(snapshot.tip, draft => { draft.operations[op.operationId] = op })
  return op.operationId
}

test('lost_receipt_inspects_without_second_effect', async t => {
  let inspections = 0, executions = 0
  const f = await setup(t, { execute: async () => { executions++; return outcome('confirmed') }, inspect: async () => { inspections++; return outcome('uncertain', 'receipt not yet provable') } })
  await f.app.advance(1, actor)
  const id = Object.values((await f.store.read()).operations).find(op => op.action)?.operationId
  assert.ok(id, 'advance persists the packet before dispatch')
  const worker = fileURLToPath(new URL('./operation-process-fixture.ts', import.meta.url))
  const child = startFileProcess(process.execPath, [worker, f.repo.root, f.repo.root, 'effect', 'effect', id], resolve('.'))
  t.after(() => { if (child.child.exitCode === null) child.child.kill() })
  await waitForFile(join(f.repo.root, 'effect.ready'))
  writeFileSync(join(f.repo.root, 'go'), 'execute committed intent')
  await waitForFile(join(f.repo.root, 'effect-written'))
  assert.equal((await f.store.read()).operations[id]!.state, 'in_flight')
  assert.equal((await f.store.read()).operations[id]!.receipt, null)
  child.child.kill(); await child.result
  assert.equal(readFileSync(join(f.repo.root, 'effects'), 'utf8').trim().split('\n').length, 1)
  const reopened = createApplication({ ...f.deps, store: await GitProjectStore.open(await locateRepository(f.repo.root)) })
  const progress = await reopened.advance(1, actor)
  assert.equal(progress.waitingFor, 'operation_uncertain')
  assert.equal((await f.store.read()).operations[id]!.state, 'uncertain')
  assert.equal(inspections, 1)
  assert.equal(executions, 0)
  const before = (await f.store.read()).tip
  const query = await reopened.query({ kind: 'status', taskId: 1, cursor: null, limit: 10 }, actor)
  assert.equal(query.ok && query.projection.waitingFor, 'operation_uncertain')
  assert.deepEqual(query.projection?.nextActions, [])
  assert.equal((await f.store.read()).tip, before)
})

test('same_request_different_digest_rejected', async t => {
  const f = await setup(t), snapshot = await f.store.read()
  const envelope: CommandEnvelope = { schemaVersion: 1, requestId: 'advance-once', expectedVersion: snapshot.workflows['task-1']!.stamp, command: { kind: 'advance', taskId: 1 } }
  const first = await f.app.execute(envelope, actor)
  assert.equal(first.ok, true)
  const before = await f.store.read()
  const retry = await f.app.execute({ ...envelope, expectedVersion: { ...envelope.expectedVersion!, feedbackVersion: 33 } }, actor)
  assert.equal(retry.ok, false)
  if (!retry.ok) assert.equal(retry.error.code, 'request_digest_mismatch')
  assert.equal((await f.store.read()).tip, before.tip)
  assert.deepEqual(await f.app.execute(envelope, actor), first)
})

test('expired_lease_is_not_permission_to_resend', async t => {
  let executions = 0, inspections = 0
  const f = await setup(t, { execute: async () => { executions++; return outcome('confirmed') }, inspect: async () => { inspections++; return outcome('uncertain', 'old lease supplies no absence evidence') } })
  const id = await seedInFlight(f, outcome('pending', 'accepted yesterday; not completed'))
  const seeded = await f.store.read()
  await f.store.transact(seeded.tip, draft => { draft.operations[id]!.lease = { ownerInstanceId: 'old-instance', expiresAt: '2026-11-29T00:01:00Z' } })
  const before = (await f.store.read()).operations[id]!
  const progress = await f.app.advance(1, actor)
  assert.equal(progress.waitingFor, 'operation_uncertain')
  assert.equal(executions, 0)
  assert.equal(inspections, 1)
  const after = (await f.store.read()).operations[id]!
  assert.equal(after.operationId, before.operationId)
  assert.equal(after.requestDigest, before.requestDigest)
  assert.equal(after.attempts, 1)
  assert.equal(after.state, 'in_flight')
  assert.deepEqual(after.receipt, before.receipt)
})

test('stale_result_only_enters_history', async t => {
  let inspections = 0
  const f = await setup(t)
  const id = await seedInFlight(f)
  const original = (await f.store.read()).operations[id]!
  const app = createApplication({ ...f.deps, executor: {
    execute: async () => { throw new Error('must inspect') },
    inspect: async () => {
      inspections++
      const snapshot = await f.store.read()
      await f.store.transact(snapshot.tip, draft => { draft.config.workflow.maxRepairRounds++ })
      return outcome('confirmed', 'late receipt for previous config')
    },
  } })
  const progress = await app.advance(1, actor)
  assert.equal(inspections, 1)
  const after = await f.store.read(), op = after.operations[id]!
  assert.equal(op.state, 'uncertain')
  assert.equal(op.receipt, null)
  assert.deepEqual(op.stamp, original.stamp)
  assert.ok(Object.values(after.events).some(event => event.type === 'operation.stale_result'))
  assert.equal(progress.waitingFor, 'operation_uncertain')
  assert.deepEqual(progress.nextActions, [])
})
async function journalFixture(t: TestContext) {
  const f = await setup(t), before = await f.store.read()
  const envelope: CommandEnvelope = { schemaVersion: 1, requestId: 'prepare-feedback', expectedVersion: before.workflows['task-1']!.stamp, command: { kind: 'feedback', taskId: 1, sourceRef: 'frozen-source', rawText: 'frozen feedback', targetRole: 'design' } }
  const transition = decide(before, envelope, actor, { now, idSeed: 'test-transition' })
  const journal = new OperationJournal({ ...f.deps, actor })
  return { ...f, before, envelope, transition, journal }
}

test('prepare_commits_business_facts_events_and_frozen_action_in_one_commit', async t => {
  const f = await journalFixture(t)
  const ops = await f.journal.prepare(f.envelope, f.transition)
  assert.equal(ops.length, 1)
  const op = ops[0]!, after = await f.store.read()
  assert.equal(f.repo.git(['rev-list', '--count', f.before.tip + '..' + after.tip]), '1')
  assert.equal(after.workflows['task-1']!.stamp.feedbackVersion, 1)
  assert.ok(Object.values(after.events).some(event => event.type === 'feedback'))
  assert.equal(op.state, 'planned'); assert.equal(op.completion, 'accepted')
  assert.equal(op.attempts, 0); assert.equal(op.receipt, null)
  assert.deepEqual(op.action, f.transition.actions[0])
  assert.deepEqual(after.operations[op.operationId], op)
  assert.deepEqual(await f.journal.prepare(f.envelope, f.transition), ops)
  assert.equal((await f.store.read()).tip, after.tip)
  await assert.rejects(f.journal.prepare({ ...f.envelope, expectedVersion: { ...f.envelope.expectedVersion!, taskVersion: 333 } }, f.transition), /request_digest_mismatch/)
  const moved = await f.store.read()
  await f.store.transact(moved.tip, draft => { draft.config.workflow.maxRepairRounds++ })
  assert.deepEqual(await f.journal.prepare(f.envelope, f.transition), ops)
  assert.deepEqual((await f.store.read()).operations[op.operationId], op)
})

test('claim_reuse_replays_same_operation_for_each_request_without_rewriting_packet', async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  const snapshot = await f.store.read()
  const next = { ...f.envelope, requestId: 'another-claim', expectedVersion: snapshot.workflows['task-1']!.stamp }
  const transition = { entityChanges: [], events: [], actions: [{ ...op.action!, actionId: 'a-different-action-for-same-role' }] }
  assert.deepEqual(await f.journal.prepare(next, transition), [op])
  const beforeReplay = (await f.store.read()).tip
  assert.deepEqual(await f.journal.prepare(next, transition), [op])
  assert.equal((await f.store.read()).tip, beforeReplay)
  assert.equal(Object.values((await f.store.read()).operations).filter(candidate => candidate.action).length, 1)
})

test('confirmed_replay_has_one_effect_and_receipt_is_a_separate_commit', async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  const intentTip = (await f.store.read()).tip
  let effects = 0, inspections = 0, claimedTip = ''
  const executor = {
    execute: async (executing: Operation) => {
      effects++
      const persisted = await f.store.read(); claimedTip = persisted.tip
      assert.equal(persisted.operations[executing.operationId]!.state, 'in_flight')
      assert.notEqual(claimedTip, intentTip)
      await f.store.transact(persisted.tip, () => {})
      return outcome('confirmed', 'actual effect receipt')
    },
    inspect: async () => { inspections++; return outcome('confirmed') },
  }
  const receipt = await f.journal.runOperation(op.operationId, executor)
  assert.equal(receipt.status, 'confirmed')
  const confirmed = await f.journal.get(op.operationId), finalTip = (await f.store.read()).tip
  assert.equal(confirmed.completion, 'confirmed')
  assert.notEqual(finalTip, claimedTip)
  assert.deepEqual(await f.journal.runOperation(op.operationId, executor), receipt)
  assert.deepEqual(await f.journal.reconcileOperation(op.operationId, executor), receipt)
  assert.equal((await f.store.read()).tip, finalTip)
  assert.equal(effects, 1); assert.equal(inspections, 0)
  assert.notEqual((await f.app.advance(1, actor)).workflowPhase, 'delivered')
})

test('pending_uncertain_and_failed_outcomes_preserve_keys_and_never_resend', async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  let effects = 0, inspections = 0
  const executor = { execute: async () => { effects++; return outcome('pending') }, inspect: async () => { inspections++; return outcome('uncertain') } }
  await f.journal.runOperation(op.operationId, executor)
  await f.journal.runOperation(op.operationId, executor)
  assert.equal(effects, 1); assert.equal(inspections, 1)
  assert.equal((await f.journal.get(op.operationId)).state, 'in_flight')
  await f.journal.reconcileOperation(op.operationId, { ...executor, inspect: async () => outcome('failed', 'conclusive failure') })
  assert.equal((await f.journal.get(op.operationId)).state, 'failed')
  assert.equal((await f.journal.runOperation(op.operationId, executor)).status, 'failed')
  assert.equal(effects, 1)
})

test('moved_feedback_and_pause_prevent_start_and_late_execution_only_enters_history', async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  let effects = 0
  const result = await f.journal.runOperation(op.operationId, {
    execute: async () => {
      effects++
      const snapshot = await f.store.read()
      const workflow = snapshot.workflows['task-1']!
      unwrap(await f.app.execute({ schemaVersion: 1, requestId: 'pause-during-execute', expectedVersion: workflow.stamp, command: { kind: 'control', taskId: 1, action: 'pause', reason: 'stop new work' } }, actor))
      return outcome('confirmed', 'late execution after pause')
    },
    inspect: async () => { throw new Error('not used') },
  })
  assert.equal(result.status, 'uncertain')
  const after = await f.journal.get(op.operationId)
  assert.equal(after.state, 'uncertain'); assert.equal(after.receipt, null)
  assert.equal(after.history?.at(-1)?.stale, true)
  assert.deepEqual(after.frozenRequest, op.frozenRequest)
  assert.equal(effects, 1)
})

test('two_real_applications_at_file_barrier_create_one_non_terminal_claim', async t => {
  const f = await setup(t)
  const worker = fileURLToPath(new URL('./operation-process-fixture.ts', import.meta.url))
  const children = ['a', 'b'].map(id => startFileProcess(process.execPath, [worker, f.repo.root, f.repo.root, id, 'claim'], resolve('.')))
  t.after(() => { for (const child of children) if (child.child.exitCode === null) child.child.kill() })
  await Promise.all(['a', 'b'].map(id => waitForFile(join(f.repo.root, id + '.ready'))))
  const a = JSON.parse(readFileSync(join(f.repo.root, 'a.ready'), 'utf8')) as { pid: number; tip: string }
  const b = JSON.parse(readFileSync(join(f.repo.root, 'b.ready'), 'utf8')) as { pid: number; tip: string }
  assert.notEqual(a.pid, b.pid); assert.equal(a.tip, b.tip)
  assert.ok(children.every(child => child.child.exitCode === null))
  t.diagnostic(JSON.stringify({ applicationPids: [a.pid, b.pid], sharedTip: a.tip, liveAtBarrier: true }))
  writeFileSync(join(f.repo.root, 'go'), 'race two application instances')
  const results = await Promise.all(children.map(child => child.result))
  for (const result of results) assert.equal(result.status, 0, result.stdout + result.stderr)
  const after = await f.store.read(), claims = Object.values(after.operations).filter(op => op.claim && ['planned', 'in_flight', 'uncertain'].includes(op.state))
  assert.equal(claims.length, 1)
  assert.deepEqual(claims[0]!.claim, { actorId: actor.principalId, role: 'design', taskId: 1 })
  assert.equal(claims[0]!.attempts, 0)
  assert.equal((await f.app.advance(1, actor)).waitingFor, 'harness_dispatch')
})

test('advance_throws_business_errors_without_fabricated_phase', async t => {
  const f = await setup(t)
  await assert.rejects(f.app.advance(999, actor), error => error instanceof BusinessError && error.code === 'not_found')
  await assert.rejects(f.app.advance(1, { ...actor, role: 'review' }), error => error instanceof BusinessError && error.code === 'authorization_required')
  const snapshot = await f.store.read(); delete snapshot.workflows['task-1']
  const missing = createApplication({ ...f.deps, store: { ...f.store, read: async () => snapshot, transact: f.store.transact.bind(f.store) } })
  await assert.rejects(missing.advance(1, actor), error => error instanceof BusinessError && error.code === 'invalid_config')
  const busy = createApplication({ ...f.deps, store: { read: async () => { throw new Error('store_busy: another writer') }, transact: f.store.transact.bind(f.store) } })
  await assert.rejects(busy.advance(1, actor), error => error instanceof BusinessError && error.code === 'service_unavailable')
})


test('journal_request_result_replays_through_application_contract', async t => {
  const f = await journalFixture(t)
  await f.journal.prepare(f.envelope, f.transition)
  const { commandResultSchema } = await import('../src/contracts/commands.ts')
  const request = Object.values((await f.store.read()).requests).find(request => request.requestId === f.envelope.requestId)!
  assert.equal(commandResultSchema.safeParse(request.result).success, true)
  assert.equal((await f.app.execute(f.envelope, actor)).ok, true)
})

test('stale_start_and_cancelled_signal_do_not_call_executor', async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  let effects = 0
  const executor = { execute: async () => { effects++; return outcome('confirmed') }, inspect: async () => outcome('uncertain') }
  const abort = new AbortController(); abort.abort()
  assert.equal((await f.journal.runOperation(op.operationId, executor, abort.signal)).status, 'failed')
  assert.equal((await f.journal.get(op.operationId)).attempts, 0)
  const snapshot = await f.store.read()
  await f.store.transact(snapshot.tip, draft => { draft.config.workflow.maxRepairRounds++ })
  await assert.rejects(f.journal.runOperation(op.operationId, executor), /stale_version/)
  assert.equal(effects, 0)
  assert.equal((await f.journal.get(op.operationId)).state, 'planned')
})

test('executor_interruption_is_uncertain_and_inspection_failure_never_resends', async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  let effects = 0
  const executor = { execute: async () => { effects++; throw new Error('connection closed after send') }, inspect: async () => { throw new Error('offline') } }
  assert.equal((await f.journal.runOperation(op.operationId, executor)).status, 'uncertain')
  assert.equal((await f.journal.get(op.operationId)).state, 'uncertain')
  assert.equal((await f.journal.runOperation(op.operationId, executor)).status, 'uncertain')
  assert.equal((await f.journal.get(op.operationId)).attempts, 1)
  assert.equal(effects, 1)
})


test('unresolved_effect_blocks_new_role_intent_and_keeps_original_key', async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  await f.journal.runOperation(op.operationId, { execute: async () => outcome('pending'), inspect: async () => outcome('uncertain') })
  const snapshot = await f.store.read(), stamp = snapshot.workflows['task-1']!.stamp
  const next = { ...f.envelope, requestId: 'different-role-while-unknown', expectedVersion: stamp }
  const ops = await f.journal.prepare(next, { entityChanges: [], events: [], actions: [{ ...op.action!, actionId: 'different-role', payload: { taskId: 1, role: 'implement' } }] })
  assert.equal(ops[0]?.operationId, op.operationId)
  assert.equal(Object.values((await f.store.read()).operations).filter(candidate => ['planned', 'in_flight', 'uncertain'].includes(candidate.state)).length, 1)
})
