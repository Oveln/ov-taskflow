import type { ProjectSnapshot, RepositoryIdentity, GitProjectStore } from '../contracts/backend.ts'
import type { Clock, CommandEnvelope, IdSource, WorkspacePort } from '../contracts/commands.ts'
import type { ActorContext, ExternalOutcome, LocalMergeTarget, Operation, Task, Transition, VersionStamp, WorkflowState } from '../contracts/model.ts'
import { localMergeTargetSchema } from '../contracts/model.ts'
import { applyLocalMergeCommit, assertLocalMergeCandidate, findLocalMergeWorktree, prepareLocalMergeCommit, readLocalMergeTarget } from '../infrastructure/git/merge.ts'
import { git, runGit } from '../infrastructure/git/runner.ts'
import { requiresReconciliation } from '../domain/operation.ts'
import { BusinessError, digest, own, put, reject, stampMatches } from '../domain/review.ts'
import { approvedDecision, currentStamp, deriveWorkflow, factsFromSnapshot, requestContentHash, requestIsCurrent } from '../domain/workflow.ts'
import { operationTask, sameStamp } from '../engine/operations.ts'
import { verifyCurrentAcceptance } from './acceptance.ts'

interface MergeDeps {
  repository: RepositoryIdentity
  store: GitProjectStore
  clock: Clock
  ids: IdSource
  workspace: WorkspacePort | null
}

function taskFacts(snapshot: ProjectSnapshot, id: number, now: number) {
  const task = own(snapshot.localTasks, String(id)), workflow = task && own(snapshot.workflows, task.taskKey)
  if (!task || !workflow) reject('not_found', 'merge task not found')
  const facts = factsFromSnapshot(snapshot, task, workflow, now)
  return { task, workflow, facts, stamp: currentStamp(task, facts) }
}

function requireMergeReady(snapshot: ProjectSnapshot, task: Task, workflow: WorkflowState, stamp: VersionStamp, now: number): void {
  const phase = deriveWorkflow(task, factsFromSnapshot(snapshot, task, workflow, now), snapshot.config.workflow)
  if (phase.phase !== 'merge_pending' || phase.blockers.length || !stamp.head || !stamp.revisionId || snapshot.repository.targetRef !== stamp.targetRef || snapshot.repository.baseOid !== stamp.baseOid) {
    reject('stale_version', 'delivery approvals, material, or target are no longer ready to merge')
  }
  if (!Object.values(snapshot.localPullRequests).some(pr => pr.taskKey === task.taskKey && pr.state === 'open' && pr.targetRef === stamp.targetRef && pr.head === stamp.head && pr.baseOid === stamp.baseOid)) reject('stale_version', 'the current delivery must have an open local pull request')
}

async function targetWorktree(repo: RepositoryIdentity, targetRef: string): Promise<string> {
  return findLocalMergeWorktree(repo, targetRef)
}

async function targetIsClean(repo: RepositoryIdentity, target: LocalMergeTarget): Promise<string> {
  const cwd = await targetWorktree(repo, target.targetRef)
  const observed = await readLocalMergeTarget(repo, cwd)
  if (observed.targetRef !== target.targetRef || observed.baseOid !== target.baseOid || observed.worktreeId !== target.worktreeId) reject('stale_version', 'the approved Git merge target moved')
  if (await git(cwd, ['status', '--porcelain=v1', '--untracked-files=all'])) reject('workspace_dirty', 'the approved target has uncommitted changes')
  return cwd
}

export function createLocalMerge(deps: MergeDeps) {
  function receipt(status: ExternalOutcome['status'], detail: string): ExternalOutcome {
    return { status, evidence: { source: 'git', detail, evidenceLevel: 'operator-attested', observedAt: deps.clock.now() } }
  }

  async function plan(snapshot: ProjectSnapshot, envelope: CommandEnvelope, actor: ActorContext): Promise<Transition> {
    const command = envelope.command
    if (command.kind !== 'merge.prepare' && command.kind !== 'merge.run') reject('invalid_request', 'merge command expected')
    if (actor.role !== 'coordinator' || !actor.scopes.includes('*') && !actor.scopes.includes('project:' + snapshot.project.projectId) && !actor.scopes.includes('task:' + command.taskId)) reject('authorization_required', 'coordinator with task scope required for merge')
    const now = deps.clock.now()
    const { task, workflow, stamp } = taskFacts(snapshot, command.taskId, Date.parse(now))
    if (!envelope.expectedVersion || !sameStamp(envelope.expectedVersion, stamp)) reject('stale_version', 'merge inputs moved')
    requireMergeReady(snapshot, task, workflow, stamp, Date.parse(now))
    if (Object.values(snapshot.operations).some(op => operationTask(snapshot, op)?.taskId === task.taskId && requiresReconciliation(op))) reject('operation_uncertain', 'another task operation needs reconciliation')
    if (snapshot.config.workflow.acceptanceRequired) await verifyCurrentAcceptance(snapshot, task.taskId, deps.workspace, Date.parse(deps.clock.now()))

    if (command.kind === 'merge.run') {
      const approval = approvedDecision(workflow, 'merge', stamp, snapshot.config.workflow)
      if (!approval?.mergeTarget || approval.requestId !== command.decisionRequestId) reject('authorization_required', 'current user approval of the exact merge target is required')
      await targetIsClean(deps.repository, approval.mergeTarget)
      return { entityChanges: [], events: [], actions: [{ actionId: 'merge-' + digest({ requestId: envelope.requestId, approval: approval.requestId, stamp }), kind: 'merge_delivery', stamp, payload: { taskId: task.taskId, decisionRequestId: approval.requestId, target: approval.mergeTarget } }] }
    }

    const target = await readLocalMergeTarget(deps.repository, await targetWorktree(deps.repository, stamp.targetRef!))
    if (target.baseOid !== stamp.baseOid || target.targetRef !== stamp.targetRef) reject('stale_version', 'merge target changed before approval')
    await targetIsClean(deps.repository, target)
    const existing = Object.values(workflow.decisionRequests).filter(request => request.kind === 'merge' && requestIsCurrent(workflow, request, stamp, snapshot.config.workflow)).at(-1)
    if (existing?.mergeTarget?.worktreeId === target.worktreeId && existing.decision?.verdict !== 'rejected') return { entityChanges: [], events: [], actions: [] }
    const changed = structuredClone(workflow), requestId = deps.ids.next('decision-request')
    for (const prior of Object.values(changed.decisionRequests)) if (prior.kind === 'merge' && prior.state === 'pending') prior.state = 'superseded'
    put(changed.decisionRequests, requestId, { requestId, taskKey: task.taskKey, kind: 'merge', revisionId: stamp.revisionId, head: stamp.head, targetRef: stamp.targetRef, stamp, contentHash: requestContentHash(workflow, 'merge', stamp, target)!, policyDigest: digest(snapshot.config.workflow), mergeTarget: target, state: 'pending', decision: null, createdAt: now })
    return {
      entityChanges: [{ entity: 'workflow', id: task.taskKey, change: 'upsert', value: changed }],
      events: [{ eventId: deps.ids.next('event'), taskKey: task.taskKey, type: 'merge.approval_requested', revisionId: stamp.revisionId, at: now, payload: { requestId, target } }],
      actions: [],
    }
  }

  function validate(snapshot: ProjectSnapshot, operation: Operation) {
    if (operation.action?.kind !== 'merge_delivery' || !operation.taskId || operation.action.payload === null || Array.isArray(operation.action.payload) || typeof operation.action.payload !== 'object') reject('invalid_request', 'merge operation is incomplete')
    const target = localMergeTargetSchema.parse(operation.action.payload.target)
    const decisionRequestId = operation.action.payload.decisionRequestId
    const now = Date.parse(deps.clock.now()), { task, workflow, stamp } = taskFacts(snapshot, operation.taskId, now)
    const approval = approvedDecision(workflow, 'merge', stamp, snapshot.config.workflow)
    if (!approval?.mergeTarget || approval.requestId !== decisionRequestId || digest(approval.mergeTarget) !== digest(target) || !stampMatches(operation.stamp, stamp)) reject('stale_version', 'merge approval changed')
    return { task, workflow, stamp, target, approval, now }
  }

  async function inspect(operation: Operation): Promise<ExternalOutcome> {
    const snapshot = await deps.store.read()
    const { task, workflow, stamp, target } = validate(snapshot, operation)
    const record = workflow.localMerge
    if (!record || record.operationId !== operation.operationId || !stampMatches(record.stamp, stamp) || digest(record.target) !== digest(target)) return receipt('uncertain', 'no matching recorded merge candidate can prove the outcome')
    await assertLocalMergeCandidate(deps.repository, target.baseOid, stamp.head!, record.candidate)
    const targetTip = await git(deps.repository.worktree, ['rev-parse', '--verify', target.targetRef])
    const included = await runGit(deps.repository.worktree, ['merge-base', '--is-ancestor', record.candidate, targetTip])
    if (included.status !== 0) return receipt('uncertain', 'the exact merge candidate is not verified on the target')
    if (record.confirmedAt === null) {
      await deps.store.transact(snapshot.tip, draft => {
        const current = validate(draft, operation)
        const saved = current.workflow.localMerge
        if (saved?.operationId !== operation.operationId || saved.candidate !== record.candidate) reject('stale_version', 'merge record moved during confirmation')
        const pullRequest = Object.values(draft.localPullRequests).find(item => item.taskKey === task.taskKey && item.head === stamp.head && item.targetRef === target.targetRef)
        if (!pullRequest || pullRequest.state === 'closed') reject('stale_version', 'exact local pull request is unavailable')
        saved.confirmedAt = deps.clock.now()
        pullRequest.state = 'merged'; pullRequest.updatedAt = saved.confirmedAt
        current.workflow.phase = 'delivered'; current.workflow.waitingFor = 'none'; current.workflow.updatedAt = saved.confirmedAt
      })
    }
    return receipt('confirmed', 'verified exact merge commit ' + record.candidate)
  }

  async function execute(operation: Operation): Promise<ExternalOutcome> {
    if (operation.state !== 'in_flight' || operation.attempts !== 1) return receipt('uncertain', 'merge lacks its one-time execution claim')
    const snapshot = await deps.store.read()
    const { task, workflow, stamp, target, approval, now } = validate(snapshot, operation)
    requireMergeReady(snapshot, task, workflow, stamp, now)
    try {
      const cwd = await targetIsClean(deps.repository, target)
      const candidate = await prepareLocalMergeCommit(deps.repository, target, stamp.head!, operation.operationId)
      await deps.store.transact(snapshot.tip, draft => {
        const current = validate(draft, operation)
        current.workflow.localMerge = { operationId: operation.operationId, requestId: approval.requestId, target, stamp, candidate, confirmedAt: null }
      })
      const beforeEffect = await deps.store.read()
      const current = validate(beforeEffect, operation)
      requireMergeReady(beforeEffect, current.task, current.workflow, current.stamp, current.now)
      if (beforeEffect.config.workflow.acceptanceRequired) await verifyCurrentAcceptance(beforeEffect, task.taskId, deps.workspace, Date.parse(deps.clock.now()))
      await applyLocalMergeCommit(deps.repository, cwd, target, stamp.head!, candidate)
    } catch (error) {
      if (error instanceof BusinessError) return receipt('failed', error.message)
      throw error
    }
    return inspect(operation)
  }

  return { plan, execute, inspect }
}
