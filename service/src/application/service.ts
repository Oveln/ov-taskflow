import type { Application, ApplicationDeps, CommandEnvelope, CommandResult, Query, QueryResult, WorkspacePort } from '../contracts/commands.ts'
import { commandEnvelopeSchema, commandResultSchema } from '../contracts/commands.ts'
import type { ProjectSnapshot } from '../contracts/backend.ts'
import type { ActorContext, JsonValue, Operation, Task, Transition, WorkflowState } from '../contracts/model.ts'
import { actorContextSchema, taskSchema, workflowStateSchema } from '../contracts/model.ts'
import type { ContinuationPacket } from './assignments.ts'
import {
  assignmentWaitingFor, planAssignmentCommand, planFeedbackContinuation, prepareAssignmentRecord, replayFeedbackContinuation, workspacePortOf,
} from './assignments.ts'
import { LocalTaskBackend } from '../backends/local/index.ts'
import { decide } from '../domain/decisions.ts'
import { boundAssignment, BusinessError, digest, own, put, reject } from '../domain/review.ts'
import { projectQuery } from './query.ts'
import { currentStamp, deriveWorkflow, factsFromSnapshot } from '../domain/workflow.ts'
import { applyTransition, prepareActions, sameStamp } from '../engine/operations.ts'
import { createAdvance } from '../engine/advance.ts'
import { planCheckCommand } from './checks.ts'

const supported = new Set(['task.create', 'task.update', 'feedback', 'assignment.transition', 'design.submit', 'delivery.submit', 'decision.record', 'review.submit', 'control', 'advance', 'check.run'])
const known = new Set([...supported, 'task.adopt', 'assignment.transition', 'design.submit', 'delivery.submit', 'acceptance.submit', 'check.run', 'advance'])
function failure(code: BusinessError['code'], message: string): CommandResult { return { ok: false, error: { code, message, detail: null }, projection: null } }
function authorizeCreate(actor: ActorContext, snapshot: ProjectSnapshot): void { if (actor.role !== 'coordinator' || !actor.scopes.includes('*') && !actor.scopes.includes('project:' + snapshot.project.projectId)) reject('authorization_required', 'coordinator with project scope required for task.create') }
function initializeWorkflow(task: Task, snapshot: ProjectSnapshot, now: string, id: string): WorkflowState {
  return workflowStateSchema.parse({ taskKey: task.taskKey, taskId: task.taskId, revisionId: id, phase: snapshot.config.workflow.designRequired ? 'awaiting_design' : 'implement', blockers: [], stamp: { taskVersion: task.taskVersion, requirementsVersion: 1, feedbackVersion: 0, configRevision: snapshot.project.configRevision, designHash: null, revisionId: null, head: null, targetRef: task.target.targetRef, baseOid: task.target.baseOid }, paused: false, waitingFor: 'harness_dispatch', assignments: {}, designs: {}, decisionRequests: {}, decisions: {}, deliveries: {}, reviews: {}, findings: {}, checkPlans: {}, checkAttempts: {}, acceptancePlans: {}, acceptanceRuns: {}, artifacts: {}, feedback: {}, updatedAt: now })
}
/** Local business routing persists actions in its transaction; executors remain injected ports. */
export function createApplication(deps: ApplicationDeps): Application {
  const advance = createAdvance(deps)
  async function submission(snapshot: ProjectSnapshot, envelope: CommandEnvelope, actor: ActorContext): Promise<CommandEnvelope> {
    const command = envelope.command
    if (command.kind !== 'design.submit' && command.kind !== 'delivery.submit' && command.kind !== 'review.submit') return envelope
    const task = own(snapshot.localTasks, String(command.taskId)), workflow = task && own(snapshot.workflows, task.taskKey)
    if (!task || !workflow) reject('not_found', 'submission task/workflow missing')
    if (!actor.scopes.includes('*') && !actor.scopes.includes('project:' + snapshot.project.projectId) && !actor.scopes.includes('task:' + task.taskId)) reject('authorization_required', 'submission requires task scope')
    const stamp = currentStamp(task, factsFromSnapshot(snapshot, task, workflow))
    if (!envelope.expectedVersion || !sameStamp(envelope.expectedVersion, stamp)) reject('stale_version', 'submission inputs moved')
    const role = command.kind === 'design.submit' ? 'design' : command.kind === 'delivery.submit' ? 'implement' : 'review'
    const assignment = boundAssignment(workflow, actor, role, stamp)
    const workspace = deps.workspace as Partial<WorkspacePort> | null
    if (!workspace || typeof workspace.verify !== 'function') reject('capability_missing', 'verified workspace service is unavailable')
    if (!assignment.workspaceId) reject('continuation_unavailable', 'bound assignment workspace is unavailable')
    const area = await workspace.verify(assignment.workspaceId, stamp)
    if (area.taskId !== task.taskId || area.taskKey !== task.taskKey || area.role !== role || area.workspaceId !== assignment.workspaceId) reject('workspace_conflict', 'verified workspace does not belong to the bound assignment')
    if (command.kind === 'design.submit') {
      const designHash = digest(command.content)
      if (command.designHash !== undefined && command.designHash !== designHash) reject('invalid_request', 'design content hash mismatch')
      return { ...envelope, command: { ...command, revisionId: command.revisionId ?? workflow.revisionId, designHash } }
    }
    if (command.kind === 'review.submit') return envelope
    if (area.branch === null) reject('workspace_conflict', 'delivery requires the persistent implementation branch')
    if (command.head !== undefined && command.head !== area.head || command.branch !== undefined && command.branch !== area.branch || command.baseOid !== undefined && command.baseOid !== task.target.baseOid || command.targetRef !== undefined && command.targetRef !== task.target.targetRef) reject('stale_version', 'caller delivery claims differ from actual clean workspace Git facts')
    return { ...envelope, command: { ...command, revisionId: command.revisionId ?? deps.ids.next('revision'), branch: area.branch, head: area.head, baseOid: task.target.baseOid, targetRef: task.target.targetRef } }
  }
  async function executeAssignmentPrepare(
    envelope: CommandEnvelope,
    actor: ActorContext,
    command: Extract<CommandEnvelope['command'], { kind: 'assignment.transition' }>,
    key: string,
    requestDigestValue: string,
  ): Promise<CommandResult> {
    const workspace = workspacePortOf(deps.workspace)
    if (workspace === null) return failure('capability_missing', 'verified workspace service is unavailable')
    const prepared = await prepareAssignmentRecord({ store: deps.store, clock: deps.clock, ids: deps.ids, workspace }, command.taskId, command.role, actor, {
      reviewerId: command.reviewerId,
      sessionRef: command.sessionRef,
      expectedVersion: envelope.expectedVersion,
      request: { requestId: envelope.requestId, digest: requestDigestValue, actorId: actor.principalId },
    })
    const snapshot = await deps.store.read()
    const task = own(snapshot.localTasks, String(command.taskId))
    if (!task) return failure('not_found', 'task not found')
    const transaction = await deps.store.transact(snapshot.tip, draft => {
      const currentTask = own(draft.localTasks, String(command.taskId))
      const workflow = currentTask === undefined ? undefined : own(draft.workflows, currentTask.taskKey)
      if (!currentTask || !workflow) throw new Error('domain_task_missing')
      const now = deps.clock.now()
      let operationId = deps.ids.next('operation')
      while (own(draft.operations, operationId)) operationId = deps.ids.next('operation')
      put(draft.operations, operationId, {
        operationId, requestDigest: requestDigestValue, requestId: envelope.requestId, taskId: currentTask.taskId, taskKey: currentTask.taskKey,
        stamp: { ...workflow.stamp }, target: { kind: 'task', nativeRef: currentTask.backendRef, branchRef: null },
        state: 'confirmed', completion: 'completed', attempts: 1,
        receipt: { status: 'confirmed', evidence: { source: 'git', detail: 'Assignment preparation, workspace binding and dispatch intent committed', evidenceLevel: 'operator-attested', observedAt: now } },
        owner: actor.principalId, createdAt: now, updatedAt: now,
      })
      const data = {
        taskId: currentTask.taskId,
        assignmentId: prepared.assignment.assignmentId,
        operationId: prepared.operation.operationId,
        actionId: prepared.operation.action?.actionId ?? null,
        phase: prepared.assignment.state,
        role: prepared.assignment.role,
        reviewerId: prepared.assignment.reviewerId ?? null,
        sessionRef: prepared.assignment.sessionRef,
        workspaceId: prepared.workspaceId,
        workspaceReady: true,
        evidenceLevel: prepared.assignment.evidenceLevel,
        waitingFor: assignmentWaitingFor(prepared.assignment),
      }
      const queried = projectQuery(draft, { kind: 'status', taskId: currentTask.taskId, cursor: null, limit: 10 }, actor)
      if (!queried.ok) throw new Error('accepted_task_projection_failed')
      const result: CommandResult = { ok: true, data: data as unknown as JsonValue, projection: queried.projection }
      put(draft.requests, key, { requestId: envelope.requestId, digest: requestDigestValue, actorId: actor.principalId, taskId: currentTask.taskId, operationId, operationIds: [prepared.operation.operationId], pending: false, result })
      return result
    })
    return transaction.value
  }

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
      if (prior) {
        if (prior.digest !== requestDigest || prior.actorId !== actor.principalId) return failure('request_digest_mismatch', 'requestId already belongs to different input or actor')
        if (prior.pending !== true) return commandResultSchema.parse(prior.result)
        // A pending prepare may only be completed by the exact same input/actor; the stored digest
        // above already refused a different retry before any effect.
        if (command.kind === 'assignment.transition' && command.action === 'prepare') return await executeAssignmentPrepare(envelope, actor, command, key, requestDigest)
        return failure('operation_uncertain', 'request is pending completion and cannot be replayed')
      }
      // Detect a repeat source message before opening a transaction: a read cannot advance the tip.
      if (command.kind === 'feedback') {
        const task = own(snapshot.localTasks, String(command.taskId)), workflow = task ? own(snapshot.workflows, task.taskKey) : undefined
        if (workflow && Object.values(workflow.feedback).some(feedback => feedback.sourceRef === command.sourceRef)) {
          const noChange = decide(snapshot, envelope, actor, { now: deps.clock.now(), idSeed: deps.ids.next('transition') })
          if (noChange.entityChanges.length === 0) {
            const result = projectQuery(snapshot, { kind: 'status', taskId: command.taskId, cursor: null, limit: 10 }, actor)
            if (!result.ok) return result
            // A replayed source reads its saved continuation identity; it never re-plans or allocates.
            const saved = Object.values(workflow.feedback).find(feedback => feedback.sourceRef === command.sourceRef)
            if (!saved) return failure('invalid_config', 'saved feedback source disappeared')
            const continuation = replayFeedbackContinuation(snapshot, saved)
            return { ok: true, data: { taskId: command.taskId, duplicateSource: true, continuation, operationIds: [] } as unknown as JsonValue, projection: result.projection }
          }
        }
      }
      if (command.kind === 'assignment.transition' && command.action === 'prepare') {
        return await executeAssignmentPrepare(envelope, actor, command, key, requestDigest)
      }
      const verifiedEnvelope = await submission(snapshot, envelope, actor)
      const transaction = await deps.store.transact(snapshot.tip, draft => {
        const now = deps.clock.now()
        let task: Task
        let actionOperations: Operation[] = []
        let assignmentData: JsonValue | null = null
        let continuation: ContinuationPacket | null = null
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
          let transition: Transition = { entityChanges: [], events: [], actions: [] }
          if (command.kind === 'assignment.transition') {
            // Prepare/ack/start/resume/fail/cancel: identity is derived from the persisted assignment
            // and the verified actor, never from the caller's role or session strings.
            assignmentData = planAssignmentCommand(draft, envelope, actor, { now, nextOperationId: () => deps.ids.next('operation'), nextEventId: () => deps.ids.next('event') })
          } else {
            if (command.kind === 'advance') {
              if (actor.role !== 'coordinator' || !actor.scopes.includes('*') && !actor.scopes.includes('project:' + draft.project.projectId) && !actor.scopes.includes('task:' + command.taskId)) reject('authorization_required', 'advance requires coordinator with task scope')
              const stamp = currentStamp(currentTask, factsFromSnapshot(draft, currentTask, currentWorkflow))
              if (!envelope.expectedVersion || !sameStamp(envelope.expectedVersion, stamp)) reject('stale_version', 'advance inputs moved')
              transition = { entityChanges: [], events: [], actions: deriveWorkflow(currentTask, factsFromSnapshot(draft, currentTask, currentWorkflow), draft.config.workflow).actions }
            } else if (command.kind === 'check.run') transition = planCheckCommand(draft, envelope, actor, now)
            else transition = decide(draft, verifiedEnvelope, actor, { now, idSeed: deps.ids.next('transition') })
            applyTransition(draft, transition)
          }
          if (command.kind === 'delivery.submit') {
            const updated = own(draft.workflows, currentTask.taskKey)!
            const revision = own(updated.deliveries, updated.stamp.revisionId!)!
            const prior = Object.values(draft.localPullRequests).find(pr => pr.taskKey === currentTask.taskKey)
            if (prior && prior.state !== 'open') reject('stale_version', 'delivery publication is closed')
            const id = prior?.localPullRequestId ?? deps.ids.next('pull-request')
            put(draft.localPullRequests, id, { localPullRequestId: id, taskKey: currentTask.taskKey, backendRef: prior?.backendRef ?? { type: 'local', instance: draft.project.projectId, project: draft.project.projectId, objectType: 'pr', nativeId: id }, sourceBranch: revision.branch, targetRef: revision.targetRef, head: revision.head, baseOid: revision.baseOid, state: 'open', createdAt: prior?.createdAt ?? now, updatedAt: now })
          }
          actionOperations = command.kind === 'assignment.transition' ? [] : prepareActions(draft, envelope, transition, { actor, clock: deps.clock, ids: deps.ids })
          if (command.kind === 'feedback') {
            // The continuation reuses the planned dispatch intent prepared above instead of adding a second ledger.
            continuation = planFeedbackContinuation(draft, command, { now, nextOperationId: () => deps.ids.next('operation'), nextEventId: () => deps.ids.next('event') }, actionOperations)
            const updated = own(draft.workflows, currentTask.taskKey)
            const entry = updated === undefined ? undefined : Object.values(updated.feedback).find(feedback => feedback.sourceRef === command.sourceRef)
            if (!entry) throw new Error('feedback_entity_missing')
            // Persist the source -> continuation identity in the same transaction as the feedback.
            entry.continuation = {
              role: continuation.role,
              reviewerId: continuation.reviewerId,
              assignmentId: continuation.assignmentId,
              operationId: continuation.operationId,
              actionId: continuation.actionId,
              sessionRef: continuation.sessionRef,
              waitingFor: continuation.waitingFor,
              reason: continuation.reason,
              feedbackIds: continuation.feedback.map(feedback => feedback.feedbackId),
            }
          }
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
        const responseData = (assignmentData ?? (continuation !== null
          ? { taskId: task.taskId, duplicateSource: false, continuation, operationIds: actionOperations.map(op => op.operationId) }
          : { taskId: task.taskId, taskKey: task.taskKey, operationId, status: command.kind === 'advance' ? 'accepted' : 'completed', operationIds: actionOperations.map(op => op.operationId), packets: actionOperations.filter(op => op.action?.kind === 'dispatch_assignment' && op.state === 'planned').map(op => ({ operationId: op.operationId, action: op.action!, request: op.frozenRequest! })) })) as unknown as JsonValue
        const result: CommandResult = { ok: true, data: responseData, projection: queried.projection }
        put(draft.requests, key, { requestId: envelope.requestId, digest: requestDigest, actorId: actor.principalId, taskId: task.taskId, operationId, operationIds: actionOperations.map(op => op.operationId), result })
        return result
      })
      if (command.kind === 'advance' || command.kind === 'check.run') {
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
