import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { applicationFixture, scenario, unwrap } from './helpers.ts'
import { createApplication } from '../src/application/service.ts'
import { createAssignmentService } from '../src/application/assignments.ts'
import { digest } from '../src/domain/review.ts'
import { requestDigest } from '../src/engine/operations.ts'
import { decide } from '../src/domain/decisions.ts'
import { deriveWorkflow, currentStamp, factsFromSnapshot } from '../src/domain/workflow.ts'
import { workspaceActionSchema } from '../src/contracts/commands.ts'
import type { WorkspacePort } from '../src/contracts/commands.ts'
import type { Command, CommandEnvelope } from '../src/contracts/commands.ts'
import type { Task, VersionStamp, WorkflowState } from '../src/contracts/model.ts'
import { git } from '../src/infrastructure/git/runner.ts'

function session(id: string) {
  return { harness: 'fixture', installation: 'test', session: id }
}

interface Packet {
  assignmentId: string
  operationId: string
  actionId: string
  workspaceId: string | null
  role: string
  reviewerId: string | null
  phase: string
  sessionRef: ReturnType<typeof session> | null
  evidenceLevel: string
  waitingFor: string
  instructions: string
  feedback: { feedbackId: string; sourceRef: string; rawText: string }[]
  capability: { secret: string } | null
  stamp: VersionStamp
}

interface Continuation {
  assignmentId: string | null
  operationId: string | null
  actionId: string | null
  role: string
  reviewerId: string | null
  sessionRef: ReturnType<typeof session> | null
  waitingFor: string
  reason?: string | null
  instructions: string
  feedback: { feedbackId: string; sourceRef: string; rawText: string }[]
}

function changedWorkflow(transition: ReturnType<typeof decide>): WorkflowState {
  const change = transition.entityChanges.find((item) => item.entity === 'workflow')
  assert.ok(change)
  return change.value as WorkflowState
}

function changedTask(transition: ReturnType<typeof decide>): Task {
  const change = transition.entityChanges.find((item) => item.entity === 'task')
  assert.ok(change)
  return change.value as Task
}

function applyTransitionToScenario(f: ReturnType<typeof scenario>, transition: ReturnType<typeof decide>): void {
  for (const change of transition.entityChanges) {
    if (change.entity === 'task') f.snapshot.localTasks[String((change.value as Task).taskId)] = change.value as Task
    if (change.entity === 'workflow') f.snapshot.workflows[(change.value as WorkflowState).taskKey] = change.value as WorkflowState
  }
}

function reviewCommand(evidenceLevel: 'host-verified' | 'assignment-scoped' | 'operator-attested' = 'assignment-scoped') {
  return { kind: 'review.submit' as const, taskId: 1, revisionId: 'revision-1', verdict: 'approve' as const, findings: [], resolutions: [], evidenceLevel }
}

async function commitDeliverable(area: { cwd: string }, relative: string): Promise<string> {
  writeFileSync(join(area.cwd, relative), 'delivered')
  await git(area.cwd, ['add', '.'])
  await git(area.cwd, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'deliver ' + relative])
  return git(area.cwd, ['rev-parse', 'HEAD'])
}

test('public_prepare_binds_a_real_b1_workspace_and_closes_the_submission_chain', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  const packet = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('implement-session') }) as Packet
  assert.equal(packet.phase, 'prepared')
  assert.ok(packet.workspaceId, 'public prepare must bind a B1 workspace, not return null')
  assert.ok(packet.capability)

  const snapshot = await f.store.read()
  const assignment = (await f.workflow()).assignments[packet.assignmentId]!
  assert.equal(assignment.workspaceId, packet.workspaceId)
  const workspaceAction = Object.values(snapshot.operations).find((operation) => operation.action?.kind === 'prepare_workspace' && operation.action.payload !== null && typeof operation.action.payload === 'object' && !Array.isArray(operation.action.payload) && (operation.action.payload as Record<string, unknown>).workspaceId === packet.workspaceId)
  assert.ok(workspaceAction, 'the B1 prepare_workspace intent must be persisted')
  assert.equal(workspaceAction.state, 'confirmed')
  assert.equal(workspaceActionSchema.safeParse(workspaceAction.action).success, true)

  const area = await f.workspace.verify(packet.workspaceId, packet.stamp)
  assert.equal(existsSync(area.cwd), true)
  assert.equal(area.taskId, 1)
  assert.equal(area.role, 'implement')

  const actor = await f.capabilities.verify(packet.capability!.secret)
  assert.equal(unwrap<{ phase: string }>(await f.assignments.ackAssignment({ taskId: 1, assignmentId: packet.assignmentId }, actor)).phase, 'accepted')

  const head = await commitDeliverable(area, 'implemented.txt')
  unwrap(await f.call('delivery.submit', { taskId: 1, fixes: [] }, actor))
  assert.equal((await f.workflow()).deliveries[(await f.workflow()).stamp.revisionId!]!.head, head)

  const reviewPacket = await f.assignments.prepareAssignment(1, 'review', f.lead, { reviewerId: 'behavior', sessionRef: session('review-session') }) as Packet
  assert.ok(reviewPacket.workspaceId)
  const reviewSnapshot = await f.store.read()
  const reviewAction = Object.values(reviewSnapshot.operations).find((operation) => operation.action?.kind === 'prepare_workspace' && operation.action.payload !== null && typeof operation.action.payload === 'object' && !Array.isArray(operation.action.payload) && (operation.action.payload as Record<string, unknown>).workspaceId === reviewPacket.workspaceId)
  assert.ok(reviewAction)
  assert.equal(workspaceActionSchema.safeParse(reviewAction.action).success, true)
  const reviewArea = await f.workspace.verify(reviewPacket.workspaceId, reviewPacket.stamp)
  assert.equal(reviewArea.head, head, 'review area is detached at the delivered head')

  const reviewActor = await f.capabilities.verify(reviewPacket.capability!.secret)
  assert.equal(unwrap<{ phase: string }>(await f.assignments.ackAssignment({ taskId: 1, assignmentId: reviewPacket.assignmentId }, reviewActor)).phase, 'accepted')
  const reviewResult = await f.call('review.submit', { taskId: 1, revisionId: (await f.workflow()).stamp.revisionId, verdict: 'approve', findings: [], resolutions: [], evidenceLevel: 'assignment-scoped' }, reviewActor)
  assert.equal(reviewResult.ok, true)
  assert.equal((await f.workflow()).assignments[reviewPacket.assignmentId]!.state, 'submitted')
})

test('interrupted_workspace_binding_resumes_the_same_persisted_intent', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  let interrupted = false
  const flaky: WorkspacePort = {
    ensure: async (action) => {
      if (!interrupted) { interrupted = true; throw new Error('simulated interruption after intent commit') }
      return f.workspace.ensure(action)
    },
    verify: (id, stamp) => f.workspace.verify(id, stamp),
    attach: (input, actor) => f.workspace.attach(input, actor),
  }
  const service = createAssignmentService({
    store: f.store,
    clock: f.deps.clock,
    ids: f.deps.ids,
    capabilities: f.capabilities,
    workspace: flaky,
    execute: (envelope, actor) => f.app.execute(envelope, actor),
  })
  let failed = false
  try { await service.prepareAssignment(1, 'implement', f.lead) } catch (error) { failed = String(error).includes('simulated interruption') }
  assert.equal(failed, true)
  const afterFailure = await f.store.read()
  const workflow = afterFailure.workflows['task-1']!
  const prepared = Object.values(workflow.assignments).find((assignment) => assignment.role === 'implement' && assignment.state === 'prepared')
  assert.ok(prepared, 'the assignment intent survives the interrupted workspace effect')
  assert.equal(prepared.workspaceId, undefined)
  const plannedWorkspace = Object.values(afterFailure.operations).find((operation) => operation.action?.kind === 'prepare_workspace')
  assert.ok(plannedWorkspace)
  assert.equal(plannedWorkspace.state, 'planned')

  const retried = await service.prepareAssignment(1, 'implement', f.lead) as Packet
  assert.equal(retried.assignmentId, prepared.assignmentId)
  assert.ok(retried.workspaceId)
  const afterRetry = await f.store.read()
  assert.equal(afterRetry.operations[plannedWorkspace.operationId]!.state, 'confirmed')
})

test('prepare_is_not_dispatch_and_retries_the_same_packet', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  const original = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('implement-session') }) as Packet
  assert.equal(original.phase, 'prepared')
  assert.equal(original.waitingFor, 'harness_dispatch')
  assert.equal(original.role, 'implement')
  assert.deepEqual(original.sessionRef, session('implement-session'))
  assert.ok(original.capability, 'the first explicit prepare result carries the bearer secret')
  assert.ok(original.instructions.includes('requirements'), 'the packet contains the complete task book')
  assert.ok(original.workspaceId)

  const workflow = await f.workflow()
  const persisted = workflow.assignments[original.assignmentId]!
  assert.equal(persisted.state, 'prepared', 'prepare must not claim dispatch')

  const snapshot = await f.store.read()
  const operation = snapshot.operations[original.operationId]!
  assert.equal(operation.state, 'planned')
  assert.equal(operation.attempts, 0)
  assert.equal(operation.receipt, null)

  const retried = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('implement-session') }) as Packet
  assert.equal(retried.assignmentId, original.assignmentId)
  assert.equal(retried.operationId, original.operationId)
  assert.equal(retried.actionId, original.actionId)
  assert.equal(retried.workspaceId, original.workspaceId)
  assert.deepEqual(retried.sessionRef, original.sessionRef)
  assert.equal(retried.phase, 'prepared')
  assert.equal(retried.instructions, original.instructions)
  assert.equal(retried.capability, null, 'a retry must not mint a second live bearer secret')
  const after = await f.store.read()
  assert.equal(Object.values(after.operations).filter((candidate) => candidate.action?.kind === 'prepare_workspace' && candidate.taskId === 1).length, 1, 'retry reuses the single workspace intent')

  const ledger = JSON.stringify(await f.store.read())
  assert.equal(ledger.includes(original.capability!.secret), false, 'the Git ledger must never contain the bearer secret')
})

test('assignment_ack_derives_identity_and_keeps_evidence_from_the_capability', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  const sharedPacket = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('shared-session'), evidenceLevel: 'operator-attested' }) as Packet
  const snapshot = await f.store.read()
  const assignment = (await f.workflow()).assignments[sharedPacket.assignmentId]!
  const shared = await f.capabilities.issue({
    projectId: snapshot.project.projectId, taskId: 1, taskKey: assignment.taskKey, role: 'implement',
    assignmentId: assignment.assignmentId, principalId: assignment.principalId!, reviewerId: null,
    writerId: snapshot.project.writerId, sessionRef: assignment.sessionRef, evidenceLevel: 'operator-attested',
    stamp: assignment.stamp!, expiresAt: null,
  })
  const sharedActor = await f.capabilities.verify(shared.secret)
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

test('feedback_immediate_and_old_source_replays_keep_the_persisted_identity', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  const implement = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('implement-session') }) as Packet
  const implementActor = await f.capabilities.verify(implement.capability!.secret)
  unwrap(await f.assignments.ackAssignment({ taskId: 1, assignmentId: implement.assignmentId }, implementActor))

  const first = unwrap<{ duplicateSource: boolean; continuation: Continuation; operationIds: string[] }>(
    await f.call('feedback', { taskId: 1, sourceRef: 'source-A', rawText: '  verbatim A\t ', targetRole: 'implement' }),
  )
  assert.equal(first.duplicateSource, false)
  assert.equal(first.continuation.waitingFor, 'harness_dispatch')
  assert.deepEqual(first.continuation.sessionRef, session('implement-session'))
  assert.equal(first.continuation.feedback[0]!.rawText, '  verbatim A\t ')
  const assignmentA = (await f.workflow()).assignments[first.continuation.assignmentId!]!
  assert.equal(assignmentA.operationId, first.continuation.operationId, 'the feedback transaction links the assignment to the persisted operation')
  const operationA = (await f.store.read()).operations[first.continuation.operationId!]
  assert.ok(operationA, 'the returned operation must exist in the authoritative store')
  assert.equal((operationA.action!.payload as Record<string, unknown>).role, 'implement')
  assert.deepEqual(assignmentA.sessionRef, session('implement-session'), 'the assignment carries the role/session identity; the frozen action is not rewritten')

  const immediate = unwrap<{ duplicateSource: boolean; continuation: Continuation }>(
    await f.call('feedback', { taskId: 1, sourceRef: 'source-A', rawText: '  verbatim A\t ', targetRole: 'implement' }),
  )
  assert.equal(immediate.duplicateSource, true)
  assert.equal(immediate.continuation.assignmentId, first.continuation.assignmentId)
  assert.equal(immediate.continuation.operationId, first.continuation.operationId)

  const later = unwrap<{ continuation: Continuation }>(
    await f.call('feedback', { taskId: 1, sourceRef: 'source-B', rawText: 'feedback B', targetRole: 'implement' }),
  )
  assert.notEqual(later.continuation.assignmentId, first.continuation.assignmentId)

  const oldReplay = unwrap<{ duplicateSource: boolean; continuation: Continuation }>(
    await f.call('feedback', { taskId: 1, sourceRef: 'source-A', rawText: '  verbatim A\t ', targetRole: 'implement' }),
  )
  assert.equal(oldReplay.duplicateSource, true)
  assert.equal(oldReplay.continuation.assignmentId, first.continuation.assignmentId, 'an old source keeps its original continuation, not the newest one')
  assert.equal(oldReplay.continuation.operationId, first.continuation.operationId)
  assert.equal(oldReplay.continuation.feedback.some((entry) => entry.sourceRef === 'source-B'), false, 'an old continuation does not adopt newer feedback')
})

test('feedback_role_without_a_current_dispatch_never_aliases_another_role_operation', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  const implement = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('implement-session') }) as Packet
  const implementActor = await f.capabilities.verify(implement.capability!.secret)
  unwrap(await f.assignments.ackAssignment({ taskId: 1, assignmentId: implement.assignmentId }, implementActor))

  const before = Object.values((await f.store.read()).operations).filter((operation) => operation.action?.kind === 'dispatch_assignment' && (operation.action.payload as Record<string, unknown>).role === 'review').length
  const reviewFeedback = unwrap<{ continuation: Continuation }>(
    await f.call('feedback', { taskId: 1, sourceRef: 'review-later', rawText: 'reviewer input', targetRole: 'review' }),
  )
  assert.equal(reviewFeedback.continuation.role, 'review')
  assert.equal(reviewFeedback.continuation.assignmentId, null, 'the review role is not dispatchable while implementation is current')
  assert.equal(reviewFeedback.continuation.waitingFor, 'continuation_unavailable')
  assert.ok(reviewFeedback.continuation.reason, 'the blocked continuation states why')
  const after = Object.values((await f.store.read()).operations).filter((operation) => operation.action?.kind === 'dispatch_assignment' && (operation.action.payload as Record<string, unknown>).role === 'review').length
  assert.equal(after, before, 'no implement operation is relabelled and no review operation is fabricated outside the phase')
  assert.ok((await f.workflow()).feedback && Object.values((await f.workflow()).feedback).some((entry) => entry.sourceRef === 'review-later'), 'the requested feedback is retained')
})

test('blocked_review_feedback_preserves_the_original_review_session_without_an_operation', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  const implement = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('implement-session') }) as Packet
  const implementActor = await f.capabilities.verify(implement.capability!.secret)
  unwrap(await f.assignments.ackAssignment({ taskId: 1, assignmentId: implement.assignmentId }, implementActor))
  const implementArea = await f.workspace.verify(implement.workspaceId!, implement.stamp)
  await commitDeliverable(implementArea, 'reviewable.txt')
  unwrap(await f.call('delivery.submit', { taskId: 1, fixes: [] }, implementActor))
  const reviewPacket = await f.assignments.prepareAssignment(1, 'review', f.lead, { reviewerId: 'behavior', sessionRef: session('review-session') }) as Packet
  const reviewActor = await f.capabilities.verify(reviewPacket.capability!.secret)
  unwrap(await f.assignments.ackAssignment({ taskId: 1, assignmentId: reviewPacket.assignmentId }, reviewActor))
  const reviewSession = reviewActor.sessionRef!
  const reviewOperationsBefore = Object.values((await f.store.read()).operations).filter((operation) => operation.action?.kind === 'dispatch_assignment' && (operation.action.payload as Record<string, unknown>).role === 'review').length

  const feedback = unwrap<{ continuation: Continuation }>(
    await f.call('feedback', { taskId: 1, sourceRef: 'review-phase-message', rawText: 'review this again', targetRole: 'review' }),
  )
  assert.equal(feedback.continuation.role, 'review')
  assert.equal(feedback.continuation.reviewerId, 'behavior')
  assert.deepEqual(feedback.continuation.sessionRef, reviewSession, 'the original review session is preserved')
  assert.equal(feedback.continuation.assignmentId, null, 'a feedback version change makes delivery stale, so review is not dispatchable now')
  assert.equal(feedback.continuation.waitingFor, 'continuation_unavailable')
  assert.ok(feedback.continuation.reason && /review/i.test(feedback.continuation.reason))
  const reviewOperationsAfter = Object.values((await f.store.read()).operations).filter((operation) => operation.action?.kind === 'dispatch_assignment' && (operation.action.payload as Record<string, unknown>).role === 'review').length
  assert.equal(reviewOperationsAfter, reviewOperationsBefore)
})

test('unsupported_start_or_resume_blocks_without_faking_a_running_agent', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  const packet = await f.assignments.prepareAssignment(1, 'implement', f.lead) as Packet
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
  const feedback = unwrap<{ continuation: Continuation }>(
    await fresh.call('feedback', { taskId: 1, sourceRef: 'no-session-message', rawText: 'continue somehow', targetRole: 'implement' }),
  )
  assert.equal(feedback.continuation.waitingFor, 'continuation_unavailable')
  assert.equal(feedback.continuation.assignmentId, null)
  assert.ok((await fresh.workflow()).blockers.some((blocker) => blocker.code === 'continuation_unavailable'))
})

test('accepted_running_and_submitted_phases_are_distinct', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  const packet = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('phase-session') }) as Packet
  assert.equal(packet.phase, 'prepared')
  assert.equal((await f.workflow()).assignments[packet.assignmentId]!.state, 'prepared')
  const actor = await f.capabilities.verify(packet.capability!.secret)
  assert.equal(unwrap<{ phase: string }>(await f.assignments.ackAssignment({ taskId: 1, assignmentId: packet.assignmentId }, actor)).phase, 'accepted')
  const start = unwrap<{ phase: string }>(await f.call('assignment.transition', { action: 'start', taskId: 1, assignmentId: packet.assignmentId, reviewerId: null, role: 'implement', sessionRef: session('phase-session'), reason: null }, actor))
  assert.equal(start.phase, 'accepted', 'the service cannot start a Harness agent, so running is never fabricated')
  const failed = unwrap<{ phase: string }>(await f.call('assignment.transition', { action: 'fail', taskId: 1, assignmentId: packet.assignmentId, reviewerId: null, role: 'implement', sessionRef: session('phase-session'), reason: 'host aborted' }, actor))
  assert.equal(failed.phase, 'failed')

  const scenarioFixture = scenario()
  const reviewTransition = decide(scenarioFixture.snapshot, {
    schemaVersion: 1, requestId: 'review-submits-assignment', expectedVersion: { ...scenarioFixture.facts.workflow.stamp }, command: reviewCommand(),
  }, scenarioFixture.reviewer)
  assert.equal(changedWorkflow(reviewTransition).assignments['review-behavior']!.state, 'submitted')
  assert.equal(changedWorkflow(reviewTransition).assignments.implement!.state, 'running')
})

test('sequential_review_supplements_require_resolution_then_preserve_review_history', () => {
  const f = scenario({ policy: { reviewers: [{ id: 'behavior', focus: 'requirements' }, { id: 'quality', focus: 'code' }] } })
  f.facts.workflow.findings.finding = {
    findingId: 'finding', taskKey: 'task-1', reviewId: 'review-behavior', revisionId: 'revision-1', severity: 'major',
    summary: 'needs repair', evidence: 'reproduction', status: 'fixed', repairIntent: 'repair', fixedInRevisionId: 'revision-1',
    createdAt: f.task.createdAt, updatedAt: f.task.updatedAt,
  }
  const firstEnvelope: CommandEnvelope = { schemaVersion: 1, requestId: 'approve-incomplete', expectedVersion: currentStamp(f.task, f.facts), command: reviewCommand() }
  assert.throws(() => decide(f.snapshot, firstEnvelope, f.reviewer), /invalid_request/)
  assert.equal(f.snapshot.workflows['task-1']!.assignments['review-behavior']!.state, 'running', 'an incomplete approval must not terminate the review assignment')

  const completeCommand: Command = {
    kind: 'review.submit', taskId: 1, revisionId: 'revision-1', verdict: 'approve', findings: [],
    resolutions: [{ findingId: 'finding', status: 'verified', note: 'verified on this revision' }], evidenceLevel: 'assignment-scoped',
  }
  const accepted = decide(f.snapshot, { ...firstEnvelope, requestId: 'approve-complete', command: completeCommand }, f.reviewer)
  const after = changedWorkflow(accepted)
  assert.equal(after.findings.finding!.status, 'verified')
  assert.equal(after.assignments['review-behavior']!.state, 'submitted')
  assert.equal(Object.values(after.reviews).filter((review) => review.assignmentId === 'review-behavior').length, 2, 'the earlier review history is retained')
  applyTransitionToScenario(f, accepted)
  const nextStamp = currentStamp(f.snapshot.localTasks['1']!, factsFromSnapshot(f.snapshot, f.snapshot.localTasks['1']!, f.snapshot.workflows['task-1']!))
  assert.throws(() => decide(f.snapshot, { schemaVersion: 1, requestId: 'approve-retry', expectedVersion: nextStamp, command: completeCommand }, f.reviewer), /authorization_required/)
})

test('all_review_lines_and_resolutions_are_required', () => {
  const f = scenario({ policy: { reviewers: [{ id: 'behavior', focus: 'requirements' }, { id: 'quality', focus: 'code' }] } })
  delete f.facts.workflow.reviews['review-quality']
  const behavior = decide(f.snapshot, {
    schemaVersion: 1, requestId: 'behavior-approval', expectedVersion: { ...f.facts.workflow.stamp }, command: reviewCommand(),
  }, f.reviewer)
  const afterBehavior = changedWorkflow(behavior)
  assert.equal(deriveWorkflow(f.task, { ...f.facts, workflow: afterBehavior }, f.policy).phase, 'review', 'one review line cannot unlock the next phase')

  f.snapshot.workflows['task-1'] = afterBehavior
  f.snapshot.localTasks['1'] = changedTask(behavior)
  const qualityActor = { ...f.reviewer, principalId: 'reviewer-quality', assignmentId: 'review-quality', sessionRef: { ...f.reviewer.sessionRef!, session: 'review-quality' } }
  const quality = decide(f.snapshot, {
    schemaVersion: 1, requestId: 'quality-approval', expectedVersion: { ...afterBehavior.stamp }, command: reviewCommand(),
  }, qualityActor)
  assert.equal(deriveWorkflow(changedTask(quality), { ...f.facts, workflow: changedWorkflow(quality) }, f.policy).phase, 'ready')

  assert.throws(() => decide(f.snapshot, { schemaVersion: 1, requestId: 'self-review', expectedVersion: { ...afterBehavior.stamp }, command: reviewCommand() }, f.implementer), /authorization_required/)
})

test('prepare_is_blocked_for_paused_closed_moved_and_uncertain_tasks_on_both_entries', async (t) => {
  const mutations: { name: string; mutate(draft: import('../src/contracts/backend.ts').ProjectSnapshot): void }[] = [
    { name: 'paused', mutate: (draft) => { draft.workflows['task-1']!.paused = true } },
    { name: 'closed', mutate: (draft) => { draft.localTasks['1']!.nativeState = 'closed' } },
  ]
  for (const entry of mutations) {
    const f = await applicationFixture(t, { designRequired: false })
    const before = await f.store.read()
    await f.store.transact(before.tip, entry.mutate)
    await assert.rejects(() => f.assignments.prepareAssignment(1, 'implement', f.lead), /stale_version/, entry.name)
    const command = await f.call('assignment.transition', { action: 'prepare', taskId: 1, assignmentId: null, reviewerId: null, role: 'implement', sessionRef: null, reason: null }, f.lead)
    assert.equal(command.ok, false, entry.name)
    if (!command.ok) assert.equal(command.error.code, 'stale_version', entry.name)
  }

  // A live target move is observed from Git, not by rewriting the frozen task evidence.
  const moved = await applicationFixture(t, { designRequired: false })
  moved.repo.write('target-moved.txt', 'move the configured target')
  moved.repo.git(['add', 'target-moved.txt'])
  moved.repo.git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'move target'])
  await assert.rejects(() => moved.assignments.prepareAssignment(1, 'implement', moved.lead), /stale_version/)
  const movedCommand = await moved.call('assignment.transition', { action: 'prepare', taskId: 1, assignmentId: null, reviewerId: null, role: 'implement', sessionRef: null, reason: null }, moved.lead)
  assert.equal(movedCommand.ok, false)
  if (!movedCommand.ok) assert.equal(movedCommand.error.code, 'stale_version')

  const uncertain = await applicationFixture(t, { designRequired: false })
  const packet = await uncertain.assignments.prepareAssignment(1, 'implement', uncertain.lead) as Packet
  const snapshot = await uncertain.store.read()
  await uncertain.store.transact(snapshot.tip, (draft) => { draft.operations[packet.operationId]!.state = 'uncertain' })
  await assert.rejects(() => uncertain.assignments.prepareAssignment(1, 'implement', uncertain.lead), /stale_version/)
})

test('feedback_then_advance_keeps_the_frozen_action_and_identity', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  const implement = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('implement-session') }) as Packet
  const actor = await f.capabilities.verify(implement.capability!.secret)
  unwrap(await f.assignments.ackAssignment({ taskId: 1, assignmentId: implement.assignmentId }, actor))
  const feedback = unwrap<{ continuation: Continuation }>(
    await f.call('feedback', { taskId: 1, sourceRef: 'advance-source', rawText: 'advance after feedback', targetRole: 'implement' }),
  )
  const assignment = (await f.workflow()).assignments[feedback.continuation.assignmentId!]!
  assert.ok(assignment.operationId)
  const before = structuredClone((await f.store.read()).operations[assignment.operationId!]!.action)
  const advance = await f.call('advance', { taskId: 1 }, f.lead)
  assert.equal(advance.ok, true, JSON.stringify(advance))
  const after = (await f.store.read()).operations[assignment.operationId!]!
  assert.deepEqual(after.action, before, 'a persisted frozen action must never be rewritten')
  assert.equal((await f.workflow()).assignments[feedback.continuation.assignmentId!]!.operationId, assignment.operationId)
})

test('prepare_retry_blocks_after_the_bound_workspace_is_lost', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  const packet = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('lost-session') }) as Packet
  const actor = await f.capabilities.verify(packet.capability!.secret)
  unwrap(await f.assignments.ackAssignment({ taskId: 1, assignmentId: packet.assignmentId }, actor))
  const area = await f.workspace.verify(packet.workspaceId!, packet.stamp)
  rmSync(area.cwd, { recursive: true, force: true })

  await assert.rejects(() => f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('lost-session') }), /continuation_unavailable/)
  const command = await f.call('assignment.transition', { action: 'prepare', taskId: 1, assignmentId: null, reviewerId: null, role: 'implement', sessionRef: session('lost-session'), reason: null }, f.lead)
  assert.equal(command.ok, false)
  if (!command.ok) assert.ok(['continuation_unavailable', 'workspace_conflict'].includes(command.error.code), command.error.code)
  assert.equal((await f.workflow()).assignments[packet.assignmentId]!.workspaceId, packet.workspaceId, 'the original recovery identity is preserved')
  assert.equal(existsSync(area.cwd), false, 'no empty replacement area is created')
})

test('old_source_replay_uses_the_frozen_task_book_after_requirements_update', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  const implement = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('frozen-session') }) as Packet
  const actor = await f.capabilities.verify(implement.capability!.secret)
  unwrap(await f.assignments.ackAssignment({ taskId: 1, assignmentId: implement.assignmentId }, actor))
  const first = unwrap<{ continuation: Continuation }>(
    await f.call('feedback', { taskId: 1, sourceRef: 'frozen-source', rawText: 'old requirements feedback', targetRole: 'implement' }),
  )
  assert.ok(first.continuation.instructions.split('\n').includes('requirements'))

  const update = await f.call('task.update', { taskId: 1, title: null, body: 'new requirements after source', acceptance: null, target: null, policy: null }, f.lead)
  assert.equal(update.ok, true, JSON.stringify(update))
  const replay = unwrap<{ duplicateSource: boolean; continuation: Continuation }>(
    await f.call('feedback', { taskId: 1, sourceRef: 'frozen-source', rawText: 'old requirements feedback', targetRole: 'implement' }),
  )
  assert.equal(replay.duplicateSource, true)
  assert.equal(replay.continuation.assignmentId, first.continuation.assignmentId)
  assert.equal(replay.continuation.instructions.includes('new requirements after source'), false, 'no current body may be attached to the old stamp')
  assert.ok(replay.continuation.instructions.split('\n').includes('requirements'), 'the frozen requirements body is replayed')
  assert.ok(replay.continuation.instructions.includes('requirements=1'), 'the old stamp stays old')
  const operation = (await f.store.read()).operations[first.continuation.operationId!]!
  const frozen = operation.frozenRequest as Record<string, unknown>
  assert.equal((frozen.task as Record<string, unknown>).body, 'requirements')
})

test('interrupted_prepare_preserves_the_original_request_identity', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  let failOnce = true
  const flaky: WorkspacePort = {
    ensure: async (action) => {
      if (failOnce) { failOnce = false; throw new Error('simulated interruption after intent commit') }
      return f.workspace.ensure(action)
    },
    verify: (id, stamp) => f.workspace.verify(id, stamp),
    attach: (input, actor) => f.workspace.attach(input, actor),
  }
  const app = createApplication({ store: f.store, workspace: flaky, executor: null, backends: { get: () => { throw new Error('no remote backend') } }, clock: f.deps.clock, ids: f.deps.ids })
  const snapshot = await f.store.read()
  const task = snapshot.localTasks['1']!
  const stamp = currentStamp(task, factsFromSnapshot(snapshot, task, snapshot.workflows[task.taskKey]!))
  const original: CommandEnvelope = {
    schemaVersion: 1,
    requestId: 'original-prepare-request',
    expectedVersion: stamp,
    command: { kind: 'assignment.transition', action: 'prepare', taskId: 1, assignmentId: null, reviewerId: null, role: 'implement', sessionRef: session('original-session'), reason: null },
  }
  let interrupted = false
  try { await app.execute(original, f.lead) } catch (error) { interrupted = String(error).includes('simulated interruption') }
  assert.equal(interrupted, true)

  const pending = (await f.store.read()).requests[digest(original.requestId)]!
  assert.equal(pending.pending, true, 'the original request identity is persisted with the first intent transaction')
  assert.equal(pending.digest, requestDigest(original, f.lead))
  assert.equal(pending.actorId, f.lead.principalId)
  const assignment = Object.values((await f.workflow()).assignments).find((candidate) => candidate.role === 'implement')!
  assert.deepEqual(assignment.sessionRef, session('original-session'))

  const altered = structuredClone(original)
  if (altered.command.kind !== 'assignment.transition') throw new Error('fixture')
  altered.command.sessionRef = session('different-session')
  const refused = await app.execute(altered, f.lead)
  assert.equal(refused.ok, false)
  if (!refused.ok) assert.equal(refused.error.code, 'request_digest_mismatch')
  assert.deepEqual((await f.workflow()).assignments[assignment.assignmentId]!.sessionRef, session('original-session'), 'a different input cannot take the request identity')

  const resumed = await app.execute(original, f.lead)
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  if (resumed.ok) assert.deepEqual((resumed.data as { sessionRef: unknown }).sessionRef, session('original-session'))
  const completed = (await f.store.read()).requests[digest(original.requestId)]!
  assert.notEqual(completed.pending, true)
})

test('packet_contains_verbatim_feedback_and_review_preparation_waits_for_its_phase', async (t) => {
  const f = await applicationFixture(t, { designRequired: false })
  const packet = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('book-session') }) as Packet
  unwrap(await f.call('feedback', { taskId: 1, sourceRef: 'book-source', rawText: '  keep this exactly \t ', targetRole: 'implement' }))
  const continuation = await f.assignments.prepareAssignment(1, 'implement', f.lead, { sessionRef: session('book-session') }) as Packet
  assert.ok(continuation.feedback.some((entry) => entry.sourceRef === 'book-source' && entry.rawText === '  keep this exactly \t '), 'feedback is verbatim in the packet')
  assert.notEqual(continuation.assignmentId, packet.assignmentId, 'new feedback inputs mint a new continuation assignment')
  await assert.rejects(() => f.assignments.prepareAssignment(1, 'review', f.lead, { reviewerId: 'behavior' }), /stale_version/)
})
