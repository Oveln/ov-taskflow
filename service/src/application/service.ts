import type { Application, ApplicationDeps, CommandEnvelope, CommandResult, Query, QueryResult, ResultProjection, WorkspacePort } from '../contracts/commands.ts'
import { commandEnvelopeSchema, commandResultSchema, querySchema } from '../contracts/commands.ts'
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
import { projectQuery, readProtectedDiff } from './query.ts'
import { readArtifactPresence } from '../infrastructure/artifacts.ts'
import { currentStamp, deriveWorkflow, factsFromSnapshot } from '../domain/workflow.ts'
import { applyTransition, operationTask, prepareActions, sameStamp } from '../engine/operations.ts'
import { createAdvance } from '../engine/advance.ts'
import { planCheckCommand, planNativeCheckSync } from './checks.ts'
import { planAcceptance, verifyCurrentAcceptance } from './acceptance.ts'
import { createLocalMerge } from './merge.ts'
import { nonTerminal } from '../domain/operation.ts'
import { adoptNativeTask } from './adoption.ts'
import { RemoteHttpError } from '../backends/remote/http.ts'
import { RemoteCache } from '../backends/remote/cache.ts'
import { RemoteSynchronizer } from '../backends/remote/sync.ts'
import { queryNative } from './native-query.ts'
import { createPublicationService } from './publication.ts'
import { createNativeMerge } from './native-merge.ts'
import { createNativeIssue, issueCreationOperationId } from './native-issue.ts'
import { updateNativeIssue } from './native-issue-update.ts'
import { observeNativeWorkflow, scopeNativeStore, synchronizeNativeTask } from './native-workflow.ts'
import type { NativeWorkflowObservation } from './native-workflow.ts'

const supported = new Set(['task.create', 'task.adopt', 'task.sync', 'task.update', 'feedback', 'assignment.transition', 'design.submit', 'delivery.submit', 'delivery.publish', 'pull_request.publish', 'decision.record', 'review.submit', 'acceptance.submit', 'control', 'advance', 'check.run', 'check.sync', 'merge.prepare', 'merge.run'])
const known = new Set([...supported, 'task.adopt', 'assignment.transition', 'design.submit', 'delivery.submit', 'acceptance.submit', 'check.run', 'advance'])
const nativeWorkflowCommands = new Set(['assignment.transition', 'design.submit', 'delivery.submit', 'review.submit', 'decision.record', 'feedback', 'acceptance.submit', 'control', 'check.sync', 'merge.prepare'])
function failure(code: BusinessError['code'], message: string): CommandResult { return { ok: false, error: { code, message, detail: null }, projection: null } }
function authorizeCreate(actor: ActorContext, snapshot: ProjectSnapshot): void { if (actor.role !== 'coordinator' || !actor.scopes.includes('*') && !actor.scopes.includes('project:' + snapshot.project.projectId)) reject('authorization_required', 'coordinator with project scope required for task.create') }
export function initializeWorkflow(task: Pick<Task, 'taskKey' | 'taskId' | 'taskVersion' | 'target'>, snapshot: ProjectSnapshot, now: string, id: string): WorkflowState {
  return workflowStateSchema.parse({ taskKey: task.taskKey, taskId: task.taskId, revisionId: id, phase: snapshot.config.workflow.designRequired ? 'awaiting_design' : 'implement', blockers: [], stamp: { taskVersion: task.taskVersion, requirementsVersion: 1, feedbackVersion: 0, configRevision: snapshot.project.configRevision, designHash: null, revisionId: null, head: null, targetRef: task.target.targetRef, baseOid: task.target.baseOid }, paused: false, waitingFor: 'harness_dispatch', assignments: {}, designs: {}, decisionRequests: {}, decisions: {}, deliveries: {}, reviews: {}, findings: {}, checkPlans: {}, checkAttempts: {}, acceptancePlans: {}, acceptanceRuns: {}, artifacts: {}, feedback: {}, updatedAt: now })
}
/** Local business routing persists actions in its transaction; executors remain injected ports. */
export function createApplication(deps: ApplicationDeps): Application {
  return createWorkflowApplication(deps)
}

function createWorkflowApplication(deps: ApplicationDeps, native?: NativeWorkflowObservation): Application {
  const merge = deps.repository ? createLocalMerge({ ...deps, repository: deps.repository, workspace: workspacePortOf(deps.workspace) }) : undefined
  const advance = createAdvance(deps, merge)
  const remote = deps.repository ? new RemoteSynchronizer(deps.backends, new RemoteCache(deps.repository, deps.clock), deps.clock) : null
  const publication = remote && deps.branchPublisher ? createPublicationService(deps, remote, deps.branchPublisher) : null
  const nativeMerge = remote ? createNativeMerge(deps, remote) : null
  const resultProjection = (projection: ResultProjection): ResultProjection => native ? {
    ...projection, freshness: { source: 'remote', fetchedAt: native.issue.fetchedAt, stale: false },
  } : projection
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
      const result: CommandResult = { ok: true, data: data as unknown as JsonValue, projection: resultProjection(queried.projection) }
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
      const nativeWorkflow = snapshot.config.backend.type !== 'local' && nativeWorkflowCommands.has(command.kind) &&
        (command.kind !== 'control' || command.action !== 'request_close')
      const remotePublication = command.kind === 'delivery.publish' || command.kind === 'pull_request.publish'
      const remoteMergeRun = command.kind === 'merge.run' && snapshot.config.backend.type !== 'local'
      const remoteClose = command.kind === 'control' && command.action === 'request_close' && snapshot.config.backend.type !== 'local'
      const remoteCreate = command.kind === 'task.create' && snapshot.config.backend.type !== 'local'
      const remoteUpdate = command.kind === 'task.update' && snapshot.config.backend.type !== 'local'
      if (snapshot.config.backend.type !== 'local' && !nativeWorkflow && command.kind !== 'task.adopt' && command.kind !== 'task.sync' && !remotePublication && !remoteMergeRun && !remoteClose && !remoteCreate && !remoteUpdate) reject('capability_missing', command.kind + ' requires implemented remote workflow support')
      if ((command.kind === 'task.adopt' || command.kind === 'task.sync') && snapshot.config.backend.type === 'local') reject('capability_missing', 'native workflow requires a remote backend')
      if (remotePublication && (!publication || snapshot.config.backend.type === 'local')) reject('capability_missing', 'remote publication is unavailable')
      if ((remoteMergeRun || remoteClose) && !nativeMerge) reject('capability_missing', 'native delivery operations are unavailable')
      const key = digest(envelope.requestId), requestDigest = digest({ envelope, actor })
      const prior = own(snapshot.requests, key)
      if (!remoteCreate && !prior && own(snapshot.operations, issueCreationOperationId(key))) reject('request_digest_mismatch', 'requestId is reserved by a native Issue creation')
      if (remoteUpdate && prior && (prior.digest !== requestDigest || prior.actorId !== actor.principalId)) return failure('request_digest_mismatch', 'requestId already belongs to different input or actor')
      const priorOperation = prior && own(snapshot.operations, prior.operationId)
      const replaysReceipt = prior && prior.pending !== true && (!(remotePublication || remoteMergeRun || remoteClose || remoteUpdate) ||
        priorOperation && !nonTerminal(priorOperation))
      if (!replaysReceipt && 'taskId' in command && Object.values(snapshot.operations).some(op => op.action?.kind === 'update_native_issue' &&
        op.taskId === command.taskId && nonTerminal(op) && !(remoteUpdate && prior?.operationId === op.operationId))) {
        reject('operation_uncertain', 'replay the current native Issue update before changing this task')
      }
      if (remoteUpdate) return await updateNativeIssue(deps, snapshot, envelope, actor, key, requestDigest)
      if (nativeWorkflow && !native && (!prior || prior.pending === true)) {
        if (!('taskId' in command) || !remote) reject('capability_missing', 'native workflow needs verified remote observation')
        if (!actor.scopes.some(scope => scope === '*' || scope === 'project:' + snapshot.project.projectId || scope === 'task:' + command.taskId)) reject('authorization_required', 'native workflow requires task scope')
        if (prior && (prior.digest !== requestDigest || prior.actorId !== actor.principalId)) return failure('request_digest_mismatch', 'requestId already belongs to different input or actor')
        if (Object.values(snapshot.operations).some(op => op.taskId === command.taskId && op.action?.kind === 'publish_delivery' && nonTerminal(op))) reject('operation_uncertain', 'reconcile branch publication before changing the remote workflow')
        const observation = await observeNativeWorkflow(remote, deps.clock, snapshot, command.taskId)
        return await createWorkflowApplication({ ...deps, store: scopeNativeStore(deps.store, deps.clock, observation) }, observation).execute(envelope, actor)
      }
      if (prior) {
        // A2 CLI creation receipts predate the shared application digest. Preserve exact retries.
        if (command.kind === 'task.create' && prior.operationId === 'local-' + key && prior.actorId === actor.principalId && prior.digest === digest({ actorId: actor.principalId, envelope })) return commandResultSchema.parse(prior.result)
        if (prior.digest !== requestDigest || prior.actorId !== actor.principalId) return failure('request_digest_mismatch', 'requestId already belongs to different input or actor')
        if (prior.pending !== true) {
          if (remotePublication) await publication!.run(prior.operationId, actor)
          if (remoteMergeRun) await nativeMerge!.run(prior.operationId, actor)
          if (remoteClose) await nativeMerge!.runClose(prior.operationId, actor)
          return commandResultSchema.parse(prior.result)
        }
        // A pending prepare may only be completed by the exact same input/actor; the stored digest
        // above already refused a different retry before any effect.
        if (command.kind === 'assignment.transition' && command.action === 'prepare') return await executeAssignmentPrepare(envelope, actor, command, key, requestDigest)
        return failure('operation_uncertain', 'request is pending completion and cannot be replayed')
      }
      if (command.kind === 'task.adopt') return await adoptNativeTask(deps, snapshot, { command, requestId: envelope.requestId }, actor, key, requestDigest, initializeWorkflow)
      if (remoteCreate) return await createNativeIssue(deps, snapshot, envelope, actor, key, requestDigest, initializeWorkflow)
      if (command.kind === 'task.sync') {
        if (!remote) reject('capability_missing', 'native synchronization requires verified remote observation')
        if (actor.role !== 'coordinator' || !actor.scopes.some(scope => scope === '*' || scope === 'project:' + snapshot.project.projectId || scope === 'task:' + command.taskId)) reject('authorization_required', 'native synchronization requires coordinator task scope')
        return await synchronizeNativeTask(deps, snapshot, await observeNativeWorkflow(remote, deps.clock, snapshot, command.taskId), envelope, actor, key, requestDigest)
      }
      if (remotePublication) {
        const { result, operationId } = await publication!.prepare(snapshot, envelope, actor, key, requestDigest)
        try { await publication!.run(operationId, actor) }
        catch { /* The caller can resume the committed intent using its original request ID. */ }
        return result
      }
      if (remoteMergeRun || remoteClose) {
        const prepare = remoteClose ? nativeMerge!.prepareClose : nativeMerge!.prepare
        const run = remoteClose ? nativeMerge!.runClose : nativeMerge!.run
        const { result, operationId } = await prepare(snapshot, envelope, actor, key, requestDigest)
        try { await run(operationId, actor) }
        catch { /* The persisted operation can be reconciled by exact request replay. */ }
        return result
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
            return { ok: true, data: { taskId: command.taskId, duplicateSource: true, continuation, operationIds: [] } as unknown as JsonValue, projection: resultProjection(result.projection) }
          }
        }
      }
      if (command.kind === 'assignment.transition' && command.action === 'prepare') {
        return await executeAssignmentPrepare(envelope, actor, command, key, requestDigest)
      }
      if (command.kind !== 'advance' && 'taskId' in command && Object.values(snapshot.operations).some(op => op.action?.kind === 'merge_delivery' && nonTerminal(op) && operationTask(snapshot, op)?.taskId === command.taskId)) {
        reject('operation_uncertain', 'the current merge must be reconciled before changing the task')
      }
      let mergeTransition: Transition | null = null
      if (command.kind === 'merge.prepare' || command.kind === 'merge.run') {
        const planner = native ? nativeMerge : merge
        if (!planner) reject('capability_missing', 'merge integration is unavailable')
        mergeTransition = await planner.plan(snapshot, envelope, actor)
      }
      const verifiedEnvelope = await submission(snapshot, envelope, actor)
      const nativeChecks = await (async () => {
        if (command.kind !== 'check.sync') return null
        if (actor.role !== 'coordinator') reject('authorization_required', 'check synchronization requires a coordinator')
        const ref = native?.managed.pullRequest
        const definition = snapshot.config.workflow.checks.find(check => check.id === command.checkId)
        if (!ref || definition?.source !== 'remote' || !envelope.expectedVersion?.head || !envelope.expectedVersion.baseOid) {
          reject('capability_missing', 'check synchronization requires a bound native PR and configured remote check')
        }
        const backend = await deps.backends.get(ref.type)
        if (!backend.capabilities().checksQuery) reject('capability_missing', 'native CI read capability is unavailable')
        return backend.getChecks(ref, envelope.expectedVersion.head, definition.requirement, envelope.expectedVersion.baseOid)
      })()
      const acceptance = command.kind === 'acceptance.submit'
        ? await planAcceptance(snapshot, verifiedEnvelope, actor, workspacePortOf(deps.workspace), deps.clock.now(), deps.ids)
        : null
      if (command.kind === 'decision.record' && command.verdict === 'approved' && actor.role === 'coordinator') {
        const task = own(snapshot.localTasks, String(command.taskId))
        const workflow = task && own(snapshot.workflows, task.taskKey)
        const request = workflow && own(workflow.decisionRequests, command.requestId)
        if (request?.state === 'pending' && (request.kind === 'acceptance' || request.kind === 'merge' && snapshot.config.workflow.acceptanceRequired)) {
          const now = deps.clock.now()
          decide(snapshot, envelope, actor, { now, idSeed: envelope.requestId })
          await verifyCurrentAcceptance(snapshot, command.taskId, workspacePortOf(deps.workspace), Date.parse(deps.clock.now()))
        }
      }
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
            else if (nativeChecks) transition = planNativeCheckSync(draft, envelope, actor, now, nativeChecks)
            else if (acceptance || mergeTransition) transition = (acceptance ?? mergeTransition)!
            else transition = decide(draft, verifiedEnvelope, actor, { now, idSeed: deps.ids.next('transition') })
            applyTransition(draft, transition)
          }
          if (command.kind === 'delivery.submit' && !native) {
            const updated = own(draft.workflows, currentTask.taskKey)!
            const revision = own(updated.deliveries, updated.stamp.revisionId!)!
            const prior = Object.values(draft.localPullRequests).find(pr => pr.taskKey === currentTask.taskKey)
            if (prior && prior.state !== 'open') reject('stale_version', 'delivery publication is closed')
            const id = prior?.localPullRequestId ?? deps.ids.next('pull-request')
            put(draft.localPullRequests, id, { localPullRequestId: id, taskKey: currentTask.taskKey, backendRef: prior?.backendRef ?? { type: 'local', instance: draft.project.projectId, project: draft.project.projectId, objectType: 'pr', nativeId: id }, sourceBranch: revision.branch, targetRef: revision.targetRef, head: revision.head, baseOid: revision.baseOid, state: 'open', createdAt: prior?.createdAt ?? now, updatedAt: now })
          }
          actionOperations = command.kind === 'assignment.transition' ? [] : prepareActions(draft, envelope, transition, { actor, clock: deps.clock, ids: deps.ids })
          if (command.kind === 'merge.run' && !actionOperations.some(op => op.action?.actionId === transition.actions[0]?.actionId)) reject('operation_uncertain', 'the requested merge could not acquire a distinct operation')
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
        put(draft.operations, operationId, { operationId, requestDigest, ...(native ? { requestId: envelope.requestId, taskId: task.taskId, taskKey: task.taskKey } : {}), stamp: { ...workflow.stamp }, target: { kind: 'task', nativeRef: task.backendRef, branchRef: null }, state: 'confirmed', completion: command.kind === 'advance' ? 'accepted' : 'completed', attempts: 1, receipt: { status: 'confirmed', evidence: { source: 'git', detail: 'Workflow and request committed atomically', evidenceLevel: 'operator-attested', observedAt: now } }, owner: actor.principalId, createdAt: now, updatedAt: now })
        const queried = projectQuery(draft, { kind: 'status', taskId: task.taskId, cursor: null, limit: 10 }, actor, Date.parse(now))
        if (!queried.ok) throw new Error('accepted_task_projection_failed')
        const responseData = (assignmentData ?? (continuation !== null
          ? { taskId: task.taskId, duplicateSource: false, continuation, operationIds: actionOperations.map(op => op.operationId) }
          : { taskId: task.taskId, taskKey: task.taskKey, operationId, status: command.kind === 'advance' ? 'accepted' : 'completed', operationIds: actionOperations.map(op => op.operationId), packets: actionOperations.filter(op => op.action?.kind === 'dispatch_assignment' && op.state === 'planned').map(op => ({ operationId: op.operationId, action: op.action!, request: op.frozenRequest! })) })) as unknown as JsonValue
        const result: CommandResult = { ok: true, data: responseData, projection: resultProjection(queried.projection) }
        put(draft.requests, key, { requestId: envelope.requestId, digest: requestDigest, actorId: actor.principalId, taskId: task.taskId, operationId, operationIds: actionOperations.map(op => op.operationId), result })
        return result
      })
      if (command.kind === 'advance' || command.kind === 'check.run' || command.kind === 'merge.run') {
        // Intent and its response are already committed. Reconciliation failure cannot undo acceptance.
        try { await advance(command.taskId, actor) } catch { /* A later advance/query resumes from the persisted intent. */ }
      }

      return transaction.value
    } catch (error) {
      if (error instanceof BusinessError) return failure(error.code, error.message)
      if (error instanceof RemoteHttpError) return error.status === 404 ? failure('not_found', 'native object not found') : failure('service_unavailable', 'native provider read failed')
      if (error instanceof Error && error.message === 'invalid_request: metadata_entity_too_large') return failure('invalid_request', error.message)
      // Store admission/CAS errors are documented expected rejections; corruption and IO still throw.
      if (error instanceof Error && error.message.startsWith('stale_version:')) return failure('stale_version', error.message)
      if (error instanceof Error && error.message.startsWith('authorization_required:')) return failure('authorization_required', error.message)
      if (error instanceof Error && error.message.startsWith('store_busy:')) return failure('service_unavailable', error.message)
      throw error
    }
  }
  async function query(input: Query, actor: ActorContext): Promise<QueryResult> {
    const snapshot = await deps.store.read()
    const parsed = querySchema.safeParse(input)
    if (parsed.success && snapshot.config.backend.type !== 'local' && (parsed.data.kind === 'discover' || parsed.data.kind === 'status' || parsed.data.kind === 'tasks' || parsed.data.kind === 'operation')) {
      const request = parsed.data, verifiedActor = actorContextSchema.safeParse(actor)
      if (!verifiedActor.success) return failure('authorization_required', 'unsupported actor context')
      if (!remote) return failure('capability_missing', 'native query requires a repository observation cache')
      try { return await queryNative(snapshot, request, verifiedActor.data, remote, Date.parse(deps.clock.now()), 'taskId' in request ? own(snapshot.managedNativeTasks ?? {}, String(request.taskId)) : undefined) }
      catch (error) {
        if (error instanceof BusinessError) return failure(error.code, error.message)
        if (error instanceof RemoteHttpError) return error.status === 404 ? failure('not_found', 'native object not found') : failure('service_unavailable', 'native provider read failed')
        throw error
      }
    }
    if (!native && parsed.success && 'taskId' in parsed.data && own(snapshot.managedNativeTasks ?? {}, String(parsed.data.taskId))) {
      const requested = parsed.data, verifiedActor = actorContextSchema.safeParse(actor)
      if (!verifiedActor.success || !verifiedActor.data.scopes.some(scope => scope === 'task:' + requested.taskId ||
        verifiedActor.data.role === 'coordinator' && (scope === '*' || scope === 'project:' + snapshot.project.projectId))) return failure('authorization_required', 'native task query requires task scope')
      if (!remote) return failure('capability_missing', 'native task query requires verified remote observation')
      try {
        const observation = await observeNativeWorkflow(remote, deps.clock, snapshot, requested.taskId)
        return await createWorkflowApplication({ ...deps, store: scopeNativeStore(deps.store, deps.clock, observation) }, observation).query(requested, verifiedActor.data)
      } catch (error) {
        if (error instanceof BusinessError) return failure(error.code, error.message)
        if (error instanceof RemoteHttpError) return failure('service_unavailable', 'native provider read failed')
        throw error
      }
    }
    const projected = projectQuery(snapshot, input, actor, Date.parse(deps.clock.now()))
    if (parsed.success && parsed.data.kind === 'artifacts' && projected.ok && deps.repository) {
      const data = projected.data as { items: JsonValue[]; cursor: string | null; omittedCount: number }
      const task = own(snapshot.localTasks, String(parsed.data.taskId))!
      const workflow = own(snapshot.workflows, task.taskKey)!
      const items = await Promise.all(data.items.map(async item => {
        if (item === null || typeof item !== 'object' || Array.isArray(item) || typeof item.artifactId !== 'string') return item
        const artifact = own(workflow.artifacts, item.artifactId)
        return artifact ? { ...item, availability: await readArtifactPresence(deps.repository!.commonDir, artifact) } as unknown as JsonValue : item
      }))
      return { ...projected, data: { ...data, items }, projection: resultProjection(projected.projection) }
    }
    if (!parsed.success || parsed.data.kind !== 'diff' || projected.ok || projected.error.code !== 'capability_missing' || !deps.repository) return projected.ok ? { ...projected, projection: resultProjection(projected.projection) } : projected
    const request = parsed.data
    const task = own(snapshot.localTasks, String(request.taskId))!
    const workflow = own(snapshot.workflows, task.taskKey)!
    const revisionId = request.revisionId ?? workflow.stamp.revisionId
    const delivery = revisionId && own(workflow.deliveries, revisionId)
    if (!delivery) return { ok: false, error: { code: 'not_found', message: 'frozen delivery revision not found', detail: null }, projection: projected.projection }
    if (request.cursor !== null && !/^(0|[1-9][0-9]*)$/.test(request.cursor)) return failure('invalid_request', 'invalid diff cursor')
    const data = await readProtectedDiff(deps.repository, delivery.baseOid, delivery.head, { limit: request.limit, cursor: request.cursor })
    return { ok: true, data: data as unknown as JsonValue, projection: resultProjection(projected.projection!) }
  }
  return { execute, query, advance }
}
