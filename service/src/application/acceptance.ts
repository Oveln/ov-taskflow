import { verifyArtifact } from '../infrastructure/artifacts.ts'
import type { ProjectSnapshot } from '../contracts/backend.ts'
import type { CommandEnvelope, IdSource, WorkspacePort } from '../contracts/commands.ts'
import type { AcceptanceRun, ActorContext, Artifact, Transition } from '../contracts/model.ts'
import { acceptanceRunSchema } from '../contracts/model.ts'
import { validateAcceptance } from '../domain/acceptance.ts'
import { requiresReconciliation } from '../domain/operation.ts'
import { boundAssignment, BusinessError, digest, evidenceAtLeast, own, put, reject } from '../domain/review.ts'
import { currentAcceptanceRun, currentStamp, deriveWorkflow, factsFromSnapshot } from '../domain/workflow.ts'
import { operationTask, sameStamp } from '../engine/operations.ts'

export async function verifyCurrentAcceptance(
  snapshot: ProjectSnapshot, taskId: number, workspace: WorkspacePort | null, now: number,
): Promise<void> {
  const task = own(snapshot.localTasks, String(taskId)), workflow = task && own(snapshot.workflows, task.taskKey)
  if (!task || !workflow) reject('not_found', 'task not found')
  const plan = task.acceptancePlanId && own(workflow.acceptancePlans, task.acceptancePlanId)
  const stamp = currentStamp(task, factsFromSnapshot(snapshot, task, workflow))
  const run = currentAcceptanceRun(workflow, stamp, task.acceptancePlanId)
  if (!plan || !run || run.state !== 'running') reject('stale_version', 'acceptance material is no longer active')
  if (!workspace) reject('capability_missing', 'verified workspace service is unavailable')
  const area = await workspace.verify(run.workspaceId, stamp)
  const artifacts: Artifact[] = []
  for (const id of run.artifactIds) {
    const artifact = own(workflow.artifacts, id)
    if (!artifact) reject('stale_version', 'an acceptance artifact is no longer registered')
    try { await verifyArtifact(area.commonDir, artifact) }
    catch (error) {
      if (error instanceof BusinessError) reject('stale_version', 'the stored acceptance artifact changed; submit fresh material')
      throw error
    }
    artifacts.push(artifact)
  }
  const validation = validateAcceptance(plan, run, area, { stamp, policyDigest: digest(snapshot.config.workflow), artifacts, now })
  if (!validation.valid) reject('stale_version', validation.detail)
}

/** Plan only against the snapshot whose tip the application will use to publish the transition. */
export async function planAcceptance(
  snapshot: ProjectSnapshot,
  envelope: CommandEnvelope,
  actor: ActorContext,
  workspace: WorkspacePort | null,
  now: string,
  ids: IdSource,
): Promise<Transition> {
  const command = envelope.command
  if (command.kind !== 'acceptance.submit') reject('invalid_request', 'acceptance.submit required')
  const task = own(snapshot.localTasks, String(command.taskId)), saved = task && own(snapshot.workflows, task.taskKey)
  if (!task || !saved) reject('not_found', 'task not found')
  if (!actor.scopes.includes('*') && !actor.scopes.includes('project:' + snapshot.project.projectId) && !actor.scopes.includes('task:' + task.taskId)) reject('authorization_required', 'task scope required')
  const facts = factsFromSnapshot(snapshot, task, saved, Date.parse(now))
  const stamp = currentStamp(task, facts)
  if (!envelope.expectedVersion || !sameStamp(envelope.expectedVersion, stamp) || command.head !== stamp.head || command.revisionId !== stamp.revisionId) reject('stale_version', 'acceptance inputs moved')
  const assignment = actor.role === 'coordinator' ? null : boundAssignment(saved, actor, 'acceptance', stamp)
  if (assignment && assignment.workspaceId !== command.workspaceId) reject('authorization_required', 'acceptance workspace differs from the assigned workspace')
  if (!evidenceAtLeast(actor.evidenceLevel, command.evidenceLevel)) reject('authorization_required', 'cannot promote acceptance provenance')
  const projection = deriveWorkflow(task, facts, snapshot.config.workflow)
  if (
    task.nativeState !== 'open' || facts.nativeMerged || facts.nativePullRequestState === 'closed' ||
    projection.blockers.length || !['awaiting_acceptance_material', 'awaiting_acceptance', 'merge_pending'].includes(projection.phase) ||
    snapshot.repository.targetRef !== stamp.targetRef || snapshot.repository.baseOid !== stamp.baseOid
  ) reject('stale_version', 'the delivery is not ready to submit acceptance material')
  if (Object.values(snapshot.operations).some(op => operationTask(snapshot, op)?.taskId === task.taskId && requiresReconciliation(op))) reject('operation_uncertain', 'pending effects must be reconciled before changing acceptance evidence')

  const plan = task.acceptancePlanId && own(saved.acceptancePlans, task.acceptancePlanId)
  if (!plan || plan.planId !== command.planId) reject('stale_version', 'acceptance plan differs from frozen intake')
  const workflow = structuredClone(saved), policyDigest = digest(snapshot.config.workflow)
  let run: AcceptanceRun
  if (command.state === 'running') {
    if (!workspace) reject('capability_missing', 'verified workspace service is unavailable')
    const area = await workspace.verify(command.workspaceId, stamp)
    if (area.taskId !== task.taskId) reject('workspace_conflict', 'acceptance workspace belongs to another task')
    const artifacts = command.artifacts.map(item => ({ ...item, artifactId: 'artifact-' + digest(item), taskKey: task.taskKey, createdAt: now }))
    for (const artifact of artifacts) {
      await verifyArtifact(area.commonDir, artifact)
      if (!own(workflow.artifacts, artifact.artifactId)) put(workflow.artifacts, artifact.artifactId, artifact)
    }
    run = {
      runId: ids.next('acceptance-run'), taskKey: task.taskKey, planId: plan.planId, revisionId: command.revisionId,
      head: command.head, stamp, policyDigest, workspaceId: command.workspaceId,
      artifactIds: artifacts.map(artifact => artifact.artifactId), addressOrCommand: command.addressOrCommand,
      hostJobRef: command.hostJobRef, state: 'running', evidenceLevel: 'operator-attested', submittedAt: now, updatedAt: now,
    }
    const validation = validateAcceptance(plan, run, area, { stamp, policyDigest, artifacts, now: Date.parse(now) })
    if (!validation.valid) reject(validation.reason === 'stale_version' ? 'stale_version' : 'invalid_request', validation.detail)
  } else {
    const active = Object.values(workflow.acceptanceRuns).filter(item => item.planId === plan.planId && item.revisionId === command.revisionId).at(-1)
    if (!active || active.state !== 'running' || active.head !== command.head || active.workspaceId !== command.workspaceId || active.hostJobRef !== command.hostJobRef) reject('stale_version', 'acceptance stop does not match the active material')
    run = { ...active, state: command.state, updatedAt: now }
  }
  // Hash the same canonical schema representation that the ledger will round-trip.
  run = acceptanceRunSchema.parse(run)
  put(workflow.acceptanceRuns, run.runId, run)
  for (const prior of Object.values(workflow.decisionRequests)) {
    if (prior.kind !== 'design' && prior.state === 'pending') prior.state = 'superseded'
  }
  if (run.state === 'running') {
    const requestId = ids.next('decision-request')
    put(workflow.decisionRequests, requestId, {
      requestId, taskKey: task.taskKey, kind: 'acceptance', revisionId: run.revisionId,
      head: run.head, targetRef: stamp.targetRef, stamp, policyDigest, contentHash: digest({ plan, run }),
      state: 'pending', decision: null, createdAt: now,
    })
  }
  workflow.updatedAt = now
  const result = deriveWorkflow(task, factsFromSnapshot(snapshot, task, workflow, Date.parse(now)), snapshot.config.workflow)
  workflow.phase = result.phase; workflow.waitingFor = result.waitingFor; workflow.blockers = result.blockers
  return {
    entityChanges: [{ entity: 'workflow', id: task.taskKey, change: 'upsert', value: workflow }],
    events: [{ eventId: ids.next('event'), taskKey: task.taskKey, type: 'acceptance.' + run.state, revisionId: run.revisionId, at: now, payload: { runId: run.runId, actorId: actor.principalId } }],
    actions: [],
  }
}
