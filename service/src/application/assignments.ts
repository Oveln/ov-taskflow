import type { GitProjectStore, ProjectSnapshot } from '../contracts/backend.ts'
import type { Clock, CommandEnvelope, CommandResult, IdSource, VerifiedWorkspace, WorkspaceAction, WorkspacePort } from '../contracts/commands.ts'
import { workspaceActionSchema, workspaceRoleSchema } from '../contracts/commands.ts'
import type { ProjectConfig } from '../contracts/config.ts'
import type {
  ActorContext, Assignment, AssignmentState, EvidenceLevel, Feedback, JsonValue, Operation, Role,
  SessionRef, Task, TaskId, VersionStamp, WaitingFor, WorkflowState,
} from '../contracts/model.ts'
import { actorContextSchema, operationSchema, roleSchema } from '../contracts/model.ts'
import { boundAssignment, compareTime, digest, own, put, reject, sameSession, stampMatches } from '../domain/review.ts'
import { currentStamp, deriveWorkflow, factsFromSnapshot } from '../domain/workflow.ts'
import type { CapabilitySecret, CapabilityStore } from '../server/auth.ts'

/**
 * Assignment preparation, acknowledgement and feedback continuation.
 *
 * All identities are service-derived from the persisted task/workflow and an already-verified
 * actor. The public helper and the application command path share prepareAssignmentRecord so the
 * B1 workspace intent, its verified effect and the bound assignment exist in one resumable chain.
 */
export interface AssignmentPacket {
  assignmentId: string
  operationId: string
  actionId: string
  taskId: TaskId
  taskKey: string
  workspaceId: string | null
  workspacePath: string
  role: Role
  reviewerId: string | null
  principalId: string
  phase: AssignmentState
  sessionRef: SessionRef | null
  evidenceLevel: EvidenceLevel
  waitingFor: WaitingFor
  instructions: string
  feedback: Feedback[]
  stamp: VersionStamp
  /** The raw bearer secret appears only in the explicit prepare result (and only on first issue). */
  capability: CapabilitySecret | null
}

export interface ContinuationPacket {
  assignmentId: string | null
  operationId: string | null
  actionId: string | null
  role: Role
  reviewerId: string | null
  sessionRef: SessionRef | null
  waitingFor: 'harness_dispatch' | 'continuation_unavailable'
  reason: string | null
  instructions: string
  feedback: Feedback[]
}

export interface PrepareAssignmentOptions {
  reviewerId?: string | null
  sessionRef?: SessionRef | null
  evidenceLevel?: EvidenceLevel
  /** The application command passes its expectedVersion; the public helper has none. */
  expectedVersion?: VersionStamp | null
}

/** Application-only recovery identity persisted before any side effect. */
export interface PrepareRequestIdentity {
  requestId: string
  digest: string
  actorId: string
}

export interface PrepareAssignmentRecordOptions extends PrepareAssignmentOptions {
  request?: PrepareRequestIdentity
}

export interface AssignmentAck {
  taskId: TaskId
  assignmentId: string
}

export interface AssignmentServiceDeps {
  store: GitProjectStore
  clock: Clock
  ids: IdSource
  capabilities: CapabilityStore
  workspace: WorkspacePort | null
  execute(envelope: CommandEnvelope, actor: ActorContext): Promise<CommandResult>
  nativeView?: (snapshot: ProjectSnapshot, taskId: number) => Promise<ProjectSnapshot>
}

export interface AssignmentService {
  prepareAssignment(taskId: TaskId, role: Role, actor: ActorContext, options?: PrepareAssignmentOptions): Promise<AssignmentPacket>
  packetForPreparedAssignment(taskId: TaskId, assignmentId: string, actor: ActorContext): Promise<AssignmentPacket>
  ackAssignment(input: AssignmentAck, actor: ActorContext): Promise<CommandResult>
}

/** Prepared assignment plus the persisted dispatch and workspace intents. */
export interface PreparedAssignmentRecord {
  assignment: Assignment
  operation: Operation
  workspaceId: string
  workspaceOperationId: string
}

export interface PlannerContext {
  now: string
  nextOperationId(): string
  nextEventId(): string
}

export interface AssignmentRecordDeps {
  store: GitProjectStore
  clock: Clock
  ids: IdSource
  workspace: WorkspacePort
}

interface PrepareInDraftInput {
  task: Task
  workflow: WorkflowState
  config: ProjectConfig
  assignmentId: string
  role: Role
  reviewerId: string | null
  sessionRef: SessionRef | null
  workspaceId: string
  evidenceLevel: EvidenceLevel
  stamp: VersionStamp
  requestId: string | null
  ownerId: string
  reuseOperation?: Operation
}

interface PreparedAssignmentInDraft {
  assignment: Assignment
  operation: Operation
  actionId: string
  workspaceId: string
  workspaceOperationId: string
}

const PREPARABLE_PHASE_ROLES: Readonly<Record<string, Role>> = {
  awaiting_design: 'design',
  implement: 'implement',
  review: 'review',
  changes_requested: 'implement',
  awaiting_acceptance_material: 'acceptance',
}

const BLOCKING_CODES: ReadonlySet<string> = new Set(['paused', 'closed_externally', 'stopped', 'conflict', 'uncertain_operation', 'external_change', 'operation_uncertain'])

function dispatchRole(phase: string): Role | null {
  return Object.hasOwn(PREPARABLE_PHASE_ROLES, phase) ? PREPARABLE_PHASE_ROLES[phase]! : null
}

function payloadObject(operation: Operation): Record<string, JsonValue> | null {
  const payload = operation.action?.payload
  return payload !== null && payload !== undefined && typeof payload === 'object' && !Array.isArray(payload) ? payload : null
}

function payloadRole(operation: Operation): unknown {
  return payloadObject(operation)?.role
}

/** Same admission as the existing derived dispatch path: no packet for paused/closed/blocked/moved tasks. */
export interface DispatchAdmission {
  allowed: boolean
  reason: string | null
  requiredRole: Role | null
}

export function dispatchAdmission(snapshot: ProjectSnapshot, task: Task, workflow: WorkflowState, role: Role): DispatchAdmission {
  if (workflow.paused) return { allowed: false, reason: 'task is paused', requiredRole: null }
  if (task.nativeState !== 'open') return { allowed: false, reason: 'native task is closed', requiredRole: null }
  if (snapshot.repository.targetRef !== task.target.targetRef || snapshot.repository.baseOid !== task.target.baseOid) {
    return { allowed: false, reason: 'frozen target/base moved', requiredRole: null }
  }
  const projection = deriveWorkflow(task, factsFromSnapshot(snapshot, task, workflow), snapshot.config.workflow)
  const blocker = projection.blockers.find((entry) => BLOCKING_CODES.has(entry.code))
  if (blocker) return { allowed: false, reason: 'task is blocked: ' + blocker.code, requiredRole: null }
  const unresolved = Object.values(snapshot.operations).find((operation) => operation.taskId === task.taskId && (operation.state === 'in_flight' || operation.state === 'uncertain'))
  if (unresolved) return { allowed: false, reason: 'an operation for this task is unresolved', requiredRole: null }
  const action = projection.actions.find((candidate) => candidate.kind === 'dispatch_assignment' && payloadRole({ action: candidate } as Operation) === role)
  if (!action) {
    const required = dispatchRole(projection.phase)
    return {
      allowed: false,
      reason: 'workflow phase ' + projection.phase + ' does not accept a ' + role + ' assignment' + (required === null ? '' : ' (requires ' + required + ')'),
      requiredRole: required,
    }
  }
  return { allowed: true, reason: null, requiredRole: role }
}

function isCoordinator(snapshot: ProjectSnapshot, actor: ActorContext, taskId: TaskId): void {
  if (actor.role !== 'coordinator') reject('authorization_required', 'coordinator role required to prepare assignments')
  if (!actor.scopes.includes('*') && !actor.scopes.includes('project:' + snapshot.project.projectId) && !actor.scopes.includes('task:' + taskId)) {
    reject('authorization_required', 'assignment preparation requires project or task scope')
  }
}

function sameNullableSession(left: SessionRef | null, right: SessionRef | null): boolean {
  return left === null ? right === null : sameSession(left, right)
}

function latestRoleAssignment(workflow: WorkflowState, role: Role, reviewerId: string | null): Assignment | undefined {
  const candidates = Object.values(workflow.assignments).filter((assignment) => assignment.role === role && (role !== 'review' || reviewerId === null || assignment.reviewerId === reviewerId))
  return candidates.sort((left, right) => compareTime(left.updatedAt, right.updatedAt) || compareTime(left.preparedAt, right.preparedAt)).at(-1)
}

function latestSession(workflow: WorkflowState, role: Role, reviewerId: string | null): SessionRef | null {
  const candidates = Object.values(workflow.assignments).filter((assignment) => assignment.role === role && assignment.sessionRef !== null && (role !== 'review' || reviewerId === null || assignment.reviewerId === reviewerId))
  return candidates.sort((left, right) => compareTime(left.updatedAt, right.updatedAt) || compareTime(left.preparedAt, right.preparedAt)).at(-1)?.sessionRef ?? null
}

function relevantFeedback(workflow: WorkflowState, role: Role, ids?: readonly string[]): Feedback[] {
  const wanted = ids === undefined ? null : new Set(ids)
  return Object.values(workflow.feedback)
    .filter((entry) => entry.targetRole === role && (wanted === null || wanted.has(entry.feedbackId)))
    .sort((left, right) => compareTime(left.createdAt, right.createdAt) || left.feedbackId.localeCompare(right.feedbackId))
}

function assignmentIdFor(taskKey: string, role: Role, reviewerId: string | null, stamp: VersionStamp, assignments: Record<string, Assignment>): string {
  const basis = {
    taskKey, role, reviewerId,
    requirementsVersion: stamp.requirementsVersion,
    feedbackVersion: stamp.feedbackVersion,
    configRevision: stamp.configRevision,
    designHash: stamp.designHash,
    revisionId: stamp.revisionId,
    head: stamp.head,
    targetRef: stamp.targetRef,
    baseOid: stamp.baseOid,
  }
  for (let generation = 0; ; generation += 1) {
    const id = 'assignment-' + digest({ ...basis, generation }).slice(0, 32)
    const existing = own(assignments, id)
    if (!existing || (existing.state !== 'failed' && existing.state !== 'cancelled')) return id
  }
}

/** Implementation areas are stable across revisions; other roles bind one area per assignment. */
function workspaceIdFor(taskKey: string, role: Role, reviewerId: string | null, assignmentId: string): string {
  const basis = role === 'implement' ? { taskKey, role } : { taskKey, role, reviewerId, assignmentId }
  return 'workspace-' + digest(basis).slice(0, 32)
}

function workspaceActionId(assignmentId: string, workspaceId: string): string {
  return 'workspace-' + digest({ assignmentId, workspaceId }).slice(0, 32)
}

function workspaceActionFor(task: Task, assignment: Pick<Assignment, 'assignmentId' | 'role' | 'stamp'>, workspaceId: string): WorkspaceAction {
  if (!assignment.stamp) throw new Error('internal_error: assignment has no version stamp')
  return workspaceActionSchema.parse({
    actionId: workspaceActionId(assignment.assignmentId, workspaceId),
    kind: 'prepare_workspace',
    stamp: { ...assignment.stamp },
    payload: { workspaceId, taskId: task.taskId, taskKey: task.taskKey, role: workspaceRoleSchema.parse(assignment.role) },
  })
}

function findWorkspaceOperation(operations: Record<string, Operation>, actionId: string): Operation | undefined {
  return Object.values(operations).find((operation) => operation.action?.kind === 'prepare_workspace' && operation.action.actionId === actionId && operation.state !== 'failed')
}

function findDispatchOperation(operations: Record<string, Operation>, assignmentId: string, assignment?: Assignment): Operation | undefined {
  if (assignment?.operationId !== undefined) {
    const bound = own(operations, assignment.operationId)
    if (bound) return bound
  }
  return Object.values(operations).find((operation) => operation.action?.kind === 'dispatch_assignment' && payloadObject(operation)?.assignmentId === assignmentId && operation.state !== 'failed')
}

function roleInstructions(role: Role, reviewerId: string | null, config: ProjectConfig | null): string[] {
  const reviewer = reviewerId === null || config === null ? undefined : config.workflow.reviewers.find((line) => line.id === reviewerId)
  if (role === 'implement') return ['instructions: implement only from the bound implementation workspace; submit a new revision with every declared fix; never approve your own work']
  if (role === 'review') return [
    'instructions: review the exact bound revision and head; every configured review line must approve before the next phase',
    'instructions: every fixed finding must be resolved by its original logical review line; an implementer must never review',
    reviewer ? 'review line: ' + reviewer.id + ' (' + reviewer.focus + ')' : 'review line: unassigned',
  ]
  if (role === 'design') return ['instructions: produce the design snapshot for this revision; an explicit user decision is required before implementation']
  if (role === 'acceptance') return ['instructions: run the frozen acceptance plan from the verified acceptance workspace; material is evidence, not approval']
  return ['instructions: coordinate only; never impersonate a role']
}

function buildInstructions(task: Task, workflow: WorkflowState, role: Role, reviewerId: string | null, sessionRef: SessionRef | null, stamp: VersionStamp, config: ProjectConfig | null, feedbackOverride?: Feedback[]): string {
  const lines = [
    'task ' + task.taskId + ' (' + task.taskKey + '): ' + task.title,
    'requirements:',
    task.body,
    'version: task=' + stamp.taskVersion + ' requirements=' + stamp.requirementsVersion + ' feedback=' + stamp.feedbackVersion + ' config=' + stamp.configRevision + ' design=' + (stamp.designHash ?? 'none'),
    'target: ' + stamp.targetRef + ' base=' + stamp.baseOid + ' revision=' + (stamp.revisionId ?? 'none') + ' head=' + (stamp.head ?? 'none'),
    'role: ' + role + (reviewerId === null ? '' : ' line=' + reviewerId),
    'session: ' + (sessionRef === null ? 'awaiting Harness dispatch' : sessionRef.harness + '/' + sessionRef.installation + '/' + sessionRef.session),
  ]
  const feedback = feedbackOverride ?? relevantFeedback(workflow, role)
  if (feedback.length > 0) {
    lines.push('feedback (verbatim, source preserved):')
    for (const entry of feedback) lines.push('[' + entry.sourceRef + ' -> ' + entry.targetRole + '] ' + entry.rawText)
  }
  lines.push(...roleInstructions(role, reviewerId, config))
  return lines.join('\n')
}

export function assignmentWaitingFor(assignment: Assignment): WaitingFor {
  return assignment.state === 'prepared' || assignment.state === 'accepted' ? 'harness_dispatch' : 'none'
}

function buildPacket(snapshot: ProjectSnapshot, task: Task, workflow: WorkflowState, assignment: Assignment, operation: Operation, workspacePath: string, capability: CapabilitySecret | null): AssignmentPacket {
  const stamp = assignment.stamp ?? currentStamp(task, factsFromSnapshot(snapshot, task, workflow))
  return {
    assignmentId: assignment.assignmentId,
    operationId: operation.operationId,
    actionId: operation.action?.actionId ?? 'dispatch-' + digest({ assignmentId: assignment.assignmentId, stamp }).slice(0, 32),
    taskId: task.taskId,
    taskKey: task.taskKey,
    workspaceId: assignment.workspaceId ?? null,
    workspacePath,
    role: assignment.role,
    reviewerId: assignment.reviewerId ?? null,
    principalId: assignment.principalId ?? ('actor:' + assignment.assignmentId),
    phase: assignment.state,
    sessionRef: assignment.sessionRef,
    evidenceLevel: assignment.evidenceLevel,
    waitingFor: assignmentWaitingFor(assignment),
    instructions: buildInstructions(task, workflow, assignment.role, assignment.reviewerId ?? null, assignment.sessionRef, stamp, snapshot.config),
    feedback: relevantFeedback(workflow, assignment.role),
    stamp,
    capability,
  }
}

function candidateMatches(operation: Operation, input: PrepareInDraftInput): boolean {
  if (operation.action?.kind !== 'dispatch_assignment') return false
  if (operation.taskId !== input.task.taskId) return false
  if (payloadRole(operation) !== input.role) return false
  const payload = payloadObject(operation)
  if (payload === null) return false
  if (input.role === 'review' && payload.reviewerId !== input.reviewerId) return false
  if (payload.assignmentId !== undefined && payload.assignmentId !== input.assignmentId) return false
  if (payload.sessionRef !== undefined && payload.sessionRef !== null && !sameSession(payload.sessionRef as unknown as SessionRef, input.sessionRef)) return false
  return stampMatches(operation.stamp, input.stamp)
}

/** Persist the prepared assignment, its planned dispatch intent and its B1 workspace intent. */
function prepareInDraft(draft: ProjectSnapshot, input: PrepareInDraftInput, context: PlannerContext): PreparedAssignmentInDraft {
  const existing = own(input.workflow.assignments, input.assignmentId)
  const candidate = input.reuseOperation !== undefined && candidateMatches(input.reuseOperation, input) ? input.reuseOperation : undefined
  const dispatch = findDispatchOperation(draft.operations, input.assignmentId, existing) ?? candidate
  const actionId = workspaceActionId(input.assignmentId, input.workspaceId)
  const workspaceOperation = findWorkspaceOperation(draft.operations, actionId)
  if (existing && dispatch && workspaceOperation) {
    // A frozen action is never rewritten. The assignment link lives on the assignment record.
    if (existing.operationId !== dispatch.operationId) {
      existing.operationId = dispatch.operationId
      existing.updatedAt = context.now
      put(input.workflow.assignments, existing.assignmentId, existing)
    }
    return { assignment: existing, operation: dispatch, actionId: dispatch.action?.actionId ?? '', workspaceId: input.workspaceId, workspaceOperationId: workspaceOperation.operationId }
  }

  const now = context.now
  const assignment: Assignment = existing ?? {
    assignmentId: input.assignmentId,
    principalId: input.role + ':' + input.assignmentId,
    reviewerId: input.reviewerId,
    taskKey: input.task.taskKey,
    role: input.role,
    state: 'prepared',
    sessionRef: input.sessionRef,
    evidenceLevel: input.evidenceLevel,
    reason: null,
    preparedAt: now,
    updatedAt: now,
    stamp: { ...input.stamp },
  }
  if (existing === undefined) put(input.workflow.assignments, assignment.assignmentId, assignment)

  let operation = dispatch
  if (!operation) {
    let operationId = context.nextOperationId()
    while (own(draft.operations, operationId)) operationId = context.nextOperationId()
    const requestId = input.requestId ?? 'assignment-prepare-' + digest({ assignmentId: assignment.assignmentId, stamp: input.stamp })
    operation = operationSchema.parse({
      operationId,
      requestDigest: digest({ requestId, assignmentId: assignment.assignmentId }),
      requestId,
      taskId: input.task.taskId,
      taskKey: input.task.taskKey,
      action: {
        actionId: 'dispatch-' + digest({ assignmentId: assignment.assignmentId, stamp: input.stamp }).slice(0, 32),
        kind: 'dispatch_assignment',
        stamp: { ...input.stamp },
        payload: { taskId: input.task.taskId, taskKey: input.task.taskKey, role: input.role, assignmentId: assignment.assignmentId, reviewerId: input.reviewerId, sessionRef: input.sessionRef, workspaceId: input.workspaceId },
      },
      frozenRequest: { task: input.task, config: input.config, stamp: input.stamp, sessionRef: input.sessionRef, reviewerId: input.reviewerId, workspaceId: input.workspaceId, feedback: input.workflow.feedback },
      claim: { actorId: input.ownerId, role: input.role, taskId: input.task.taskId },
      lease: null,
      history: [],
      completion: 'accepted',
      stamp: { ...input.stamp },
      target: { kind: 'task', nativeRef: input.task.backendRef, branchRef: null },
      state: 'planned',
      attempts: 0,
      receipt: null,
      owner: input.ownerId,
      createdAt: now,
      updatedAt: now,
    })
    put(draft.operations, operationId, operation)
  }
  // The persisted action stays exactly as derived; only the additive assignment link changes.
  assignment.operationId = operation.operationId
  put(input.workflow.assignments, assignment.assignmentId, assignment)

  let workspaceIntent = workspaceOperation
  if (!workspaceIntent) {
    let operationId = context.nextOperationId()
    while (own(draft.operations, operationId)) operationId = context.nextOperationId()
    const action = workspaceActionFor(input.task, { assignmentId: assignment.assignmentId, role: input.role, stamp: input.stamp }, input.workspaceId)
    workspaceIntent = operationSchema.parse({
      operationId,
      requestDigest: digest({ requestId: 'workspace-' + action.actionId, workspaceId: input.workspaceId }),
      requestId: 'workspace-' + action.actionId,
      taskId: input.task.taskId,
      taskKey: input.task.taskKey,
      action,
      frozenRequest: { task: input.task, config: input.config, stamp: input.stamp, workspaceId: input.workspaceId, role: input.role },
      claim: { actorId: input.ownerId, role: 'coordinator', taskId: input.task.taskId },
      lease: null,
      history: [],
      completion: 'accepted',
      stamp: { ...input.stamp },
      target: { kind: 'task', nativeRef: input.task.backendRef, branchRef: null },
      state: 'planned',
      attempts: 0,
      receipt: null,
      owner: input.ownerId,
      createdAt: now,
      updatedAt: now,
    })
    put(draft.operations, operationId, workspaceIntent)
  }

  const eventId = context.nextEventId()
  put(draft.events, eventId, {
    eventId,
    taskKey: input.task.taskKey,
    type: 'assignment.prepared',
    revisionId: input.stamp.revisionId,
    at: now,
    payload: { assignmentId: assignment.assignmentId, role: input.role, reviewerId: input.reviewerId, sessionRef: input.sessionRef, workspaceId: input.workspaceId, operationId: operation.operationId, workspaceOperationId: workspaceIntent.operationId },
  })
  input.workflow.updatedAt = now
  return { assignment, operation, actionId: operation.action?.actionId ?? '', workspaceId: input.workspaceId, workspaceOperationId: workspaceIntent.operationId }
}

interface PreparedContext {
  stamp: VersionStamp
  reviewerId: string | null
  sessionRef: SessionRef | null
  evidenceLevel: EvidenceLevel
  assignmentId: string
  workspaceId: string
}

function prepareContext(snapshot: ProjectSnapshot, task: Task, workflow: WorkflowState, role: Role, options: PrepareAssignmentOptions): PreparedContext {
  const admission = dispatchAdmission(snapshot, task, workflow, role)
  if (!admission.allowed) reject('stale_version', admission.reason ?? 'workflow does not accept this assignment')
  const stamp = currentStamp(task, factsFromSnapshot(snapshot, task, workflow))
  if (options.expectedVersion !== undefined && options.expectedVersion !== null && Object.keys(stamp).some((key) => options.expectedVersion![key as keyof VersionStamp] !== stamp[key as keyof VersionStamp])) {
    reject('stale_version', 'assignment preparation does not match current inputs')
  }
  const reviewerId = options.reviewerId ?? null
  if (role === 'review') {
    if (reviewerId === null || !snapshot.config.workflow.reviewers.some((line) => line.id === reviewerId)) reject('invalid_request', 'review preparation requires a configured reviewer line')
  } else if (reviewerId !== null) {
    reject('invalid_request', 'only review assignments select a reviewer line')
  }
  const sessionRef = options.sessionRef !== undefined ? options.sessionRef : latestSession(workflow, role, reviewerId)
  const evidenceLevel = options.evidenceLevel ?? 'assignment-scoped'
  const assignmentId = assignmentIdFor(task.taskKey, role, reviewerId, stamp, workflow.assignments)
  const workspaceId = workspaceIdFor(task.taskKey, role, reviewerId, assignmentId)
  return { stamp, reviewerId, sessionRef, evidenceLevel, assignmentId, workspaceId }
}

function requireTaskWorkflow(snapshot: ProjectSnapshot, taskId: TaskId): { task: Task; workflow: WorkflowState } {
  const task = own(snapshot.localTasks, String(taskId))
  if (!task) reject('not_found', 'task not found')
  const workflow = own(snapshot.workflows, task.taskKey)
  if (!workflow) reject('invalid_config', 'task workflow missing')
  return { task, workflow }
}

function authorizeBoundActor(snapshot: ProjectSnapshot, workflow: WorkflowState, actorInput: ActorContext, assignment: Assignment, task: Task, stamp: VersionStamp, commandSession: SessionRef | null, states: readonly Assignment['state'][]): ActorContext {
  const parsed = actorContextSchema.safeParse(actorInput)
  if (!parsed.success) reject('authorization_required', 'unsupported actor context')
  const actor = parsed.data
  if (assignment.taskKey !== workflow.taskKey) reject('authorization_required', 'assignment does not belong to this workflow')
  if (!actor.scopes.includes('*') && !actor.scopes.includes('project:' + snapshot.project.projectId) && !actor.scopes.includes('task:' + task.taskId)) {
    reject('authorization_required', 'actor lacks project or task scope')
  }
  if (!sameNullableSession(commandSession, actor.sessionRef)) reject('authorization_required', 'caller session does not match the verified actor session')
  const bound = boundAssignment(workflow, actor, assignment.role, stamp, { states, allowUnboundSession: true })
  if (bound.assignmentId !== assignment.assignmentId || bound.taskKey !== task.taskKey) reject('authorization_required', 'actor is bound to a different assignment')
  return actor
}

function authorizeCoordinatorAssignment(snapshot: ProjectSnapshot, actorInput: ActorContext, taskId: TaskId): ActorContext {
  const parsed = actorContextSchema.safeParse(actorInput)
  if (!parsed.success) reject('authorization_required', 'unsupported actor context')
  isCoordinator(snapshot, parsed.data, taskId)
  return parsed.data
}

/** Shared preparation record: plan the persisted intents, run workspace effects, bind the area. */
export async function prepareAssignmentRecord(deps: AssignmentRecordDeps, taskId: TaskId, role: Role, actorInput: ActorContext, options: PrepareAssignmentRecordOptions = {}): Promise<PreparedAssignmentRecord> {
  const snapshot = await deps.store.read()
  const { task, workflow } = requireTaskWorkflow(snapshot, taskId)
  const actor = authorizeCoordinatorAssignment(snapshot, actorInput, taskId)
  const requestKey = options.request === undefined ? null : digest(options.request.requestId)
  if (requestKey !== null && options.request !== undefined) {
    const prior = own(snapshot.requests, requestKey)
    if (prior && (prior.digest !== options.request.digest || prior.actorId !== options.request.actorId)) reject('request_digest_mismatch', 'requestId already belongs to different input or actor')
  }
  const prepared = prepareContext(snapshot, task, workflow, role, options)
  const existing = own(workflow.assignments, prepared.assignmentId)
  if (existing && options.sessionRef && !sameSession(existing.sessionRef, options.sessionRef)) {
    reject('continuation_unavailable', 'assignment is already reserved for a different session')
  }
  const existingDispatch = findDispatchOperation(snapshot.operations, prepared.assignmentId, existing)
  const actionId = workspaceActionId(prepared.assignmentId, prepared.workspaceId)
  const existingWorkspace = findWorkspaceOperation(snapshot.operations, actionId)
  if (existing === undefined || existingDispatch === undefined || existingWorkspace === undefined) {
    await deps.store.transact(snapshot.tip, (draft) => {
      const current = requireTaskWorkflow(draft, taskId)
      const admission = dispatchAdmission(draft, current.task, current.workflow, role)
      if (!admission.allowed) reject('stale_version', admission.reason ?? 'workflow does not accept this assignment')
      const plan = prepareInDraft(draft, {
        task: current.task, workflow: current.workflow, config: draft.config,
        assignmentId: prepared.assignmentId,
        role,
        reviewerId: prepared.reviewerId,
        sessionRef: prepared.sessionRef,
        workspaceId: prepared.workspaceId,
        evidenceLevel: prepared.evidenceLevel,
        stamp: prepared.stamp,
        requestId: null,
        ownerId: actor.principalId,
      }, { now: deps.clock.now(), nextOperationId: () => deps.ids.next('operation'), nextEventId: () => deps.ids.next('event') })
      // Persisting the original request identity in the intent transaction is what makes recovery
      // deterministic: a different input can never take this key when the process stops below.
      if (options.request !== undefined) {
        const prior = own(draft.requests, digest(options.request.requestId))
        if (prior && (prior.digest !== options.request.digest || prior.actorId !== options.request.actorId)) reject('request_digest_mismatch', 'requestId already belongs to different input or actor')
        if (!prior) {
          put(draft.requests, digest(options.request.requestId), {
            requestId: options.request.requestId,
            digest: options.request.digest,
            actorId: options.request.actorId,
            taskId: current.task.taskId,
            operationId: plan.operation.operationId,
            operationIds: [plan.operation.operationId, plan.workspaceOperationId],
            pending: true,
            result: { ok: true, data: { pending: true }, projection: null },
          })
        }
      }
      return plan
    })
  }

  let after = await deps.store.read()
  let assignment = own(requireTaskWorkflow(after, taskId).workflow.assignments, prepared.assignmentId)
  if (!assignment) reject('internal_error', 'prepared assignment was not persisted')
  if (options.request !== undefined) {
    const currentKey = digest(options.request.requestId)
    const prior = own(after.requests, currentKey)
    if (prior) {
      if (prior.digest !== options.request.digest || prior.actorId !== options.request.actorId) reject('request_digest_mismatch', 'requestId already belongs to different input or actor')
    } else {
      const dispatch = findDispatchOperation(after.operations, prepared.assignmentId, assignment)
      const workspaceOperation = findWorkspaceOperation(after.operations, actionId)
      if (!dispatch || !workspaceOperation) reject('internal_error', 'persisted preparation intents are missing')
      await deps.store.transact(after.tip, (draft) => {
        put(draft.requests, currentKey, {
          requestId: options.request!.requestId,
          digest: options.request!.digest,
          actorId: options.request!.actorId,
          taskId,
          operationId: dispatch.operationId,
          operationIds: [dispatch.operationId, workspaceOperation.operationId],
          pending: true,
          result: { ok: true, data: { pending: true }, projection: null },
        })
      })
      after = await deps.store.read()
      assignment = own(requireTaskWorkflow(after, taskId).workflow.assignments, prepared.assignmentId)
      if (!assignment) reject('internal_error', 'prepared assignment disappeared')
    }
  }
  const workspaceId = assignment.workspaceId ?? prepared.workspaceId
  // Always verify a bound area through B1 before returning a runnable packet (N2).
  await completeAssignmentWorkspace(deps, taskId, prepared.assignmentId)
  after = await deps.store.read()
  const final = requireTaskWorkflow(after, taskId)
  assignment = own(final.workflow.assignments, prepared.assignmentId)
  if (!assignment?.workspaceId) reject('internal_error', 'prepared assignment was not bound to its workspace')
  const dispatch = findDispatchOperation(after.operations, prepared.assignmentId, assignment)
  if (!dispatch) reject('internal_error', 'prepared dispatch intent was not persisted')
  const workspaceOperation = findWorkspaceOperation(after.operations, workspaceActionId(prepared.assignmentId, assignment.workspaceId))
  if (!workspaceOperation) reject('internal_error', 'prepared workspace intent was not persisted')
  return { assignment, operation: dispatch, workspaceId: assignment.workspaceId ?? workspaceId, workspaceOperationId: workspaceOperation.operationId }
}

/** Run the B1 workspace effect outside the store transaction, then bind and confirm it atomically. */
export async function completeAssignmentWorkspace(deps: AssignmentRecordDeps, taskId: TaskId, assignmentId: string): Promise<{ workspaceId: string; operationId: string }> {
  let snapshot = await deps.store.read()
  let { task, workflow } = requireTaskWorkflow(snapshot, taskId)
  let assignment = own(workflow.assignments, assignmentId)
  if (!assignment) reject('not_found', 'assignment not found')
  const stamp = currentStamp(task, factsFromSnapshot(snapshot, task, workflow))
  if (!stampMatches(assignment.stamp, stamp, assignment.role === 'review' || assignment.role === 'acceptance')) reject('stale_version', 'assignment inputs moved before workspace binding')
  const admission = dispatchAdmission(snapshot, task, workflow, assignment.role)
  if (!admission.allowed) reject('stale_version', admission.reason ?? 'workflow does not accept this assignment')
  const workspaceId = assignment.workspaceId ?? workspaceIdFor(task.taskKey, assignment.role, assignment.reviewerId ?? null, assignment.assignmentId)
  const action = workspaceActionFor(task, assignment, workspaceId)
  const actionId = workspaceActionId(assignment.assignmentId, workspaceId)
  const existingWorkspace = findWorkspaceOperation(snapshot.operations, actionId)
  if (!existingWorkspace) reject('internal_error', 'workspace intent is missing; prepare must persist it first')
  if (assignment.workspaceId !== undefined) {
    // A persisted id is not proof the area still exists. Verify through B1 on every runnable result;
    // a missing/foreign area keeps the original identity and blocks instead of returning a packet.
    const bound = await deps.workspace.verify(assignment.workspaceId, assignment.stamp!)
    if (bound.workspaceId !== assignment.workspaceId || bound.taskId !== task.taskId || bound.taskKey !== task.taskKey || bound.role !== assignment.role) {
      reject('workspace_conflict', 'verified workspace does not match the bound assignment')
    }
    if (!stampMatches(bound.stamp, assignment.stamp!, assignment.role === 'review' || assignment.role === 'acceptance')) reject('workspace_conflict', 'verified workspace is not at the assignment version')
    return { workspaceId: assignment.workspaceId, operationId: existingWorkspace.operationId }
  }

  const area: VerifiedWorkspace = await deps.workspace.ensure(action)
  if (area.workspaceId !== workspaceId || area.taskId !== task.taskId || area.taskKey !== task.taskKey || area.role !== assignment.role) {
    reject('workspace_conflict', 'verified workspace does not match the prepared assignment')
  }
  if (!stampMatches(area.stamp, assignment.stamp!, assignment.role === 'review' || assignment.role === 'acceptance')) reject('workspace_conflict', 'verified workspace is not at the assignment version')

  snapshot = await deps.store.read()
  const bound = await deps.store.transact(snapshot.tip, (draft) => {
    const current = requireTaskWorkflow(draft, taskId)
    const next = own(current.workflow.assignments, assignmentId)
    if (!next) reject('not_found', 'assignment disappeared during binding')
    const now = deps.clock.now()
    const currentStampValue = currentStamp(current.task, factsFromSnapshot(draft, current.task, current.workflow))
    if (!stampMatches(next.stamp, currentStampValue, next.role === 'review' || next.role === 'acceptance')) reject('stale_version', 'assignment moved during workspace binding')
    const recheck = dispatchAdmission(draft, current.task, current.workflow, next.role)
    if (!recheck.allowed) reject('stale_version', recheck.reason ?? 'workflow does not accept this assignment')
    next.workspaceId = workspaceId
    next.updatedAt = now
    const intent = findWorkspaceOperation(draft.operations, actionId)
    if (!intent) reject('internal_error', 'workspace intent disappeared during binding')
    intent.state = 'confirmed'
    intent.attempts = 1
    intent.lease = null
    intent.receipt = { status: 'confirmed', evidence: { source: 'git', detail: 'B1 role workspace verified and bound', evidenceLevel: 'operator-attested', observedAt: now } }
    intent.updatedAt = now
    const eventId = deps.ids.next('event')
    put(draft.events, eventId, { eventId, taskKey: current.task.taskKey, type: 'assignment.workspace_bound', revisionId: next.stamp?.revisionId ?? null, at: now, payload: { assignmentId, workspaceId, operationId: intent.operationId } })
    return { workspaceId, operationId: intent.operationId }
  })
  return bound.value
}

/** Command planner for assignment lifecycle and coordinator-attested post-creation session binding. */
export function planAssignmentCommand(draft: ProjectSnapshot, envelope: CommandEnvelope, actorInput: ActorContext, context: PlannerContext): JsonValue {
  const command = envelope.command
  if (command.kind !== 'assignment.transition') reject('invalid_request', 'assignment planner received another command')
  if (command.action === 'prepare') reject('invalid_request', 'assignment preparation must use the assignment preparation port')
  const { task, workflow } = requireTaskWorkflow(draft, command.taskId)
  const stamp = currentStamp(task, factsFromSnapshot(draft, task, workflow))
  if (!envelope.expectedVersion || Object.keys(stamp).some((key) => envelope.expectedVersion![key as keyof VersionStamp] !== stamp[key as keyof VersionStamp])) {
    reject('stale_version', 'assignment command does not match current inputs')
  }
  if (command.assignmentId === null) reject('invalid_request', 'assignment.transition requires the assignmentId')
  const assignment = own(workflow.assignments, command.assignmentId)
  if (!assignment) reject('not_found', 'assignment not found')
  const now = context.now

  if (command.action === 'bind_session') {
    const actor = authorizeCoordinatorAssignment(draft, actorInput, command.taskId)
    if (assignment.state !== 'prepared' || !assignment.stamp || !stampMatches(assignment.stamp, stamp)) reject('stale_version', 'only a current prepared assignment can bind its created session')
    if (command.role !== assignment.role || command.sessionRef === null) reject('invalid_request', 'session binding requires the assignment role and actual session reference')
    if (assignment.sessionRef !== null && !sameSession(assignment.sessionRef, command.sessionRef)) reject('authorization_required', 'session binding is immutable; explicit reassignment required')
    assignment.sessionRef = command.sessionRef
    assignment.updatedAt = now
    emitAssignmentEvent(draft, task.taskKey, 'assignment.session_bound', stamp, now, { assignmentId: assignment.assignmentId, actorId: actor.principalId, sessionRef: command.sessionRef, evidenceLevel: 'operator-attested' }, context)
    return { assignmentId: assignment.assignmentId, phase: assignment.state, sessionRef: assignment.sessionRef, evidenceLevel: assignment.evidenceLevel, waitingFor: 'harness_dispatch' }
  }

  if (command.action === 'cancel') {
    const actor = authorizeCoordinatorAssignment(draft, actorInput, command.taskId)
    if (!['prepared', 'accepted', 'running'].includes(assignment.state)) reject('stale_version', 'assignment cannot be cancelled from ' + assignment.state)
    if (command.reason === null) reject('invalid_request', 'cancellation requires a reason')
    assignment.state = 'cancelled'
    assignment.reason = command.reason
    assignment.updatedAt = now
    emitAssignmentEvent(draft, task.taskKey, 'assignment.cancelled', stamp, now, { assignmentId: assignment.assignmentId, actorId: actor.principalId, reason: command.reason }, context)
    return { assignmentId: assignment.assignmentId, phase: assignment.state, waitingFor: 'none', evidenceLevel: assignment.evidenceLevel, sessionRef: assignment.sessionRef }
  }

  const actionStates: readonly Assignment['state'][] = command.action === 'ack'
    ? ['prepared']
    : command.action === 'fail' ? ['prepared', 'accepted', 'running'] : ['accepted', 'running']
  const actor = authorizeBoundActor(draft, workflow, actorInput, assignment, task, stamp, command.sessionRef, actionStates)
  if (command.role !== assignment.role) reject('authorization_required', 'caller role does not match the persisted assignment')

  if (command.action === 'ack') {
    if (assignment.state !== 'prepared') reject('stale_version', 'only a prepared assignment can be acknowledged')
    if (assignment.workspaceId === undefined) reject('continuation_unavailable', 'assignment has no verified workspace yet; prepare must complete first')
    assignment.state = 'accepted'
    if (assignment.sessionRef === null && actor.sessionRef !== null) assignment.sessionRef = actor.sessionRef
    assignment.updatedAt = now
    emitAssignmentEvent(draft, task.taskKey, 'assignment.accepted', stamp, now, { assignmentId: assignment.assignmentId, actorId: actor.principalId, evidenceLevel: assignment.evidenceLevel }, context)
    return { assignmentId: assignment.assignmentId, phase: assignment.state, evidenceLevel: assignment.evidenceLevel, sessionRef: assignment.sessionRef, waitingFor: 'none' }
  }

  if (command.action === 'start' || command.action === 'resume') {
    if (assignment.state !== 'accepted' && assignment.state !== 'running') reject('stale_version', 'assignment must be acknowledged before it can be started')
    const resumed = command.action === 'resume'
    const signal: 'continuation_unavailable' | 'harness_dispatch' = resumed && assignment.sessionRef === null ? 'continuation_unavailable' : 'harness_dispatch'
    emitAssignmentEvent(draft, task.taskKey, signal === 'continuation_unavailable' ? 'assignment.continuation_unavailable' : 'assignment.dispatch_required', stamp, now, { assignmentId: assignment.assignmentId, actorId: actor.principalId, waitingFor: signal }, context)
    return { assignmentId: assignment.assignmentId, phase: assignment.state, dispatched: false, waitingFor: signal, evidenceLevel: assignment.evidenceLevel, sessionRef: assignment.sessionRef }
  }

  if (command.action === 'fail') {
    if (!['prepared', 'accepted', 'running'].includes(assignment.state)) reject('stale_version', 'assignment cannot fail from ' + assignment.state)
    if (command.reason === null) reject('invalid_request', 'failure requires a reason')
    assignment.state = 'failed'
    assignment.reason = command.reason
    assignment.updatedAt = now
    emitAssignmentEvent(draft, task.taskKey, 'assignment.failed', stamp, now, { assignmentId: assignment.assignmentId, actorId: actor.principalId, reason: command.reason }, context)
    return { assignmentId: assignment.assignmentId, phase: assignment.state, waitingFor: 'none', evidenceLevel: assignment.evidenceLevel, sessionRef: assignment.sessionRef }
  }

  reject('unsupported_command', 'unsupported assignment action ' + command.action)
}

function emitAssignmentEvent(draft: ProjectSnapshot, taskKey: string, type: string, stamp: VersionStamp, now: string, payload: JsonValue, context: PlannerContext): void {
  let eventId = context.nextEventId()
  while (own(draft.events, eventId)) eventId = context.nextEventId()
  put(draft.events, eventId, { eventId, taskKey, type, revisionId: stamp.revisionId, at: now, payload })
}

/**
 * Feedback continuation: preserve the verbatim source, never alias another role's intent and route
 * only to the original role session. A role that the current phase cannot dispatch gets an explicit
 * blocked continuation; no operation is created in that case.
 */
export function planFeedbackContinuation(draft: ProjectSnapshot, command: Extract<CommandEnvelope['command'], { kind: 'feedback' }>, context: PlannerContext, candidates: readonly Operation[] = []): ContinuationPacket {
  const { task, workflow } = requireTaskWorkflow(draft, command.taskId)
  const role = command.targetRole
  const feedback = relevantFeedback(workflow, role)
  const latest = latestRoleAssignment(workflow, role, null)
  const reviewerId = role === 'review' ? latest?.reviewerId ?? null : null
  const unavailable = (sessionRef: SessionRef | null, reason: string, block: boolean): ContinuationPacket => {
    if (block && !workflow.blockers.some((blocker) => blocker.code === 'continuation_unavailable')) {
      workflow.blockers.push({ code: 'continuation_unavailable', detail: reason })
      workflow.updatedAt = context.now
    }
    return {
      assignmentId: null, operationId: null, actionId: null, role, reviewerId, sessionRef,
      waitingFor: 'continuation_unavailable', reason,
      instructions: buildInstructions(task, workflow, role, reviewerId, sessionRef, commandStamp(draft, task), draft.config),
      feedback,
    }
  }
  if (latest === undefined || latest.sessionRef === null) return unavailable(null, 'no original ' + role + ' session is bound; the host must dispatch a new session instead of resuming the old one', true)
  if (role === 'review' && (reviewerId === null || !draft.config.workflow.reviewers.some((line) => line.id === reviewerId))) return unavailable(latest.sessionRef, 'no configured original review line is bound to this session', true)
  const admission = dispatchAdmission(draft, task, workflow, role)
  if (!admission.allowed) return unavailable(latest.sessionRef, admission.reason ?? 'the workflow phase does not dispatch this role now', false)

  const stamp = currentStamp(task, factsFromSnapshot(draft, task, workflow))
  const assignmentId = assignmentIdFor(task.taskKey, role, reviewerId, stamp, workflow.assignments)
  const workspaceId = workspaceIdFor(task.taskKey, role, reviewerId, assignmentId)
  const input: PrepareInDraftInput = {
    task, workflow, config: draft.config, assignmentId, role, reviewerId,
    sessionRef: latest.sessionRef,
    workspaceId,
    evidenceLevel: latest.evidenceLevel,
    stamp,
    requestId: null,
    ownerId: latest.principalId ?? 'assignment:' + assignmentId,
  }
  const reuseOperation = candidates.find((operation) => candidateMatches(operation, input))
  const plan = prepareInDraft(draft, { ...input, reuseOperation }, context)
  return {
    assignmentId: plan.assignment.assignmentId,
    operationId: plan.operation.operationId,
    actionId: plan.actionId,
    role,
    reviewerId,
    sessionRef: plan.assignment.sessionRef,
    waitingFor: 'harness_dispatch',
    reason: null,
    instructions: buildInstructions(task, workflow, role, reviewerId, plan.assignment.sessionRef, stamp, draft.config),
    feedback,
  }
}

function commandStamp(snapshot: ProjectSnapshot, task: Task): VersionStamp {
  const workflow = own(snapshot.workflows, task.taskKey)!
  return currentStamp(task, factsFromSnapshot(snapshot, task, workflow))
}

interface FrozenTaskBook { task: Task; config: ProjectConfig | null }

function frozenTaskBook(operation: Operation): FrozenTaskBook | null {
  const frozen = operation.frozenRequest
  if (frozen === null || frozen === undefined || typeof frozen !== 'object' || Array.isArray(frozen)) return null
  const task = (frozen as Record<string, unknown>).task
  if (task === null || task === undefined || typeof task !== 'object' || Array.isArray(task)) return null
  const candidate = task as Record<string, unknown>
  if (typeof candidate.taskId !== 'number' || typeof candidate.taskKey !== 'string' || typeof candidate.title !== 'string' || typeof candidate.body !== 'string') return null
  const config = (frozen as Record<string, unknown>).config
  return { task: task as unknown as Task, config: config !== null && config !== undefined && typeof config === 'object' && !Array.isArray(config) ? config as unknown as ProjectConfig : null }
}

function historicalInstructions(entry: Feedback, role: Role, reviewerId: string | null, sessionRef: SessionRef | null, stamp: VersionStamp | null, feedback: Feedback[], reason: string): string {
  const lines = [
    'historical continuation for source ' + entry.sourceRef,
    'role: ' + role + (reviewerId === null ? '' : ' line=' + reviewerId),
    'session: ' + (sessionRef === null ? 'unavailable' : sessionRef.harness + '/' + sessionRef.installation + '/' + sessionRef.session),
  ]
  if (stamp !== null) lines.push('version: task=' + stamp.taskVersion + ' requirements=' + stamp.requirementsVersion + ' feedback=' + stamp.feedbackVersion + ' design=' + (stamp.designHash ?? 'none'))
  lines.push('task book: unavailable; this historical continuation is not dispatchable (' + reason + ')')
  if (feedback.length > 0) {
    lines.push('feedback (verbatim, source preserved):')
    for (const item of feedback) lines.push('[' + item.sourceRef + ' -> ' + item.targetRole + '] ' + item.rawText)
  }
  return lines.join('\n')
}

/** Replay a saved source identity from frozen data only; it never reads live requirements. */
export function replayFeedbackContinuation(snapshot: ProjectSnapshot, entry: Feedback): ContinuationPacket {
  const mapping = entry.continuation
  const workflow = own(snapshot.workflows, entry.taskKey)
  if (!workflow) reject('invalid_config', 'feedback continuation workflow is missing')
  const selected = mapping === undefined ? relevantFeedback(workflow, entry.targetRole) : relevantFeedback(workflow, entry.targetRole, mapping.feedbackIds)
  if (mapping === undefined) {
    const reason = 'legacy feedback has no saved continuation'
    return {
      assignmentId: null, operationId: null, actionId: null, role: entry.targetRole, reviewerId: null, sessionRef: null,
      waitingFor: 'continuation_unavailable', reason, feedback: selected,
      instructions: historicalInstructions(entry, entry.targetRole, null, null, null, selected, reason),
    }
  }
  if (mapping.assignmentId === null) {
    const reason = mapping.reason ?? 'continuation is not dispatchable'
    return {
      assignmentId: null, operationId: null, actionId: null, role: mapping.role, reviewerId: mapping.reviewerId, sessionRef: mapping.sessionRef,
      waitingFor: mapping.waitingFor, reason, feedback: selected,
      instructions: historicalInstructions(entry, mapping.role, mapping.reviewerId, mapping.sessionRef, null, selected, reason),
    }
  }
  const assignment = own(workflow.assignments, mapping.assignmentId)
  if (!assignment) reject('invalid_config', 'saved feedback continuation assignment is missing')
  const operation = mapping.operationId === null ? undefined : own(snapshot.operations, mapping.operationId)
  if (!operation) reject('invalid_config', 'saved feedback continuation operation is missing')
  const assignmentStamp = assignment.stamp ?? null
  const sessionRef = mapping.sessionRef ?? assignment.sessionRef
  const book = frozenTaskBook(operation)
  if (book === null) {
    const reason = 'frozen task book is unavailable; this historical continuation is not dispatchable'
    return {
      assignmentId: mapping.assignmentId, operationId: operation.operationId, actionId: mapping.actionId ?? operation.action?.actionId ?? null,
      role: mapping.role, reviewerId: mapping.reviewerId, sessionRef, waitingFor: 'continuation_unavailable', reason, feedback: selected,
      instructions: historicalInstructions(entry, mapping.role, mapping.reviewerId, sessionRef, assignmentStamp, selected, reason),
    }
  }
  return {
    assignmentId: mapping.assignmentId,
    operationId: operation.operationId,
    actionId: mapping.actionId ?? operation.action?.actionId ?? null,
    role: mapping.role,
    reviewerId: mapping.reviewerId,
    sessionRef,
    waitingFor: mapping.waitingFor,
    reason: mapping.reason,
    feedback: selected,
    instructions: buildInstructions(book.task, workflow, mapping.role, mapping.reviewerId, sessionRef, assignmentStamp ?? commandStamp(snapshot, book.task), book.config, selected),
  }
}

export function workspacePortOf(value: unknown): WorkspacePort | null {
  if (value === null || typeof value !== 'object') return null
  const candidate = value as Partial<WorkspacePort>
  return typeof candidate.ensure === 'function' && typeof candidate.verify === 'function' && typeof candidate.attach === 'function'
    ? candidate as WorkspacePort
    : null
}

export function createAssignmentService(deps: AssignmentServiceDeps): AssignmentService {
  async function packetForPreparedAssignment(taskId: TaskId, assignmentId: string, actorInput: ActorContext): Promise<AssignmentPacket> {
    let after = await deps.store.read()
    authorizeCoordinatorAssignment(after, actorInput, taskId)
    if (deps.nativeView && own(after.managedNativeTasks ?? {}, String(taskId))) after = await deps.nativeView(after, taskId)
    const final = requireTaskWorkflow(after, taskId)
    const assignment = own(final.workflow.assignments, assignmentId)
    if (!assignment) reject('not_found', 'prepared assignment not found')
    const stamp = currentStamp(final.task, factsFromSnapshot(after, final.task, final.workflow))
    if (!assignment.stamp || !stampMatches(assignment.stamp, stamp) || ['failed', 'cancelled'].includes(assignment.state)) reject('stale_version', 'prepared assignment is no longer dispatchable')
    const operation = findDispatchOperation(after.operations, assignment.assignmentId, assignment)
    if (!operation) reject('internal_error', 'prepared dispatch intent disappeared')
    if (!deps.workspace || !assignment.workspaceId) reject('continuation_unavailable', 'prepared assignment workspace is unavailable')
    const workspace = await deps.workspace.verify(assignment.workspaceId, stamp)
    if (workspace.workspaceId !== assignment.workspaceId || workspace.taskId !== taskId || workspace.taskKey !== final.task.taskKey ||
        workspace.role !== assignment.role) reject('workspace_conflict', 'prepared assignment workspace belongs to another role or task')
    let capability: CapabilitySecret | null = null
    if (!(await deps.capabilities.hasActiveForAssignment(assignment.assignmentId, { projectId: after.project.projectId, writerId: after.project.writerId }))) {
      if (assignment.state !== 'prepared') reject('continuation_unavailable', 'credential unavailable for an already dispatched assignment')
      capability = await deps.capabilities.issueForAssignment({
        projectId: after.project.projectId, taskId: final.task.taskId, taskKey: final.task.taskKey,
        role: assignment.role, assignmentId: assignment.assignmentId,
        principalId: assignment.principalId ?? ('actor:' + assignment.assignmentId), reviewerId: assignment.reviewerId ?? null,
        writerId: after.project.writerId, sessionRef: assignment.sessionRef, evidenceLevel: assignment.evidenceLevel,
        stamp: assignment.stamp, expiresAt: null,
      })
    }
    return buildPacket(after, final.task, final.workflow, assignment, operation, workspace.cwd, capability)
  }
  return {
    packetForPreparedAssignment,
    async prepareAssignment(taskId, roleInput, actorInput, options = {}) {
      const actorParsed = actorContextSchema.safeParse(actorInput)
      if (!actorParsed.success) reject('authorization_required', 'unsupported actor context')
      const role = roleSchema.parse(roleInput)
      if (deps.workspace === null) reject('capability_missing', 'verified workspace service is unavailable')
      const record = await prepareAssignmentRecord({ store: deps.store, clock: deps.clock, ids: deps.ids, workspace: deps.workspace }, taskId, role, actorParsed.data, options)
      return packetForPreparedAssignment(taskId, record.assignment.assignmentId, actorParsed.data)
    },

    async ackAssignment(input, actorInput) {
      let snapshot = await deps.store.read()
      if (deps.nativeView && own(snapshot.managedNativeTasks ?? {}, String(input.taskId))) {
        if (!actorInput.scopes.includes('task:' + input.taskId)) reject('authorization_required', 'native assignment acknowledgment requires exact task scope')
        snapshot = await deps.nativeView(snapshot, input.taskId)
      }
      const { task, workflow } = requireTaskWorkflow(snapshot, input.taskId)
      const assignment = own(workflow.assignments, input.assignmentId)
      if (!assignment) reject('not_found', 'assignment not found')
      const actorParsed = actorContextSchema.safeParse(actorInput)
      const principal = actorParsed.success ? actorParsed.data.principalId : 'unknown'
      const session = actorParsed.success ? actorParsed.data.sessionRef : null
      const stamp = currentStamp(task, factsFromSnapshot(snapshot, task, workflow))
      const envelope: CommandEnvelope = {
        schemaVersion: 1,
        requestId: 'assignment-ack-' + digest({ taskId: input.taskId, assignmentId: input.assignmentId, principal }),
        expectedVersion: stamp,
        command: { kind: 'assignment.transition', action: 'ack', taskId: input.taskId, assignmentId: input.assignmentId, reviewerId: null, role: assignment.role, sessionRef: session, reason: null },
      }
      return deps.execute(envelope, actorInput)
    },
  }
}
