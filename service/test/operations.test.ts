import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { OperationJournal, supersedeStalePlanned } from '../src/engine/operations.ts'
import { decide } from '../src/domain/decisions.ts'
import { BusinessError } from '../src/domain/review.ts'
import type { ApplicationDeps, CommandEnvelope } from '../src/contracts/commands.ts'
import type { ExternalOutcome, Operation } from '../src/contracts/model.ts'
import { operationSchema } from '../src/contracts/model.ts'
import { digest } from '../src/domain/review.ts'
import { createApplication } from '../src/application/service.ts'
import { GitProjectStore, initializeProject } from '../src/infrastructure/git/store.ts'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { repoFixture, scenario, unwrap } from './helpers.ts'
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

test('prepare_refuses_a_transition_built_before_same_stamp_metadata_changed', async t => {
  const f = await journalFixture(t)
  await f.store.transact(f.before.tip, draft => {
    draft.workflows['task-1']!.paused = true
  })
  const concurrent = await f.store.read()
  assert.deepEqual(concurrent.workflows['task-1']!.stamp, f.envelope.expectedVersion)
  await assert.rejects(f.journal.prepare(f.envelope, f.transition, f.before.tip), /metadata changed after action planning/)
  assert.equal((await f.store.read()).tip, concurrent.tip)
  assert.equal((await f.store.read()).workflows['task-1']!.paused, true)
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

test('title_only_task_update_keeps_confirmed_receipt', async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  const receipt = await f.journal.runOperation(op.operationId, {
    execute: async () => {
      const snapshot = await f.store.read(), task = snapshot.localTasks['1']!, workflow = snapshot.workflows[task.taskKey]!
      unwrap(await f.app.execute({ schemaVersion: 1, requestId: 'title-only-update', expectedVersion: workflow.stamp, command: { kind: 'task.update', taskId: 1, title: '展示标题已改', body: null, acceptance: null, policy: null, target: null } }, actor))
      return outcome('confirmed', 'effect happened before title-only update')
    },
    inspect: async () => outcome('uncertain'),
  })
  assert.equal(receipt.status, 'confirmed')
  assert.equal((await f.journal.get(op.operationId)).state, 'confirmed')
  assert.deepEqual((await f.journal.get(op.operationId)).receipt, receipt)
})

test('body_change_after_effect_only_enters_history', async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  const receipt = await f.journal.runOperation(op.operationId, {
    execute: async () => {
      const snapshot = await f.store.read(), task = snapshot.localTasks['1']!, workflow = snapshot.workflows[task.taskKey]!
      unwrap(await f.app.execute({ schemaVersion: 1, requestId: 'body-change-update', expectedVersion: workflow.stamp, command: { kind: 'task.update', taskId: 1, title: null, body: '语义正文已改', acceptance: null, policy: null, target: null } }, actor))
      return outcome('confirmed', 'effect happened before semantic body update')
    },
    inspect: async () => outcome('uncertain'),
  })
  assert.equal(receipt.status, 'uncertain')
  const stored = await f.journal.get(op.operationId)
  assert.equal(stored.state, 'uncertain')
  assert.equal(stored.receipt, null)
  assert.equal(stored.history?.at(-1)?.stale, true)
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

test('moved_feedback_keeps_late_execution_only_in_history', async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  let effects = 0
  const result = await f.journal.runOperation(op.operationId, {
    execute: async () => {
      effects++
      const snapshot = await f.store.read()
      const workflow = snapshot.workflows['task-1']!
      unwrap(await f.app.execute({ schemaVersion: 1, requestId: 'feedback-during-execute', expectedVersion: workflow.stamp, command: { kind: 'feedback', taskId: 1, sourceRef: 'new-input', rawText: 'new execution requirements', targetRole: 'design' } }, actor))
      return outcome('confirmed', 'late execution after feedback')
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

test('stale_unstarted_run_terminalizes_superseded_intent_without_effect', async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  let effects = 0
  const executor = { execute: async () => { effects++; return outcome('confirmed') }, inspect: async () => outcome('uncertain') }
  const snapshot = await f.store.read()
  await f.store.transact(snapshot.tip, draft => { draft.config.workflow.maxRepairRounds++ })
  let result: ExternalOutcome | undefined
  await assert.doesNotReject(async () => { result = await f.journal.runOperation(op.operationId, executor) })
  assert.equal(result?.status, 'failed')
  const after = await f.journal.get(op.operationId)
  assert.equal(after.state, 'failed'); assert.equal(after.attempts, 0)
  assert.match(after.receipt!.evidence.detail, /superseded before execution.*no effect attempted/)
  assert.equal(after.history?.at(-1)?.stale, true)
  assert.deepEqual(after.frozenRequest, op.frozenRequest)
  assert.equal(effects, 0)
})

test('pre_execution_abort_persists_terminal_failed_receipt', async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  let effects = 0
  const abort = new AbortController(); abort.abort()
  const result = await f.journal.runOperation(op.operationId, { execute: async () => { effects++; return outcome('confirmed') }, inspect: async () => outcome('uncertain') }, abort.signal)
  assert.equal(result.status, 'failed')
  const after = await f.journal.get(op.operationId)
  assert.equal(after.state, 'failed'); assert.equal(after.attempts, 0)
  assert.deepEqual(after.receipt, result)
  assert.match(after.receipt!.evidence.detail, /no effect attempted/)
  assert.equal(effects, 0)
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

for (const kind of ['feedback', 'task.update'] as const) test('new_business_input_supersedes_unstarted_claim_' + kind, async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  const before = await f.store.read()
  const command = kind === 'feedback' ? { kind, taskId: 1, sourceRef: 'new-feedback', rawText: 'newest request', targetRole: 'design' as const } : { kind, taskId: 1, title: null, body: 'newest requirements', acceptance: null, target: null, policy: null }
  const data = unwrap<{ operationIds: string[] }>(await f.app.execute({ schemaVersion: 1, requestId: 'new-input-' + kind, expectedVersion: before.workflows['task-1']!.stamp, command }, actor))
  const after = await f.store.read(), old = after.operations[op.operationId]!
  assert.equal(old.state, 'failed'); assert.equal(old.attempts, 0)
  assert.match(old.receipt!.evidence.detail, /superseded before execution.*no effect attempted/)
  assert.equal(old.history?.at(-1)?.stale, true)
  assert.deepEqual(old.frozenRequest, op.frozenRequest)
  assert.equal(data.operationIds.length, 1); assert.notEqual(data.operationIds[0], op.operationId)
  assert.equal(after.operations[data.operationIds[0]!]!.state, 'planned')
  assert.deepEqual(after.operations[data.operationIds[0]!]!.stamp, after.workflows['task-1']!.stamp)
  assert.equal(f.repo.git(['rev-list', '--count', before.tip + '..' + after.tip]), '1')
})

test('advance_supersedes_config_stale_plan_before_filtering_new_action', async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  const snapshot = await f.store.read()
  await f.store.transact(snapshot.tip, draft => { draft.config.workflow.maxRepairRounds++ })
  const before = await f.store.read()
  const query = await f.app.query({ kind: 'status', taskId: 1, cursor: null, limit: 10 }, actor)
  assert.equal(query.projection?.nextActions.length, 1, 'read-only query exposes current action despite stale unstarted packet')
  assert.equal((await f.store.read()).tip, before.tip)
  const progress = await f.app.advance(1, actor)
  const after = await f.store.read()
  assert.equal(after.operations[op.operationId]!.state, 'failed')
  const active = Object.values(after.operations).filter(candidate => candidate.action && ['planned', 'in_flight', 'uncertain'].includes(candidate.state))
  assert.equal(active.length, 1); assert.notEqual(active[0]!.operationId, op.operationId)
  assert.equal(active[0]!.stamp.configRevision, after.project.configRevision)
  assert.equal(progress.waitingFor, 'harness_dispatch')
})

for (const drift of ['native_close', 'pause', 'merged_pr', 'target_move', 'stopped_conflict'] as const) test('confirmed_effect_survives_environment_drift_' + drift, async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  let effects = 0, inspections = 0
  const executor = {
    execute: async () => {
      effects++
      const snapshot = await f.store.read()
      if (drift === 'pause') unwrap(await f.app.execute({ schemaVersion: 1, requestId: 'pause-in-flight', expectedVersion: snapshot.workflows['task-1']!.stamp, command: { kind: 'control', taskId: 1, action: 'pause', reason: 'operator paused' } }, actor))
      else if (drift === 'target_move') { f.repo.write('new-base.txt', 'new base'); f.repo.commit('move target during effect') }
      else await f.store.transact(snapshot.tip, draft => {
        if (drift === 'native_close') draft.localTasks['1']!.nativeState = 'closed'
        if (drift === 'stopped_conflict') draft.workflows['task-1']!.blockers.push({ code: 'stopped', detail: 'operator stopped' }, { code: 'conflict', detail: 'environment conflict' })
        if (drift === 'merged_pr') draft.localPullRequests.pr = { localPullRequestId: 'pr', taskKey: 'task-1', backendRef: { ...draft.localTasks['1']!.backendRef, objectType: 'pr', nativeId: 'pr-1' }, sourceBranch: 'task/1', targetRef: 'refs/heads/main', head: f.repo.base, baseOid: f.repo.base, state: 'merged', createdAt: now, updatedAt: now }
      })
      return outcome('confirmed', 'verified effect despite environment drift')
    },
    inspect: async () => { inspections++; return outcome('confirmed') },
  }
  const result = await f.journal.runOperation(op.operationId, executor)
  assert.equal(result.status, 'confirmed')
  const after = await f.journal.get(op.operationId)
  assert.equal(after.state, 'confirmed'); assert.deepEqual(after.receipt, result)
  assert.equal(after.history?.at(-1)?.stale, false)
  const beforePoll = (await f.store.read()).tip
  await f.app.advance(1, actor); await f.app.advance(1, actor)
  assert.equal((await f.store.read()).tip, beforePoll)
  const query = await f.app.query({ kind: 'status', taskId: 1, cursor: null, limit: 10 }, actor)
  assert.notEqual(query.projection?.waitingFor, 'operation_uncertain')
  if (drift === 'target_move') {
    assert.equal(query.projection?.waitingFor, 'external')
    assert.ok(query.projection?.blockers.some(blocker => blocker.code === 'external_change'))
  }
  assert.equal(inspections, 0); assert.equal(effects, 1)
})

test('claim_cas_loser_inspects_without_second_effect', async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  let go!: () => void, bothReady!: () => void, effectReady!: () => void, finishEffect!: () => void
  const gate = new Promise<void>(resolve => { go = resolve }), ready = new Promise<void>(resolve => { bothReady = resolve })
  const effect = new Promise<void>(resolve => { effectReady = resolve }), finish = new Promise<void>(resolve => { finishEffect = resolve })
  const tips: string[] = []
  function racingStore(loser: boolean) {
    let initial = true
    return { read: async () => { const snapshot = await f.store.read(); if (initial) { initial = false; tips.push(snapshot.tip); if (tips.length === 2) bothReady(); await gate }; return snapshot }, transact: async <T>(tip: string, update: (draft: import('../src/contracts/backend.ts').ProjectSnapshot) => T) => { if (loser) await effect; return f.store.transact(tip, update) } }
  }
  let effects = 0, inspections = 0
  const executor = { execute: async () => { effects++; effectReady(); await finish; return outcome('confirmed') }, inspect: async () => { inspections++; return outcome('confirmed') } }
  const a = new OperationJournal({ ...f.deps, store: racingStore(false), actor }), b = new OperationJournal({ ...f.deps, store: racingStore(true), actor })
  const winner = a.runOperation(op.operationId, executor)
  const loser = b.runOperation(op.operationId, executor).catch(error => ({ status: 'rejected', error: String(error) }))
  await ready; assert.equal(tips[0], tips[1]); go()
  const result = await loser; finishEffect(); const confirmed = await winner
  assert.equal(result.status, 'confirmed'); assert.equal(confirmed.status, 'confirmed')
  assert.equal(effects, 1); assert.equal(inspections, 1)
  assert.equal((await f.journal.get(op.operationId)).attempts, 1)
})

for (const status of ['uncertain', 'pending'] as const) test('inconclusive_poll_keeps_metadata_tip_stable_' + status, async t => {
  let inspections = 0
  const f = await setup(t, { execute: async () => { throw new Error('must not resend') }, inspect: async () => { inspections++; return { ...outcome('uncertain', 'no new evidence'), evidence: { ...outcome('uncertain').evidence, detail: 'no new evidence', observedAt: inspections === 1 ? now : '2026-11-30T06:01:00Z' } } } })
  await seedInFlight(f, status === 'pending' ? outcome('pending') : null)
  await f.app.advance(1, actor)
  const before = await f.store.read()
  await f.app.advance(1, actor)
  const after = await f.store.read()
  assert.equal(inspections, 2)
  assert.equal(after.tip, before.tip)
  assert.deepEqual(after.operations, before.operations)
  assert.deepEqual(after.events, before.events)
})

test('committed_advance_returns_accepted_receipt_when_post_commit_reconcile_fails', async t => {
  const f = await setup(t), snapshot = await f.store.read()
  let committed = false
  const app = createApplication({ ...f.deps, store: { read: async () => { if (committed) throw new BusinessError('service_unavailable', 'post-commit unavailable'); return f.store.read() }, transact: async <T>(tip: string, update: (draft: import('../src/contracts/backend.ts').ProjectSnapshot) => T) => { const result = await f.store.transact(tip, update); committed = true; return result } } })
  const envelope: CommandEnvelope = { schemaVersion: 1, requestId: 'commit-before-failure', expectedVersion: snapshot.workflows['task-1']!.stamp, command: { kind: 'advance', taskId: 1 } }
  const result = await app.execute(envelope, actor)
  assert.equal(committed, true); assert.equal(result.ok, true)
  const data = unwrap<{ operationId: string; status: string }>(result)
  assert.equal(data.status, 'accepted')
  assert.equal((await f.store.read()).operations[data.operationId]!.completion, 'accepted')
  assert.deepEqual(await f.app.execute(envelope, actor), result)
})


test('advance_request_operation_records_accepted_completion', async t => {
  const f = await setup(t), snapshot = await f.store.read()
  const result = await f.app.execute({ schemaVersion: 1, requestId: 'accepted-operation', expectedVersion: snapshot.workflows['task-1']!.stamp, command: { kind: 'advance', taskId: 1 } }, actor)
  const data = unwrap<{ operationId: string }>(result)
  assert.equal((await f.store.read()).operations[data.operationId]!.completion, 'accepted')
})

test('frozen_request_mismatch_keeps_confirmed_evidence_in_history_only', async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  const result = await f.journal.runOperation(op.operationId, { execute: async () => {
    const snapshot = await f.store.read()
    await f.store.transact(snapshot.tip, draft => { draft.operations[op.operationId]!.frozenRequest = { unexpected: 'frozen input was modified' } })
    return outcome('confirmed')
  }, inspect: async () => outcome('uncertain') })
  assert.equal(result.status, 'uncertain')
  const after = await f.journal.get(op.operationId)
  assert.equal(after.state, 'uncertain'); assert.equal(after.receipt, null)
  assert.equal(after.history?.at(-1)?.stale, true)
})


for (const change of ['title', 'pause'] as const) test('strict_supersede_for_display_or_pause_preserves_semantic_counters_' + change, async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  const before = await f.store.read(), stamp = before.workflows['task-1']!.stamp
  const command = change === 'title' ? { kind: 'task.update' as const, taskId: 1, title: 'display-only change', body: null, acceptance: null, target: null, policy: null } : { kind: 'control' as const, taskId: 1, action: 'pause' as const, reason: 'pause before dispatch' }
  unwrap(await f.app.execute({ schemaVersion: 1, requestId: 'strict-' + change, expectedVersion: stamp, command }, actor))
  const after = await f.store.read(), old = after.operations[op.operationId]!
  assert.equal(old.state, 'failed'); assert.equal(old.attempts, 0)
  assert.match(old.receipt!.evidence.detail, /superseded before execution.*no effect attempted/)
  assert.equal(after.workflows['task-1']!.stamp.requirementsVersion, stamp.requirementsVersion)
  assert.equal(after.workflows['task-1']!.stamp.feedbackVersion, stamp.feedbackVersion)
  assert.equal(after.workflows['task-1']!.stamp.taskVersion, stamp.taskVersion + 1)
  assert.deepEqual(old.frozenRequest, op.frozenRequest)
  const active = Object.values(after.operations).filter(candidate => ['planned', 'in_flight', 'uncertain'].includes(candidate.state))
  assert.equal(active.length, change === 'title' ? 1 : 0)
})


test('claim_cas_after_config_change_supersedes_unstarted_instead_of_creating_uncertainty', async t => {
  const f = await journalFixture(t), [op] = await f.journal.prepare(f.envelope, f.transition)
  assert.ok(op)
  let inject = true, inspections = 0, effects = 0
  const journal = new OperationJournal({ ...f.deps, actor, store: {
    read: f.store.read.bind(f.store),
    transact: async <T>(tip: string, update: (draft: import('../src/contracts/backend.ts').ProjectSnapshot) => T) => {
      if (inject) { inject = false; const snapshot = await f.store.read(); await f.store.transact(snapshot.tip, draft => { draft.config.workflow.maxRepairRounds++ }) }
      return f.store.transact(tip, update)
    },
  } })
  const result = await journal.runOperation(op.operationId, { execute: async () => { effects++; return outcome('confirmed') }, inspect: async () => { inspections++; return outcome('uncertain') } })
  assert.equal(result.status, 'failed')
  assert.equal((await journal.get(op.operationId)).state, 'failed')
  assert.equal((await journal.get(op.operationId)).attempts, 0)
  assert.equal(inspections, 0); assert.equal(effects, 0)
})

test('supersede_stale_planned_keeps_uncertain_history_blocking', () => {
  const f = scenario()
  const w = f.snapshot.workflows['task-1']!
  const stale = { ...w.stamp, feedbackVersion: w.stamp.feedbackVersion + 100 }
  const target = { kind: 'task' as const, nativeRef: f.task.backendRef, branchRef: null }
  const action = { actionId: 'stale-check', kind: 'run_checks' as const, stamp: stale, payload: { taskId: 1, planId: 'checks', checkId: 'test' } }
  const base = { taskId: 1, taskKey: 'task-1', action, stamp: stale, target, owner: f.lead.principalId, createdAt: f.task.createdAt, updatedAt: f.task.updatedAt }
  f.snapshot.operations.clean = operationSchema.parse({ ...base, operationId: 'clean', requestDigest: digest('clean'), state: 'planned', attempts: 0, receipt: null, history: [] })
  f.snapshot.operations.unknown = operationSchema.parse({
    ...base,
    operationId: 'unknown',
    requestDigest: digest('unknown'),
    state: 'planned',
    attempts: 0,
    receipt: null,
    history: [{ outcome: { status: 'uncertain', evidence: { source: 'host', detail: 'inspection inconclusive; no effect proved', evidenceLevel: 'operator-attested', observedAt: f.task.createdAt } }, stale: false, recordedAt: f.task.createdAt }],
  })
  supersedeStalePlanned(f.snapshot, 1, { now: () => '2026-11-30T00:02:00Z' })
  assert.equal(f.snapshot.operations.clean!.state, 'failed')
  assert.match(String(f.snapshot.operations.clean!.receipt?.evidence.detail), /superseded before execution/)
  assert.equal(f.snapshot.operations.unknown!.state, 'planned', 'inconclusive history is not a no-effect proof')
  assert.equal(f.snapshot.operations.unknown!.receipt, null)
  assert.equal(f.snapshot.operations.unknown!.history?.length, 1)
})
