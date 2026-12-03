import type { GitProjectStore, ManagedNativeTask, ProjectSnapshot } from '../contracts/backend.ts'
import type { ApplicationDeps, Clock, CommandEnvelope, CommandResult } from '../contracts/commands.ts'
import type { ActorContext, NativePullRequest, NativeTask, Oid, Task } from '../contracts/model.ts'
import type { RemoteSynchronizer } from '../backends/remote/sync.ts'
import { REMOTE_STALE_AFTER_MS } from '../backends/remote/sync.ts'
import { digest, own, put, reject } from '../domain/review.ts'
import { requiresReconciliation } from '../domain/operation.ts'
import { supersedeStalePlanned } from '../engine/operations.ts'
import { branchPublicationSchema } from '../infrastructure/git/publication.ts'

export function nativeRequirementsDigest(issue: Pick<NativeTask, 'title' | 'body'>): string {
  return digest({ title: issue.title, body: issue.body })
}

export function applyNativeRequirements(
  deps: Pick<ApplicationDeps, 'clock' | 'ids'>, draft: ProjectSnapshot, managed: ManagedNativeTask,
  workflow: ProjectSnapshot['workflows'][string], issue: NativeTask, requestId: string,
): boolean {
  const now = deps.clock.now(), age = Date.parse(now) - Date.parse(issue.fetchedAt)
  if (!(age >= 0 && age <= REMOTE_STALE_AFTER_MS)) reject('stale_version', 'native requirements observation expired')
  const requirementsDigest = nativeRequirementsDigest(issue)
  if (managed.requirementsDigest === requirementsDigest) return false
  managed.requirementsDigest = requirementsDigest
  workflow.stamp = {
    ...workflow.stamp, taskVersion: workflow.stamp.taskVersion + 1, requirementsVersion: workflow.stamp.requirementsVersion + 1,
    configRevision: draft.project.configRevision, designHash: null, revisionId: null, head: null,
  }
  workflow.revisionId = deps.ids.next('workflow')
  workflow.phase = draft.config.workflow.designRequired ? 'awaiting_design' : 'implement'
  workflow.waitingFor = workflow.paused ? 'external' : 'harness_dispatch'
  workflow.updatedAt = now
  supersedeStalePlanned(withNativeTask(draft, { managed, issue }), managed.taskId, deps.clock)
  const eventId = deps.ids.next('event')
  put(draft.events, eventId, { eventId, taskKey: managed.taskKey, type: 'native.requirements_synchronized', revisionId: null, at: now,
    payload: { nativeRevision: issue.revision, requirementsDigest, requestId } })
  return true
}

export interface NativeWorkflowObservation {
  managed: ManagedNativeTask
  issue: NativeTask
}

export function projectNativeTask(snapshot: ProjectSnapshot, observation: NativeWorkflowObservation): Task {
  const { managed, issue } = observation
  const current = own(snapshot.managedNativeTasks ?? {}, String(managed.taskId))
  const workflow = own(snapshot.workflows, managed.taskKey)
  if (!current || !workflow || digest(current) !== digest(managed)) reject('stale_version', 'managed native binding changed after observation')
  if (current.requirementsDigest !== nativeRequirementsDigest(issue)) reject('stale_version', 'native requirements changed; synchronize the task before continuing')
  return {
    taskId: current.taskId, taskKey: current.taskKey, projectId: snapshot.project.projectId,
    backendRef: current.issue, displayNumber: issue.displayNumber, title: issue.title, body: issue.body,
    nativeState: issue.state, target: current.target, acceptancePlanId: current.acceptancePlanId,
    managed: true, taskVersion: workflow.stamp.taskVersion, createdAt: current.createdAt, updatedAt: workflow.updatedAt,
  }
}

export function withNativeTask(snapshot: ProjectSnapshot, observation: NativeWorkflowObservation): ProjectSnapshot {
  const task = projectNativeTask(snapshot, observation)
  return { ...snapshot, localTasks: { ...snapshot.localTasks, [task.taskId]: task } }
}

export function nativePullRequestMatchesWorkflow(snapshot: ProjectSnapshot, managed: ManagedNativeTask, pr: NativePullRequest): boolean {
  const { source, target } = pr
  return pr.state === 'open' && !!source && !!target && source.repository.project === managed.issue.project &&
    source.repository.nativeId === target.repository.nativeId && source.ref === 'refs/heads/ov-taskflow-tasks/' + managed.taskKey &&
    target.ref === managed.target.targetRef && target.oid === managed.target.baseOid && source.oid === confirmedManagedBranchHead(snapshot, managed)
}

/** A single tip from the confirmed publication chain is the only current remote task-branch proof. */
export function confirmedManagedBranchHead(snapshot: ProjectSnapshot, managed: ManagedNativeTask): Oid | null {
  const confirmed = Object.values(snapshot.operations).filter(op => op.taskId === managed.taskId && op.taskKey === managed.taskKey &&
    op.action?.kind === 'publish_delivery' && op.target.kind === 'branch' && digest(op.target.nativeRef) === digest(managed.issue) &&
    op.state === 'confirmed' && op.receipt?.status === 'confirmed').map(op => branchPublicationSchema.parse(op.action?.payload))
  if (!confirmed.length) return null
  const heads = new Set(confirmed.map(item => item.head))
  for (const item of confirmed) if (item.expectedRemoteHead !== null && item.expectedRemoteHead !== item.head) heads.delete(item.expectedRemoteHead)
  if (heads.size !== 1) reject('operation_uncertain', 'branch publication history does not establish one prior head')
  return [...heads][0]!
}

export async function observeNativeWorkflow(
  remote: RemoteSynchronizer, clock: Clock, snapshot: ProjectSnapshot, taskId: number,
): Promise<NativeWorkflowObservation> {
  const managed = own(snapshot.managedNativeTasks ?? {}, String(taskId))
  if (!managed) reject('not_found', 'managed native task not found')
  const observation = await remote.refresh(managed.issue)
  const isFresh = (timestamp: string) => {
    const age = Date.parse(clock.now()) - Date.parse(timestamp)
    return age >= 0 && age <= REMOTE_STALE_AFTER_MS
  }
  if (observation.kind !== 'task' || !isFresh(observation.value.fetchedAt)) reject('stale_version', 'native Issue observation is unavailable or stale')
  const issue = observation.value
  if (issue.state !== 'open') reject('remote_conflict', 'native Issue is closed')
  if (managed.pullRequest) {
    const pr = await remote.refresh(managed.pullRequest)
    if (pr.kind !== 'pull_request' || !isFresh(pr.value.fetchedAt) || pr.value.state !== 'open') reject('remote_conflict', 'associated native PR is not current and open')
    const { source, target } = pr.value
    if (!source || !target || source.repository.nativeId !== target.repository.nativeId || source.ref !== 'refs/heads/ov-taskflow-tasks/' + managed.taskKey) {
      reject('capability_missing', 'native PR does not use a verified task-owned source branch')
    }
    if (!nativePullRequestMatchesWorkflow(snapshot, managed, pr.value)) {
      reject('remote_conflict', 'native PR source or target changed outside its confirmed task binding')
    }
  }
  return { managed, issue }
}

/** Adapt one command to the common workflow reducers. Only the managed binding and workflow are persisted. */
export function scopeNativeStore(store: GitProjectStore, clock: Clock, observation: NativeWorkflowObservation): GitProjectStore {
  const id = String(observation.managed.taskId)
  const project = (snapshot: ProjectSnapshot): Task => {
    const age = Date.parse(clock.now()) - Date.parse(observation.issue.fetchedAt)
    if (!(age >= 0 && age <= REMOTE_STALE_AFTER_MS)) reject('stale_version', 'native workflow observation expired')
    return projectNativeTask(snapshot, observation)
  }
  const stableContent = (task: Task) => {
    const { taskVersion, updatedAt, ...content } = task
    return digest(content)
  }
  return {
    async read() {
      const snapshot = await store.read()
      return { ...snapshot, localTasks: { ...snapshot.localTasks, [id]: project(snapshot) } }
    },
    transact(expectedTip, update) {
      return store.transact(expectedTip, draft => {
        const task = project(draft), content = stableContent(task)
        if (own(draft.localTasks, id)) reject('invalid_config', 'native and local task identities overlap')
        put(draft.localTasks, id, task)
        const result = update(draft)
        const current = own(draft.localTasks, id)
        if (!current || stableContent(current) !== content) reject('capability_missing', 'mutation would write native Issue fields through the local ledger')
        delete draft.localTasks[id]
        return result
      })
    },
  }
}

export async function synchronizeNativeTask(
  deps: ApplicationDeps, snapshot: ProjectSnapshot, observation: NativeWorkflowObservation,
  envelope: CommandEnvelope, actor: ActorContext, key: string, requestDigest: string,
): Promise<CommandResult> {
  const { managed, issue } = observation
  if (actor.role !== 'coordinator') reject('authorization_required', 'native synchronization requires a coordinator')
  const workflow = own(snapshot.workflows, managed.taskKey)
  if (!workflow || digest(workflow.stamp) !== digest(envelope.expectedVersion)) reject('stale_version', 'native synchronization requires the current ledger stamp')
  if (Object.values(snapshot.operations).some(op => op.taskId === managed.taskId && requiresReconciliation(op))) {
    reject('operation_uncertain', 'reconcile existing task operations before synchronizing native requirements')
  }
  return (await deps.store.transact(snapshot.tip, draft => {
    const current = own(draft.managedNativeTasks ?? {}, String(managed.taskId))
    const updated = own(draft.workflows, managed.taskKey)
    if (!current || !updated || digest(current) !== digest(managed) || digest(updated.stamp) !== digest(envelope.expectedVersion)) reject('stale_version', 'native synchronization inputs moved')
    if (current.target.targetRef !== draft.repository.targetRef || current.target.baseOid !== draft.repository.baseOid) reject('stale_version', 'configured Git base moved before native synchronization')
    const now = deps.clock.now()
    const changed = applyNativeRequirements(deps, draft, current, updated, issue, envelope.requestId)
    const operationId = deps.ids.next('operation')
    put(draft.operations, operationId, {
      operationId, requestId: envelope.requestId, requestDigest, taskId: managed.taskId, taskKey: managed.taskKey,
      stamp: updated.stamp, target: { kind: 'task', nativeRef: managed.issue, branchRef: null },
      state: 'confirmed', attempts: 1, completion: 'completed', owner: actor.principalId, createdAt: now, updatedAt: now,
      receipt: { status: 'confirmed', evidence: { source: 'native', detail: 'Current provider requirements verified and synchronized', evidenceLevel: 'operator-attested', observedAt: now } },
    })
    const result: CommandResult = {
      ok: true, data: { operationId, taskId: managed.taskId, changed, stamp: updated.stamp },
      projection: {
        projectId: draft.project.projectId, taskId: managed.taskId, taskVersion: updated.stamp.taskVersion, configRevision: draft.project.configRevision,
        nativeState: issue.state, workflowPhase: updated.phase, freshness: { source: 'remote', fetchedAt: issue.fetchedAt, stale: false },
        waitingFor: updated.waitingFor, blockers: updated.blockers, needsDecision: [], nextActions: [],
      },
    }
    put(draft.requests, key, { requestId: envelope.requestId, digest: requestDigest, actorId: actor.principalId, taskId: managed.taskId, operationId, result })
    return result
  })).value
}
