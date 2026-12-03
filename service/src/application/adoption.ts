import type { ManagedNativeTask, ProjectSnapshot } from '../contracts/backend.ts'
import type { AcceptancePlanInput, ApplicationDeps, CommandEnvelope, CommandResult, IdSource } from '../contracts/commands.ts'
import { remoteProjectOf } from '../contracts/config.ts'
import type { ActorContext, BackendRef, NativeTask, Task, WorkflowState } from '../contracts/model.ts'
import { nativePullRequestSchema, nativeTaskSchema } from '../contracts/model.ts'
import { nativeIdentity } from '../backends/remote/cache.ts'
import { REMOTE_STALE_AFTER_MS } from '../backends/remote/sync.ts'
import { digest, own, put, reject } from '../domain/review.ts'
import { nativeRequirementsDigest } from './native-workflow.ts'

type AdoptCommand = Extract<CommandEnvelope['command'], { kind: 'task.adopt' }>
export type InitializeWorkflow = (task: Pick<Task, 'taskKey' | 'taskId' | 'taskVersion' | 'target'>, snapshot: ProjectSnapshot, now: string, id: string) => WorkflowState

function exactRef(expected: BackendRef, found: BackendRef): boolean {
  return found.type !== 'local' && nativeIdentity(expected) === nativeIdentity(found) && expected.nativeNumber === found.nativeNumber
}

export function nativeRegistrationResult(snapshot: ProjectSnapshot, managed: ManagedNativeTask, issue: NativeTask, alreadyManaged: boolean, operationId: string): CommandResult {
  const workflow = own(snapshot.workflows, managed.taskKey)!
  return {
    ok: true,
    data: { taskId: managed.taskId, taskKey: managed.taskKey, operationId, alreadyManaged, nativeRef: managed.issue, pullRequestRef: managed.pullRequest },
    projection: {
      projectId: snapshot.project.projectId, taskId: managed.taskId, taskVersion: workflow.stamp.taskVersion,
      configRevision: snapshot.project.configRevision, nativeState: issue.state, workflowPhase: workflow.phase,
      freshness: { source: 'remote', fetchedAt: issue.fetchedAt, stale: false },
      waitingFor: 'external', blockers: [], needsDecision: [], nextActions: [],
    },
  }
}

export function registerNativeTask(
  draft: ProjectSnapshot, issue: NativeTask, pullRequest: BackendRef | null, target: Task['target'],
  acceptance: AcceptancePlanInput | null, now: string, ids: IdSource, initializeWorkflow: InitializeWorkflow,
): ManagedNativeTask {
  const taskId = Object.values(draft.workflows).reduce((max, workflow) => Math.max(max, workflow.taskId), 0) + 1
  const taskKey = 'task-' + taskId
  const workflow = initializeWorkflow({ taskKey, taskId, taskVersion: 1, target }, draft, now, ids.next('workflow'))
  workflow.waitingFor = 'external'
  const managed: ManagedNativeTask = { taskId, taskKey, issue: issue.ref, pullRequest, target, acceptancePlanId: null, createdAt: now, requirementsDigest: nativeRequirementsDigest(issue) }
  if (acceptance !== null) {
    const planId = ids.next('acceptance-plan')
    put(workflow.acceptancePlans, planId, { ...acceptance, planId, taskKey, frozenAt: now })
    managed.acceptancePlanId = planId
  }
  put(draft.managedNativeTasks ??= {}, String(taskId), managed)
  put(draft.workflows, taskKey, workflow)
  return managed
}

/** Verify live provider identities before a ledger-only transaction. Adoption sends no provider writes. */
export async function adoptNativeTask(
  deps: ApplicationDeps, snapshot: ProjectSnapshot, envelope: { command: AdoptCommand; requestId: string },
  actor: ActorContext, key: string, requestDigest: string, initializeWorkflow: InitializeWorkflow,
): Promise<CommandResult> {
  if (actor.role !== 'coordinator' || !actor.scopes.includes('*') && !actor.scopes.includes('project:' + snapshot.project.projectId)) reject('authorization_required', 'native adoption requires coordinator project scope')
  const { command } = envelope
  if (command.policy !== null) reject('capability_missing', 'adoption policy overrides are unavailable')
  const config = snapshot.config.backend
  if (config.type === 'local') reject('capability_missing', 'native adoption requires a remote backend')
  const { instance, project } = remoteProjectOf(config)
  const belongsToProject = (ref: BackendRef, kind: 'issue' | 'pr'): boolean => ref.type === config.type && ref.instance === instance && ref.project === project && ref.objectType === kind && ref.nativeNumber !== undefined
  if (!belongsToProject(command.nativeRef, 'issue') || command.pullRequestRef && !belongsToProject(command.pullRequestRef, 'pr')) reject('invalid_request', 'adoption requires exact native identities in the configured repository')
  const backend = await deps.backends.get(config.type), caps = backend.capabilities()
  if (!caps.taskQuery || command.pullRequestRef && !caps.pullRequestQuery) reject('capability_missing', 'native adoption requires provider read capabilities')
  const [issue, pullRequest] = await Promise.all([
    backend.getTask(command.nativeRef).then(value => nativeTaskSchema.parse(value)),
    command.pullRequestRef ? backend.getPullRequest(command.pullRequestRef).then(value => nativePullRequestSchema.parse(value)) : null,
  ])
  const now = deps.clock.now()
  for (const value of [issue, pullRequest]) {
    if (value === null) continue
    const age = Date.parse(now) - Date.parse(value.fetchedAt)
    if (!Number.isFinite(age) || age < 0 || age > REMOTE_STALE_AFTER_MS) reject('stale_version', 'native observation is outside the adoption freshness window')
  }
  if (!exactRef(command.nativeRef, issue.ref) || issue.displayNumber !== issue.ref.nativeNumber || pullRequest !== null && !exactRef(command.pullRequestRef!, pullRequest.ref)) reject('remote_conflict', 'provider returned a different native identity')
  if (pullRequest && (!pullRequest.source || !pullRequest.target)) reject('capability_missing', 'PR adoption requires both repository and branch identities')
  const registrations = Object.values(snapshot.managedNativeTasks ?? {})
  const existing = registrations.find(task => task.issue.nativeId === issue.ref.nativeId || task.issue.nativeNumber === issue.ref.nativeNumber)
  if (existing) {
    if (!exactRef(issue.ref, existing.issue)) reject('remote_conflict', 'native issue identity differs from its registered locator')
    const samePullRequest = existing.pullRequest === null ? pullRequest === null : pullRequest !== null && exactRef(existing.pullRequest, pullRequest.ref)
    if (!samePullRequest || command.target && (command.target.targetRef !== existing.target.targetRef || command.target.baseOid !== existing.target.baseOid)) reject('remote_conflict', 'native issue is already registered with a different binding')
    if (command.acceptance !== null) {
      const plan = existing.acceptancePlanId && own(snapshot.workflows, existing.taskKey)?.acceptancePlans[existing.acceptancePlanId]
      if (!plan) reject('remote_conflict', 'native issue is already registered without the requested acceptance plan')
      const { planId, taskKey, frozenAt, ...frozenInput } = plan
      if (digest(command.acceptance) !== digest(frozenInput)) reject('remote_conflict', 'native issue is already registered with a different acceptance plan')
    }
  } else {
    const target = command.target ?? snapshot.repository
    if (target.targetRef !== snapshot.repository.targetRef || target.baseOid !== snapshot.repository.baseOid || pullRequest && (pullRequest.targetRef !== target.targetRef || pullRequest.baseOid !== target.baseOid)) reject('stale_version', 'adoption target differs from the configured Git base or native PR base')
    if (pullRequest && registrations.some(task => task.pullRequest !== null && (task.pullRequest.nativeId === pullRequest.ref.nativeId || task.pullRequest.nativeNumber === pullRequest.ref.nativeNumber))) reject('remote_conflict', 'native PR is already associated with another managed task')
  }
  const transaction = await deps.store.transact(snapshot.tip, draft => {
    if (!existing && (draft.repository.targetRef !== snapshot.repository.targetRef || draft.repository.baseOid !== snapshot.repository.baseOid)) reject('stale_version', 'configured Git base moved before adoption')
    const managed = existing ?? registerNativeTask(draft, issue, pullRequest?.ref ?? null, draft.repository, command.acceptance, now, deps.ids, initializeWorkflow)
    const { taskId, taskKey } = managed
    const workflow = own(draft.workflows, taskKey)!
    if (!existing) {
      const eventId = deps.ids.next('event')
      put(draft.events, eventId, { eventId, taskKey, type: 'task.adopted', revisionId: null, at: now, payload: { requestId: envelope.requestId, taskId } })
    }
    const operationId = deps.ids.next('operation')
    put(draft.operations, operationId, {
      operationId, taskId, taskKey, requestId: envelope.requestId, requestDigest, stamp: workflow.stamp,
      target: { kind: 'task', nativeRef: issue.ref, branchRef: null }, state: 'confirmed', completion: 'completed', attempts: 1,
      receipt: { status: 'confirmed', evidence: { source: 'git', detail: 'Native registration verified and committed to the ledger', evidenceLevel: 'operator-attested', observedAt: now } },
      owner: actor.principalId, createdAt: now, updatedAt: now,
    })
    const result = nativeRegistrationResult(draft, managed, issue, existing !== undefined, operationId)
    put(draft.requests, key, { requestId: envelope.requestId, digest: requestDigest, actorId: actor.principalId, taskId, operationId, result })
    return result
  })
  return transaction.value
}
