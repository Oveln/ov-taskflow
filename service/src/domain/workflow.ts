import type { WorkflowPolicy } from '../contracts/config.ts'
import type { ProjectSnapshot } from '../contracts/backend.ts'
import type { Action, Blocker, DecisionNeed, DecisionRequest, Task, VersionStamp, WaitingFor, WorkflowPhase, WorkflowState } from '../contracts/model.ts'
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
export function factsFromSnapshot(snapshot: ProjectSnapshot, task: Task, workflow: WorkflowState): WorkflowFacts {
  const pullRequests = Object.values(snapshot.localPullRequests).filter(pr => pr.taskKey === task.taskKey)
  return { workflow, configRevision: snapshot.project.configRevision, nativeState: task.nativeState, acceptanceStarted: task.acceptancePlanId !== null, nativeMerged: pullRequests.some(pr => pr.state === 'merged'), nativePullRequestState: pullRequests[0]?.state }
}
export function currentStamp(task: Task, facts: WorkflowFacts): VersionStamp { return { ...facts.workflow.stamp, taskVersion: task.taskVersion, configRevision: facts.configRevision, targetRef: task.target.targetRef, baseOid: task.target.baseOid } }
export function requestContentHash(workflow: WorkflowState, kind: DecisionRequest['kind'], stamp: VersionStamp): string | undefined {
  if (kind === 'design') return stamp.designHash ?? undefined
  if (kind === 'merge') return digest({ revisionId: stamp.revisionId, head: stamp.head, targetRef: stamp.targetRef, baseOid: stamp.baseOid })
  const run = Object.values(workflow.acceptanceRuns).filter(run => run.state === 'running' && stampMatches(run.stamp, stamp)).sort((a, b) => compareTime(a.submittedAt, b.submittedAt)).at(-1)
  const plan = run ? own(workflow.acceptancePlans, run.planId) : undefined
  return plan && run ? digest({ plan, run }) : undefined
}
export function requestIsCurrent(workflow: WorkflowState, request: DecisionRequest, stamp: VersionStamp, policy: WorkflowPolicy): boolean {
  if (request.taskKey !== workflow.taskKey || request.state === 'superseded' || !stampMatches(request.stamp, stamp, request.kind !== 'design') || request.policyDigest !== digest(policy) || request.targetRef !== stamp.targetRef || request.contentHash !== requestContentHash(workflow, request.kind, stamp)) return false
  if (request.kind === 'design') return request.head === null && Object.values(workflow.designs).some(design => design.revisionId === workflow.revisionId && design.revisionId === request.revisionId && design.designHash === request.contentHash && digest(design.content) === design.designHash && stampMatches(design.stamp, stamp, false) && design.policyDigest === digest(policy))
  return request.revisionId === stamp.revisionId && request.head === stamp.head
}
function approved(workflow: WorkflowState, kind: DecisionRequest['kind'], stamp: VersionStamp, policy: WorkflowPolicy): boolean {
  const latest = Object.values(workflow.decisionRequests).filter(request => request.kind === kind && requestIsCurrent(workflow, request, stamp, policy)).sort((a, b) => compareTime(a.createdAt, b.createdAt)).at(-1)
  const decision = latest?.decision
  const recorded = decision ? own(workflow.decisions, decision.decisionId) : undefined
  return !!latest && latest.state === 'decided' && !!decision && decision.requestId === latest.requestId && decision.verdict === 'approved' && evidenceAtLeast(decision.evidenceLevel, policy.minimumDecisionEvidence) && !!recorded && digest(recorded) === digest(decision)
}
function checksSatisfied(workflow: WorkflowState, stamp: VersionStamp, policy: WorkflowPolicy): boolean {
  return policy.checks.every(check => {
    const plans = Object.values(workflow.checkPlans).filter(plan => plan.supersededAt == null && plan.revisionId === stamp.revisionId && stampMatches(plan.stamp, stamp) && plan.policyDigest === digest(policy) && plan.digest === digest(policy.checks) && plan.checks.some(definition => definition.id === check.id && definition.required && definition.source === check.source && digest(definition.argv) === digest(check.argv)))
    const plan = plans.sort((a, b) => compareTime(a.createdAt, b.createdAt)).at(-1)
    if (!plan) return false
    const attempts = Object.values(workflow.checkAttempts).filter(attempt => attempt.planId === plan.planId && attempt.checkId === check.id && attempt.revisionId === stamp.revisionId && attempt.head === stamp.head && stampMatches(attempt.stamp, stamp))
    const latest = attempts.sort((a, b) => compareTime(a.startedAt, b.startedAt)).at(-1)
    return latest?.state === 'passed' && latest.exitCode === 0 && latest.completedAt !== null && latest.outputDigest !== null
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
  else if (policy.designRequired && !approved(workflow, 'design', stamp, policy)) { phase = 'awaiting_design_decision'; waitingFor = 'user_decision' }
  else if (!deliveredInputs) phase = 'implement'
  else if (Object.values(workflow.findings).some(finding => finding.status === 'open') || reviewRequestsChanges(workflow, stamp, policy)) { phase = 'changes_requested'; role = 'implement' }
  else if (!reviewsSatisfied(workflow, stamp, policy)) { phase = 'review'; role = 'review' }
  else if (!checksSatisfied(workflow, stamp, policy)) { phase = 'checks'; waitingFor = 'external' }
  else {
    allGates = true; phase = 'ready'; waitingFor = 'none'
    if (!policy.acceptanceRequired || facts.acceptanceStarted) {
      const material = Object.values(workflow.acceptanceRuns).some(run => run.planId === task.acceptancePlanId && own(workflow.acceptancePlans, run.planId) && run.state === 'running' && run.revisionId === stamp.revisionId && run.head === stamp.head && stampMatches(run.stamp, stamp) && run.policyDigest === digest(policy)) && facts.acceptanceFresh === true
      if (policy.acceptanceRequired && !material) { phase = 'awaiting_acceptance_material'; waitingFor = 'harness_dispatch' }
      else if (policy.acceptanceRequired && !approved(workflow, 'acceptance', stamp, policy)) { phase = 'awaiting_acceptance'; waitingFor = 'user_acceptance' }
      else {
        phase = 'merge_pending'; waitingFor = approved(workflow, 'merge', stamp, policy) ? 'external' : 'user_decision'
        if (approved(workflow, 'merge', stamp, policy) && facts.verifiedMerge?.verified && stampMatches(facts.verifiedMerge.stamp, stamp)) { phase = 'delivered'; waitingFor = 'none' }
      }
    } else {
      blockers.push({ code: 'missing_evidence', detail: 'unfrozen acceptance plan: required before acceptance can start' })
      waitingFor = 'external'
    }
  }
  const needsDecision = Object.values(workflow.decisionRequests).filter(request => request.state === 'pending' && requestIsCurrent(workflow, request, stamp, policy)).slice(0, 100).map(request => ({ requestId: request.requestId, kind: request.kind, reason: 'pending ' + request.kind + ' decision' }))
  const actions: Action[] = []
  if (!blockers.length && !facts.nativeMerged && ['awaiting_design', 'implement', 'review', 'changes_requested'].includes(phase)) {
    const actionId = 'dispatch-' + digest({ taskKey: task.taskKey, stamp, role, phase }).slice(0, 32)
    actions.push({ actionId, kind: 'dispatch_assignment', stamp, payload: { taskId: task.taskId, role } })
  }
  if (blockers.length || facts.nativeMerged) waitingFor = 'external'
  return { phase, compliance: allGates && (!closed && !facts.nativeMerged || phase === 'delivered') ? 'met' : 'unmet', waitingFor, blockers, needsDecision, actions }
}
