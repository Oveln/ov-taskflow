import type { ProjectSnapshot } from '../contracts/backend.ts'
import type { Clock, CommandEnvelope, CommandResult, IdSource } from '../contracts/commands.ts'
import type {
  ActorContext, Assignment, AssignmentState, EvidenceLevel, Feedback, JsonValue, Operation, Role,
  SessionRef, Task, TaskId, VersionStamp, WaitingFor, WorkflowState,
} from '../contracts/model.ts'
import { actorContextSchema, operationSchema, roleSchema } from '../contracts/model.ts'
import { boundAssignment, compareTime, digest, own, put, reject, sameSession, stampMatches } from '../domain/review.ts'
import { currentStamp, deriveWorkflow, factsFromSnapshot } from '../domain/workflow.ts'
import type { GitProjectStore } from '../contracts/backend.ts'
import type { CapabilitySecret, CapabilityStore } from '../server/auth.ts'

/**
 * Assignment preparation and acknowledgement. Everything here consumes already-verified actors:
 * a bearer secret is exchanged for an ActorContext by the server boundary, and the assignment
 * records that verified identity. Caller-supplied role/session/evidence strings are never trusted.
 */
export interface AssignmentPacket {
  assignmentId: string
  operationId: string
  actionId: string
  taskId: TaskId
  taskKey: string
  workspaceId: string | null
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
  instructions: string
  feedback: Feedback[]
}

export interface PrepareAssignmentOptions {
  reviewerId?: string | null
  sessionRef?: SessionRef | null
  workspaceId?: string | null
  evidenceLevel?: EvidenceLevel
}

export interface AssignmentAck {
  taskId: TaskId
  assignmentId: string
}

export interface AssignmentService {
  prepareAssignment(taskId: TaskId, role: Role, actor: ActorContext, options?: PrepareAssignmentOptions): Promise<AssignmentPacket>
  ackAssignment(input: AssignmentAck, actor: ActorContext): Promise<CommandResult>
}

export interface AssignmentServiceDeps {
  store: GitProjectStore
  clock: Clock
  ids: IdSource
  capabilities: CapabilityStore
  execute(envelope: CommandEnvelope, actor: ActorContext): Promise<CommandResult>
}

export interface PlannerContext {
  now: string
  nextOperationId(): string
  nextEventId(): string
}

interface PrepareInDraftInput {
  task: Task
  workflow: WorkflowState
  assignmentId: string
  role: Role
  reviewerId: string | null
  sessionRef: SessionRef | null
  workspaceId: string | null
  evidenceLevel: EvidenceLevel
  stamp: VersionStamp
  requestId: string | null
  ownerId: string
  reuseOperation?: Operation
}

interface PreparedAssignment {
  assignment: Assignment
  operation: Operation
  actionId: string
}

const PREPARABLE_PHASE_ROLES: Readonly<Record<string, Role>> = {
  awaiting_design: 'design',
  implement: 'implement',
  review: 'review',
  changes_requested: 'implement',
  awaiting_acceptance_material: 'acceptance',
}

function dispatchRole(phase: string): Role | null {
  return Object.hasOwn(PREPARABLE_PHASE_ROLES, phase) ? PREPARABLE_PHASE_ROLES[phase]! : null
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

function latestWorkspaceId(workflow: WorkflowState, role: Role, reviewerId: string | null): string | null {
  const candidates = Object.values(workflow.assignments).filter((assignment) => assignment.role === role && assignment.workspaceId !== undefined && (role !== 'review' || reviewerId === null || assignment.reviewerId === reviewerId))
  return candidates.sort((left, right) => compareTime(left.updatedAt, right.updatedAt) || compareTime(left.preparedAt, right.preparedAt)).at(-1)?.workspaceId ?? null
}

function relevantFeedback(workflow: WorkflowState, role: Role): Feedback[] {
  return Object.values(workflow.feedback)
    .filter((entry) => entry.targetRole === role)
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

function payloadAssignmentId(operation: Operation): string | null {
  const payload = operation.action?.payload
  if (payload === null || payload === undefined || typeof payload !== 'object' || Array.isArray(payload)) return null
  const value = payload.assignmentId
  return typeof value === 'string' ? value : null
}

function findDispatchOperation(operations: Record<string, Operation>, assignmentId: string, assignment?: Assignment): Operation | undefined {
  if (assignment?.operationId !== undefined) {
    const bound = own(operations, assignment.operationId)
    if (bound) return bound
  }
  return Object.values(operations).find((operation) => operation.action?.kind === 'dispatch_assignment' && payloadAssignmentId(operation) === assignmentId && operation.state !== 'failed')
}

function roleInstructions(role: Role, reviewerId: string | null, snapshot: ProjectSnapshot): string[] {
  const reviewer = reviewerId === null ? undefined : snapshot.config.workflow.reviewers.find((line) => line.id === reviewerId)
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

function buildInstructions(task: Task, workflow: WorkflowState, role: Role, reviewerId: string | null, sessionRef: SessionRef | null, stamp: VersionStamp, snapshot: ProjectSnapshot): string {
  const lines = [
    'task ' + task.taskId + ' (' + task.taskKey + '): ' + task.title,
    'requirements:',
    task.body,
    'version: task=' + stamp.taskVersion + ' requirements=' + stamp.requirementsVersion + ' feedback=' + stamp.feedbackVersion + ' config=' + stamp.configRevision + ' design=' + (stamp.designHash ?? 'none'),
    'target: ' + stamp.targetRef + ' base=' + stamp.baseOid + ' revision=' + (stamp.revisionId ?? 'none') + ' head=' + (stamp.head ?? 'none'),
    'role: ' + role + (reviewerId === null ? '' : ' line=' + reviewerId),
    'session: ' + (sessionRef === null ? 'awaiting Harness dispatch' : sessionRef.harness + '/' + sessionRef.installation + '/' + sessionRef.session),
  ]
  const feedback = relevantFeedback(workflow, role)
  if (feedback.length > 0) {
    lines.push('feedback (verbatim, source preserved):')
    for (const entry of feedback) lines.push('[' + entry.sourceRef + ' -> ' + entry.targetRole + '] ' + entry.rawText)
  }
  lines.push(...roleInstructions(role, reviewerId, snapshot))
  return lines.join('\n')
}

function preparedWaitingFor(assignment: Assignment): WaitingFor {
  return assignment.state === 'prepared' || assignment.state === 'accepted' ? 'harness_dispatch' : 'none'
}

function buildPacket(snapshot: ProjectSnapshot, task: Task, workflow: WorkflowState, assignment: Assignment, operation: Operation, capability: CapabilitySecret | null): AssignmentPacket {
  const stamp = assignment.stamp ?? currentStamp(task, factsFromSnapshot(snapshot, task, workflow))
  return {
    assignmentId: assignment.assignmentId,
    operationId: operation.operationId,
    actionId: operation.action?.actionId ?? 'dispatch-' + digest({ assignmentId: assignment.assignmentId, stamp }).slice(0, 32),
    taskId: task.taskId,
    taskKey: task.taskKey,
    workspaceId: assignment.workspaceId ?? null,
    role: assignment.role,
    reviewerId: assignment.reviewerId ?? null,
    principalId: assignment.principalId ?? ('actor:' + assignment.assignmentId),
    phase: assignment.state,
    sessionRef: assignment.sessionRef,
    evidenceLevel: assignment.evidenceLevel,
    waitingFor: preparedWaitingFor(assignment),
    instructions: buildInstructions(task, workflow, assignment.role, assignment.reviewerId ?? null, assignment.sessionRef, stamp, snapshot),
    feedback: relevantFeedback(workflow, assignment.role),
    stamp,
    capability,
  }
}

/**
 * Pure, synchronous planner used inside one Git transaction. It writes the prepared assignment,
 * its planned dispatch intent and the preparation event. It never marks dispatch as done.
 */
function prepareInDraft(draft: ProjectSnapshot, input: PrepareInDraftInput, context: PlannerContext): PreparedAssignment {
  const existing = own(input.workflow.assignments, input.assignmentId)
  const existingOperation = findDispatchOperation(draft.operations, input.assignmentId, existing) ?? input.reuseOperation
  if (existing && existingOperation) return { assignment: existing, operation: existingOperation, actionId: existingOperation.action?.actionId ?? '' }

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
  if (existing === undefined) {
    if (input.workspaceId !== null) assignment.workspaceId = input.workspaceId
    put(input.workflow.assignments, assignment.assignmentId, assignment)
  }

  let operation: Operation | undefined = existingOperation
  if (!operation) {
    if (input.reuseOperation !== undefined && own(draft.operations, input.reuseOperation.operationId) !== undefined) {
      operation = input.reuseOperation
      assignment.operationId = operation.operationId
      put(input.workflow.assignments, assignment.assignmentId, assignment)
    }
  }
  if (!operation) {
    let operationId = context.nextOperationId()
    while (own(draft.operations, operationId)) operationId = context.nextOperationId()
    const actionId = 'dispatch-' + digest({ assignmentId: assignment.assignmentId, stamp: input.stamp }).slice(0, 32)
    const requestId = input.requestId ?? 'assignment-prepare-' + digest({ assignmentId: assignment.assignmentId, stamp: input.stamp })
    operation = operationSchema.parse({
      operationId,
      requestDigest: digest({ requestId, assignmentId: assignment.assignmentId }),
      requestId,
      taskId: input.task.taskId,
      taskKey: input.task.taskKey,
      action: {
        actionId,
        kind: 'dispatch_assignment',
        stamp: { ...input.stamp },
        payload: { taskId: input.task.taskId, taskKey: input.task.taskKey, role: input.role, assignmentId: assignment.assignmentId, reviewerId: input.reviewerId, sessionRef: input.sessionRef },
      },
      frozenRequest: { task: input.task, stamp: input.stamp, sessionRef: input.sessionRef, reviewerId: input.reviewerId, feedback: input.workflow.feedback },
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
    assignment.operationId = operationId
    put(input.workflow.assignments, assignment.assignmentId, assignment)
    const eventId = context.nextEventId()
    put(draft.events, eventId, {
      eventId,
      taskKey: input.task.taskKey,
      type: 'assignment.prepared',
      revisionId: input.stamp.revisionId,
      at: now,
      payload: { assignmentId: assignment.assignmentId, role: input.role, reviewerId: input.reviewerId, sessionRef: input.sessionRef },
    })
    input.workflow.updatedAt = now
  }
  return { assignment, operation, actionId: operation.action?.actionId ?? '' }
}

interface PreparedContext {
  stamp: VersionStamp
  reviewerId: string | null
  sessionRef: SessionRef | null
  workspaceId: string | null
  evidenceLevel: EvidenceLevel
  assignmentId: string
}

function prepareContext(snapshot: ProjectSnapshot, task: Task, workflow: WorkflowState, role: Role, options: PrepareAssignmentOptions): PreparedContext {
  const facts = factsFromSnapshot(snapshot, task, workflow)
  const stamp = currentStamp(task, facts)
  const phase = deriveWorkflow(task, facts, snapshot.config.workflow).phase
  const required = dispatchRole(phase)
  if (required !== role) reject('stale_version', 'workflow phase ' + phase + ' does not accept a ' + role + ' assignment')
  const reviewerId = options.reviewerId ?? null
  if (role === 'review') {
    if (reviewerId === null || !snapshot.config.workflow.reviewers.some((line) => line.id === reviewerId)) reject('invalid_request', 'review preparation requires a configured reviewer line')
  } else if (reviewerId !== null) {
    reject('invalid_request', 'only review assignments select a reviewer line')
  }
  const sessionRef = options.sessionRef !== undefined ? options.sessionRef : latestSession(workflow, role, reviewerId)
  const workspaceId = options.workspaceId !== undefined ? options.workspaceId : latestWorkspaceId(workflow, role, reviewerId)
  const evidenceLevel = options.evidenceLevel ?? 'assignment-scoped'
  const assignmentId = assignmentIdFor(task.taskKey, role, reviewerId, stamp, workflow.assignments)
  return { stamp, reviewerId, sessionRef, workspaceId, evidenceLevel, assignmentId }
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
  // The caller's command session is a claim; it must agree with the verified capability session.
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

/** Command planner for assignment.transition; mutates the transaction draft and returns result data. */
export function planAssignmentCommand(draft: ProjectSnapshot, envelope: CommandEnvelope, actorInput: ActorContext, context: PlannerContext): JsonValue {
  const command = envelope.command
  if (command.kind !== 'assignment.transition') reject('invalid_request', 'assignment planner received another command')
  const { task, workflow } = requireTaskWorkflow(draft, command.taskId)
  const stamp = currentStamp(task, factsFromSnapshot(draft, task, workflow))
  if (!envelope.expectedVersion || Object.keys(stamp).some((key) => envelope.expectedVersion![key as keyof VersionStamp] !== stamp[key as keyof VersionStamp])) {
    reject('stale_version', 'assignment command does not match current inputs')
  }

  if (command.action === 'prepare') {
    const actor = authorizeCoordinatorAssignment(draft, actorInput, command.taskId)
    const role = roleSchema.parse(command.role)
    const prepared = prepareContext(draft, task, workflow, role, { reviewerId: command.reviewerId, sessionRef: command.sessionRef })
    const plan = prepareInDraft(draft, {
      task, workflow,
      assignmentId: prepared.assignmentId,
      role,
      reviewerId: prepared.reviewerId,
      sessionRef: prepared.sessionRef,
      workspaceId: prepared.workspaceId,
      evidenceLevel: prepared.evidenceLevel,
      stamp: prepared.stamp,
      requestId: envelope.requestId,
      ownerId: actor.principalId,
    }, context)
    return {
      assignmentId: plan.assignment.assignmentId,
      operationId: plan.operation.operationId,
      actionId: plan.actionId,
      phase: plan.assignment.state,
      role: plan.assignment.role,
      reviewerId: plan.assignment.reviewerId ?? null,
      sessionRef: plan.assignment.sessionRef,
      evidenceLevel: plan.assignment.evidenceLevel,
      waitingFor: preparedWaitingFor(plan.assignment),
      dispatched: false,
    }
  }

  if (command.assignmentId === null) reject('invalid_request', 'assignment.transition requires the assignmentId')
  const assignment = own(workflow.assignments, command.assignmentId)
  if (!assignment) reject('not_found', 'assignment not found')
  const now = context.now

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
  const waitingFor: WaitingFor = 'none'

  if (command.action === 'ack') {
    if (assignment.state !== 'prepared') reject('stale_version', 'only a prepared assignment can be acknowledged')
    assignment.state = 'accepted'
    if (assignment.sessionRef === null && actor.sessionRef !== null) assignment.sessionRef = actor.sessionRef
    assignment.updatedAt = now
    emitAssignmentEvent(draft, task.taskKey, 'assignment.accepted', stamp, now, { assignmentId: assignment.assignmentId, actorId: actor.principalId, evidenceLevel: assignment.evidenceLevel }, context)
    return { assignmentId: assignment.assignmentId, phase: assignment.state, evidenceLevel: assignment.evidenceLevel, sessionRef: assignment.sessionRef, waitingFor }
  }

  if (command.action === 'start' || command.action === 'resume') {
    if (assignment.state !== 'accepted' && assignment.state !== 'running') reject('stale_version', 'assignment must be acknowledged before it can be started')
    const resumed = command.action === 'resume'
    const signal: 'continuation_unavailable' | 'harness_dispatch' = resumed && assignment.sessionRef === null ? 'continuation_unavailable' : 'harness_dispatch'
    emitAssignmentEvent(draft, task.taskKey, signal === 'continuation_unavailable' ? 'assignment.continuation_unavailable' : 'assignment.dispatch_required', stamp, now, { assignmentId: assignment.assignmentId, actorId: actor.principalId, waitingFor: signal }, context)
    return {
      assignmentId: assignment.assignmentId,
      phase: assignment.state,
      dispatched: false,
      waitingFor: signal,
      evidenceLevel: assignment.evidenceLevel,
      sessionRef: assignment.sessionRef,
    }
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
 * Feedback continuation: preserve the verbatim source, deduplicate by durable source identity and
 * prepare a packet for the original role session only. No agent loop is created here.
 */
export function planFeedbackContinuation(draft: ProjectSnapshot, command: Extract<CommandEnvelope['command'], { kind: 'feedback' }>, context: PlannerContext, candidates: readonly Operation[] = []): ContinuationPacket {
  const { task, workflow } = requireTaskWorkflow(draft, command.taskId)
  const role = command.targetRole
  const feedback = relevantFeedback(workflow, role)
  const latest = latestRoleAssignment(workflow, role, null)
  const reviewerId = role === 'review' ? latest?.reviewerId ?? null : null
  const unavailable = (): ContinuationPacket => {
    if (!workflow.blockers.some((blocker) => blocker.code === 'continuation_unavailable')) {
      workflow.blockers.push({ code: 'continuation_unavailable', detail: 'no original ' + role + ' session is bound; the host must dispatch a new session instead of resuming the old one' })
      workflow.updatedAt = context.now
    }
    return {
      assignmentId: null,
      operationId: null,
      actionId: null,
      role,
      reviewerId,
      sessionRef: null,
      waitingFor: 'continuation_unavailable',
      instructions: buildInstructions(task, workflow, role, reviewerId, null, currentStamp(task, factsFromSnapshot(draft, task, workflow)), draft),
      feedback,
    }
  }
  if (latest === undefined || latest.sessionRef === null) return unavailable()
  if (role === 'review' && (reviewerId === null || !draft.config.workflow.reviewers.some((line) => line.id === reviewerId))) return unavailable()

  const stamp = currentStamp(task, factsFromSnapshot(draft, task, workflow))
  const assignmentId = assignmentIdFor(task.taskKey, role, reviewerId, stamp, workflow.assignments)
  const reuseOperation = candidates.find((operation) => operation.action?.kind === 'dispatch_assignment' && operation.state === 'planned' && operation.taskId === task.taskId && stampMatches(operation.stamp, stamp))
  const plan = prepareInDraft(draft, {
    task, workflow, assignmentId, role,
    reviewerId,
    sessionRef: latest.sessionRef,
    workspaceId: latest.workspaceId ?? null,
    evidenceLevel: latest.evidenceLevel,
    stamp,
    requestId: null,
    ownerId: latest.principalId ?? 'assignment:' + assignmentId,
    reuseOperation,
  }, context)
  return {
    assignmentId: plan.assignment.assignmentId,
    operationId: plan.operation.operationId,
    actionId: plan.actionId,
    role,
    reviewerId,
    sessionRef: plan.assignment.sessionRef,
    waitingFor: 'harness_dispatch',
    instructions: buildInstructions(task, workflow, role, reviewerId, plan.assignment.sessionRef, stamp, draft),
    feedback,
  }
}

export function createAssignmentService(deps: AssignmentServiceDeps): AssignmentService {
  return {
    async prepareAssignment(taskId, roleInput, actorInput, options = {}) {
      const actorParsed = actorContextSchema.safeParse(actorInput)
      if (!actorParsed.success) reject('authorization_required', 'unsupported actor context')
      const actor = actorParsed.data
      const role = roleSchema.parse(roleInput)
      const snapshot = await deps.store.read()
      const { task, workflow } = requireTaskWorkflow(snapshot, taskId)
      isCoordinator(snapshot, actor, taskId)
      const prepared = prepareContext(snapshot, task, workflow, role, options)
      const existing = own(workflow.assignments, prepared.assignmentId)
      const existingOperation = findDispatchOperation(snapshot.operations, prepared.assignmentId, existing)
      if (existing === undefined || existingOperation === undefined) {
        await deps.store.transact(snapshot.tip, (draft) => {
          const current = requireTaskWorkflow(draft, taskId)
          return prepareInDraft(draft, {
            task: current.task, workflow: current.workflow,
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
        })
      }
      const after = await deps.store.read()
      const afterTask = requireTaskWorkflow(after, taskId)
      const assignment = own(afterTask.workflow.assignments, prepared.assignmentId)
      if (!assignment) reject('internal_error', 'prepared assignment was not persisted')
      const operation = findDispatchOperation(after.operations, prepared.assignmentId, assignment)
      if (!operation) reject('internal_error', 'prepared dispatch intent was not persisted')
      let capability: CapabilitySecret | null = null
      if (!(await deps.capabilities.hasActiveForAssignment(assignment.assignmentId))) {
        capability = await deps.capabilities.issue({
          projectId: after.project.projectId,
          taskId: afterTask.task.taskId,
          taskKey: afterTask.task.taskKey,
          role: assignment.role,
          assignmentId: assignment.assignmentId,
          principalId: assignment.principalId ?? ('actor:' + assignment.assignmentId),
          reviewerId: assignment.reviewerId ?? null,
          writerId: after.project.writerId,
          sessionRef: assignment.sessionRef,
          evidenceLevel: assignment.evidenceLevel,
          stamp: assignment.stamp ?? prepared.stamp,
          expiresAt: null,
        })
      }
      return buildPacket(after, afterTask.task, afterTask.workflow, assignment, operation, capability)
    },

    async ackAssignment(input, actorInput) {
      const snapshot = await deps.store.read()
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
        command: {
          kind: 'assignment.transition',
          action: 'ack',
          taskId: input.taskId,
          assignmentId: input.assignmentId,
          reviewerId: null,
          role: assignment.role,
          sessionRef: session,
          reason: null,
        },
      }
      return deps.execute(envelope, actorInput)
    },
  }
}

