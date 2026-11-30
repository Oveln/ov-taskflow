import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { deriveWorkflow } from '../src/domain/workflow.ts'
import { scenario } from './helpers.ts'

// A missing design approval must never dispatch implementation, even with old delivery evidence.
test('no_implementation_action_before_design_decision', () => {
  const f = scenario({ policy: { designRequired: true } })
  f.facts.workflow.decisionRequests['design-request']!.state = 'pending'
  f.facts.workflow.decisionRequests['design-request']!.decision = null
  const result = deriveWorkflow(f.task, f.facts, f.policy)
  assert.equal(result.phase, 'awaiting_design_decision')
  assert.equal(result.waitingFor, 'user_decision')
  assert.equal(result.actions.some(action => typeof action.payload === 'object' && action.payload !== null && !Array.isArray(action.payload) && action.payload.role === 'implement'), false)
  assert.equal(result.needsDecision[0]?.requestId, 'design-request')
  f.facts.workflow.designs = {}
  assert.equal(deriveWorkflow(f.task, f.facts, f.policy).phase, 'awaiting_design')
})

test('old_revision_never_approves_new_head', () => {
  const f = scenario()
  assert.equal(deriveWorkflow(f.task, f.withStaleApproval, f.policy).phase, 'review')
  assert.equal(deriveWorkflow(f.task, f.withMissingCheck, f.policy).phase, 'checks')
  assert.equal(deriveWorkflow(f.task, f.withAllEvidence, f.policy).phase, 'ready')
  const before = structuredClone(f.facts)
  f.facts.workflow.stamp.head = 'd'.repeat(40)
  assert.notEqual(deriveWorkflow(f.task, f.facts, f.policy).phase, 'ready')
  assert.deepEqual(f.facts.workflow.reviews, before.workflow.reviews)
})

test('native_closed_is_not_delivered', () => {
  const f = scenario()
  const result = deriveWorkflow(f.task, f.withNativeCloseOnly, f.policy)
  assert.equal(result.compliance, 'unmet')
  assert.notEqual(result.phase, 'delivered')
  assert.ok(result.blockers.some(blocker => blocker.code === 'closed_externally'))
  assert.deepEqual(result.actions, [])
  const merged = deriveWorkflow(f.task, { ...f.withNativeCloseOnly, nativeMerged: true }, f.policy)
  assert.equal(merged.compliance, 'unmet')
  assert.notEqual(merged.phase, 'delivered')
})

test('config_change_invalidates_affected_gate', () => {
  const f = scenario()
  const before = structuredClone(f.facts)
  const changed = { ...f.facts, configRevision: 1 }
  assert.equal(deriveWorkflow(f.task, changed, { ...f.policy, reviewers: [...f.policy.reviewers, { id: 'quality', focus: 'quality' }] }).phase, 'review')
  assert.deepEqual(f.facts, before)
  const strictDesign = scenario({ policy: { designRequired: true } })
  assert.equal(deriveWorkflow(strictDesign.task, { ...strictDesign.facts, configRevision: 1 }, strictDesign.policy).phase, 'awaiting_design')
})

test('new_requirements_or_feedback_invalidate_old_evidence_without_deleting_it', () => {
  for (const field of ['requirementsVersion', 'feedbackVersion'] as const) {
    const f = scenario(), before = structuredClone(f.facts.workflow.reviews)
    f.facts.workflow.stamp[field]++
    assert.equal(deriveWorkflow(f.task, f.facts, f.policy).phase, 'implement')
    assert.deepEqual(f.facts.workflow.reviews, before)
  }
})

test('latest_failed_pending_or_unproved_check_revokes_old_green', () => {
  for (const state of ['failed', 'pending', 'error'] as const) {
    const f = scenario(), first = f.facts.workflow.checkAttempts['attempt-test']!
    f.facts.workflow.checkAttempts.rerun = { ...first, attemptId: 'rerun', state, startedAt: '2026-11-30T01:00:00Z', completedAt: null, exitCode: null }
    assert.equal(deriveWorkflow(f.task, f.facts, f.policy).phase, 'checks')
  }
  const f = scenario(); f.facts.workflow.checkAttempts['attempt-test']!.outputDigest = null
  assert.equal(deriveWorkflow(f.task, f.facts, f.policy).phase, 'checks')
})

test('later_check_rerun_revokes_green_across_timestamp_offsets', () => {
  const f = scenario(), first = f.facts.workflow.checkAttempts['attempt-test']!
  f.facts.workflow.checkAttempts.rerun = { ...first, attemptId: 'rerun', state: 'pending', startedAt: '2026-11-29T23:30:00-01:00', completedAt: null, exitCode: null }
  assert.equal(deriveWorkflow(f.task, f.facts, f.policy).phase, 'checks')
})

test('current_request_changes_verdict_requires_repair_even_without_a_new_finding', () => {
  const f = scenario()
  f.facts.workflow.reviews['review-behavior']!.verdict = 'request_changes'
  assert.equal(deriveWorkflow(f.task, f.facts, f.policy).phase, 'changes_requested')
})

test('paused_and_unbound_reviewers_cannot_dispatch_or_unlock', () => {
  const f = scenario()
  f.facts.workflow.paused = true
  assert.ok(deriveWorkflow(f.task, f.facts, f.policy).blockers.some(b => b.code === 'paused'))
  assert.deepEqual(deriveWorkflow(f.task, f.facts, f.policy).actions, [])
  f.facts.workflow.paused = false
  f.facts.workflow.assignments['review-behavior']!.principalId = 'implementer'
  assert.equal(deriveWorkflow(f.task, f.facts, f.policy).phase, 'review')
})

test('unstamped_legacy_evidence_and_prototype_reviewer_names_fail_closed', () => {
  const f = scenario({ policy: { reviewers: [{ id: '__proto__', focus: 'bound line' }] } })
  assert.equal(deriveWorkflow(f.task, f.facts, f.policy).phase, 'ready')
  delete f.facts.workflow.reviews['review-__proto__']!.stamp
  assert.equal(deriveWorkflow(f.task, f.facts, f.policy).phase, 'review')
})

test('unstamped_delivery_and_closed_pull_request_cannot_unlock_or_dispatch', () => {
  const f = scenario()
  delete f.facts.workflow.deliveries['revision-1']!.stamp
  assert.equal(deriveWorkflow(f.task, f.facts, f.policy).phase, 'implement')
  const closed = deriveWorkflow(f.task, { ...f.withStaleApproval, nativePullRequestState: 'closed' }, f.policy)
  assert.ok(closed.blockers.some(blocker => blocker.code === 'closed_externally'))
  assert.deepEqual(closed.actions, [])
})

function approveCurrentRequest(f: ReturnType<typeof scenario>, kind: 'acceptance' | 'merge', contentHash: string): void {
  const workflow = f.facts.workflow, stamp = workflow.stamp, requestId = kind + '-request'
  const decision = { decisionId: kind + '-decision', requestId, verdict: 'approved' as const, evidenceLevel: 'operator-attested' as const, evidence: 'user explicitly approved this version', decidedBy: 'lead', decidedAt: f.task.createdAt }
  workflow.decisions[decision.decisionId] = decision
  workflow.decisionRequests[requestId] = { requestId, taskKey: f.task.taskKey, kind, revisionId: stamp.revisionId, head: stamp.head, targetRef: stamp.targetRef, stamp: { ...stamp }, policyDigest: createHash('sha256').update(JSON.stringify(f.policy)).digest('hex'), contentHash, state: 'decided', decision, createdAt: f.task.createdAt }
}

test('acceptance_free_policy_reaches_merge_pending_and_exact_verified_delivery', () => {
  const f = scenario({ policy: { acceptanceRequired: false } }), stamp = f.facts.workflow.stamp
  assert.equal(deriveWorkflow(f.task, f.facts, f.policy).phase, 'merge_pending')
  const hash = createHash('sha256').update(JSON.stringify({ revisionId: stamp.revisionId, head: stamp.head, targetRef: stamp.targetRef, baseOid: stamp.baseOid })).digest('hex')
  approveCurrentRequest(f, 'merge', hash)
  assert.equal(deriveWorkflow(f.task, f.facts, f.policy).phase, 'merge_pending')
  assert.equal(deriveWorkflow(f.task, { ...f.facts, verifiedMerge: { verified: true, stamp: { ...stamp, head: 'c'.repeat(40) } } }, f.policy).phase, 'merge_pending')
  const delivered = deriveWorkflow(f.task, { ...f.facts, verifiedMerge: { verified: true, stamp: { ...stamp } } }, f.policy)
  assert.equal(delivered.phase, 'delivered')
  assert.equal(delivered.waitingFor, 'none')
})

test('required_acceptance_plan_material_and_approval_reach_merge_pending', () => {
  const f = scenario(), workflow = f.facts.workflow, stamp = workflow.stamp
  assert.equal(deriveWorkflow(f.task, f.facts, f.policy).phase, 'ready')
  const plan = { planId: 'acceptance-plan', taskKey: f.task.taskKey, kind: 'cli' as const, deliverableEvidence: 'reproducible CLI output', demoCommand: 'node demo.mjs', environment: 'fixed head', checklist: ['expected output'], frozenAt: f.task.createdAt }
  workflow.acceptancePlans[plan.planId] = plan
  f.task.acceptancePlanId = plan.planId
  f.facts.acceptanceStarted = true
  const missing = deriveWorkflow(f.task, f.facts, f.policy)
  assert.equal(missing.phase, 'awaiting_acceptance_material')
  assert.equal(missing.waitingFor, 'harness_dispatch')
  const run = { runId: 'acceptance-run', taskKey: f.task.taskKey, planId: plan.planId, revisionId: stamp.revisionId!, head: stamp.head!, workspaceId: 'acceptance-workspace', artifactIds: [], addressOrCommand: 'node demo.mjs', hostJobRef: 'demo-job', state: 'running' as const, stamp: { ...stamp }, policyDigest: createHash('sha256').update(JSON.stringify(f.policy)).digest('hex'), evidenceLevel: 'operator-attested' as const, submittedAt: f.task.createdAt, updatedAt: f.task.createdAt }
  workflow.acceptanceRuns[run.runId] = run
  f.facts.acceptanceFresh = true
  const awaiting = deriveWorkflow(f.task, f.facts, f.policy)
  assert.equal(awaiting.phase, 'awaiting_acceptance')
  assert.equal(awaiting.waitingFor, 'user_acceptance')
  approveCurrentRequest(f, 'acceptance', createHash('sha256').update(JSON.stringify({ plan, run })).digest('hex'))
  const approved = deriveWorkflow(f.task, f.facts, f.policy)
  assert.equal(approved.phase, 'merge_pending')
  assert.equal(approved.waitingFor, 'user_decision')
})

test('ready_without_required_acceptance_plan_is_visibly_blocked', () => {
  const f = scenario()
  const result = deriveWorkflow(f.task, f.facts, f.policy)
  assert.equal(result.phase, 'ready')
  assert.ok(result.blockers.some(blocker => blocker.code === 'missing_evidence' && /unfrozen acceptance plan/i.test(blocker.detail)))
  assert.equal(result.waitingFor, 'external')
  assert.deepEqual(result.actions, [])
})

test('derivation_is_repeatable_and_does_not_mutate_inputs', () => {
  const f = scenario({ workflow: { deliveries: {}, reviews: {}, checkAttempts: {} }, stamp: { revisionId: null, head: null } })
  const before = structuredClone(f)
  const a = deriveWorkflow(f.task, f.facts, f.policy), b = deriveWorkflow(f.task, f.facts, f.policy)
  assert.deepEqual(a, b)
  assert.deepEqual(f, before)
  assert.equal(a.phase, 'implement')
  assert.equal(a.waitingFor, 'harness_dispatch')
  assert.ok(a.actions.some(action => action.kind === 'dispatch_assignment'))
})
