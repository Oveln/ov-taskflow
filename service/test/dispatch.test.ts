import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { AppClient } from '../src/cli/client.ts'
import type { AssignmentPacket } from '../src/application/assignments.ts'
import type { CommandEnvelope } from '../src/contracts/commands.ts'
import { currentStamp, factsFromSnapshot } from '../src/domain/workflow.ts'
import { startService } from '../src/server/lifecycle.ts'
import { CapabilityStore, systemSecretSource } from '../src/server/auth.ts'
import { applicationFixture, unwrap } from './helpers.ts'

test('public HTTP prepare delivers one task-scoped bearer and durable retry cannot restore a revoked bearer', async t => {
  const f = await applicationFixture(t, { designRequired: false })
  const service = await startService({ repository: f.identity })
  try {
  const client = new AppClient(service)
  const snapshot = await f.store.read()
  const task = snapshot.localTasks['1']!, workflow = snapshot.workflows[task.taskKey]!
  const sessionRef = { harness: 'fixture', installation: 'dispatch-test', session: 'implement' }
  const envelope: CommandEnvelope = {
    schemaVersion: 1, requestId: 'public-dispatch',
    expectedVersion: currentStamp(task, factsFromSnapshot(snapshot, task, workflow)),
    command: { kind: 'assignment.transition', action: 'prepare', taskId: 1, assignmentId: null, reviewerId: null, role: 'implement', sessionRef, reason: null },
  }
  const prepared = unwrap<{ assignmentId: string; packet: AssignmentPacket }>(await client.execute(envelope))
  assert.ok(prepared.packet.capability)
  const workspace = await locateRepository(prepared.packet.workspacePath)
  assert.equal(workspace.commonDir, f.identity.commonDir)
  assert.notEqual(workspace.worktree, f.identity.worktree)
  const secret = prepared.packet.capability.secret
  const retry = unwrap<{ assignmentId: string; packet: AssignmentPacket }>(await client.execute(envelope))
  assert.equal(retry.assignmentId, prepared.assignmentId)
  assert.equal(retry.packet.capability, null)
  assert.equal(retry.packet.workspacePath, prepared.packet.workspacePath)
  assert.equal(JSON.stringify(await f.store.read()).includes(secret), false)
  const role = new AppClient(service, secret)
  assert.equal((await role.identity()).assignmentId, prepared.assignmentId)
  const status = await role.query({ kind: 'status', taskId: 1, cursor: null, limit: 1 })
  assert.equal(status.ok, true)
  const crossTask = await role.query({ kind: 'status', taskId: 2, cursor: null, limit: 1 })
  assert.equal(crossTask.ok, false)
  if (!crossTask.ok) assert.equal(crossTask.error.code, 'authorization_required')
  unwrap(await role.execute({ ...envelope, requestId: 'public-ack', expectedVersion: prepared.packet.stamp, command: { kind: 'assignment.transition', action: 'ack', taskId: 1, role: 'implement', reviewerId: null, sessionRef, reason: null, assignmentId: prepared.assignmentId } }))
  const capabilities = new CapabilityStore({ directory: join(f.identity.commonDir, 'ov-taskflow', 'runtime', 'capabilities'), trustedRoot: f.identity.worktree, clock: f.deps.clock, ids: f.deps.ids, secrets: systemSecretSource() })
  assert.equal(await capabilities.revokeAssignment(prepared.assignmentId), 1)
  await assert.rejects(() => role.identity(), /HTTP 401/)
  const revoked = unwrap<{ packet: null; dispatchError: { code: string } }>(await client.execute(envelope))
  assert.equal(revoked.packet, null)
  assert.equal(revoked.dispatchError.code, 'continuation_unavailable')
  } finally { await service.stop() }
})

test('coordinator mints before host creation then binds the real session without acknowledging for the role', async t => {
  const f = await applicationFixture(t, { designRequired: false })
  const service = await startService({ repository: f.identity })
  try {
    const client = new AppClient(service)
    const snapshot = await f.store.read()
    const task = snapshot.localTasks['1']!, workflow = snapshot.workflows[task.taskKey]!
    const stamp = currentStamp(task, factsFromSnapshot(snapshot, task, workflow))
    const prepare: CommandEnvelope = {
      schemaVersion: 1, requestId: 'prepare-before-host', expectedVersion: stamp,
      command: { kind: 'assignment.transition', action: 'prepare', taskId: 1, assignmentId: null, reviewerId: null, role: 'implement', sessionRef: null, reason: null },
    }
    const prepared = unwrap<{ packet: AssignmentPacket }>(await client.execute(prepare)).packet
    assert.ok(prepared.capability)
    assert.equal(prepared.sessionRef, null)
    const role = new AppClient(service, prepared.capability.secret)
    assert.equal((await role.identity()).sessionRef, null)
    const actualSession = { harness: 'fixture', installation: 'dispatch', session: 'created-after-token' }
    const bind: CommandEnvelope = { ...prepare, requestId: 'bind-created-session', command: {
      kind: 'assignment.transition', action: 'bind_session', taskId: 1, assignmentId: prepared.assignmentId,
      reviewerId: null, role: 'implement', sessionRef: actualSession, reason: null,
    } }
    assert.equal(bind.command.kind, 'assignment.transition')
    if (bind.command.kind !== 'assignment.transition') throw new Error('expected assignment command')
    const forbidden = await role.execute(bind)
    assert.equal(forbidden.ok, false)
    if (!forbidden.ok) assert.equal(forbidden.error.code, 'authorization_required')
    unwrap(await client.execute(bind))
    unwrap(await client.execute(bind)) // replay does not create another identity or token
    assert.deepEqual((await role.identity()).sessionRef, actualSession)
    assert.equal((await role.identity()).evidenceLevel, prepared.evidenceLevel)
    assert.equal((await f.workflow()).assignments[prepared.assignmentId]!.state, 'prepared')
    assert.equal(Object.values((await f.workflow()).assignments).length, 1)
    const changed = await client.execute({ ...bind, requestId: 'forbid-rebind', command: { ...bind.command, sessionRef: { ...actualSession, session: 'different-host-session' } } })
    assert.equal(changed.ok, false)
    if (!changed.ok) assert.equal(changed.error.code, 'authorization_required')
    const ack: CommandEnvelope = { ...bind, requestId: 'role-acks-created-session', command: { ...bind.command, action: 'ack' } }
    const impersonated = await client.execute(ack)
    assert.equal(impersonated.ok, false)
    unwrap(await role.execute(ack))
    assert.equal((await f.workflow()).assignments[prepared.assignmentId]!.state, 'accepted')
    const retried = unwrap<{ packet: AssignmentPacket }>(await client.execute(prepare)).packet
    assert.equal(retried.capability, null)
    assert.deepEqual(retried.sessionRef, actualSession)
  } finally { await service.stop() }
})

for (const terminal of ['cancel', 'fail'] as const) {
  test('terminal assignment refuses role reads and writes across daemon restart: ' + terminal, async t => {
    const f = await applicationFixture(t, { designRequired: false })
    let service = await startService({ repository: f.identity })
    try {
      const client = new AppClient(service)
      const snapshot = await f.store.read()
      const task = snapshot.localTasks['1']!, workflow = snapshot.workflows[task.taskKey]!
      const sessionRef = { harness: 'fixture', installation: 'terminal', session: terminal }
      const envelope: CommandEnvelope = {
        schemaVersion: 1, requestId: 'terminal-prepare-' + terminal,
        expectedVersion: currentStamp(task, factsFromSnapshot(snapshot, task, workflow)),
        command: { kind: 'assignment.transition', action: 'prepare', taskId: 1, assignmentId: null, reviewerId: null, role: 'implement', sessionRef, reason: null },
      }
      const packet = unwrap<{ packet: AssignmentPacket }>(await client.execute(envelope)).packet
      assert.ok(packet.capability)
      const secret = packet.capability.secret
      const role = new AppClient(service, secret)
      const finish: CommandEnvelope = { ...envelope, requestId: 'terminal-finish-' + terminal, command: {
        kind: 'assignment.transition', action: terminal, taskId: 1, assignmentId: packet.assignmentId,
        reviewerId: null, role: 'implement', sessionRef, reason: 'actual host creation failed',
      } }
      unwrap(await (terminal === 'cancel' ? client : role).execute(finish))
      // Restart before any role request: rejection must depend on the durable ledger, not cleanup.
      await service.stop()
      service = await startService({ repository: f.identity })
      const stoppedRole = new AppClient(service, secret)
      await assert.rejects(stoppedRole.identity(), /HTTP 401/)
      await assert.rejects(stoppedRole.query({ kind: 'status', taskId: 1, cursor: null, limit: 1 }), /HTTP 401/)
      await assert.rejects(stoppedRole.execute(finish), /HTTP 401/)
      const retry = unwrap<{ packet: null; dispatchError: { code: string } }>(await new AppClient(service).execute(envelope))
      assert.equal(retry.packet, null)
      assert.equal(retry.dispatchError.code, 'stale_version')
      const replacement = unwrap<{ packet: AssignmentPacket }>(await new AppClient(service).execute({ ...envelope, requestId: 'replacement-' + terminal }))
      assert.notEqual(replacement.packet.assignmentId, packet.assignmentId)
      assert.ok(replacement.packet.capability)
      assert.notEqual(replacement.packet.capability.secret, secret)
    } finally { await service.stop() }
  })
}
