import test from 'node:test'
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import type { Command, CommandEnvelope } from '../src/contracts/commands.ts'
import { commandResultSchema, queryResultSchema } from '../src/contracts/commands.ts'
import { createApplication } from '../src/application/service.ts'
import { GitProjectStore, initializeProject } from '../src/infrastructure/git/store.ts'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { actor, config, createEnvelope } from './local-fixture.ts'
import { repoFixture, scenario, unwrap } from './helpers.ts'
import { projectQuery } from '../src/application/query.ts'

test('evidence_pages_preserve_version_markers_and_task_scope_without_mutations', () => {
  const f = scenario({ policy: { designRequired: true, reviewers: [{ id: 'behavior', focus: 'requirements' }, { id: 'quality', focus: 'code' }] } }), before = structuredClone(f.snapshot)
  const first = unwrap<{ items: { id: string; current: boolean }[]; cursor: string | null }>(projectQuery(f.snapshot, { kind: 'evidence', taskId: 1, section: 'reviews', cursor: null, limit: 1 }, f.lead))
  assert.equal(first.items.length, 1)
  assert.equal(first.items[0]!.current, true)
  assert.equal(first.cursor, '1')
  const next = unwrap<{ items: { id: string }[]; cursor: string | null }>(projectQuery(f.snapshot, { kind: 'evidence', taskId: 1, section: 'reviews', cursor: first.cursor, limit: 1 }, f.lead))
  assert.notEqual(next.items[0]!.id, first.items[0]!.id)
  assert.equal(next.cursor, null)
  const design = unwrap<{ items: { current: boolean }[] }>(projectQuery(f.snapshot, { kind: 'evidence', taskId: 1, section: 'designs', cursor: null, limit: 1 }, f.lead))
  assert.equal(design.items[0]!.current, true)
  const denied = projectQuery(f.snapshot, { kind: 'evidence', taskId: 1, section: 'checks', cursor: null, limit: 1 }, { ...f.implementer, scopes: ['task:2'] })
  assert.equal(denied.ok, false)
  if (!denied.ok) assert.equal(denied.error.code, 'authorization_required')
  assert.equal(projectQuery(f.snapshot, { kind: 'evidence', taskId: 1, section: 'checks', cursor: '-1', limit: 1 }, f.lead).ok, false)
  assert.deepEqual(f.snapshot, before)
})

async function setup(t: TestContext) {
  const repo = await repoFixture(t), identity = await locateRepository(repo.root)
  await initializeProject(identity, config, actor)
  const store = await GitProjectStore.open(identity)
  let id = 0
  const now = '2026-11-30T06:00:00Z'
  const app = createApplication({ store, clock: { now: () => now }, ids: { next: prefix => prefix + '-' + ++id }, backends: { get: () => { throw new Error('external backend must not execute') } }, workspace: null, executor: null })
  async function call(command: Command, requestId = 'request-' + ++id) {
    const snapshot = await store.read()
    const envelope: CommandEnvelope = { schemaVersion: 1, requestId, expectedVersion: command.kind === 'task.create' || command.kind === 'task.adopt' ? null : snapshot.workflows['task-1']!.stamp, command }
    return app.execute(envelope, actor)
  }
  return { repo, store, app, call, now }
}

test('task_listing_is_bounded_scoped_and_read_only_and_operation_lookup_checks_ownership', async t => {
  const f = await setup(t)
  const first = unwrap<{ operationId: string }>(await f.app.execute(createEnvelope('task-one', 'first'), actor))
  await f.app.execute(createEnvelope('task-two', 'second'), actor)
  const before = await f.store.read()
  const page = await f.app.query({ kind: 'tasks', cursor: null, limit: 1 }, actor)
  assert.ok(queryResultSchema.safeParse(page).success)
  const data = unwrap<{ items: { data: { taskId: number } }[]; cursor: string; omittedCount: number }>(page)
  assert.equal(data.items[0]!.data.taskId, 1)
  assert.equal(data.cursor, '1')
  assert.equal(data.omittedCount, 1)
  const second = unwrap<{ items: { data: { taskId: number } }[]; cursor: null }>(await f.app.query({ kind: 'tasks', cursor: data.cursor, limit: 1 }, actor))
  assert.equal(second.items[0]!.data.taskId, 2)
  assert.equal(second.cursor, null)
  const scoped = unwrap<{ items: { data: { taskId: number } }[] }>(await f.app.query({ kind: 'tasks', cursor: null, limit: 10 }, { ...actor, scopes: ['task:2'] }))
  assert.deepEqual(scoped.items.map(item => item.data.taskId), [2])
  assert.equal((await f.app.query({ kind: 'tasks', cursor: '01', limit: 1 }, actor)).ok, false)
  const operation = await f.app.query({ kind: 'operation', taskId: 1, operationId: first.operationId }, actor)
  assert.ok(queryResultSchema.safeParse(operation).success)
  assert.equal(unwrap<{ state: string }>(operation).state, 'confirmed')
  const wrongTask = await f.app.query({ kind: 'operation', taskId: 2, operationId: first.operationId }, actor)
  assert.equal(wrongTask.ok, false)
  if (!wrongTask.ok) assert.equal(wrongTask.error.code, 'not_found')
  const denied = await f.app.query({ kind: 'operation', taskId: 1, operationId: first.operationId }, { ...actor, scopes: ['task:2'] })
  assert.equal(denied.ok, false)
  if (!denied.ok) assert.equal(denied.error.code, 'authorization_required')
  const role = { ...actor, role: 'implement' as const, assignmentId: 'implementer-task-2', scopes: ['project:' + before.project.projectId, 'task:2'] }
  const roleTasks = unwrap<{ items: { data: { taskId: number } }[] }>(await f.app.query({ kind: 'tasks', cursor: null, limit: 10 }, role))
  assert.deepEqual(roleTasks.items.map(item => item.data.taskId), [2])
  for (const kind of ['status', 'events', 'artifacts', 'diff'] as const) {
    const query = kind === 'diff' ? { kind, taskId: 1, revisionId: null, cursor: null, limit: 1 } : { kind, taskId: 1, cursor: null, limit: 1 }
    const crossTask = await f.app.query(query, role)
    assert.equal(crossTask.ok, false)
    if (!crossTask.ok) assert.equal(crossTask.error.code, 'authorization_required')
  }
  assert.equal((await f.store.read()).tip, before.tip)
})

test('application_injects_clock_ids_and_commits_task_and_workflow_stamp_together', async t => {
  const f = await setup(t)
  const created = unwrap<{ taskId: number }>(await f.app.execute(createEnvelope(), actor))
  assert.equal(created.taskId, 1)
  const before = await f.store.read(), workflow = before.workflows['task-1']!
  assert.equal(before.localTasks['1']!.createdAt, f.now)
  assert.equal(workflow.updatedAt, f.now)
  assert.match(workflow.revisionId, /^workflow-\d+$/)
  assert.ok(Object.keys(before.events).every(id => /^event-\d+$/.test(id)))
  const result = await f.call({ kind: 'task.update', taskId: 1, title: null, body: 'changed requirements', acceptance: null, target: null, policy: null })
  assert.equal(result.ok, true)
  const after = await f.store.read()
  assert.equal(after.localTasks['1']!.taskVersion, 2)
  assert.equal(after.workflows['task-1']!.stamp.taskVersion, 2)
  assert.equal(after.workflows['task-1']!.stamp.requirementsVersion, 2)
  assert.equal(after.localTasks['1']!.updatedAt, f.now)
  assert.equal(after.workflows['task-1']!.updatedAt, f.now)
  assert.equal(f.repo.git(['rev-list', '--count', before.tip + '..' + after.tip]), '1')
  assert.equal(f.repo.git(['show', after.tip + ':tasks/1.json']).includes('changed requirements'), true)
  assert.equal(JSON.parse(f.repo.git(['show', after.tip + ':workflow/task-1/state.json'])).stamp.taskVersion, 2)
})

test('feedback_preserves_raw_whitespace_and_source_message_is_idempotent', async t => {
  const f = await setup(t)
  await f.app.execute(createEnvelope(), actor)
  const original = await f.store.read()
  const command = { kind: 'feedback' as const, taskId: 1, sourceRef: '__proto__', rawText: ' \n  exact feedback\t ', targetRole: 'implement' as const }
  assert.equal((await f.call(command)).ok, true)
  const before = await f.store.read()
  assert.equal(Object.values(before.workflows['task-1']!.feedback)[0]?.rawText, command.rawText)
  assert.equal((await f.call(command)).ok, true)
  const retry = await f.app.execute({ schemaVersion: 1, requestId: 'same-message-new-request', expectedVersion: original.workflows['task-1']!.stamp, command }, actor)
  assert.equal(retry.ok, true)
  assert.equal((await f.store.read()).tip, before.tip)
  const mismatch = await f.call({ ...command, rawText: 'different message' })
  assert.equal(mismatch.ok, false)
  if (!mismatch.ok) assert.equal(mismatch.error.code, 'request_digest_mismatch')
  const blank = await f.call({ ...command, sourceRef: 'other', rawText: ' \n ' })
  assert.equal(blank.ok, false)
  if (!blank.ok) assert.equal(blank.error.code, 'invalid_request')
  assert.equal((await f.store.read()).tip, before.tip)
})

test('query_pagination_is_bounded_and_does_not_write_tip', async t => {
  const f = await setup(t)
  await f.app.execute(createEnvelope(), actor)
  await f.call({ kind: 'feedback', taskId: 1, sourceRef: 'message-1', rawText: 'one', targetRole: 'implement' })
  await f.call({ kind: 'feedback', taskId: 1, sourceRef: 'message-2', rawText: 'two', targetRole: 'implement' })
  const before = await f.store.read()
  let cursor: string | null = null
  const ids: string[] = []
  do {
    const result = await f.app.query({ kind: 'events', taskId: 1, cursor, limit: 1 }, actor)
    const data: { items: { eventId: string }[]; cursor: string | null; omittedCount: number } = unwrap(result)
    assert.equal(data.items.length, 1)
    ids.push(data.items[0]!.eventId); cursor = data.cursor
    assert.equal(data.omittedCount, 3 - ids.length)
  } while (cursor !== null)
  assert.equal(new Set(ids).size, 3)
  const artifacts = unwrap<{ items: unknown[]; omittedCount: number }>(await f.app.query({ kind: 'artifacts', taskId: 1, cursor: null, limit: 1 }, actor))
  assert.deepEqual(artifacts.items, [])
  const invalid = await f.app.query({ kind: 'events', taskId: 1, cursor: 'constructor', limit: 1 }, actor)
  assert.equal(invalid.ok, false)
  if (!invalid.ok) assert.equal(invalid.error.code, 'invalid_request')
  assert.equal((await f.store.read()).tip, before.tip)
})

test('expected_business_rejections_are_results_and_unsupported_commands_name_capability', async t => {
  const f = await setup(t)
  await f.app.execute(createEnvelope('__proto__'), actor)
  const before = await f.store.read()
  // B3 executes version-bound checks, so check.run is a supported command now. Without a current
  // delivery the same envelope is a normal business rejection, not a missing local capability.
  const unsupported = await f.call({ kind: 'check.run', taskId: 1, revisionId: 'r', planId: 'p', checkId: null, attemptId: null })
  assert.equal(unsupported.ok, false)
  if (!unsupported.ok) { assert.equal(unsupported.error.code, 'stale_version'); assert.doesNotMatch(unsupported.error.message, /capability_missing/) }
  const denied = await f.app.execute(createEnvelope('denied'), { ...actor, role: 'review' })
  assert.equal(denied.ok, false)
  if (!denied.ok) assert.equal(denied.error.code, 'authorization_required')
  const command: CommandEnvelope = { schemaVersion: 1, requestId: 'stale', expectedVersion: { ...before.workflows['task-1']!.stamp, feedbackVersion: 99 }, command: { kind: 'feedback', taskId: 1, sourceRef: 'm', rawText: 'feedback', targetRole: 'implement' } }
  const stale = await f.app.execute(command, actor)
  assert.equal(stale.ok, false)
  if (!stale.ok) assert.equal(stale.error.code, 'stale_version')
  const unknown = await f.app.execute({ ...command, command: { kind: 'set.status', taskId: 1, status: 'ready' } } as unknown as CommandEnvelope, actor)
  assert.equal(unknown.ok, false)
  if (!unknown.ok) { assert.equal(unknown.error.code, 'capability_missing'); assert.match(unknown.error.message, /set\.status/) }
  for (const result of [unsupported, denied, stale, unknown]) assert.ok(commandResultSchema.safeParse(result).success)
  assert.equal((await f.store.read()).tip, before.tip)
})

test('advance_transacts_for_missing_packets_and_rejects_non_coordinator', async t => {
  const f = await setup(t)
  await f.app.execute(createEnvelope(), actor)
  const before = await f.store.read()
  const progress = await f.app.advance(1, actor)
  const after = await f.store.read()
  assert.notEqual(after.tip, before.tip)
  assert.equal(Object.values(after.operations).filter(op => op.action?.kind === 'dispatch_assignment' && op.state === 'planned').length, 1)
  assert.equal(progress.waitingFor, 'harness_dispatch')
  const { BusinessError } = await import('../src/domain/review.ts')
  await assert.rejects(f.app.advance(1, { ...actor, role: 'review' }), error => error instanceof BusinessError && error.code === 'authorization_required')
})

test('advance_keeps_check_execution_capability_gate_without_fabricating_phase', async () => {
  const f = scenario()
  f.snapshot.workflows['task-1']!.checkAttempts = {}
  const app = createApplication({ store: { read: async () => structuredClone(f.snapshot), transact: async () => { throw new Error('checks require a later executor') } }, clock: { now: () => f.task.createdAt }, ids: { next: prefix => prefix }, backends: { get: () => { throw new Error('no execution') } }, workspace: null, executor: null })
  const progress = await app.advance(1, f.lead)
  assert.equal(progress.workflowPhase, 'checks'); assert.equal(progress.waitingFor, 'external')
  assert.ok(progress.blockers.some(blocker => blocker.code === 'capability_missing'))
  assert.deepEqual(progress.nextActions, [])
})

test('advance_merge_pending_preserves_user_decision_wait', async () => {
  const f = scenario({ policy: { acceptanceRequired: false } })
  const app = createApplication({ store: { read: async () => structuredClone(f.snapshot), transact: async () => { throw new Error('user decision is required first') } }, clock: { now: () => f.task.createdAt }, ids: { next: prefix => prefix }, backends: { get: () => { throw new Error('no execution') } }, workspace: null, executor: null })
  const progress = await app.advance(1, f.lead)
  assert.equal(progress.workflowPhase, 'merge_pending')
  assert.equal(progress.waitingFor, 'user_decision')
  assert.ok(!progress.blockers.some(blocker => blocker.code === 'capability_missing'))
})

test('task_create_freezes_supplied_acceptance_plan_in_same_commit', async t => {
  const f = await setup(t), before = await f.store.read(), envelope = createEnvelope('with-acceptance-plan')
  if (envelope.command.kind !== 'task.create') throw new Error('fixture')
  const acceptance = { kind: 'cli' as const, deliverableEvidence: 'reproducible CLI output', demoCommand: 'node demo.mjs', environment: 'Node 24', checklist: ['prints expected output'] }
  envelope.command.acceptance = acceptance
  assert.equal((await f.app.execute(envelope, actor)).ok, true)
  const after = await f.store.read(), task = after.localTasks['1']!, workflow = after.workflows['task-1']!
  assert.ok(task.acceptancePlanId)
  assert.match(task.acceptancePlanId, /^acceptance-plan-\d+$/)
  assert.deepEqual(workflow.acceptancePlans[task.acceptancePlanId], { ...acceptance, planId: task.acceptancePlanId, taskKey: task.taskKey, frozenAt: f.now })
  assert.equal(f.repo.git(['rev-list', '--count', before.tip + '..' + after.tip]), '1')
  const storedTask = JSON.parse(f.repo.git(['show', after.tip + ':tasks/1.json']))
  const storedWorkflow = JSON.parse(f.repo.git(['show', after.tip + ':workflow/task-1/state.json']))
  assert.equal(storedTask.acceptancePlanId, task.acceptancePlanId)
  assert.deepEqual(storedWorkflow.acceptancePlans[task.acceptancePlanId], workflow.acceptancePlans[task.acceptancePlanId])
})

test('context_query_returns_current_bound_assignment_and_refuses_mismatch', async () => {
  const f = scenario(), before = structuredClone(f.snapshot)
  const app = createApplication({ store: { read: async () => structuredClone(f.snapshot), transact: async () => { throw new Error('context must not transact') } }, clock: { now: () => f.task.createdAt }, ids: { next: prefix => prefix }, backends: { get: () => { throw new Error('context must not execute') } }, workspace: null, executor: null })
  const assignmentId = f.reviewer.assignmentId!
  const result = await app.query({ kind: 'context', taskId: 1, assignmentId }, f.reviewer)
  const context = unwrap<{ assignment: unknown; stamp: unknown }>(result)
  assert.deepEqual(context.assignment, f.facts.workflow.assignments[assignmentId])
  assert.deepEqual(context.stamp, f.facts.workflow.stamp)
  const mismatch = await app.query({ kind: 'context', taskId: 1, assignmentId: 'implement' }, f.reviewer)
  assert.equal(mismatch.ok, false)
  if (!mismatch.ok) assert.equal(mismatch.error.code, 'authorization_required')
  assert.deepEqual(f.snapshot, before)
})

test('oversized_application_input_returns_invalid_request_without_publishing', async t => {
  const f = await setup(t), before = await f.store.read(), envelope = createEnvelope('oversized-app')
  if (envelope.command.kind !== 'task.create') throw new Error('fixture')
  envelope.command.body = 'x'.repeat(2 * 1024 * 1024)
  const result = await f.app.execute(envelope, actor)
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.error.code, 'invalid_request')
  assert.equal((await f.store.read()).tip, before.tip)
})

test('request_replay_is_stable_and_infrastructure_errors_still_throw', async t => {
  const f = await setup(t), envelope = createEnvelope('__proto__')
  const first = await f.app.execute(envelope, actor), before = await f.store.read()
  assert.deepEqual(await f.app.execute(envelope, actor), first)
  assert.equal((await f.store.read()).tip, before.tip)
  const different = await f.app.execute(createEnvelope('__proto__', 'different'), actor)
  assert.equal(different.ok, false)
  if (!different.ok) assert.equal(different.error.code, 'request_digest_mismatch')
  const broken = createApplication({ store: { read: async () => { throw new Error('disk unavailable') }, transact: f.store.transact.bind(f.store) }, clock: { now: () => f.now }, ids: { next: prefix => prefix }, backends: { get: () => { throw new Error('unused') } }, workspace: null, executor: null })
  await assert.rejects(broken.execute(createEnvelope(), actor), /disk unavailable/)
})
