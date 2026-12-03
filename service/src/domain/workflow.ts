import { acceptanceRunIsFresh } from './acceptance.ts'
import { verifyNativeCheck } from './ci.ts'
import type { CheckConfig, WorkflowPolicy } from '../contracts/config.ts'
import type { ProjectSnapshot } from '../contracts/backend.ts'
import type { Action, Blocker, CheckDefinition, DecisionNeed, DecisionRequest, LocalMergeTarget, NativeMergeTarget, Task, VersionStamp, WaitingFor, WorkflowPhase, WorkflowState } from '../contracts/model.ts'
import { compareTime, currentDelivery, digest, evidenceAtLeast, own, reviewRequestsChanges, reviewsSatisfied, stampMatches } from './review.ts'

export type WorkflowTask = Task
export interface WorkflowFacts {
  workflow: WorkflowState
  configRevision: number
  nativeState?: Task['nativeState']
  nativeMerged?: boolean
  nativePullRequestState?: 'open' | 'closed' | 'merged'
  /** The later acceptance coordinator has started preparing the frozen plan. */
  acceptanceStarted?: boolean
  acceptanceFresh?: boolean
  now?: number
  /** Only a separately verified exact merge may satisfy delivery; nativeMerged never does. */
  verifiedMerge?: { stamp: VersionStamp; verified: boolean }
}
export interface WorkflowProjection {
  phase: WorkflowPhase
  compliance: 'met' | 'unmet'
  waitingFor: WaitingFor
  blockers: Blocker[]
  needsDecision: DecisionNeed[]
  actions: Action[]
}
/** Snapshot facts shared by persisted transitions and read-only projections. */
export function factsFromSnapshot(snapshot: ProjectSnapshot, task: Task, workflow: WorkflowState, now?: number): WorkflowFacts {
  const pullRequests = Object.values(snapshot.localPullRequests).filter(pr => pr.taskKey === task.taskKey)
  const run = currentAcceptanceRun(workflow, { ...workflow.stamp, configRevision: snapshot.project.configRevision }, task.acceptancePlanId)
  const acceptanceFresh = now !== undefined && run?.state === 'running' && acceptanceRunIsFresh(run, now)
  const merged = pullRequests.find(pr => pr.state === 'merged')
  const localMerge = workflow.localMerge
  const verifiedMerge = localMerge && localMerge.confirmedAt && merged?.head === localMerge.stamp.head && merged.targetRef === localMerge.target.targetRef
    ? { stamp: localMerge.stamp, verified: true }
    : undefined
  return { workflow, configRevision: snapshot.project.configRevision, nativeState: task.nativeState, acceptanceStarted: task.acceptancePlanId !== null, acceptanceFresh, nativeMerged: !!merged, nativePullRequestState: pullRequests[0]?.state, verifiedMerge, now }
}
export function currentStamp(task: Task, facts: WorkflowFacts): VersionStamp { return { ...facts.workflow.stamp, taskVersion: task.taskVersion, configRevision: facts.configRevision, targetRef: task.target.targetRef, baseOid: task.target.baseOid } }
export function currentAcceptanceRun(workflow: WorkflowState, stamp: VersionStamp, planId?: string | null) {
  return Object.values(workflow.acceptanceRuns).filter(run => (planId === undefined || run.planId === planId) && stampMatches(run.stamp, stamp)).sort((a, b) => compareTime(a.submittedAt, b.submittedAt)).at(-1)
}
export function requestContentHash(workflow: WorkflowState, kind: DecisionRequest['kind'], stamp: VersionStamp, mergeTarget?: LocalMergeTarget | NativeMergeTarget): string | undefined {
  if (kind === 'design') return stamp.designHash ?? undefined
  if (kind === 'merge') {
    const revision = { revisionId: stamp.revisionId, head: stamp.head, targetRef: stamp.targetRef, baseOid: stamp.baseOid }
    return digest(mergeTarget ? { ...revision, mergeTarget, acceptance: requestContentHash(workflow, 'acceptance', stamp) ?? null } : revision)
  }
  const run = currentAcceptanceRun(workflow, stamp)
  const plan = run?.state === 'running' ? own(workflow.acceptancePlans, run.planId) : undefined
  return plan && run ? digest({ plan, run }) : undefined
}
export function requestIsCurrent(workflow: WorkflowState, request: DecisionRequest, stamp: VersionStamp, policy: WorkflowPolicy): boolean {
  if (request.taskKey !== workflow.taskKey || request.state === 'superseded' || !stampMatches(request.stamp, stamp, request.kind !== 'design') || request.policyDigest !== digest(policy) || request.targetRef !== stamp.targetRef || request.contentHash !== requestContentHash(workflow, request.kind, stamp, request.nativeMergeTarget ?? request.mergeTarget)) return false
  if (request.kind === 'design') return request.head === null && Object.values(workflow.designs).some(design => design.revisionId === workflow.revisionId && design.revisionId === request.revisionId && design.designHash === request.contentHash && digest(design.content) === design.designHash && stampMatches(design.stamp, stamp, false) && design.policyDigest === digest(policy))
  return request.revisionId === stamp.revisionId && request.head === stamp.head
}
export function approvedDecision(workflow: WorkflowState, kind: DecisionRequest['kind'], stamp: VersionStamp, policy: WorkflowPolicy): DecisionRequest | undefined {
  const latest = Object.values(workflow.decisionRequests).filter(request => request.kind === kind && requestIsCurrent(workflow, request, stamp, policy)).sort((a, b) => compareTime(a.createdAt, b.createdAt)).at(-1)
  const decision = latest?.decision
  const recorded = decision ? own(workflow.decisions, decision.decisionId) : undefined
  const approved = !!latest && latest.state === 'decided' && !!decision && decision.requestId === latest.requestId && decision.verdict === 'approved' && evidenceAtLeast(decision.evidenceLevel, policy.minimumDecisionEvidence) && !!recorded && digest(recorded) === digest(decision)
  return approved ? latest : undefined
}
function checkDefinitionMatches(definition: CheckDefinition, check: CheckConfig): boolean {
  if (definition.id !== check.id || !definition.required || definition.source !== check.source) return false
  if (definition.source === 'local' && check.source === 'local') return digest(definition.argv) === digest(check.argv)
  return definition.source !== 'local' && check.source !== 'local' && digest(definition.requirement) === digest(check.requirement)
}
export function currentCheckAttempt(workflow: WorkflowState, stamp: VersionStamp, policy: WorkflowPolicy, check: CheckConfig) {
    const plans = Object.values(workflow.checkPlans).filter(plan =>
      plan.supersededAt == null && plan.revisionId === stamp.revisionId && stampMatches(plan.stamp, stamp) &&
      plan.policyDigest === digest(policy) && plan.digest === digest(policy.checks) &&
      plan.checks.some(definition => checkDefinitionMatches(definition, check)))
    const plan = plans.sort((a, b) => compareTime(a.createdAt, b.createdAt)).at(-1)
    if (!plan) return undefined
    const attempts = Object.values(workflow.checkAttempts).filter(attempt => attempt.planId === plan.planId && attempt.checkId === check.id && attempt.revisionId === stamp.revisionId && attempt.head === stamp.head && stampMatches(attempt.stamp, stamp))
    return attempts.sort((a, b) => compareTime(a.startedAt, b.startedAt)).at(-1)
}
function checksSatisfied(workflow: WorkflowState, stamp: VersionStamp, policy: WorkflowPolicy, now?: number): boolean {
  return policy.checks.every(check => {
    const latest = currentCheckAttempt(workflow, stamp, policy, check)
    const passed = latest?.state === 'passed' && latest.exitCode === 0 && latest.completedAt !== null && latest.outputDigest !== null
    if (!passed || check.source === 'local') return passed
    return !!latest.nativeEvidence && !!stamp.head && !!stamp.baseOid && now !== undefined && verifyNativeCheck(check.requirement, latest.nativeEvidence, { sourceHead: stamp.head, targetHead: stamp.baseOid, mergeGroup: null, now }).accepted
  })
}
/** Pure fact projection: no time, randomness, IO, status assignment, or history mutation. */
export function deriveWorkflow(task: WorkflowTask, facts: WorkflowFacts, policy: WorkflowPolicy): WorkflowProjection {
  const workflow = facts.workflow, stamp = currentStamp(task, facts)
  const blockers = workflow.blockers.filter(blocker => !['paused', 'closed_externally', 'missing_evidence'].includes(blocker.code)).map(blocker => ({ ...blocker }))
  if (workflow.paused) blockers.push({ code: 'paused', detail: 'task is paused' })
  const closed = (facts.nativeState ?? task.nativeState) === 'closed' || facts.nativePullRequestState === 'closed'
  if (closed) blockers.push({ code: 'closed_externally', detail: 'native closure does not prove delivery; new dispatch is stopped' })
  let phase: WorkflowPhase = 'implement', waitingFor: WaitingFor = 'harness_dispatch'
  let role = 'implement', allGates = false
  const design = Object.values(workflow.designs).find(design => design.revisionId === workflow.revisionId && design.designHash === stamp.designHash && digest(design.content) === design.designHash && stampMatches(design.stamp, stamp, false) && design.policyDigest === digest(policy))
  const delivery = currentDelivery(workflow)
  const deliveredInputs = delivery && stampMatches(delivery.stamp, { ...stamp, configRevision: delivery.stamp?.configRevision ?? -1 }) && delivery.head === stamp.head && delivery.targetRef === stamp.targetRef && delivery.baseOid === stamp.baseOid && delivery.requirementVersions.requirementsVersion === stamp.requirementsVersion && delivery.requirementVersions.feedbackVersion === stamp.feedbackVersion && delivery.requirementVersions.designHash === stamp.designHash
  if (policy.designRequired && !design) { phase = 'awaiting_design'; role = 'design' }
  else if (policy.designRequired && !approvedDecision(workflow, 'design', stamp, policy)) { phase = 'awaiting_design_decision'; waitingFor = 'user_decision' }
  else if (!deliveredInputs) phase = 'implement'
  else if (Object.values(workflow.findings).some(finding => finding.status === 'open') || reviewRequestsChanges(workflow, stamp, policy)) { phase = 'changes_requested'; role = 'implement' }
  else if (!reviewsSatisfied(workflow, stamp, policy)) { phase = 'review'; role = 'review' }
  else if (!checksSatisfied(workflow, stamp, policy, facts.now)) { phase = 'checks'; waitingFor = 'external' }
  else {
    allGates = true; phase = 'ready'; waitingFor = 'none'
    if (facts.verifiedMerge?.verified && stampMatches(facts.verifiedMerge.stamp, stamp) && approvedDecision(workflow, 'merge', stamp, policy)) {
      phase = 'delivered'; waitingFor = 'none'
    } else if (!policy.acceptanceRequired || facts.acceptanceStarted) {
      const run = currentAcceptanceRun(workflow, stamp, task.acceptancePlanId)
      const material = run?.state === 'running' && !!own(workflow.acceptancePlans, run.planId) && run.policyDigest === digest(policy) && facts.acceptanceFresh === true
      if (policy.acceptanceRequired && !material) { phase = 'awaiting_acceptance_material'; waitingFor = 'harness_dispatch'; role = 'acceptance' }
      else if (policy.acceptanceRequired && !approvedDecision(workflow, 'acceptance', stamp, policy)) { phase = 'awaiting_acceptance'; waitingFor = 'user_acceptance' }
      else {
        phase = 'merge_pending'; waitingFor = approvedDecision(workflow, 'merge', stamp, policy) ? 'external' : 'user_decision'
      }
    } else {
      blockers.push({ code: 'missing_evidence', detail: 'unfrozen acceptance plan: required before acceptance can start' })
      waitingFor = 'external'
    }
  }
  const needsDecision = Object.values(workflow.decisionRequests).filter(request => request.state === 'pending' && (request.kind !== 'acceptance' || phase === 'awaiting_acceptance') && requestIsCurrent(workflow, request, stamp, policy)).slice(0, 100).map(request => ({
    requestId: request.requestId, kind: request.kind, reason: 'pending ' + request.kind + ' decision',
    ...(request.mergeTarget ? { mergeTarget: request.mergeTarget } : {}),
    ...(request.nativeMergeTarget ? { nativeMergeTarget: request.nativeMergeTarget, nativeMergeTargetHash: digest(request.nativeMergeTarget) } : {}),
  }))
  const actions: Action[] = []
  if (!blockers.length && !facts.nativeMerged && ['awaiting_design', 'implement', 'review', 'changes_requested', 'awaiting_acceptance_material'].includes(phase)) {
    const actionId = 'dispatch-' + digest({ taskKey: task.taskKey, stamp, role, phase }).slice(0, 32)
    actions.push({ actionId, kind: 'dispatch_assignment', stamp, payload: { taskId: task.taskId, role } })
  }
  if (phase === 'delivered') {
    const closure = blockers.findIndex(blocker => blocker.code === 'closed_externally')
    if (closure >= 0) blockers.splice(closure, 1)
  }
  if (blockers.length || facts.nativeMerged && phase !== 'delivered') waitingFor = 'external'
  return { phase, compliance: allGates && (!closed && !facts.nativeMerged || phase === 'delivered') ? 'met' : 'unmet', waitingFor, blockers, needsDecision, actions }
}
