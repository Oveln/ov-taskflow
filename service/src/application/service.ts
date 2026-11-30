import type { Application, ApplicationDeps, CommandEnvelope, CommandResult, Query, QueryResult } from '../contracts/commands.ts'
import { commandEnvelopeSchema, commandResultSchema } from '../contracts/commands.ts'
import type { ProjectSnapshot } from '../contracts/backend.ts'
import type { ActorContext, Operation, Task, Transition, WorkflowState } from '../contracts/model.ts'
import { actorContextSchema, taskSchema, workflowStateSchema } from '../contracts/model.ts'
import { LocalTaskBackend } from '../backends/local/index.ts'
import { decide } from '../domain/decisions.ts'
import { BusinessError, digest, own, put, reject } from '../domain/review.ts'
import { projectQuery } from './query.ts'
import { currentStamp, deriveWorkflow, factsFromSnapshot } from '../domain/workflow.ts'
import { applyTransition, prepareActions, sameStamp } from '../engine/operations.ts'
import { createAdvance } from '../engine/advance.ts'

const supported = new Set(['task.create', 'task.update', 'feedback', 'decision.record', 'review.submit', 'control', 'advance'])
const known = new Set([...supported, 'task.adopt', 'assignment.transition', 'design.submit', 'delivery.submit', 'acceptance.submit', 'check.run', 'advance'])
function failure(code: BusinessError['code'], message: string): CommandResult { return { ok: false, error: { code, message, detail: null }, projection: null } }
function authorizeCreate(actor: ActorContext, snapshot: ProjectSnapshot): void { if (actor.role !== 'coordinator' || !actor.scopes.includes('*') && !actor.scopes.includes('project:' + snapshot.project.projectId)) reject('authorization_required', 'coordinator with project scope required for task.create') }
function initializeWorkflow(task: Task, snapshot: ProjectSnapshot, now: string, id: string): WorkflowState {
  return workflowStateSchema.parse({ taskKey: task.taskKey, taskId: task.taskId, revisionId: id, phase: snapshot.config.workflow.designRequired ? 'awaiting_design' : 'implement', blockers: [], stamp: { taskVersion: task.taskVersion, requirementsVersion: 1, feedbackVersion: 0, configRevision: snapshot.project.configRevision, designHash: null, revisionId: null, head: null, targetRef: task.target.targetRef, baseOid: task.target.baseOid }, paused: false, waitingFor: 'harness_dispatch', assignments: {}, designs: {}, decisionRequests: {}, decisions: {}, deliveries: {}, reviews: {}, findings: {}, checkPlans: {}, checkAttempts: {}, acceptancePlans: {}, acceptanceRuns: {}, artifacts: {}, feedback: {}, updatedAt: now })
}
/** Local business routing persists actions in its transaction; executors remain injected ports. */
export function createApplication(deps: ApplicationDeps): Application {
  const advance = createAdvance(deps)
  async function execute(input: CommandEnvelope, actorInput: ActorContext): Promise<CommandResult> {
    const rawKind: unknown = input?.command?.kind
    const parsed = commandEnvelopeSchema.safeParse(input)
    if (!parsed.success) return typeof rawKind === 'string' && !known.has(rawKind) ? failure('capability_missing', rawKind + ' is not implemented') : failure('invalid_request', 'invalid command envelope')
    const actorParsed = actorContextSchema.safeParse(actorInput)
    if (!actorParsed.success) return failure('authorization_required', 'unsupported actor context')
    const envelope = parsed.data, actor = actorParsed.data, command = envelope.command
    if (!supported.has(command.kind)) return failure('capability_missing', command.kind + ' is not implemented in this application stage')
    try {
      const snapshot = await deps.store.read()
      if (command.kind === 'task.create') authorizeCreate(actor, snapshot)
      if (snapshot.config.backend.type !== 'local') reject('capability_missing', command.kind + ' requires an implemented authoritative backend')
      const key = digest(envelope.requestId), requestDigest = digest({ envelope, actor })
      const prior = own(snapshot.requests, key)
      if (prior) return prior.digest === requestDigest && prior.actorId === actor.principalId ? commandResultSchema.parse(prior.result) : failure('request_digest_mismatch', 'requestId already belongs to different input or actor')
      // Detect a repeat source message before opening a transaction: a read cannot advance the tip.
      if (command.kind === 'feedback') {
        const task = own(snapshot.localTasks, String(command.taskId)), workflow = task ? own(snapshot.workflows, task.taskKey) : undefined
        if (workflow && Object.values(workflow.feedback).some(feedback => feedback.sourceRef === command.sourceRef)) {
          const noChange = decide(snapshot, envelope, actor, { now: deps.clock.now(), idSeed: deps.ids.next('transition') })
          if (noChange.entityChanges.length === 0) {
            const result = projectQuery(snapshot, { kind: 'status', taskId: command.taskId, cursor: null, limit: 10 }, actor)
            if (!result.ok) return result
            return { ok: true, data: { taskId: command.taskId, duplicateSource: true }, projection: result.projection }
          }
        }
      }
      const transaction = await deps.store.transact(snapshot.tip, draft => {
        const now = deps.clock.now()
        let task: Task
        let actionOperations: Operation[] = []
        if (command.kind === 'task.create') {
          authorizeCreate(actor, draft)
          if (!command.title.trim()) reject('invalid_request', 'title cannot be blank')
          if (command.policy !== null) reject('capability_missing', 'task.create policy overrides are not implemented')
          if (command.target && (command.target.targetRef !== draft.repository.targetRef || command.target.baseOid !== draft.repository.baseOid)) reject('stale_version', 'task.create target differs from current configured Git base')
          const backend = new LocalTaskBackend(draft, { now: () => now })
          const projectId = draft.project.projectId
          const plan = backend.planMutation({ kind: 'task.create', target: { type: 'local', instance: projectId, project: projectId }, title: command.title, body: command.body }, { ref: null, expectedRevision: null, expectedHead: null })
          if (plan.mode !== 'local' || plan.changes.length !== 1) throw new Error('invalid_local_plan')
          task = taskSchema.parse(plan.changes[0]?.value)
          const workflow = initializeWorkflow(task, draft, now, deps.ids.next('workflow'))
          if (command.acceptance !== null) {
            const planId = deps.ids.next('acceptance-plan')
            put(workflow.acceptancePlans, planId, { ...command.acceptance, planId, taskKey: task.taskKey, frozenAt: now }); task.acceptancePlanId = planId
          }
          put(draft.localTasks, String(task.taskId), task); put(draft.workflows, task.taskKey, workflow)
          const eventId = deps.ids.next('event')
          put(draft.events, eventId, { eventId, taskKey: task.taskKey, type: 'task.created', revisionId: null, at: now, payload: { requestId: envelope.requestId, taskId: task.taskId } })
        } else {
          if (!('taskId' in command)) throw new Error('unsupported_local_command')
          const currentTask = own(draft.localTasks, String(command.taskId)), currentWorkflow = currentTask && own(draft.workflows, currentTask.taskKey)
          if (!currentTask) reject('not_found', 'task not found')
          if (!currentWorkflow) reject('invalid_config', 'task workflow missing')
          let transition: Transition
          if (command.kind === 'advance') {
            if (actor.role !== 'coordinator' || !actor.scopes.includes('*') && !actor.scopes.includes('project:' + draft.project.projectId) && !actor.scopes.includes('task:' + command.taskId)) reject('authorization_required', 'advance requires coordinator with task scope')
            const stamp = currentStamp(currentTask, factsFromSnapshot(draft, currentTask, currentWorkflow))
            if (!envelope.expectedVersion || !sameStamp(envelope.expectedVersion, stamp)) reject('stale_version', 'advance inputs moved')
            transition = { entityChanges: [], events: [], actions: deriveWorkflow(currentTask, factsFromSnapshot(draft, currentTask, currentWorkflow), draft.config.workflow).actions }
          } else transition = decide(draft, envelope, actor, { now, idSeed: deps.ids.next('transition') })
          applyTransition(draft, transition)
          actionOperations = prepareActions(draft, envelope, transition, { actor, clock: deps.clock, ids: deps.ids })
          const changed = own(draft.localTasks, String(command.taskId))
          if (!changed) throw new Error('domain_task_missing')
          task = changed
        }
        const workflow = own(draft.workflows, task.taskKey)
        if (!workflow) throw new Error('domain_workflow_missing')
        const operationId = deps.ids.next('operation')
        put(draft.operations, operationId, { operationId, requestDigest, stamp: { ...workflow.stamp }, target: { kind: 'task', nativeRef: task.backendRef, branchRef: null }, state: 'confirmed', completion: command.kind === 'advance' ? 'accepted' : 'completed', attempts: 1, receipt: { status: 'confirmed', evidence: { source: 'git', detail: 'Local facts, workflow and request committed atomically', evidenceLevel: 'operator-attested', observedAt: now } }, owner: actor.principalId, createdAt: now, updatedAt: now })
        const queried = projectQuery(draft, { kind: 'status', taskId: task.taskId, cursor: null, limit: 10 }, actor)
        if (!queried.ok) throw new Error('accepted_task_projection_failed')
        const result: CommandResult = { ok: true, data: { taskId: task.taskId, taskKey: task.taskKey, operationId, status: command.kind === 'advance' ? 'accepted' : 'completed', operationIds: actionOperations.map(op => op.operationId), packets: actionOperations.filter(op => op.action?.kind === 'dispatch_assignment' && op.state === 'planned').map(op => ({ operationId: op.operationId, action: op.action!, request: op.frozenRequest! })) }, projection: queried.projection }
        put(draft.requests, key, { requestId: envelope.requestId, digest: requestDigest, actorId: actor.principalId, taskId: task.taskId, operationId, operationIds: actionOperations.map(op => op.operationId), result })
        return result
      })
      if (command.kind === 'advance') {
        // Intent and its response are already committed. Reconciliation failure cannot undo acceptance.
        try { await advance(command.taskId, actor) } catch { /* A later advance/query resumes from the persisted intent. */ }
      }

      return transaction.value
    } catch (error) {
      if (error instanceof BusinessError) return failure(error.code, error.message)
      if (error instanceof Error && error.message === 'invalid_request: metadata_entity_too_large') return failure('invalid_request', error.message)
      // Store admission/CAS errors are documented expected rejections; corruption and IO still throw.
      if (error instanceof Error && error.message.startsWith('stale_version:')) return failure('stale_version', error.message)
      if (error instanceof Error && error.message.startsWith('authorization_required:')) return failure('authorization_required', error.message)
      if (error instanceof Error && error.message.startsWith('store_busy:')) return failure('service_unavailable', error.message)
      throw error
    }
  }
  async function query(input: Query, actor: ActorContext): Promise<QueryResult> { return projectQuery(await deps.store.read(), input, actor) }
  return { execute, query, advance }
}
