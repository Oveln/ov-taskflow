import type { ApplicationDeps, Progress } from '../contracts/commands.ts'
import { errorCodeSchema, progressSchema } from '../contracts/commands.ts'
import type { ActorContext, TaskId } from '../contracts/model.ts'
import { actorContextSchema } from '../contracts/model.ts'
import { projectQuery } from '../application/query.ts'
import { BusinessError, digest, own, reject } from '../domain/review.ts'
import { currentStamp, deriveWorkflow, factsFromSnapshot } from '../domain/workflow.ts'
import { nonTerminal, OperationJournal, operationTask, operationIsCurrent } from './operations.ts'
import { missingCheck, planCheckCommand } from '../application/checks.ts'
import type { OperationExecutor } from './operations.ts'

function executorPort(value: unknown): value is OperationExecutor { return typeof value === 'object' && value !== null && 'inspect' in value && typeof value.inspect === 'function' && 'execute' in value && typeof value.execute === 'function' }

/** Reconcile evidence and persist missing packets; Harness dispatch never runs an agent here. */
export function createAdvance(deps: ApplicationDeps): (taskId: TaskId, actor: ActorContext) => Promise<Progress> {
  const advanceTask = async (taskId: TaskId, actorInput: ActorContext): Promise<Progress> => {
    const parsed = actorContextSchema.safeParse(actorInput)
    if (!parsed.success || parsed.data.role !== 'coordinator') reject('authorization_required', 'advance requires coordinator identity')
    const actor = parsed.data
    let snapshot = await deps.store.read()
    const status = projectQuery(snapshot, { kind: 'status', taskId, cursor: null, limit: 10 }, actor)
    if (!status.ok) throw new BusinessError(status.error.code, status.error.message)
    const journal = new OperationJournal({ ...deps, actor })
    await journal.supersedeStalePlanned(taskId)
    snapshot = await deps.store.read()
    const active = Object.values(snapshot.operations).filter(op => operationTask(snapshot, op)?.taskId === taskId && nonTerminal(op))
    for (const op of active) {
      if (op.state === 'planned' && op.attempts === 0 && op.receipt === null) continue
      if (executorPort(deps.executor)) await journal.reconcileOperation(op.operationId, deps.executor)
    }
    snapshot = await deps.store.read()
    if (executorPort(deps.executor)) {
      // Only checks are local effects here. Harness assignment packets remain prepared actions.
      for (let n = 0; n <= snapshot.config.workflow.checks.length; n++) {
        const pending = Object.values(snapshot.operations).filter(op => operationTask(snapshot, op)?.taskId === taskId && nonTerminal(op))
        const planned = pending.find(op => op.action?.kind === 'run_checks' && op.state === 'planned' && op.attempts === 0 && op.receipt === null && !(op.history ?? []).some(entry => entry.outcome.status === 'uncertain') && operationIsCurrent(snapshot, op))
        if (planned) {
          await journal.runOperation(planned.operationId, deps.executor)
          snapshot = await deps.store.read()
          continue
        }
        if (pending.length) break
        const task = own(snapshot.localTasks, String(taskId))!, workflow = own(snapshot.workflows, task.taskKey)!
        const derived = deriveWorkflow(task, factsFromSnapshot(snapshot, task, workflow), snapshot.config.workflow)
        if (derived.phase !== 'checks' || derived.blockers.length) break
        const next = missingCheck(snapshot, taskId)
        if (!next) break
        const stamp = currentStamp(task, factsFromSnapshot(snapshot, task, workflow))
        const envelope = { schemaVersion: 1 as const, requestId: 'advance-check-' + digest({ taskId, stamp, next }), expectedVersion: stamp, command: { kind: 'check.run' as const, taskId, ...next, attemptId: null } }
        const transition = planCheckCommand(snapshot, envelope, actor, deps.clock.now())
        await journal.prepare(envelope, transition)
        snapshot = await deps.store.read()
        const op = Object.values(snapshot.operations).find(value => value.action?.actionId === transition.actions[0]?.actionId)
        if (op) await journal.runOperation(op.operationId, deps.executor)
        snapshot = await deps.store.read()
      }
    }
    let result = projectQuery(snapshot, { kind: 'status', taskId, cursor: null, limit: 10 }, actor)
    if (!result.ok) throw new BusinessError(result.error.code, result.error.message)
    if (result.projection.waitingFor !== 'operation_uncertain' && result.projection.blockers.length === 0) {
      const task = own(snapshot.localTasks, String(taskId))!, workflow = own(snapshot.workflows, task.taskKey)!
      const derived = deriveWorkflow(task, factsFromSnapshot(snapshot, task, workflow), snapshot.config.workflow)
      const actions = derived.actions.filter(action => !Object.values(snapshot.operations).some(op => operationTask(snapshot, op)?.taskId === taskId && (op.action?.actionId === action.actionId || nonTerminal(op))))
      if (actions.length) {
        const stamp = currentStamp(task, factsFromSnapshot(snapshot, task, workflow))
        await journal.prepare({ schemaVersion: 1, requestId: 'advance-' + digest({ taskId, stamp, actor, actions }), expectedVersion: stamp, command: { kind: 'advance', taskId } }, { entityChanges: [], events: [], actions })
        snapshot = await deps.store.read()
        result = projectQuery(snapshot, { kind: 'status', taskId, cursor: null, limit: 10 }, actor)
        if (!result.ok) throw new BusinessError(result.error.code, result.error.message)
      }
    }
    const projection = result.projection
    if (projection.workflowPhase === null || projection.taskVersion === null) reject('invalid_config', 'task projection lacks phase or version')
    // Later-stage executors remain explicit capability gates. The phase always comes from facts.
    const environmentBlocked = projection.blockers.some(blocker => ['paused', 'stopped', 'conflict', 'closed_externally', 'external_change', 'uncertain_operation'].includes(blocker.code))
    const needsExecution = !environmentBlocked && (projection.waitingFor === 'external' && (projection.workflowPhase === 'checks' && !executorPort(deps.executor) || projection.workflowPhase === 'merge_pending') || projection.waitingFor === 'harness_dispatch' && projection.workflowPhase === 'awaiting_acceptance_material')
    const blockers = [...projection.blockers]
    if (needsExecution && projection.waitingFor !== 'operation_uncertain') blockers.push({ code: 'capability_missing', detail: 'workspace/check/publication/acceptance/merge execution is not available' })
    return progressSchema.parse({ taskId, taskVersion: projection.taskVersion, workflowPhase: projection.workflowPhase, waitingFor: needsExecution && projection.waitingFor !== 'operation_uncertain' ? 'external' : projection.waitingFor, blockers, needsDecision: projection.needsDecision, nextActions: projection.nextActions })
  }
  return async function advance(taskId, actor) {
    try { return await advanceTask(taskId, actor) }
    catch (error) {
      if (error instanceof BusinessError) throw error
      if (error instanceof Error) {
        const prefix = error.message.split(':', 1)[0]
        const code = errorCodeSchema.safeParse(prefix === 'store_busy' ? 'service_unavailable' : prefix)
        if (code.success) throw new BusinessError(code.data, error.message)
      }
      throw error
    }
  }
}
