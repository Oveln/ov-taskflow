import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { Command, CommandEnvelope } from '../src/contracts/commands.ts'
import type { Finding, Task, WorkflowState } from '../src/contracts/model.ts'
import { decide } from '../src/domain/decisions.ts'
import { deriveWorkflow } from '../src/domain/workflow.ts'
import { projectQuery } from '../src/application/query.ts'
import { scenario } from './helpers.ts'

function envelope(f: ReturnType<typeof scenario>, command: Command, requestId = 'command-1'): CommandEnvelope {
  return { schemaVersion: 1, requestId, expectedVersion: { ...f.facts.workflow.stamp }, command }
}
function changedWorkflow(transition: ReturnType<typeof decide>): WorkflowState {
  const change = transition.entityChanges.find(item => item.entity === 'workflow')
  assert.ok(change)
  return change.value as WorkflowState
}
function finding(f: ReturnType<typeof scenario>): Finding {
  return { findingId: 'finding', taskKey: 'task-1', reviewId: 'review-behavior', revisionId: 'revision-1', severity: 'major', summary: 'bug', evidence: 'reproduction', status: 'open', repairIntent: 'repair original finding', createdAt: f.task.createdAt, updatedAt: f.task.updatedAt }
}

test('repair_fixed_is_atomic_with_new_revision', () => {
  const f = scenario()
  f.facts.workflow.findings.finding = finding(f)
  const command = envelope(f, { kind: 'delivery.submit', taskId: 1, revisionId: 'revision-2', branch: 'task/1', head: 'c'.repeat(40), baseOid: f.task.target.baseOid, targetRef: f.task.target.targetRef, fixes: [{ findingId: 'finding', summary: 'repair' }] })
  const before = structuredClone(f.snapshot)
  const transition = decide(f.snapshot, command, f.implementer)
  const workflow = changedWorkflow(transition)
  assert.equal(workflow.deliveries['revision-2']?.head, 'c'.repeat(40))
  assert.equal(workflow.findings.finding?.status, 'fixed')
  assert.equal(workflow.findings.finding?.reviewId, 'review-behavior')
  assert.equal(workflow.findings.finding?.revisionId, 'revision-1')
  assert.equal(workflow.findings.finding?.fixedInRevisionId, 'revision-2')
  assert.equal(workflow.phase, 'review')
  assert.deepEqual(f.snapshot, before)
  assert.throws(() => decide(f.snapshot, command, { ...f.implementer, principalId: 'impostor' }), /authorization_required/)
})

test('approve_requires_resolution_of_fixed_findings_then_supplement_verifies', () => {
  const f = scenario()
  f.facts.workflow.findings.finding = { ...finding(f), status: 'fixed', fixedInRevisionId: 'revision-1' }
  const command = envelope(f, { kind: 'review.submit', taskId: 1, revisionId: 'revision-1', verdict: 'approve', findings: [], resolutions: [], evidenceLevel: 'assignment-scoped' })
  // An incomplete approval is not a terminal submission: the review assignment must remain usable
  // for the same-version, original-line resolution supplement.
  assert.throws(() => decide(f.snapshot, command, f.reviewer), /invalid_request/)
  assert.equal(f.snapshot.workflows['task-1']!.assignments['review-behavior']!.state, 'running')
  if (command.command.kind !== 'review.submit') throw new Error('fixture')
  command.command.resolutions = [{ findingId: 'finding', status: 'verified', note: 'verified on current head' }]
  const verified = changedWorkflow(decide(f.snapshot, command, f.reviewer))
  assert.equal(verified.findings.finding?.status, 'verified')
  assert.equal(verified.assignments['review-behavior']!.state, 'submitted')
  assert.equal(deriveWorkflow(f.task, { ...f.facts, workflow: verified }, f.policy).phase, 'ready')
})

test('only_original_logical_review_line_may_verify_and_no_self_review', () => {
  const f = scenario({ policy: { reviewers: [{ id: 'behavior', focus: 'behavior' }, { id: 'quality', focus: 'quality' }] } })
  f.facts.workflow.findings.finding = { ...finding(f), status: 'fixed', fixedInRevisionId: 'revision-1' }
  const command = envelope(f, { kind: 'review.submit', taskId: 1, revisionId: 'revision-1', verdict: 'approve', findings: [], resolutions: [{ findingId: 'finding', status: 'verified', note: 'verified' }], evidenceLevel: 'assignment-scoped' })
  const other = { ...f.reviewer, principalId: 'reviewer-quality', assignmentId: 'review-quality', sessionRef: { ...f.reviewer.sessionRef!, session: 'review-quality' } }
  assert.throws(() => decide(f.snapshot, command, other), /authorization_required/)
  assert.throws(() => decide(f.snapshot, command, f.implementer), /authorization_required/)
  f.facts.workflow.assignments['review-behavior']!.principalId = 'implementer'
  assert.throws(() => decide(f.snapshot, command, { ...f.reviewer, principalId: 'implementer' }), /authorization_required/)
})

test('decision_requires_current_request_hash_target_policy_and_evidence_threshold', () => {
  const f = scenario({ policy: { designRequired: true, minimumDecisionEvidence: 'host-verified' } })
  const request = f.facts.workflow.decisionRequests['design-request']!
  request.state = 'pending'; request.decision = null
  const command = envelope(f, { kind: 'decision.record', taskId: 1, requestId: request.requestId, verdict: 'approved', evidence: '  original user message  ', evidenceLevel: 'operator-attested' })
  assert.throws(() => decide(f.snapshot, command, f.lead), /capability_missing/)
  if (command.command.kind !== 'decision.record') throw new Error('fixture')
  command.command.evidenceLevel = 'host-verified'
  assert.throws(() => decide(f.snapshot, command, f.lead), /authorization_required/)
  const host = { ...f.lead, evidenceLevel: 'host-verified' as const }
  const workflow = changedWorkflow(decide(f.snapshot, command, host))
  assert.equal(workflow.decisionRequests['design-request']?.decision?.evidence, '  original user message  ')
  for (const field of ['contentHash', 'policyDigest', 'head', 'targetRef'] as const) {
    const bad = structuredClone(f.snapshot), req = bad.workflows['task-1']!.decisionRequests['design-request']!
    if (field === 'targetRef') req.targetRef = 'refs/heads/other'
    else if (field === 'head') req.head = 'd'.repeat(40)
    else req[field] = 'd'.repeat(64)
    assert.throws(() => decide(bad, command, host), /stale_version/, field)
  }
})

test('caller_controlled_request_assignment_and_finding_keys_are_prototype_safe', () => {
  const f = scenario()
  const request = envelope(f, { kind: 'decision.record', taskId: 1, requestId: '__proto__', verdict: 'approved', evidence: 'message', evidenceLevel: 'operator-attested' })
  assert.throws(() => decide(f.snapshot, request, f.lead), /not_found/)
  const review = envelope(f, { kind: 'review.submit', taskId: 1, revisionId: 'revision-1', verdict: 'approve', findings: [], resolutions: [], evidenceLevel: 'assignment-scoped' })
  assert.throws(() => decide(f.snapshot, review, { ...f.reviewer, assignmentId: 'constructor' }), /authorization_required/)
  if (review.command.kind !== 'review.submit') throw new Error('fixture')
  review.command.resolutions = [{ findingId: 'toString', status: 'verified', note: 'no' }]
  assert.throws(() => decide(f.snapshot, review, f.reviewer), /not_found/)
})

test('stale_input_versions_and_design_hash_are_rejected_without_mutation', () => {
  const f = scenario({ policy: { designRequired: true } })
  for (const field of ['taskVersion', 'requirementsVersion', 'feedbackVersion', 'configRevision'] as const) {
    const command = envelope(f, { kind: 'feedback', taskId: 1, sourceRef: 'msg', rawText: 'change', targetRole: 'implement' })
    command.expectedVersion![field]++
    assert.throws(() => decide(f.snapshot, command, f.lead), /stale_version/)
  }
  const assignment = { ...f.facts.workflow.assignments.implement!, assignmentId: 'design', role: 'design' as const, principalId: 'designer' }
  f.facts.workflow.assignments.design = assignment
  const actor = { ...f.implementer, assignmentId: 'design', role: 'design' as const, principalId: 'designer' }
  const command = envelope(f, { kind: 'design.submit', taskId: 1, revisionId: 'input-1', content: 'actual content', designHash: createHash('sha256').update('different').digest('hex'), evidenceLevel: 'assignment-scoped' })
  assert.throws(() => decide(f.snapshot, command, actor), /invalid_request/)
})

test('design_submission_and_bound_approval_open_implementation_without_ambient_values', () => {
  const f = scenario({ policy: { designRequired: true }, workflow: { designs: {}, decisionRequests: {}, decisions: {}, deliveries: {}, reviews: {}, checkPlans: {}, checkAttempts: {} }, stamp: { designHash: null, revisionId: null, head: null } })
  f.facts.workflow.assignments.designer = { ...f.facts.workflow.assignments.implement!, assignmentId: 'designer', role: 'design', principalId: 'designer' }
  const designer = { ...f.implementer, role: 'design' as const, assignmentId: 'designer', principalId: 'designer' }
  const content = ' approved plan ', designHash = createHash('sha256').update(content).digest('hex')
  const design = changedWorkflow(decide(f.snapshot, envelope(f, { kind: 'design.submit', taskId: 1, revisionId: 'input-1', content, designHash, evidenceLevel: 'assignment-scoped' }), designer))
  assert.equal(design.phase, 'awaiting_design_decision')
  const request = Object.values(design.decisionRequests)[0]!
  assert.equal(request.contentHash, designHash)
  assert.equal(request.stamp?.requirementsVersion, 1)
  f.snapshot.workflows['task-1'] = design
  f.snapshot.localTasks['1']!.taskVersion = design.stamp.taskVersion
  f.facts.workflow = design
  const approved = changedWorkflow(decide(f.snapshot, envelope(f, { kind: 'decision.record', taskId: 1, requestId: request.requestId, verdict: 'approved', evidence: 'user approved', evidenceLevel: 'operator-attested' }), f.lead))
  assert.equal(approved.phase, 'implement')
})

test('closed_or_merged_native_pull_request_cannot_receive_retroactive_review', () => {
  for (const state of ['closed', 'merged'] as const) {
    const f = scenario()
    f.snapshot.localPullRequests.pr = { localPullRequestId: 'pr', taskKey: 'task-1', backendRef: { ...f.task.backendRef, objectType: 'pr' }, sourceBranch: 'task/1', targetRef: f.task.target.targetRef, head: f.facts.workflow.stamp.head!, baseOid: f.task.target.baseOid, state, createdAt: f.task.createdAt, updatedAt: f.task.updatedAt }
    const command = envelope(f, { kind: 'review.submit', taskId: 1, revisionId: 'revision-1', verdict: 'approve', findings: [], resolutions: [], evidenceLevel: 'assignment-scoped' })
    assert.throws(() => decide(f.snapshot, command, f.reviewer), /stale_version/)
  }
})

test('design_revision_index_mismatch_keeps_decision_gate_closed', () => {
  const f = scenario({ policy: { designRequired: true } })
  f.facts.workflow.revisionId = 'new-input-revision'
  assert.equal(deriveWorkflow(f.task, f.facts, f.policy).phase, 'awaiting_design')
  const request = f.facts.workflow.decisionRequests['design-request']!
  request.state = 'pending'; request.decision = null
  const command = envelope(f, { kind: 'decision.record', taskId: 1, requestId: request.requestId, verdict: 'approved', evidence: 'old request', evidenceLevel: 'operator-attested' })
  assert.throws(() => decide(f.snapshot, command, f.lead), /stale_version/)
})

test('missing_decision_record_fails_closed_as_evidence_instead_of_throwing', () => {
  const f = scenario({ policy: { designRequired: true } })
  f.facts.workflow.decisions = {}
  assert.equal(deriveWorkflow(f.task, f.facts, f.policy).phase, 'awaiting_design_decision')
})

function assertPersistedProjection(f: ReturnType<typeof scenario>, transition: ReturnType<typeof decide>): WorkflowState {
  const workflow = changedWorkflow(transition), after = structuredClone(f.snapshot)
  after.localTasks['1'] = transition.entityChanges.find(change => change.entity === 'task')!.value as Task
  after.workflows['task-1'] = workflow
  const query = projectQuery(after, { kind: 'status', taskId: 1, cursor: null, limit: 10 }, f.lead)
  assert.equal(query.ok, true)
  if (!query.ok) throw new Error('query must succeed')
  assert.equal(workflow.phase, query.projection.workflowPhase)
  assert.equal(workflow.waitingFor, query.projection.waitingFor)
  assert.deepEqual(workflow.blockers, query.projection.blockers)
  return workflow
}

test('decide_persists_frozen_acceptance_phase_consistent_with_query', () => {
  const f = scenario()
  f.task.acceptancePlanId = 'acceptance-plan'
  f.facts.workflow.acceptancePlans['acceptance-plan'] = { planId: 'acceptance-plan', taskKey: 'task-1', kind: 'cli', deliverableEvidence: 'reproducible output', demoCommand: 'node demo.mjs', environment: null, checklist: ['correct output'], frozenAt: f.task.createdAt }
  const command = envelope(f, { kind: 'review.submit', taskId: 1, revisionId: 'revision-1', verdict: 'approve', findings: [], resolutions: [], evidenceLevel: 'assignment-scoped' })
  const transition = decide(f.snapshot, command, f.reviewer)
  assert.equal(changedWorkflow(transition).phase, 'awaiting_acceptance_material')
  assertPersistedProjection(f, transition)
})

test('decide_persists_native_state_blockers_and_waiting_like_query', () => {
  for (const state of ['issue_closed', 'pr_closed', 'pr_merged'] as const) {
    const f = scenario()
    if (state === 'issue_closed') f.task.nativeState = 'closed'
    else f.snapshot.localPullRequests.pr = { localPullRequestId: 'pr', taskKey: 'task-1', backendRef: { ...f.task.backendRef, objectType: 'pr' }, sourceBranch: 'task/1', targetRef: f.task.target.targetRef, head: f.facts.workflow.stamp.head!, baseOid: f.task.target.baseOid, state: state === 'pr_closed' ? 'closed' : 'merged', createdAt: f.task.createdAt, updatedAt: f.task.updatedAt }
    const transition = decide(f.snapshot, envelope(f, { kind: 'control', taskId: 1, action: 'resume', reason: 'record current state' }), f.lead)
    const workflow = changedWorkflow(transition)
    assert.equal(workflow.waitingFor, 'external', state)
    if (state !== 'pr_merged') assert.ok(workflow.blockers.some(blocker => blocker.code === 'closed_externally'), state)
    assertPersistedProjection(f, transition)
  }
})

test('pure_decide_is_repeatable_and_feedback_text_is_verbatim', () => {
  const f = scenario()
  const command = envelope(f, { kind: 'feedback', taskId: 1, sourceRef: 'user-message', rawText: ' \n  exact feedback\t ', targetRole: 'implement' })
  const before = structuredClone(f.snapshot)
  const a = decide(f.snapshot, command, f.lead), b = decide(f.snapshot, command, f.lead)
  assert.deepEqual(a, b)
  assert.deepEqual(f.snapshot, before)
  const workflow = changedWorkflow(a)
  assert.equal(Object.values(workflow.feedback)[0]?.rawText, ' \n  exact feedback\t ')
  assert.equal(workflow.stamp.feedbackVersion, 1)
  assert.deepEqual(workflow.reviews, before.workflows['task-1']!.reviews)
})
