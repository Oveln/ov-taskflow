import test from 'node:test'
import assert from 'node:assert/strict'

import { applicationFixture, scenario, unwrap } from './helpers.ts'
import { decide } from '../src/domain/decisions.ts'
import { deriveWorkflow } from '../src/domain/workflow.ts'
import type { ContinuationPacket } from '../src/application/assignments.ts'
import type { CommandEnvelope } from '../src/contracts/commands.ts'
import type { Task } from '../src/contracts/model.ts'

function session(id: string) {
  return { harness: 'fixture', installation: 'test', session: id }
}

function changedWorkflow(transition: ReturnType<typeof decide>) {
  const change = transition.entityChanges.find((item) => item.entity === 'workflow')
  assert.ok(change)
  return change.value as ReturnType<typeof scenario>['facts']['workflow']
}

function changedTask(transition: ReturnType<typeof decide>): Task {
  const change = transition.entityChanges.find((item) => item.entity === 'task')
  assert.ok(change)
  return change.value as Task
}

function reviewCommand(evidenceLevel: 'host-verified' | 'assignment-scoped' | 'operator-attested' = 'assignment-scoped'): CommandEnvelope['command'] {
  return { kind: 'review.submit', taskId: 1, revisionId: 'revision-1', verdict: 'approve', findings: [], resolutions: [], evidenceLevel }
}

test('prepare_is_not_dispatch_and_retries_the_same_packet', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  const original = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('implement-session') })
  assert.equal(original.phase, 'prepared')
  assert.equal(original.waitingFor, 'harness_dispatch')
  assert.equal(original.role, 'implement')
  assert.deepEqual(original.sessionRef, session('implement-session'))
  assert.ok(original.capability, 'the first explicit prepare result carries the bearer secret')
  assert.ok(original.instructions.includes('requirements'), 'the packet contains the complete task book')
  assert.ok(original.instructions.includes('implement'))

  const workflow = await f.workflow()
  const persisted = workflow.assignments[original.assignmentId]
  assert.ok(persisted)
  assert.equal(persisted.state, 'prepared', 'prepare must not claim dispatch')
  assert.equal(persisted.principalId, original.principalId)
  assert.equal(persisted.reviewerId, null)

  const snapshot = await f.store.read()
  const operation = snapshot.operations[original.operationId]
  assert.ok(operation)
  assert.equal(operation.state, 'planned')
  assert.equal(operation.attempts, 0)
  assert.equal(operation.receipt, null)

  const retried = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('implement-session') })
  assert.equal(retried.assignmentId, original.assignmentId)
  assert.equal(retried.operationId, original.operationId)
  assert.equal(retried.actionId, original.actionId)
  assert.deepEqual(retried.sessionRef, original.sessionRef)
  assert.equal(retried.phase, 'prepared')
  assert.equal(retried.instructions, original.instructions)
  assert.equal(retried.capability, null, 'a retry must not mint a second live bearer secret')

  const ledger = JSON.stringify(await f.store.read())
  assert.equal(ledger.includes(original.capability!.secret), false, 'the Git ledger must never contain the bearer secret')
  assert.equal(JSON.stringify(original).includes('secretHash'), false)
})

test('assignment_ack_derives_identity_and_keeps_evidence_from_the_capability', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  const sharedPacket = await f.assignments.prepareAssignment(1, 'implement', f.lead, {
    sessionRef: session('shared-session'),
    evidenceLevel: 'operator-attested',
  })
  const snapshot = await f.store.read()
  const assignment = (await f.workflow()).assignments[sharedPacket.assignmentId]!
  const shared = await f.capabilities.issue({
    projectId: snapshot.project.projectId,
    taskId: 1,
    taskKey: assignment.taskKey,
    role: 'implement',
    assignmentId: assignment.assignmentId,
    principalId: assignment.principalId!,
    reviewerId: null,
    writerId: snapshot.project.writerId,
    sessionRef: assignment.sessionRef,
    evidenceLevel: 'operator-attested',
    stamp: assignment.stamp!,
    expiresAt: null,
  })
  const sharedActor = await f.capabilities.verify(shared.secret)
  assert.equal(sharedActor.role, 'implement')
  assert.equal(sharedActor.assignmentId, assignment.assignmentId)

  const rejected = await f.assignments.ackAssignment({ taskId: 1, assignmentId: sharedPacket.assignmentId }, { ...sharedActor, role: 'review' })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.ok === false ? rejected.error.code : 'ok', 'authorization_required')

  const receipt = unwrap<{ phase: string; evidenceLevel: string; sessionRef: unknown; waitingFor: string }>(
    await f.assignments.ackAssignment({ taskId: 1, assignmentId: sharedPacket.assignmentId }, sharedActor),
  )
  assert.equal(receipt.phase, 'accepted')
  assert.equal(receipt.evidenceLevel, 'operator-attested', 'the verified capability decides provenance, not the caller')
  assert.deepEqual(receipt.sessionRef, session('shared-session'))
  assert.equal(receipt.waitingFor, 'none')
  assert.equal((await f.workflow()).assignments[sharedPacket.assignmentId]!.state, 'accepted')
})

test('feedback_resumes_the_original_session_and_is_idempotent_by_source', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  await f.prepare('implement')
  const originalAssignment = (await f.workflow()).assignments['implement-assignment']!
  assert.ok(originalAssignment.sessionRef)

  const first = unwrap<{ duplicateSource: boolean; continuation: ContinuationPacket }>(
    await f.call('feedback', { taskId: 1, sourceRef: 'user-message-1', rawText: '  verbatim \n feedback\t ', targetRole: 'implement' }),
  )
  assert.equal(first.duplicateSource, false)
  assert.equal(first.continuation.waitingFor, 'harness_dispatch')
  assert.deepEqual(first.continuation.sessionRef, originalAssignment.sessionRef, 'continuation must target the original session only')
  assert.equal(first.continuation.feedback[0]!.rawText, '  verbatim \n feedback\t ', 'verbatim text is preserved')
  assert.equal(first.continuation.feedback[0]!.sourceRef, 'user-message-1')

  const replay = unwrap<{ duplicateSource: boolean; continuation: ContinuationPacket }>(
    await f.call('feedback', { taskId: 1, sourceRef: 'user-message-1', rawText: '  verbatim \n feedback\t ', targetRole: 'implement' }),
  )
  assert.equal(replay.duplicateSource, true)
  assert.equal(replay.continuation.assignmentId, first.continuation.assignmentId)
  assert.deepEqual(replay.continuation.sessionRef, first.continuation.sessionRef)

  const conflict = await f.call('feedback', { taskId: 1, sourceRef: 'user-message-1', rawText: 'different text', targetRole: 'implement' })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.ok === false ? conflict.error.code : 'ok', 'request_digest_mismatch')
})

test('unsupported_start_or_resume_blocks_without_faking_a_running_agent', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  const packet = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: null })
  const actor = await f.capabilities.verify(packet.capability!.secret)
  assert.equal(unwrap<{ phase: string }>(await f.assignments.ackAssignment({ taskId: 1, assignmentId: packet.assignmentId }, actor)).phase, 'accepted')

  const start = unwrap<{ phase: string; dispatched: boolean; waitingFor: string }>(
    await f.call('assignment.transition', { action: 'start', taskId: 1, assignmentId: packet.assignmentId, reviewerId: null, role: 'implement', sessionRef: null, reason: null }, actor),
  )
  assert.equal(start.phase, 'accepted')
  assert.equal(start.dispatched, false)
  assert.equal(start.waitingFor, 'harness_dispatch')
  assert.equal((await f.workflow()).assignments[packet.assignmentId]!.state, 'accepted')

  const resume = unwrap<{ phase: string; waitingFor: string }>(
    await f.call('assignment.transition', { action: 'resume', taskId: 1, assignmentId: packet.assignmentId, reviewerId: null, role: 'implement', sessionRef: null, reason: null }, actor),
  )
  assert.equal(resume.phase, 'accepted')
  assert.equal(resume.waitingFor, 'continuation_unavailable')

  const fresh = await applicationFixture(t, { designRequired: false })
  const feedback = unwrap<{ continuation: ContinuationPacket }>(
    await fresh.call('feedback', { taskId: 1, sourceRef: 'no-session-message', rawText: 'continue somehow', targetRole: 'implement' }),
  )
  assert.equal(feedback.continuation.waitingFor, 'continuation_unavailable')
  assert.equal(feedback.continuation.assignmentId, null)
  assert.ok((await fresh.workflow()).blockers.some((blocker) => blocker.code === 'continuation_unavailable'))
})

test('accepted_running_and_submitted_phases_are_distinct', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  const packet = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('phase-session') })
  assert.equal(packet.phase, 'prepared')
  assert.equal((await f.workflow()).assignments[packet.assignmentId]!.state, 'prepared')
  const actor = await f.capabilities.verify(packet.capability!.secret)
  const accepted = unwrap<{ phase: string }>(await f.assignments.ackAssignment({ taskId: 1, assignmentId: packet.assignmentId }, actor))
  assert.equal(accepted.phase, 'accepted')
  assert.equal((await f.workflow()).assignments[packet.assignmentId]!.state, 'accepted')
  const start = unwrap<{ phase: string }>(await f.call('assignment.transition', { action: 'start', taskId: 1, assignmentId: packet.assignmentId, reviewerId: null, role: 'implement', sessionRef: session('phase-session'), reason: null }, actor))
  assert.equal(start.phase, 'accepted', 'the service cannot start a Harness agent, so running is never fabricated')
  const failed = unwrap<{ phase: string }>(await f.call('assignment.transition', { action: 'fail', taskId: 1, assignmentId: packet.assignmentId, reviewerId: null, role: 'implement', sessionRef: session('phase-session'), reason: 'host aborted' }, actor))
  assert.equal(failed.phase, 'failed')

  const scenarioFixture = scenario()
  // A delivery keeps the implementation assignment running for later fixes on the same session;
  // the review verdict is terminal for that review assignment and is recorded as submitted.
  const reviewTransition = decide(scenarioFixture.snapshot, {
    schemaVersion: 1,
    requestId: 'review-submits-assignment',
    expectedVersion: { ...scenarioFixture.facts.workflow.stamp },
    command: reviewCommand(),
  }, scenarioFixture.reviewer)
  assert.equal(changedWorkflow(reviewTransition).assignments['review-behavior']!.state, 'submitted')
  assert.equal(changedWorkflow(reviewTransition).assignments.implement!.state, 'running')
})

test('all_review_lines_and_resolutions_are_required', () => {
  const f = scenario({ policy: { reviewers: [{ id: 'behavior', focus: 'requirements' }, { id: 'quality', focus: 'code' }] } })
  delete f.facts.workflow.reviews['review-quality']

  const behavior = decide(f.snapshot, {
    schemaVersion: 1,
    requestId: 'behavior-approval',
    expectedVersion: { ...f.facts.workflow.stamp },
    command: reviewCommand(),
  }, f.reviewer)
  const afterBehavior = changedWorkflow(behavior)
  assert.equal(deriveWorkflow(f.task, { ...f.facts, workflow: afterBehavior }, f.policy).phase, 'review', 'one review line cannot unlock the next phase')

  f.snapshot.workflows['task-1'] = afterBehavior
  f.snapshot.localTasks['1'] = changedTask(behavior)
  const qualityActor = { ...f.reviewer, principalId: 'reviewer-quality', assignmentId: 'review-quality', sessionRef: { ...f.reviewer.sessionRef!, session: 'review-quality' } }
  const quality = decide(f.snapshot, {
    schemaVersion: 1,
    requestId: 'quality-approval',
    expectedVersion: { ...afterBehavior.stamp },
    command: reviewCommand(),
  }, qualityActor)
  assert.equal(deriveWorkflow(changedTask(quality), { ...f.facts, workflow: changedWorkflow(quality) }, f.policy).phase, 'ready', 'every configured review line must approve')

  const unresolved = scenario({ policy: { reviewers: [{ id: 'behavior', focus: 'requirements' }, { id: 'quality', focus: 'code' }] } })
  unresolved.facts.workflow.findings.finding = {
    findingId: 'finding', taskKey: 'task-1', reviewId: 'review-behavior', revisionId: 'revision-1', severity: 'major',
    summary: 'needs repair', evidence: 'reproduction', status: 'fixed', repairIntent: 'repair', fixedInRevisionId: 'revision-1',
    createdAt: unresolved.task.createdAt, updatedAt: unresolved.task.updatedAt,
  }
  const withResolution = decide(unresolved.snapshot, {
    schemaVersion: 1,
    requestId: 'unresolved-finding-approval',
    expectedVersion: { ...unresolved.facts.workflow.stamp },
    command: reviewCommand(),
  }, unresolved.reviewer)
  assert.equal(deriveWorkflow(unresolved.task, { ...unresolved.facts, workflow: changedWorkflow(withResolution) }, unresolved.policy).phase, 'review', 'a fixed finding stays blocking until this line resolves it')
  const verifiedCommand = reviewCommand()
  if (verifiedCommand.kind !== 'review.submit') throw new Error('fixture')
  verifiedCommand.resolutions = [{ findingId: 'finding', status: 'verified', note: 'verified on current head' }]
  const verified = decide(unresolved.snapshot, { schemaVersion: 1, requestId: 'verified-finding-approval', expectedVersion: { ...unresolved.facts.workflow.stamp }, command: verifiedCommand }, unresolved.reviewer)
  assert.notEqual(deriveWorkflow(unresolved.task, { ...unresolved.facts, workflow: changedWorkflow(verified) }, unresolved.policy).phase, 'review', 'the original review line resolution releases the finding')

  assert.throws(() => decide(unresolved.snapshot, { schemaVersion: 1, requestId: 'self-review', expectedVersion: { ...unresolved.facts.workflow.stamp }, command: verifiedCommand }, unresolved.implementer), /authorization_required/)
})

test('packet_contains_verbatim_feedback_and_review_preparation_waits_for_its_phase', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  const packet = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('book-session') })
  unwrap(await f.call('feedback', { taskId: 1, sourceRef: 'book-source', rawText: '  keep this exactly \t ', targetRole: 'implement' }))
  const continuation = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('book-session') })
  assert.ok(continuation.feedback.some((entry) => entry.sourceRef === 'book-source' && entry.rawText === '  keep this exactly \t '), 'feedback is verbatim in the packet')
  assert.notEqual(continuation.assignmentId, packet.assignmentId, 'new feedback inputs mint a new continuation assignment')

  // Preparation is phase-bound: the service will not mint a review packet before delivery.
  await assert.rejects(() => f.assignments.prepareAssignment(1, 'review', f.lead, { reviewerId: 'behavior', workspaceId: undefined }), /stale_version/)
})
