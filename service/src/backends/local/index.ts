import { createHash, randomUUID } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'
import type { BackendBasis, BackendCapabilities, BackendMutation, BackendPlan, ExternalIntent, NativeQuery, Page, ProjectSnapshot, TaskBackend } from '../../contracts/backend.ts'
import { backendMutationSchema, nativeQuerySchema } from '../../contracts/backend.ts'
import type { ActorContext, BackendRef, ExternalOutcome, NativeCheck, NativePullRequest, NativeTask, Oid, Operation, Task, WorkflowState } from '../../contracts/model.ts'
import { actorContextSchema, taskSchema, workflowStateSchema } from '../../contracts/model.ts'
import type { Clock, CommandEnvelope, CommandResult } from '../../contracts/commands.ts'
import { commandResultSchema, parseCommand } from '../../contracts/commands.ts'
import { GitProjectStore } from '../../infrastructure/git/store.ts'
import { projectQuery } from '../../application/query.ts'

const wallClock: Clock = { now: () => new Date().toISOString() }
const hash = (text: string): string => createHash('sha256').update(text).digest('hex')
function failure(code: 'authorization_required' | 'capability_missing' | 'invalid_request' | 'request_digest_mismatch' | 'stale_version', message: string): CommandResult { return { ok: false, error: { code, message, detail: null }, projection: null } }
function sameRef(a: BackendRef, b: BackendRef): boolean { return a.type === b.type && a.instance === b.instance && a.project === b.project && a.objectType === b.objectType && a.nativeId === b.nativeId }
function authorize(actor: ActorContext, projectId: string): boolean { return actor.role === 'coordinator' && (actor.scopes.includes('*') || actor.scopes.includes('project:' + projectId)) }

/** A snapshot-bound planner. Changes are committed only by the application/store transaction. */
export class LocalTaskBackend implements TaskBackend {
  private readonly snapshot: ProjectSnapshot
  private readonly clock: Clock
  constructor(snapshot: ProjectSnapshot, clock: Clock = wallClock) { this.snapshot = structuredClone(snapshot); this.clock = clock }
  capabilities(): BackendCapabilities { return { taskQuery: true, taskMutation: true, pullRequestQuery: false, pullRequestPublication: false, reviewQuery: false, checksQuery: false, conditionalUpdate: true, expectedHeadMerge: false, markerReconcile: false, guards: { taskUpdate: 'atomic-version', taskClose: 'atomic-version', pullRequestUpdate: 'unsupported', mergeHead: false, mergeTarget: false } } }
  private task(ref: BackendRef): Task {
    const task = this.snapshot.localTasks[ref.nativeId]
    if (!task || !sameRef(task.backendRef, ref)) throw new Error('not_found: local task identity does not belong to this project')
    return task
  }
  private native(task: Task): NativeTask { return { ref: structuredClone(task.backendRef), displayNumber: task.displayNumber, title: task.title, body: task.body, state: task.nativeState, revision: String(task.taskVersion), fetchedAt: task.updatedAt } }
  async listTasks(input: NativeQuery): Promise<Page<NativeTask>> {
    const query = nativeQuerySchema.parse(input)
    const projectId = this.snapshot.project.projectId
    if (query.project.type !== 'local' || query.project.project !== projectId || query.project.instance !== projectId) throw new Error('not_found: local project mismatch')
    const offset = query.cursor === null ? 0 : Number(query.cursor)
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('invalid_request: invalid cursor')
    const tasks = Object.values(this.snapshot.localTasks).sort((a, b) => a.taskId - b.taskId).filter(task => query.state === 'all' || task.nativeState === query.state)
    const items = tasks.slice(offset, offset + query.limit).map(task => this.native(task))
    const hasMore = offset + items.length < tasks.length
    return { items, cursor: hasMore ? String(offset + items.length) : null, hasMore }
  }
  async getTask(ref: BackendRef): Promise<NativeTask> { return this.native(this.task(ref)) }
  planMutation(input: BackendMutation, basis: BackendBasis): BackendPlan {
    const mutation = backendMutationSchema.parse(input)
    const now = this.clock.now()
    let task: Task
    if (mutation.kind === 'task.create') {
      const projectId = this.snapshot.project.projectId
      if (mutation.target.type !== 'local' || mutation.target.instance !== projectId || mutation.target.project !== projectId) throw new Error('invalid_request: local project mismatch')
      const taskId = Math.max(0, ...Object.values(this.snapshot.localTasks).map(task => task.taskId)) + 1
      task = taskSchema.parse({ taskId, taskKey: 'task-' + taskId, projectId, backendRef: { type: 'local', instance: projectId, project: projectId, objectType: 'issue', nativeId: String(taskId) }, displayNumber: taskId, title: mutation.title, body: mutation.body, nativeState: 'open', target: this.snapshot.repository, acceptancePlanId: null, managed: true, taskVersion: 1, createdAt: now, updatedAt: now })
    } else if (mutation.kind === 'task.update' || mutation.kind === 'task.close') {
      task = structuredClone(this.task(mutation.ref))
      if (basis.expectedRevision !== String(task.taskVersion) || basis.ref === null || !sameRef(basis.ref, task.backendRef)) throw new Error('stale_version: local task changed')
      if (mutation.kind === 'task.update') { if (mutation.title !== null) task.title = mutation.title; if (mutation.body !== null) task.body = mutation.body }
      else task.nativeState = 'closed'
      task.taskVersion++; task.updatedAt = now
    } else throw new Error('capability_missing: local PR and publication belong to later stages')
    return { mode: 'local', changes: [{ entity: 'task', id: String(task.taskId), change: 'upsert', value: task }] }
  }
  async execute(_intent: ExternalIntent, _signal?: AbortSignal): Promise<ExternalOutcome> { throw new Error('capability_missing: local mutations must use the shared transaction') }
  async inspect(_operation: Operation): Promise<ExternalOutcome> { throw new Error('capability_missing: local operations are confirmed in their transaction') }
  async getPullRequest(_ref: BackendRef): Promise<NativePullRequest> { throw new Error('capability_missing: local PR query unavailable') }
  async getChecks(_ref: BackendRef, _head: Oid): Promise<NativeCheck[]> { throw new Error('capability_missing: local backend has no remote checks') }
}
function initialWorkflow(task: Task, snapshot: ProjectSnapshot, now: string): WorkflowState {
  return workflowStateSchema.parse({ taskKey: task.taskKey, taskId: task.taskId, revisionId: randomUUID(), phase: snapshot.config.workflow.designRequired ? 'awaiting_design' : 'implement', blockers: [], stamp: { taskVersion: 1, requirementsVersion: 1, feedbackVersion: 0, configRevision: snapshot.project.configRevision, designHash: null, revisionId: null, head: null, targetRef: task.target.targetRef, baseOid: task.target.baseOid }, paused: false, waitingFor: 'harness_dispatch', assignments: {}, designs: {}, decisionRequests: {}, decisions: {}, deliveries: {}, reviews: {}, findings: {}, checkPlans: {}, checkAttempts: {}, acceptancePlans: {}, acceptanceRuns: {}, artifacts: {}, feedback: {}, updatedAt: now })
}
/** Retries re-read and allocate from the accepted snapshot; all local effects share one commit. */
export async function createLocalTask(store: GitProjectStore, input: CommandEnvelope, actorInput: ActorContext): Promise<CommandResult> {
  const envelope = parseCommand(input), actor = actorContextSchema.parse(actorInput)
  if (envelope.command.kind !== 'task.create') return failure('invalid_request', 'expected task.create')
  const command = envelope.command
  const digest = hash(JSON.stringify({ actorId: actor.principalId, envelope }))
  for (let attempt = 0; attempt < 40; attempt++) {
    const snapshot = await store.read()
    if (!authorize(actor, snapshot.project.projectId)) return failure('authorization_required', 'coordinator with project scope required')
    if (snapshot.config.backend.type !== 'local') return failure('capability_missing', 'only local backend is available')
    const requestKey = hash(envelope.requestId)
    const prior = snapshot.requests[requestKey]
    if (prior) return prior.digest === digest && prior.actorId === actor.principalId ? commandResultSchema.parse(prior.result) : failure('request_digest_mismatch', 'requestId already belongs to different input')
    if (command.target && (command.target.targetRef !== snapshot.repository.targetRef || command.target.baseOid !== snapshot.repository.baseOid)) return failure('stale_version', 'target must match configured branch and its current Git base')
    if (command.policy !== null) return failure('capability_missing', 'per-task policy overrides are not implemented in A2')
    try {
      const transaction = await store.transact(snapshot.tip, draft => {
        if (command.target && (command.target.targetRef !== draft.repository.targetRef || command.target.baseOid !== draft.repository.baseOid)) throw new Error('stale_version: explicit target moved before transaction')
        const now = new Date().toISOString()
        const backend = new LocalTaskBackend(draft, { now: () => now })
        const projectId = draft.project.projectId
        const plan = backend.planMutation({ kind: 'task.create', target: { type: 'local', instance: projectId, project: projectId }, title: command.title, body: command.body }, { ref: null, expectedRevision: null, expectedHead: null })
        if (plan.mode !== 'local' || plan.changes.length !== 1) throw new Error('invalid_local_plan')
        const task = taskSchema.parse(plan.changes[0]?.value)
        const workflow = initialWorkflow(task, draft, now)
        if (command.acceptance !== null) {
          const planId = randomUUID()
          workflow.acceptancePlans[planId] = { ...command.acceptance, planId, taskKey: task.taskKey, frozenAt: now }
          task.acceptancePlanId = planId
        }
        draft.localTasks[String(task.taskId)] = task
        draft.workflows[task.taskKey] = workflow
        const eventId = randomUUID()
        draft.events[eventId] = { eventId, taskKey: task.taskKey, type: 'task.created', revisionId: null, at: now, payload: { requestId: envelope.requestId, taskId: task.taskId } }
        const operationId = 'local-' + hash(envelope.requestId)
        draft.operations[operationId] = { operationId, requestDigest: digest, stamp: workflow.stamp, target: { kind: 'task', nativeRef: task.backendRef, branchRef: null }, state: 'confirmed', attempts: 1, receipt: { status: 'confirmed', evidence: { source: 'git', detail: 'Local task, initial workflow and request accepted in one Git transaction', evidenceLevel: 'operator-attested', observedAt: now } }, owner: actor.principalId, createdAt: now, updatedAt: now }
        const queried = projectQuery(draft, { kind: 'status', taskId: task.taskId, cursor: null, limit: 10 }, actor)
        if (!queried.ok) throw new Error('new_task_projection_failed')
        const result: CommandResult = { ok: true, data: { taskId: task.taskId, taskKey: task.taskKey, operationId }, projection: queried.projection }
        draft.requests[requestKey] = { requestId: envelope.requestId, digest, actorId: actor.principalId, taskId: task.taskId, operationId, result }
        return result
      })
      return transaction.value
    } catch (error) {
      if (!/store_busy|stale_version/.test(String(error))) throw error
      if (attempt === 39) return failure('stale_version', 'concurrent update retry budget exhausted')
      await setTimeout(Math.min(5 * (attempt + 1), 50))
    }
  }
  return failure('stale_version', 'retry budget exhausted')
}
