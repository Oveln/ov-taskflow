import type { GitProjectStore, OperationExecutor, ProjectSnapshot } from '../contracts/backend.ts'
import type { Clock, CommandEnvelope, IdSource } from '../contracts/commands.ts'
import { commandEnvelopeSchema } from '../contracts/commands.ts'
import type { ActorContext, ExternalOutcome, Operation, Role, Task, Transition, VersionStamp } from '../contracts/model.ts'
import { actorContextSchema, externalOutcomeSchema, operationSchema, roleSchema, taskSchema, transitionSchema, workflowStateSchema } from '../contracts/model.ts'
import { digest, own, put, reject } from '../domain/review.ts'
import { currentStamp, factsFromSnapshot } from '../domain/workflow.ts'
import { projectQuery } from '../application/query.ts'

export type { OperationExecutor } from '../contracts/backend.ts'
export interface JournalDeps { store: GitProjectStore; clock: Clock; ids: IdSource; actor: ActorContext }
export const nonTerminal = (op: Operation): boolean => ['planned', 'in_flight', 'uncertain'].includes(op.state)
export function operationTask(snapshot: ProjectSnapshot, op: Operation): Task | undefined {
  if (op.taskId !== undefined) return own(snapshot.localTasks, String(op.taskId))
  return Object.values(snapshot.localTasks).find(task => op.target.nativeRef && digest(op.target.nativeRef) === digest(task.backendRef))
}
export function sameStamp(a: VersionStamp, b: VersionStamp): boolean { return Object.keys(b).every(key => a[key as keyof VersionStamp] === b[key as keyof VersionStamp]) }
export function operationIsCurrent(snapshot: ProjectSnapshot, op: Operation): boolean {
  const task = operationTask(snapshot, op), workflow = task && own(snapshot.workflows, task.taskKey)
  return !!task && !!workflow && sameStamp(op.stamp, currentStamp(task, factsFromSnapshot(snapshot, task, workflow))) && !workflow.paused && !workflow.blockers.some(blocker => ['stopped', 'conflict'].includes(blocker.code)) && task.nativeState === 'open' && task.target.targetRef === snapshot.repository.targetRef && task.target.baseOid === snapshot.repository.baseOid && !Object.values(snapshot.localPullRequests).some(pr => pr.taskKey === task.taskKey && pr.state !== 'open')
}
export function requestDigest(envelope: CommandEnvelope, actor: ActorContext): string { return digest({ envelope, actor }) }

/** Apply only the A3 aggregate changes; storage owns publication and validation. */
export function applyTransition(draft: ProjectSnapshot, transition: Transition): void {
  for (const change of transition.entityChanges) {
    if (change.change !== 'upsert') reject('capability_missing', 'unsupported transition deletion')
    if (change.entity === 'task') put(draft.localTasks, change.id, taskSchema.parse(change.value))
    else if (change.entity === 'workflow') put(draft.workflows, change.id, workflowStateSchema.parse(change.value))
    else reject('capability_missing', 'unsupported transition entity: ' + change.entity)
  }
  for (const event of transition.events) put(draft.events, event.eventId, event)
}

/** Synchronous half used INSIDE the application's existing business transaction. Never publishes. */
export function prepareActions(draft: ProjectSnapshot, envelope: CommandEnvelope, transition: Transition, deps: Omit<JournalDeps, 'store'>): Operation[] {
  const hash = requestDigest(envelope, deps.actor), operations: Operation[] = []
  const prior = own(draft.requests, digest(envelope.requestId))
  if (prior && (prior.digest !== hash || prior.actorId !== deps.actor.principalId)) reject('request_digest_mismatch', 'requestId already has different input')
  const existingRequest = Object.values(draft.operations).filter(op => op.requestId === envelope.requestId)
  if (existingRequest.some(op => op.requestDigest !== hash || op.owner !== deps.actor.principalId)) reject('request_digest_mismatch', 'operation request already has different input')
  if (existingRequest.length) return existingRequest
  for (const action of transition.actions) {
    const payload = action.payload
    const taskId = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.taskId : undefined
    if (typeof taskId !== 'number') reject('invalid_request', 'action requires taskId')
    const task = own(draft.localTasks, String(taskId)), workflow = task && own(draft.workflows, task.taskKey)
    if (!task || !workflow) reject('not_found', 'action task or workflow missing')
    const roleInput = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.role : undefined
    const role: Role = roleInput === undefined ? deps.actor.role : roleSchema.parse(roleInput)
    const sameAction = Object.values(draft.operations).find(op => op.action?.actionId === action.actionId && operationTask(draft, op)?.taskId === taskId)
    if (sameAction) {
      if (digest(sameAction.action) !== digest(action)) reject('request_digest_mismatch', 'actionId already has different frozen input')
      operations.push(sameAction); continue
    }
    // Unknown effects block the task even when later facts suggest a different role.
    const unresolved = Object.values(draft.operations).find(op => ['in_flight', 'uncertain'].includes(op.state) && operationTask(draft, op)?.taskId === taskId)
    if (unresolved) { operations.push(unresolved); continue }
    // Even a newer feedback/config stamp cannot replace an unresolved claim.
    const active = Object.values(draft.operations).find(op => nonTerminal(op) && operationTask(draft, op)?.taskId === taskId && (op.claim ? op.claim.actorId === deps.actor.principalId && op.claim.role === role : op.owner === deps.actor.principalId))
    if (active) { operations.push(active); continue }
    const now = deps.clock.now(), operationId = deps.ids.next('operation')
    if (own(draft.operations, operationId)) reject('invalid_request', 'operation ID collision')
    const op = operationSchema.parse({ operationId, requestDigest: hash, requestId: envelope.requestId, taskId, taskKey: task.taskKey, action: structuredClone(action), frozenRequest: { envelope, task, config: draft.config, feedback: workflow.feedback }, claim: { actorId: deps.actor.principalId, role, taskId }, lease: null, history: [], completion: 'accepted', stamp: structuredClone(action.stamp), target: { kind: 'task', nativeRef: task.backendRef, branchRef: null }, state: 'planned', attempts: 0, receipt: null, owner: deps.actor.principalId, createdAt: now, updatedAt: now })
    if (!operationIsCurrent(draft, op)) reject('stale_version', 'action no longer matches current inputs')
    put(draft.operations, operationId, op); operations.push(op)
  }
  return operations
}

/** Intent, execution claim, and receipt are separate short transactions. No effect holds the lock. */
export class OperationJournal {
  private readonly deps: JournalDeps
  private readonly instanceId: string
  constructor(deps: JournalDeps) { this.deps = { ...deps, actor: actorContextSchema.parse(deps.actor) }; this.instanceId = deps.ids.next('executor-instance') }
  async prepare(input: CommandEnvelope, inputTransition: Transition): Promise<Operation[]> {
    const parsed = commandEnvelopeSchema.safeParse(input)
    if (!parsed.success) reject('invalid_request', 'invalid command envelope')
    const envelope = parsed.data, transition = transitionSchema.parse(inputTransition)
    const before = await this.deps.store.read()
    const prior = own(before.requests, digest(envelope.requestId))
    const existing = Object.values(before.operations).filter(op => op.requestId === envelope.requestId)
    const hash = requestDigest(envelope, this.deps.actor)
    if (prior && prior.digest !== hash || existing.some(op => op.requestDigest !== hash)) reject('request_digest_mismatch', 'requestId already has different input')
    if (prior) return (prior.operationIds ?? [prior.operationId]).flatMap(id => { const op = own(before.operations, id); return op ? [op] : [] })
    if (existing.length) return existing
    if (this.deps.actor.role !== 'coordinator') reject('authorization_required', 'coordinator required to prepare actions')
    const taskId = 'taskId' in envelope.command ? envelope.command.taskId : undefined
    if (taskId === undefined) reject('invalid_request', 'prepare requires an existing task')
    if (!this.deps.actor.scopes.includes('*') && !this.deps.actor.scopes.includes('project:' + before.project.projectId) && !this.deps.actor.scopes.includes('task:' + taskId)) reject('authorization_required', 'task scope required')
    const task = own(before.localTasks, String(taskId)), workflow = task && own(before.workflows, task.taskKey)
    if (!task || !workflow) reject('not_found', 'task or workflow missing')
    if (!envelope.expectedVersion || !sameStamp(envelope.expectedVersion, currentStamp(task, factsFromSnapshot(before, task, workflow)))) reject('stale_version', 'prepare inputs moved')
    return (await this.deps.store.transact(before.tip, draft => {
      applyTransition(draft, transition)
      const ops = prepareActions(draft, envelope, transition, this.deps)
      const result = projectQuery(draft, { kind: 'status', taskId, cursor: null, limit: 10 }, this.deps.actor)
      if (!result.ok) reject(result.error.code, result.error.message)
      // The request key survives even an empty action list. A retry cannot reapply business facts.
      put(draft.requests, digest(envelope.requestId), { requestId: envelope.requestId, digest: hash, actorId: this.deps.actor.principalId, taskId, operationId: ops[0]?.operationId ?? 'no-action-' + digest(envelope.requestId), operationIds: ops.map(op => op.operationId), result: { ok: true, data: { status: 'accepted', operationIds: ops.map(op => op.operationId) }, projection: result.projection } })
      return ops
    })).value
  }
  async get(id: string): Promise<Operation> {
    const op = own((await this.deps.store.read()).operations, id)
    if (!op) reject('not_found', 'operation not found')
    return op
  }
  private evidence(status: ExternalOutcome['status'], detail: string): ExternalOutcome { return { status, evidence: { source: 'operator', detail, evidenceLevel: 'operator-attested', observedAt: this.deps.clock.now() } } }
  async runOperation(id: string, executor: OperationExecutor, signal?: AbortSignal): Promise<ExternalOutcome> {
    const before = await this.deps.store.read(), op = own(before.operations, id)
    if (!op) reject('not_found', 'operation not found')
    if (op.state === 'confirmed' || op.state === 'failed') { if (!op.receipt) reject('invalid_config', 'terminal operation has no receipt'); return op.receipt }
    if (op.state !== 'planned' || op.attempts !== 0 || op.receipt !== null) return this.reconcileOperation(id, executor)
    if (!operationIsCurrent(before, op)) reject('stale_version', 'operation input moved before execution')
    if (signal?.aborted) return this.evidence('failed', 'cancelled before execution; intent remains unexecuted')
    const claimed = (await this.deps.store.transact(before.tip, draft => {
      const current = own(draft.operations, id)
      if (!current || current.state !== 'planned' || current.attempts !== 0 || !operationIsCurrent(draft, current)) reject('stale_version', 'operation claim moved')
      current.state = 'in_flight'; current.attempts++; current.updatedAt = this.deps.clock.now()
      current.lease = { ownerInstanceId: this.instanceId, expiresAt: new Date(Date.parse(this.deps.clock.now()) + 60_000).toISOString() }
      return structuredClone(current)
    })).value
    let outcome: ExternalOutcome
    try { outcome = externalOutcomeSchema.parse(await executor.execute(claimed, signal)) }
    catch { outcome = this.evidence('uncertain', 'executor interrupted or returned unverifiable evidence; inspect before any further action') }
    return this.record(claimed, outcome)
  }
  async reconcileOperation(id: string, executor: OperationExecutor): Promise<ExternalOutcome> {
    const op = await this.get(id)
    if (op.state === 'confirmed' || op.state === 'failed') { if (!op.receipt) reject('invalid_config', 'terminal operation has no receipt'); return op.receipt }
    let outcome: ExternalOutcome
    try { outcome = externalOutcomeSchema.parse(await executor.inspect(structuredClone(op))) }
    catch { outcome = this.evidence('uncertain', 'inspection supplied no conclusive evidence') }
    return this.record(op, outcome)
  }
  private async record(observed: Operation, outcome: ExternalOutcome): Promise<ExternalOutcome> {
    // A CAS failure permits only a fresh receipt transaction, never a repeated effect/inspection.
    for (let attempt = 0; attempt < 8; attempt++) {
      const before = await this.deps.store.read()
      try {
        return (await this.deps.store.transact(before.tip, draft => {
          const op = own(draft.operations, observed.operationId)
          if (!op) reject('not_found', 'operation disappeared')
          const stale = !operationIsCurrent(draft, observed) || !sameStamp(op.stamp, observed.stamp) || op.requestDigest !== observed.requestDigest
          const task = operationTask(draft, op), now = this.deps.clock.now()
          const eventId = this.deps.ids.next('event')
          if (task) put(draft.events, eventId, { eventId, taskKey: task.taskKey, type: stale ? 'operation.stale_result' : 'operation.receipt', revisionId: observed.stamp.revisionId, at: now, payload: { operationId: op.operationId, outcome, stamp: observed.stamp } })
          op.history = [...(op.history ?? []), { outcome, stale, recordedAt: now }]; op.updatedAt = now
          // Another already confirmed observation wins; a weaker, slower observer cannot undo it.
          if (op.state === 'confirmed' || op.state === 'failed') return stale ? this.evidence('uncertain', 'stale receipt retained as history only') : op.receipt!
          if (stale) { op.state = 'uncertain'; return this.evidence('uncertain', 'input stamp moved; late outcome retained as history only') }
          if (outcome.status === 'uncertain') {
            if (op.state === 'in_flight' && op.receipt?.status !== 'pending') op.state = 'uncertain'
            // Inconclusive inspection never erases an existing pending receipt or frozen request.
            return outcome
          }
          op.receipt = outcome
          op.state = outcome.status === 'pending' ? 'in_flight' : outcome.status
          if (outcome.status === 'confirmed') { op.completion = 'confirmed'; op.lease = null }
          if (outcome.status === 'failed') op.lease = null
          return outcome
        })).value
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith('stale_version:') || attempt === 7) throw error
      }
    }
    throw new Error('unreachable receipt retry')
  }
}
