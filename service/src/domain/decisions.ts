import type { ProjectSnapshot } from '../contracts/backend.ts'
import type { CommandEnvelope } from '../contracts/commands.ts'
import { commandEnvelopeSchema } from '../contracts/commands.ts'
import type { ActorContext, Task, Transition, VersionStamp } from '../contracts/model.ts'
import { actorContextSchema, transitionSchema } from '../contracts/model.ts'
import { boundAssignment, digest, evidenceAtLeast, own, put, reject, submitReview } from './review.ts'
import { currentStamp, deriveWorkflow, factsFromSnapshot, requestIsCurrent } from './workflow.ts'

export interface DecisionContext { now: string; idSeed: string }
/**
 * Pure three-argument entry point. Without context, time is project.createdAt and IDs derive from
 * requestId/assignmentId. Application always supplies injected Clock/IdSource scalar values.
 * No ambient clock, random IDs, disk, Git, or network is consulted; identical inputs give identical JSON.
 */
export function decide(snapshot: ProjectSnapshot, input: CommandEnvelope, actorInput: ActorContext, context?: DecisionContext): Transition {
  const parsed = commandEnvelopeSchema.safeParse(input)
  if (!parsed.success) reject('invalid_request', 'invalid command envelope')
  const actorResult = actorContextSchema.safeParse(actorInput)
  if (!actorResult.success) reject('authorization_required', 'unsupported actor context')
  const envelope = parsed.data, actor = actorResult.data, command = envelope.command
  if (!('taskId' in command)) reject('capability_missing', command.kind + ' requires the local backend application planner')
  const originalTask = own(snapshot.localTasks, String(command.taskId))
  if (!originalTask) reject('not_found', 'task not found')
  const originalWorkflow = own(snapshot.workflows, originalTask.taskKey)
  if (!originalWorkflow) throw new Error('corrupt_metadata: task workflow missing')
  if (!actor.scopes.includes('*') && !actor.scopes.includes('project:' + snapshot.project.projectId) && !actor.scopes.includes('task:' + originalTask.taskId)) reject('authorization_required', 'task scope required')
  // Source-message replay is an authenticated read, even if its original input version is now old.
  if (command.kind === 'feedback') {
    if (actor.role !== 'coordinator') reject('authorization_required', 'coordinator role required for feedback')
    const prior = Object.values(originalWorkflow.feedback).find(feedback => feedback.sourceRef === command.sourceRef)
    if (prior) {
      if (prior.rawText !== command.rawText || prior.targetRole !== command.targetRole) reject('request_digest_mismatch', 'source message already has different feedback')
      return { entityChanges: [], events: [], actions: [] }
    }
  }
  const task: Task = structuredClone(originalTask), workflow = structuredClone(originalWorkflow), policy = snapshot.config.workflow
  const stamp = currentStamp(task, factsFromSnapshot(snapshot, task, workflow))
  if (!envelope.expectedVersion || Object.keys(stamp).some(key => envelope.expectedVersion![key as keyof VersionStamp] !== stamp[key as keyof VersionStamp])) reject('stale_version', 'command does not match current task inputs')
  const closingAfterMerge = command.kind === 'control' && command.action === 'request_close' && !!factsFromSnapshot(snapshot, task, workflow).verifiedMerge
  if (!closingAfterMerge && (snapshot.repository.targetRef !== task.target.targetRef || snapshot.repository.baseOid !== task.target.baseOid)) reject('stale_version', 'target Git facts changed; revalidation required')
  const now = context?.now ?? snapshot.project.createdAt
  let sequence = 0
  const nextId = (prefix: string): string => prefix + '-' + digest({ requestId: envelope.requestId, assignmentId: actor.assignmentId, seed: context?.idSeed ?? envelope.requestId, sequence: sequence++ }).slice(0, 32)
  const coordinator = (): void => { if (actor.role !== 'coordinator') reject('authorization_required', 'coordinator role required for ' + command.kind) }
  if (['task.update', 'feedback', 'decision.record', 'control', 'advance'].includes(command.kind)) coordinator()
  const nativeDeliveryClosed = Object.values(snapshot.localPullRequests).some(pr => pr.taskKey === task.taskKey && pr.state !== 'open')
  if (command.kind !== 'control' && (nativeDeliveryClosed || workflow.paused || workflow.blockers.some(blocker => ['stopped', 'conflict', 'uncertain_operation'].includes(blocker.code)) || task.nativeState === 'closed')) reject('stale_version', 'task is blocked or closed')

  switch (command.kind) {
    case 'task.update': {
      if (command.target !== null) reject('capability_missing', 'task.update target requires explicit retarget support')
      if (command.policy !== null || command.acceptance !== null) reject('capability_missing', 'task.update policy/acceptance changes require a new frozen plan and decision')
      if (command.title !== null) { if (!command.title.trim()) reject('invalid_request', 'title cannot be blank'); task.title = command.title }
      if (command.body !== null && command.body !== task.body) { task.body = command.body; workflow.stamp.requirementsVersion++ }
      break
    }
    case 'feedback': {
      if (!command.rawText.trim()) reject('invalid_request', 'feedback cannot be blank')
      const feedbackId = nextId('feedback')
      put(workflow.feedback, feedbackId, { feedbackId, taskKey: task.taskKey, sourceRef: command.sourceRef, rawText: command.rawText, targetRole: command.targetRole, adopted: true, createdAt: now })
      workflow.stamp.feedbackVersion++
      break
    }
    case 'design.submit': {
      if (!command.revisionId || !command.designHash) reject('invalid_request', 'design input must be frozen by the application')
      boundAssignment(workflow, actor, 'design', stamp)
      if (command.revisionId !== workflow.revisionId) reject('stale_version', 'design input revision is stale')
      if (!command.content.trim() || digest(command.content) !== command.designHash) reject('invalid_request', 'design content hash mismatch')
      if (!evidenceAtLeast(actor.evidenceLevel, command.evidenceLevel)) reject('authorization_required', 'cannot promote evidence provenance')
      workflow.stamp.designHash = command.designHash
      workflow.stamp.revisionId = null; workflow.stamp.head = null
      const designStamp = { ...workflow.stamp, configRevision: snapshot.project.configRevision }
      const designId = nextId('design'), requestId = nextId('decision-request')
      put(workflow.designs, designId, { designId, taskKey: task.taskKey, revisionId: command.revisionId, designHash: command.designHash, content: command.content, stamp: designStamp, policyDigest: digest(policy), evidenceLevel: command.evidenceLevel, submittedAt: now })
      put(workflow.decisionRequests, requestId, { requestId, taskKey: task.taskKey, kind: 'design', revisionId: command.revisionId, contentHash: command.designHash, head: null, targetRef: stamp.targetRef, stamp: designStamp, policyDigest: digest(policy), state: 'pending', decision: null, createdAt: now })
      break
    }
    case 'decision.record': {
      const request = own(workflow.decisionRequests, command.requestId)
      if (!request) reject('not_found', 'decision request not found')
      if (request.state !== 'pending' || !requestIsCurrent(workflow, request, stamp, policy)) reject('stale_version', 'decision request no longer matches content, revision, head, target or policy')
      if (request.kind === 'acceptance' && deriveWorkflow(task, factsFromSnapshot(snapshot, task, workflow, Date.parse(now)), policy).phase !== 'awaiting_acceptance') reject('stale_version', 'acceptance material is expired or no longer current')
      if (request.mergeTarget && command.verdict === 'approved' && request.mergeTarget.worktreeId !== command.targetWorktreeId) reject('invalid_request', 'approval must explicitly include the bound merge worktree identity')
      if (request.nativeMergeTarget && command.verdict === 'approved' && digest(request.nativeMergeTarget) !== command.nativeMergeTargetHash) reject('invalid_request', 'approval must explicitly include the bound native merge target identity')
      if (!command.evidence.trim()) reject('invalid_request', 'decision evidence cannot be blank')
      if (!evidenceAtLeast(actor.evidenceLevel, command.evidenceLevel)) reject('authorization_required', 'cannot promote evidence provenance')
      if (!evidenceAtLeast(command.evidenceLevel, policy.minimumDecisionEvidence)) reject('capability_missing', 'decision requires stronger source evidence')
      const decisionId = nextId('decision')
      const decision = { decisionId, requestId: request.requestId, verdict: command.verdict, evidenceLevel: command.evidenceLevel, evidence: command.evidence, decidedBy: actor.principalId, decidedAt: now }
      put(workflow.decisions, decisionId, decision); request.decision = decision; request.state = 'decided'
      break
    }
    case 'delivery.submit': {
      if (!command.revisionId || !command.branch || !command.head || !command.baseOid || !command.targetRef) reject('invalid_request', 'delivery input must be verified and frozen by the application')
      const assignment = boundAssignment(workflow, actor, 'implement', stamp)
      const projection = deriveWorkflow(task, factsFromSnapshot(snapshot, task, workflow, Date.parse(now)), policy)
      if (projection.phase === 'awaiting_design' || projection.phase === 'awaiting_design_decision') reject('stale_version', 'design decision required before implementation delivery')
      if (own(workflow.deliveries, command.revisionId)) reject('stale_version', 'delivery revision already exists')
      if (command.baseOid !== stamp.baseOid || command.targetRef !== stamp.targetRef) reject('stale_version', 'delivery target or base differs from frozen input')
      const seen = new Set<string>()
      for (const fix of command.fixes) {
        if (seen.has(fix.findingId) || !fix.summary.trim()) reject('invalid_request', 'duplicate or blank fix declaration')
        seen.add(fix.findingId)
        const finding = own(workflow.findings, fix.findingId)
        if (!finding) reject('not_found', 'fix finding not found')
        if (finding.status !== 'open') reject('stale_version', 'only open findings can be fixed by a new revision')
        finding.repairIntent ??= fix.summary
        finding.status = 'fixed'; finding.fixedInRevisionId = command.revisionId; finding.updatedAt = now
      }
      workflow.stamp.revisionId = command.revisionId; workflow.stamp.head = command.head
      put(workflow.deliveries, command.revisionId, { revisionId: command.revisionId, assignmentId: assignment.assignmentId, taskKey: task.taskKey, branch: command.branch, head: command.head, baseOid: command.baseOid, targetRef: command.targetRef, requirementVersions: { requirementsVersion: stamp.requirementsVersion, feedbackVersion: stamp.feedbackVersion, designHash: stamp.designHash }, fixes: structuredClone(command.fixes), stamp: { ...workflow.stamp, configRevision: snapshot.project.configRevision }, policyDigest: digest(policy), submittedAt: now })
      break
    }
    case 'review.submit': submitReview(workflow, command, actor, stamp, policy, now, nextId); break
    case 'control': {
      if (!command.reason.trim()) reject('invalid_request', 'control reason cannot be blank')
      if (command.action === 'request_close') {
        if (!closingAfterMerge) reject('stale_version', 'closing a delivered task requires verified merge evidence')
        task.nativeState = 'closed'
      } else workflow.paused = command.action === 'pause'
      break
    }
    default: reject('capability_missing', command.kind + ' is not implemented in this application stage')
  }
  task.taskVersion++; task.updatedAt = now
  workflow.stamp.taskVersion = task.taskVersion
  workflow.stamp.configRevision = snapshot.project.configRevision
  workflow.updatedAt = now
  const projection = deriveWorkflow(task, factsFromSnapshot(snapshot, task, workflow, Date.parse(now)), policy)
  workflow.phase = projection.phase; workflow.waitingFor = projection.waitingFor; workflow.blockers = projection.blockers
  const eventId = nextId('event')
  return transitionSchema.parse({ entityChanges: [{ entity: 'task', id: String(task.taskId), change: 'upsert', value: task }, { entity: 'workflow', id: task.taskKey, change: 'upsert', value: workflow }], events: [{ eventId, taskKey: task.taskKey, type: command.kind, revisionId: workflow.stamp.revisionId, at: now, payload: { requestId: envelope.requestId, actorId: actor.principalId } }], actions: projection.actions })
}
