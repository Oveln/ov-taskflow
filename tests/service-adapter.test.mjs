import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createServiceAdapter, hasServiceLedger } from '../adapters/dsh/client.js'
import { main } from '../service/dist/src/cli/main.js'
import { locateRepository } from '../service/dist/src/infrastructure/git/repository.js'
import { startService } from '../service/dist/src/server/lifecycle.js'
import { fixture } from './helpers.mjs'

test('DSH coordinator forwards the canonical envelope and never falls back to the legacy ledger', async t => {
  const f = fixture(t)
  const coordinator = { session: { id: 'fixture-coordinator' } }
  const adapter = createServiceAdapter({ isCoordinator: actor => actor === coordinator })
  const request = { kind: 'command', envelope: {
    schemaVersion: 1, requestId: 'dsh-create', expectedVersion: null,
    command: { kind: 'task.create', title: 'DSH service fixture', body: '', target: null, acceptance: null, policy: null },
  } }
  assert.equal(await hasServiceLedger(f.root), false)
  await assert.rejects(() => adapter.call(f.root, coordinator, request))
  assert.equal(await hasServiceLedger(f.root), false)
  const io = { out() {}, err(message) { assert.fail(message) } }
  assert.equal(await main(['init', '--repo', f.root], io), 0)
  assert.equal(await hasServiceLedger(f.root), true)
  await assert.rejects(() => adapter.call(f.root, coordinator, request))
  assert.equal(f.git('for-each-ref', '--format=%(refname)', 'refs/heads/taskflow-ledger'), '')
  const service = await startService({ repository: await locateRepository(f.root) })
  try {
    await assert.rejects(() => adapter.call(f.root, { session: { id: coordinator.session.id } }, request), /coordinator/)
    await assert.rejects(() => adapter.call(f.root, coordinator, {
      kind: 'command', envelope: { command: { kind: 'assignment.transition', action: 'ack' } },
    }), /session bridge/)
    const created = await adapter.call(f.root, coordinator, request)
    assert.equal(created.ok, true)
    assert.equal(created.data.taskId, 1)
    assert.deepEqual(await adapter.call(f.root, coordinator, request), created)
    const status = await adapter.call(f.root, coordinator, { kind: 'query', query: { kind: 'status', taskId: 1, cursor: null, limit: 1 } })
    assert.equal(status.data.title, request.envelope.command.title)
    const board = await adapter.call(f.root, coordinator, { kind: 'board' })
    assert.match(board.url, /^http:\/\/127\.0\.0\.1:\d+\/#ticket=[0-9a-f]{64}$/)
    assert.equal(f.git('for-each-ref', '--format=%(refname)', 'refs/heads/taskflow-ledger'), '')
  } finally {
    await service.stop()
  }
})

test('DSH implementation feedback resumes the original child and reconciles a lost relay once', async t => {
  const f = fixture(t)
  const coordinator = { session: { id: 'fixture-coordinator' } }
  const workflowPath = join(f.root, 'taskflow-fixture.json')
  await writeFile(workflowPath, JSON.stringify({
    designRequired: false, reviewers: [{ id: 'behavior', focus: 'fixture' }], checks: [],
    acceptanceRequired: false, maxActiveTasks: 1, maxRepairRounds: 2, minimumDecisionEvidence: 'operator-attested',
  }))
  const io = { out() {}, err(message) { assert.fail(message) } }
  assert.equal(await main(['init', '--repo', f.root, '--workflow-config', workflowPath], io), 0)
  const service = await startService({ repository: await locateRepository(f.root) })
  let child
  let delivered
  let visible = false
  let relays = 0
  let contextAfterRelay
  const ack = (context, label) => adapter.call(context.workspacePath, child, { kind: 'command', envelope: {
    schemaVersion: 1, requestId: label, expectedVersion: context.stamp,
    command: { kind: 'assignment.transition', action: 'ack' },
  } })
  const adapter = createServiceAdapter({
    isCoordinator: actor => actor === coordinator,
    prepareRole: async () => ({}),
    startRole: async ({ childId, context }) => {
      child = { session: { id: childId } }
      assert.equal((await ack(context, 'feedback-first-ack')).ok, true)
      return { childId }
    },
    resumeRole: async ({ agent, childId, context, marker }) => {
      relays++
      delivered = { childId, parentId: agent.session.id, marker }
      contextAfterRelay = context
      throw new Error('relay acknowledgement lost')
    },
    observeRelay: async ({ signal: _signal, ...identity }) => {
      if (!visible) return false
      assert.deepEqual(identity, delivered)
      return true
    },
  })
  const call = (kind, value) => adapter.call(f.root, coordinator, { kind, ...value })
  const status = async () => (await call('query', { query: { kind: 'status', taskId: 1, cursor: null, limit: 1 } })).data.stamp
  try {
    assert.equal((await call('command', { envelope: {
      schemaVersion: 1, requestId: 'feedback-create', expectedVersion: null,
      command: { kind: 'task.create', title: 'DSH relay fixture', body: '', target: null, acceptance: null, policy: null },
    } })).ok, true)
    const started = await call('dispatch', { envelope: {
      schemaVersion: 1, requestId: 'feedback-dispatch', expectedVersion: await status(),
      command: { kind: 'assignment.transition', action: 'prepare', taskId: 1,
        role: 'implement', reviewerId: null, assignmentId: null, sessionRef: null, reason: null },
    } })
    assert.equal(started.ok, true, JSON.stringify(started))
    const request = { envelope: {
      schemaVersion: 1, requestId: 'feedback-continuation', expectedVersion: await status(),
      command: { kind: 'feedback', taskId: 1, sourceRef: 'feedback-source', rawText: 'Preserve this fixture feedback text.', targetRole: 'implement' },
    } }
    const uncertain = await call('resume_feedback', request)
    assert.equal(uncertain.error?.code, 'operation_uncertain', JSON.stringify(uncertain))
    assert.equal(relays, 1)
    visible = true
    const reconciled = await call('resume_feedback', request)
    assert.equal(reconciled.ok, true, JSON.stringify(reconciled))
    assert.equal(reconciled.data.sessionRef.session, started.data.sessionRef.session)
    assert.notEqual(reconciled.data.assignmentId, started.data.assignmentId)
    assert.equal(relays, 1)
    assert.match(contextAfterRelay.instructions, /Preserve this fixture feedback text/)
    assert.equal((await ack(contextAfterRelay, 'feedback-second-ack')).ok, true)
  } finally {
    await service.stop()
  }
})

test('DSH bridge starts one bound child and holds its bearer outside tool arguments and results', async t => {
  const f = fixture(t)
  const coordinator = { session: { id: 'fixture-coordinator' } }
  let child
  let starts = 0
  const adapter = createServiceAdapter({
    isCoordinator: actor => actor === coordinator,
    prepareRole: async () => ({}),
    startRole: async ({ childId, context }) => {
      starts++
      child = { session: { id: childId } }
      assert.equal('capability' in context, false)
      const ack = await adapter.call(context.workspacePath, child, { kind: 'command', envelope: {
        schemaVersion: 1, requestId: 'dsh-role-ack', expectedVersion: context.stamp,
        command: { kind: 'assignment.transition', action: 'ack', taskId: 999 },
      } })
      assert.equal(ack.ok, true, JSON.stringify(ack))
      return { childId }
    },
  })
  const io = { out() {}, err(message) { assert.fail(message) } }
  assert.equal(await main(['init', '--repo', f.root], io), 0)
  const service = await startService({ repository: await locateRepository(f.root) })
  try {
    const created = await adapter.call(f.root, coordinator, { kind: 'command', envelope: {
      schemaVersion: 1, requestId: 'dsh-role-create', expectedVersion: null,
      command: { kind: 'task.create', title: 'DSH role fixture', body: '', target: null, acceptance: null, policy: null },
    } })
    assert.equal(created.ok, true)
    const status = await adapter.call(f.root, coordinator, { kind: 'query', query: { kind: 'status', taskId: 1, cursor: null, limit: 1 } })
    const request = { kind: 'dispatch', envelope: {
      schemaVersion: 1, requestId: 'dsh-role-start', expectedVersion: status.data.stamp,
      command: { kind: 'assignment.transition', action: 'prepare', taskId: 1,
        role: 'design',
        reviewerId: null, assignmentId: null, sessionRef: null, reason: null },
    } }
    const [first, second] = await Promise.all([adapter.call(f.root, coordinator, request), adapter.call(f.root, coordinator, request)])
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.deepEqual(second, first)
    assert.equal(starts, 1)
    assert.equal('capability' in first.data, false)
    assert.equal(first.data.sessionRef.session, child.session.id)
    const context = await adapter.call(f.root, child, { kind: 'query', query: { kind: 'context', taskId: 1, assignmentId: first.data.assignmentId } })
    assert.equal(context.ok, true, JSON.stringify(context))
    const design = await adapter.call(f.root, child, { kind: 'command', envelope: {
      schemaVersion: 1, requestId: 'dsh-role-design', expectedVersion: context.data.stamp,
      command: { kind: 'design.submit', taskId: 1, content: 'Synthetic design from the bound DSH child.', evidenceLevel: 'assignment-scoped' },
    } })
    assert.equal(design.ok, true, JSON.stringify(design))
    const denied = await adapter.call(f.root, child, { kind: 'query', query: { kind: 'status', taskId: 2, cursor: null, limit: 1 } })
    assert.equal(denied.ok, false)
    assert.equal(denied.error.code, 'authorization_required')
  } finally {
    await service.stop()
  }
})
