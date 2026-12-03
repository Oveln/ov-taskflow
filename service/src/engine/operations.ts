import type { GitProjectStore, OperationExecutor, ProjectSnapshot } from '../contracts/backend.ts'
import { nativeIssueCreationSchema, nativeIssueUpdateSchema } from '../contracts/backend.ts'
import type { Clock, CommandEnvelope, IdSource } from '../contracts/commands.ts'
import { commandEnvelopeSchema } from '../contracts/commands.ts'
import type { ActorContext, ExternalOutcome, Oid, Operation, Role, Task, Transition, VersionStamp, JsonValue } from '../contracts/model.ts'
import { actorContextSchema, externalOutcomeSchema, operationSchema, roleSchema, taskSchema, transitionSchema, workflowStateSchema } from '../contracts/model.ts'
import { BusinessError, digest, own, put, reject, stampMatches } from '../domain/review.ts'
import { currentStamp, factsFromSnapshot } from '../domain/workflow.ts'
import { projectQuery } from '../application/query.ts'
import { noEffectProven, nonTerminal, requiresReconciliation } from '../domain/operation.ts'
import { remoteProjectOf } from '../contracts/config.ts'
export { nonTerminal } from '../domain/operation.ts'

export type { OperationExecutor } from '../contracts/backend.ts'
export interface JournalDeps { store: GitProjectStore; clock: Clock; ids: IdSource; actor: ActorContext }
type ConfirmOperation = (draft: ProjectSnapshot, operation: Operation, outcome: ExternalOutcome) => void
export function operationTask(snapshot: ProjectSnapshot, op: Operation): Task | undefined {
  if (op.taskId !== undefined) return own(snapshot.localTasks, String(op.taskId))
  return Object.values(snapshot.localTasks).find(task => op.target.nativeRef && digest(op.target.nativeRef) === digest(task.backendRef))
}
export function sameStamp(a: VersionStamp, b: VersionStamp): boolean { return Object.keys(b).every(key => a[key as keyof VersionStamp] === b[key as keyof VersionStamp]) }
function remotePublication(op: Operation): boolean {
  return op.action?.kind === 'publish_delivery' && (op.target.kind === 'branch' || op.target.kind === 'pull_request')
}
function remoteMerge(op: Operation): boolean {
  return op.action?.kind === 'merge_delivery' && op.target.kind === 'merge' &&
    !!op.target.nativeRef && op.target.nativeRef.type !== 'local' && op.target.nativeRef.objectType === 'pr'
}
function remoteIssueClose(op: Operation): boolean {
  return op.action?.kind === 'close_native_issue' && op.target.kind === 'task' &&
    !!op.target.nativeRef && op.target.nativeRef.type !== 'local' && op.target.nativeRef.objectType === 'issue'
}
function managedOperation(op: Operation): boolean { return remotePublication(op) || remoteMerge(op) || remoteIssueClose(op) }
function nativeCreationBelongsToProject(snapshot: ProjectSnapshot, op: Operation): boolean {
  const config = snapshot.config.backend, input = nativeIssueCreationSchema.safeParse(op.action?.payload)
  return config.type !== 'local' && input.success && digest(input.data.project) === digest(remoteProjectOf(config))
}
function nativeUpdateIsCurrent(snapshot: ProjectSnapshot, op: Operation): boolean {
  const input = nativeIssueUpdateSchema.safeParse(op.action?.payload)
  const binding = op.taskId === undefined ? undefined : own(snapshot.managedNativeTasks ?? {}, String(op.taskId))
  const workflow = binding && own(snapshot.workflows, binding.taskKey)
  return input.success && !!binding && !!workflow && op.taskKey === binding.taskKey &&
    digest(binding) === input.data.bindingDigest && digest(binding.issue) === digest(input.data.ref) &&
    sameStamp(op.stamp, workflow.stamp) && op.stamp.configRevision === snapshot.project.configRevision &&
    op.stamp.targetRef === snapshot.repository.targetRef && op.stamp.baseOid === snapshot.repository.baseOid
}
function managedOperationTask(snapshot: ProjectSnapshot, op: Operation) {
  if (!managedOperation(op) || op.taskId === undefined) return undefined
  const binding = own(snapshot.managedNativeTasks ?? {}, String(op.taskId))
  return binding && binding.taskKey === op.taskKey && op.target.nativeRef &&
    digest(remoteMerge(op) ? binding.pullRequest : binding.issue) === digest(op.target.nativeRef) ? binding : undefined
}
function managedStampIsCurrent(snapshot: ProjectSnapshot, op: Operation): boolean {
  const binding = managedOperationTask(snapshot, op)
  if (!binding || !op.action || !op.stamp.revisionId || snapshot.project.configRevision !== op.stamp.configRevision) return false
  const workflow = own(snapshot.workflows, binding.taskKey), delivery = workflow && own(workflow.deliveries, op.stamp.revisionId)
  return !!workflow && !!delivery?.stamp && delivery.taskKey === binding.taskKey && delivery.policyDigest === digest(snapshot.config.workflow) &&
    sameStamp(op.stamp, op.action.stamp) && sameStamp(op.stamp, workflow.stamp) && stampMatches(delivery.stamp, op.stamp) &&
    op.target.branchRef === 'refs/heads/' + delivery.branch && delivery.head === op.stamp.head &&
    binding.target.baseOid === delivery.baseOid && binding.target.targetRef === delivery.targetRef &&
    (!remotePublication(op) || binding.target.baseOid === snapshot.repository.baseOid && binding.target.targetRef === snapshot.repository.targetRef)
}
function operationTaskId(snapshot: ProjectSnapshot, op: Operation): number | undefined {
  if (op.action?.kind === 'update_native_issue') return op.taskId
  return managedOperation(op) ? managedOperationTask(snapshot, op)?.taskId : operationTask(snapshot, op)?.taskId
}
export function operationStampIsCurrent(snapshot: ProjectSnapshot, op: Operation): boolean {
  if (op.action?.kind === 'update_native_issue') return nativeUpdateIsCurrent(snapshot, op)
  if (op.action?.kind === 'create_native_issue') {
    return nativeCreationBelongsToProject(snapshot, op) && op.stamp.configRevision === snapshot.project.configRevision &&
      op.stamp.targetRef === snapshot.repository.targetRef && op.stamp.baseOid === snapshot.repository.baseOid
  }
  if (managedOperation(op)) return managedStampIsCurrent(snapshot, op)
  const task = operationTask(snapshot, op), workflow = task && own(snapshot.workflows, task.taskKey)
  return !!task && !!workflow && sameStamp(op.stamp, currentStamp(task, factsFromSnapshot(snapshot, task, workflow)))
}
export function operationIsCurrent(snapshot: ProjectSnapshot, op: Operation): boolean {
  if (op.action?.kind === 'update_native_issue') return nativeUpdateIsCurrent(snapshot, op)
  if (op.action?.kind === 'create_native_issue') return operationStampIsCurrent(snapshot, op)
  if (managedOperation(op)) {
    if (!managedStampIsCurrent(snapshot, op)) return false
    const workflow = own(snapshot.workflows, op.taskKey!)!
    return !workflow.paused && !workflow.blockers.some(blocker => ['stopped', 'conflict', 'closed_externally', 'external_change'].includes(blocker.code))
  }
  const task = operationTask(snapshot, op), workflow = task && own(snapshot.workflows, task.taskKey)
  return !!task && !!workflow && sameStamp(op.stamp, currentStamp(task, factsFromSnapshot(snapshot, task, workflow))) && !workflow.paused && !workflow.blockers.some(blocker => ['stopped', 'conflict'].includes(blocker.code)) && task.nativeState === 'open' && task.target.targetRef === snapshot.repository.targetRef && task.target.baseOid === snapshot.repository.baseOid && !Object.values(snapshot.localPullRequests).some(pr => pr.taskKey === task.taskKey && pr.state !== 'open')
}
function jsonObject(value: JsonValue | undefined): { [key: string]: JsonValue } | undefined { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined }
/**
 * Receipt evidence binds semantic inputs, independently of pause/closure and display counters.
 * The taskVersion exclusion is the inherited A4 semantic-stamp rule: taskVersion is the
 * display-only title counter and is not evidence staleness by itself. This is not a new exemption;
 * body, acceptancePlanId and every other stamp input below still bind the receipt.
 */
function evidenceInputsAreCurrent(snapshot: ProjectSnapshot, op: Operation): boolean {
  if (op.action?.kind === 'update_native_issue') return nativeUpdateIsCurrent(snapshot, op)
  if (op.action?.kind === 'create_native_issue') {
    return nativeCreationBelongsToProject(snapshot, op) && op.stamp.targetRef === snapshot.repository.targetRef
  }
  if (managedOperation(op)) return managedStampIsCurrent(snapshot, op)
  const task = operationTask(snapshot, op), workflow = task && own(snapshot.workflows, task.taskKey)
  const current = task && workflow ? currentStamp(task, factsFromSnapshot(snapshot, task, workflow)) : null
  // A taskVersion changes for title edits; semantic body/acceptance and all other stamp inputs still bind evidence.
  if (!task || !workflow || !current || !Object.keys(current).every(key => key === 'taskVersion' || op.stamp[key as keyof VersionStamp] === current[key as keyof VersionStamp])) return false
  const frozen = jsonObject(op.frozenRequest), frozenTask = jsonObject(frozen?.task)
  if (frozenTask && ['body', 'acceptancePlanId'].some(key => frozenTask[key] !== task[key as 'body' | 'acceptancePlanId'])) return false
  return (!frozen?.config || digest(frozen.config) === digest(snapshot.config)) && (!frozen?.feedback || digest(frozen.feedback) === digest(workflow.feedback))
}
function outcomeIdentity(outcome: ExternalOutcome): string {
  // A later observation time alone is not new evidence and must not publish another polling commit.
  return digest({ status: outcome.status, source: outcome.evidence.source, detail: outcome.evidence.detail, evidenceLevel: outcome.evidence.evidenceLevel, nativeRef: outcome.evidence.nativeRef, mergeCommit: outcome.evidence.mergeCommit })
}
export function requestDigest(envelope: CommandEnvelope, actor: ActorContext): string { return digest({ envelope, actor }) }
const unstarted = (op: Operation): boolean => op.state === 'planned' && op.attempts === 0
/** A planned check intent whose frozen plan was explicitly superseded has no effect to run. */
function supersededCheckPlan(draft: ProjectSnapshot, op: Operation): boolean {
  if (op.action?.kind !== 'run_checks') return false
  const payload = jsonObject(op.action.payload), planId = payload && typeof payload.planId === 'string' ? payload.planId : undefined
  const task = operationTask(draft, op), workflow = task && own(draft.workflows, task.taskKey)
  const plan = planId && workflow ? own(workflow.checkPlans, planId) : undefined
  return plan?.supersededAt != null
}
function noEffectReceipt(now: string, detail: string): ExternalOutcome { return { status: 'failed', evidence: { source: 'operator', detail, evidenceLevel: 'operator-attested', observedAt: now } } }
function terminalizeUnstarted(op: Operation, receipt: ExternalOutcome, stale: boolean, now: string): void {
  op.state = 'failed'; op.receipt = receipt; op.lease = null; op.updatedAt = now
  op.history = [...(op.history ?? []), { outcome: receipt, stale, recordedAt: now }]
}
/** Safe only for an intent that has never been claimed; never releases an uncertain effect. */
export function supersedeStalePlanned(draft: ProjectSnapshot, taskId: number, clock: Clock): void {
  for (const op of Object.values(draft.operations)) {
    if (!noEffectProven(op) || operationTaskId(draft, op) !== taskId) continue
    // A stale stamp or an explicitly superseded plan both mean the unstarted intent must not run.
    // Inconclusive inspection history is never a no-effect proof: leave it blocking.
    if (operationStampIsCurrent(draft, op) && !supersededCheckPlan(draft, op)) continue
    const now = clock.now()
    terminalizeUnstarted(op, noEffectReceipt(now, 'superseded before execution; no effect attempted'), true, now)
  }
}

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
  if ('taskId' in envelope.command) supersedeStalePlanned(draft, envelope.command.taskId, deps.clock)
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
    const unresolved = Object.values(draft.operations).find(op => requiresReconciliation(op) && operationTask(draft, op)?.taskId === taskId)
    if (unresolved) { operations.push(unresolved); continue }
    // Even a newer feedback/config stamp cannot replace an unresolved claim.
    const active = Object.values(draft.operations).find(op => nonTerminal(op) && operationTask(draft, op)?.taskId === taskId && (op.claim ? op.claim.actorId === deps.actor.principalId && op.claim.role === role : op.owner === deps.actor.principalId))
    if (active) { operations.push(active); continue }
    const now = deps.clock.now(), operationId = deps.ids.next('operation')
    if (own(draft.operations, operationId)) reject('invalid_request', 'operation ID collision')
    const op = operationSchema.parse({ operationId, requestDigest: hash, requestId: envelope.requestId, taskId, taskKey: task.taskKey, action: structuredClone(action), frozenRequest: { envelope, task, config: draft.config, feedback: workflow.feedback, ...(action.kind === 'run_checks' && payload && typeof payload === 'object' && !Array.isArray(payload) && typeof payload.planId === 'string' ? { checkPlan: own(workflow.checkPlans, payload.planId) ?? null } : {}) }, claim: { actorId: deps.actor.principalId, role, taskId }, lease: null, history: [], completion: 'accepted', stamp: structuredClone(action.stamp), target: { kind: 'task', nativeRef: task.backendRef, branchRef: null }, state: 'planned', attempts: 0, receipt: null, owner: deps.actor.principalId, createdAt: now, updatedAt: now })
    if (!operationIsCurrent(draft, op)) reject('stale_version', 'action no longer matches current inputs')
    put(draft.operations, operationId, op); operations.push(op)
  }
  return operations
}

/** Intent, execution claim, and receipt are separate short transactions. No effect holds the lock. */
export class OperationJournal {
  private readonly deps: JournalDeps
  private readonly instanceId: string
  private readonly confirmOperation?: ConfirmOperation
  constructor(deps: JournalDeps, confirmOperation?: ConfirmOperation) {
    this.deps = { ...deps, actor: actorContextSchema.parse(deps.actor) }
    this.instanceId = deps.ids.next('executor-instance')
    if (confirmOperation) this.confirmOperation = confirmOperation
  }
  async prepare(input: CommandEnvelope, inputTransition: Transition, plannedTip?: Oid): Promise<Operation[]> {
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
    // A prepared transition can replace a workflow aggregate, including fields outside its stamp.
    if (plannedTip !== undefined && before.tip !== plannedTip) reject('stale_version', 'metadata changed after action planning')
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
  async supersedeStalePlanned(taskId: number): Promise<void> {
    const before = await this.deps.store.read()
    if (!Object.values(before.operations).some(op => noEffectProven(op) && operationTaskId(before, op) === taskId && !operationStampIsCurrent(before, op))) return
    await this.deps.store.transact(before.tip, draft => supersedeStalePlanned(draft, taskId, this.deps.clock))
  }
  async runOperation(id: string, executor: OperationExecutor, signal?: AbortSignal): Promise<ExternalOutcome> {
    const before = await this.deps.store.read(), op = own(before.operations, id)
    if (!op) reject('not_found', 'operation not found')
    if (op.state === 'confirmed' || op.state === 'failed') { if (!op.receipt) reject('invalid_config', 'terminal operation has no receipt'); return op.receipt }
    if (!noEffectProven(op)) return this.reconcileOperation(id, executor)
    let claim: { kind: 'terminal'; outcome: ExternalOutcome } | { kind: 'inspect' } | { kind: 'execute'; op: Operation }
    try {
      claim = (await this.deps.store.transact(before.tip, draft => {
        const current = own(draft.operations, id)
        if (!current) reject('not_found', 'operation disappeared')
        if (current.state === 'confirmed' || current.state === 'failed') {
          if (!current.receipt) reject('invalid_config', 'terminal operation has no receipt')
          return { kind: 'terminal' as const, outcome: current.receipt }
        }
        if (!noEffectProven(current)) return { kind: 'inspect' as const }
        const now = this.deps.clock.now()
        if (!operationStampIsCurrent(draft, current) || signal?.aborted) {
          const stale = !operationStampIsCurrent(draft, current)
          const receipt = noEffectReceipt(now, stale ? 'superseded before execution; no effect attempted' : 'cancelled before execution; no effect attempted')
          terminalizeUnstarted(current, receipt, stale, now)
          return { kind: 'terminal' as const, outcome: receipt }
        }
        if (!operationIsCurrent(draft, current)) reject('stale_version', 'environment blocks initial execution')
        if (managedOperation(current) && Object.values(draft.operations).some(other => other.operationId !== id && other.taskId === current.taskId && requiresReconciliation(other))) {
          reject('operation_uncertain', 'another effect for the managed task must be reconciled before execution')
        }
        current.state = 'in_flight'; current.attempts++; current.updatedAt = now
        current.lease = { ownerInstanceId: this.instanceId, expiresAt: new Date(Date.parse(now) + 60_000).toISOString() }
        return { kind: 'execute' as const, op: structuredClone(current) }
      })).value
    } catch (error) {
      // A competing claim is never permission to execute again. Inspect its persisted evidence.
      if (!(error instanceof BusinessError) && error instanceof Error && error.message.startsWith('stale_version:')) return this.reconcileOperation(id, executor)
      throw error
    }
    if (claim.kind === 'terminal') return claim.outcome
    if (claim.kind === 'inspect') return this.reconcileOperation(id, executor)
    let outcome: ExternalOutcome
    try { outcome = externalOutcomeSchema.parse(await executor.execute(claim.op, signal)) }
    catch { outcome = this.evidence('uncertain', 'executor interrupted or returned unverifiable evidence; inspect before any further action') }
    return this.record(claim.op, outcome)
  }
  async reconcileOperation(id: string, executor: OperationExecutor): Promise<ExternalOutcome> {
    const snapshot = await this.deps.store.read()
    let op = own(snapshot.operations, id)
    if (!op) reject('not_found', 'operation not found')
    if (unstarted(op) && !operationStampIsCurrent(snapshot, op)) {
      const taskId = operationTaskId(snapshot, op)
      if (taskId !== undefined) { await this.supersedeStalePlanned(taskId); op = await this.get(id) }
    }
    if (op.state === 'confirmed' || op.state === 'failed') { if (!op.receipt) reject('invalid_config', 'terminal operation has no receipt'); return op.receipt }
    let outcome: ExternalOutcome
    try { outcome = externalOutcomeSchema.parse(await executor.inspect(structuredClone(op))) }
    catch { outcome = this.evidence('uncertain', 'inspection supplied no conclusive evidence') }
    return this.record(op, outcome)
  }
  private receiptPlan(snapshot: ProjectSnapshot, observed: Operation, outcome: ExternalOutcome): { op: Operation; stale: boolean; write: boolean; result: ExternalOutcome } {
    const op = own(snapshot.operations, observed.operationId)
    if (!op) reject('not_found', 'operation disappeared')
    const stale = !evidenceInputsAreCurrent(snapshot, observed) || !sameStamp(op.stamp, observed.stamp) || op.requestDigest !== observed.requestDigest || digest(op.action ?? null) !== digest(observed.action ?? null) || digest(op.frozenRequest ?? null) !== digest(observed.frozenRequest ?? null)
    const terminal = op.state === 'confirmed' || op.state === 'failed'
    const result = stale ? this.evidence('uncertain', 'input stamp moved; late outcome retained as history only') : terminal ? op.receipt! : outcome
    if (terminal && !stale) return { op, stale, write: false, result }
    const last = op.history?.at(-1)
    const nextState = stale ? terminal ? op.state : 'uncertain' : outcome.status === 'uncertain' ? op.state === 'in_flight' && op.receipt?.status !== 'pending' ? 'uncertain' : op.state : outcome.status === 'pending' ? 'in_flight' : outcome.status
    const repeated = last?.stale === stale && outcomeIdentity(last.outcome) === outcomeIdentity(outcome)
    return { op, stale, write: !(repeated && op.state === nextState), result }
  }
  private async record(observed: Operation, outcome: ExternalOutcome): Promise<ExternalOutcome> {
    // A CAS failure permits only a fresh receipt transaction, never a repeated effect/inspection.
    for (let attempt = 0; attempt < 8; attempt++) {
      const before = await this.deps.store.read()
      const plan = this.receiptPlan(before, observed, outcome)
      if (!plan.write) return plan.result
      try {
        return (await this.deps.store.transact(before.tip, draft => {
          const { op, stale, result } = this.receiptPlan(draft, observed, outcome)
          if (!stale && nonTerminal(op) && outcome.status === 'confirmed') this.confirmOperation?.(draft, op, outcome)
          const managed = managedOperationTask(draft, op)
          const task = managed ?? operationTask(draft, op), now = this.deps.clock.now()
          if (!stale && nonTerminal(op) && remoteMerge(op) && outcome.status === 'confirmed' &&
              (!managed || !outcome.evidence.mergeCommit || !outcome.evidence.nativeRef ||
                digest(outcome.evidence.nativeRef) !== digest(managed.pullRequest))) {
            reject('remote_conflict', 'verified native merge receipt does not match its managed pull request')
          }
          if (!stale && nonTerminal(op) && op.target.kind === 'pull_request' && remotePublication(op) && outcome.status === 'confirmed') {
            const ref = outcome.evidence.nativeRef
            if (!managed || !ref || ref.objectType !== 'pr' || !ref.nativeNumber || ref.type !== managed.issue.type ||
                ref.project !== managed.issue.project || ref.instance !== managed.issue.instance ||
                managed.pullRequest !== null && digest(managed.pullRequest) !== digest(ref) ||
                Object.values(draft.managedNativeTasks ?? {}).some(binding => binding.taskId !== managed.taskId &&
                  (binding.pullRequest?.nativeId === ref.nativeId || binding.pullRequest?.nativeNumber === ref.nativeNumber))) {
              reject('remote_conflict', 'verified PR cannot be associated with this managed task')
            }
            managed.pullRequest = ref
          }
          const eventId = this.deps.ids.next('event')
          if (task) put(draft.events, eventId, { eventId, taskKey: task.taskKey, type: stale ? 'operation.stale_result' : 'operation.receipt', revisionId: observed.stamp.revisionId, at: now, payload: { operationId: op.operationId, outcome, stamp: observed.stamp } })
          op.history = [...(op.history ?? []), { outcome, stale, recordedAt: now }]; op.updatedAt = now
          if (op.state === 'confirmed' || op.state === 'failed') return result
          if (stale) { op.state = 'uncertain'; return result }
          if (outcome.status === 'uncertain') {
            if (op.state === 'in_flight' && op.receipt?.status !== 'pending') op.state = 'uncertain'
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
