import type { ManagedNativeTask, ProjectSnapshot } from '../contracts/backend.ts'
import { nativePrMergeSchema } from '../contracts/backend.ts'
import type { ApplicationDeps, CommandEnvelope, CommandResult } from '../contracts/commands.ts'
import type { ActorContext, ExternalOutcome, NativeMergeTarget, NativePullRequest, Operation, Transition } from '../contracts/model.ts'
import { nativeMergeTargetSchema } from '../contracts/model.ts'
import type { RemoteSynchronizer } from '../backends/remote/sync.ts'
import { RemoteHttpError } from '../backends/remote/http.ts'
import { verifyNativeCheck } from '../domain/ci.ts'
import { nonTerminal, requiresReconciliation } from '../domain/operation.ts'
import { digest, own, put, reject } from '../domain/review.ts'
import { approvedDecision, currentCheckAttempt, deriveWorkflow, factsFromSnapshot, requestContentHash } from '../domain/workflow.ts'
import { OperationJournal, operationIsCurrent, sameStamp } from '../engine/operations.ts'
import { verifyCurrentAcceptance } from './acceptance.ts'
import { workspacePortOf } from './assignments.ts'
import { nativePullRequestMatchesWorkflow, nativeRequirementsDigest, observeNativeWorkflow, withNativeTask } from './native-workflow.ts'

function authorize(snapshot: ProjectSnapshot, taskId: number, actor: ActorContext) {
  if (actor.role !== 'coordinator' || !actor.scopes.some(scope => scope === '*' || scope === 'project:' + snapshot.project.projectId || scope === 'task:' + taskId)) {
    reject('authorization_required', 'native merge requires coordinator task scope')
  }
}

export function verifiedNativeMerge(snapshot: ProjectSnapshot, managed: ManagedNativeTask, pr: NativePullRequest): Operation | undefined {
  if (pr.state !== 'merged' || !pr.mergeCommit || !managed.pullRequest || digest(pr.ref) !== digest(managed.pullRequest)) return undefined
  const workflow = own(snapshot.workflows, managed.taskKey)
  if (!workflow) return undefined
  return Object.values(snapshot.operations).find(op => op.taskId === managed.taskId && op.taskKey === managed.taskKey &&
    op.action?.kind === 'merge_delivery' && op.target.kind === 'merge' && op.state === 'confirmed' && op.receipt?.status === 'confirmed' &&
    sameStamp(op.stamp, workflow.stamp) && op.receipt.evidence.mergeCommit === pr.mergeCommit &&
    digest(op.receipt.evidence.nativeRef ?? null) === digest(pr.ref))
}

export function createNativeMerge(deps: ApplicationDeps, remote: RemoteSynchronizer) {
  async function ready(snapshot: ProjectSnapshot, taskId: number, actor: ActorContext, allowedOperation?: string) {
    authorize(snapshot, taskId, actor)
    const managed = own(snapshot.managedNativeTasks ?? {}, String(taskId))
    const task = own(snapshot.localTasks, String(taskId))
    const workflow = managed && own(snapshot.workflows, managed.taskKey)
    if (!managed?.pullRequest || !task || !workflow) reject('not_found', 'managed native merge requires its associated pull request')
    const policy = snapshot.config.workflow, selected = policy.nativeMerge
    if (!selected) reject('capability_missing', 'project policy must select a remote merge method and target guard')
    const backend = await deps.backends.get(managed.issue.type), capabilities = backend.capabilities(), merger = backend.pullRequestMerger
    if (!merger || !capabilities.guards.mergeHead || selected.targetGuard === 'atomic' && !capabilities.guards.mergeTarget) {
      reject('capability_missing', 'provider does not meet the configured remote merge guards')
    }
    const now = Date.parse(deps.clock.now()), stamp = workflow.stamp
    const phase = deriveWorkflow(task, factsFromSnapshot(snapshot, task, workflow, now), policy)
    if (phase.phase !== 'merge_pending' || phase.blockers.length || !stamp.head || !stamp.baseOid || !stamp.revisionId) {
      reject('stale_version', 'workflow gates do not permit this native merge')
    }
    if (Object.values(snapshot.operations).some(op => op.operationId !== allowedOperation && op.taskId === taskId &&
      (requiresReconciliation(op) || op.action?.kind === 'merge_delivery' && nonTerminal(op)))) {
      reject('operation_uncertain', 'another operation must be reconciled before native merge')
    }
    if (policy.acceptanceRequired) await verifyCurrentAcceptance(snapshot, taskId, workspacePortOf(deps.workspace), now)
    const pr = await backend.getPullRequest(managed.pullRequest)
    if (!pr.source || !pr.target || pr.draft || !nativePullRequestMatchesWorkflow(snapshot, managed, pr) ||
        pr.source.oid !== stamp.head || pr.target.oid !== stamp.baseOid || pr.target.ref !== stamp.targetRef) {
      reject('remote_conflict', 'native PR no longer matches the reviewed and accepted delivery')
    }
    const target = nativeMergeTargetSchema.parse({ ...selected, ref: pr.ref, source: pr.source, target: pr.target })
    return { managed, task, workflow, stamp, policy, target, merger, backend }
  }

  async function plan(snapshot: ProjectSnapshot, envelope: CommandEnvelope, actor: ActorContext): Promise<Transition> {
    const command = envelope.command
    if (command.kind !== 'merge.prepare') reject('invalid_request', 'expected native merge approval request')
    const { task, workflow, stamp, policy, target } = await ready(snapshot, command.taskId, actor)
    if (!envelope.expectedVersion || !sameStamp(stamp, envelope.expectedVersion)) reject('stale_version', 'native merge inputs moved')
    const contentHash = requestContentHash(workflow, 'merge', stamp, target)!
    const existing = Object.values(workflow.decisionRequests).find(request => request.kind === 'merge' &&
      request.contentHash === contentHash && request.policyDigest === digest(policy) &&
      (request.state === 'pending' || request.decision?.verdict === 'approved' && approvedDecision(workflow, 'merge', stamp, policy)?.requestId === request.requestId))
    if (existing) return { entityChanges: [], events: [], actions: [] }
    const changed = structuredClone(workflow), now = deps.clock.now(), requestId = deps.ids.next('decision-request')
    for (const prior of Object.values(changed.decisionRequests)) if (prior.kind === 'merge' && prior.state !== 'superseded') prior.state = 'superseded'
    put(changed.decisionRequests, requestId, {
      requestId, taskKey: task.taskKey, kind: 'merge', revisionId: stamp.revisionId, head: stamp.head,
      targetRef: stamp.targetRef, stamp, policyDigest: digest(policy), contentHash,
      nativeMergeTarget: target, state: 'pending', decision: null, createdAt: now,
    })
    return {
      entityChanges: [{ entity: 'workflow', id: task.taskKey, change: 'upsert', value: changed }],
      events: [{ eventId: deps.ids.next('event'), taskKey: task.taskKey, type: 'native.merge_approval_requested', revisionId: stamp.revisionId, at: now, payload: { requestId, target } }],
      actions: [],
    }
  }

  function approvalOf(current: Awaited<ReturnType<typeof ready>>, requestId: string) {
    const approval = approvedDecision(current.workflow, 'merge', current.stamp, current.policy)
    if (!approval?.nativeMergeTarget || approval.requestId !== requestId || digest(approval.nativeMergeTarget) !== digest(current.target)) {
      reject('authorization_required', 'explicit approval of the exact native merge inputs is required')
    }
    return approval
  }

  async function prepare(snapshot: ProjectSnapshot, envelope: CommandEnvelope, actor: ActorContext, key: string, requestDigest: string) {
    const command = envelope.command
    if (command.kind !== 'merge.run') reject('invalid_request', 'expected native merge execution')
    const taskId = command.taskId
    authorize(snapshot, taskId, actor)
    const observed = await observeNativeWorkflow(remote, deps.clock, snapshot, taskId)
    const current = await ready(withNativeTask(snapshot, observed), taskId, actor)
    if (!envelope.expectedVersion || !sameStamp(envelope.expectedVersion, current.stamp)) reject('stale_version', 'native merge inputs moved')
    const approval = approvalOf(current, command.decisionRequestId)
    const { stamp, target, task } = current, now = deps.clock.now(), operationId = deps.ids.next('operation')
    const { targetGuard, ...native } = target
    const intent = nativePrMergeSchema.parse({ ...native, marker: digest([snapshot.project.projectId, operationId, requestDigest]) })
    const op: Operation = {
      operationId, requestId: envelope.requestId, requestDigest, taskId, taskKey: task.taskKey, stamp,
      action: { actionId: 'native-merge-' + intent.marker, kind: 'merge_delivery', stamp, payload: intent },
      target: { kind: 'merge', nativeRef: target.ref, branchRef: target.source.ref },
      frozenRequest: { decisionRequestId: approval.requestId, targetGuard, bindingDigest: digest(current.managed) },
      state: 'planned', attempts: 0, lease: null, completion: 'accepted', receipt: null,
      owner: actor.principalId, createdAt: now, updatedAt: now,
    }
    const result: CommandResult = { ok: true, data: { taskId, operationId, status: 'accepted' }, projection: {
      projectId: snapshot.project.projectId, taskId, taskVersion: stamp.taskVersion, configRevision: stamp.configRevision,
      workflowPhase: 'merge_pending', nativeState: 'open', freshness: { source: 'remote', fetchedAt: observed.issue.fetchedAt, stale: false },
      waitingFor: 'external', blockers: [], needsDecision: [], nextActions: [],
    } }
    return (await deps.store.transact(snapshot.tip, draft => {
      if (!operationIsCurrent(draft, op)) reject('stale_version', 'native merge basis moved before admission')
      put(draft.operations, operationId, op)
      put(draft.requests, key, { requestId: envelope.requestId, digest: requestDigest, actorId: actor.principalId, taskId, operationId, result })
      return { result, operationId }
    })).value
  }

  async function run(operationId: string, actor: ActorContext): Promise<void> {
    const snapshot = await deps.store.read(), op = own(snapshot.operations, operationId), taskId = op?.taskId
    if (!op || taskId === undefined || op.action?.kind !== 'merge_delivery' || op.target.kind !== 'merge') reject('not_found', 'native merge operation not found')
    authorize(snapshot, taskId, actor)
    if (!nonTerminal(op)) return
    const intent = nativePrMergeSchema.parse(op.action.payload)
    const { marker: _marker, ...target } = intent
    const frozen = op.frozenRequest as { decisionRequestId: string; targetGuard: NativeMergeTarget['targetGuard']; bindingDigest: string }
    const backend = await deps.backends.get(intent.ref.type), merger = backend.pullRequestMerger
    if (!merger) reject('capability_missing', 'native merge reconciliation requires provider support')
    await new OperationJournal({ ...deps, actor }).runOperation(operationId, {
      async execute(claimed, signal) {
        try {
          const basis = await deps.store.read()
          const observed = await observeNativeWorkflow(remote, deps.clock, basis, taskId)
          const current = await ready(withNativeTask(basis, observed), taskId, actor, claimed.operationId)
          if (!operationIsCurrent(basis, claimed) || frozen.bindingDigest !== digest(current.managed) ||
              digest(current.target) !== digest(nativeMergeTargetSchema.parse({ ...target, targetGuard: frozen.targetGuard }))) {
            reject('stale_version', 'native merge basis moved after it was claimed')
          }
          approvalOf(current, frozen.decisionRequestId)
          for (const definition of current.policy.checks) {
            if (definition.source !== 'remote') continue
            const evidence = currentCheckAttempt(current.workflow, current.stamp, current.policy, definition)?.nativeEvidence
            const rows = await current.backend.getChecks(intent.ref, intent.source.oid, definition.requirement, intent.target.oid)
            const check = rows.length === 1 ? rows[0] : undefined
            if (!evidence?.testedRevision || !check || !verifyNativeCheck(definition.requirement, { ...check, testedRevision: evidence.testedRevision },
                { sourceHead: intent.source.oid, targetHead: intent.target.oid, mergeGroup: null, now: Date.parse(deps.clock.now()) }).accepted) {
              reject('stale_version', 'native check attempt or checkout proof changed before merge')
            }
          }
          const issue = await current.backend.getTask(current.managed.issue)
          if (issue.state !== 'open' || nativeRequirementsDigest(issue) !== current.managed.requirementsDigest) {
            reject('stale_version', 'native Issue changed before sending the merge')
          }
          if ((await deps.store.read()).tip !== basis.tip) reject('stale_version', 'metadata changed before sending native merge')
        } catch {
          return { status: 'failed', evidence: { source: 'native', evidenceLevel: 'operator-attested', observedAt: deps.clock.now(), detail: 'Native merge prerequisites could not be revalidated before sending the request' } }
        }
        return merger.execute(intent, signal)
      },
      inspect: () => merger.inspect(intent),
    })
  }

  async function closeBasis(snapshot: ProjectSnapshot, taskId: number) {
    const managed = own(snapshot.managedNativeTasks ?? {}, String(taskId))
    const workflow = managed && own(snapshot.workflows, managed.taskKey)
    if (!managed?.pullRequest || !workflow) reject('not_found', 'managed Issue and its delivery PR are required')
    const backend = await deps.backends.get(managed.issue.type)
    const close = backend.closeIssue?.bind(backend)
    if (!close || backend.capabilities().guards.taskClose === 'unsupported') reject('capability_missing', 'provider Issue closure is unavailable')
    const pr = await backend.getPullRequest(managed.pullRequest)
    const merge = verifiedNativeMerge(snapshot, managed, pr)
    if (!merge) reject('stale_version', 'Issue closure requires the verified merge of the current delivery')
    const issue = await backend.getTask(managed.issue)
    if (nativeRequirementsDigest(issue) !== managed.requirementsDigest) reject('stale_version', 'native Issue requirements changed since the approved delivery')
    return { managed, workflow, issue, merge, close }
  }

  async function prepareClose(snapshot: ProjectSnapshot, envelope: CommandEnvelope, actor: ActorContext, key: string, requestDigest: string) {
    const command = envelope.command
    if (command.kind !== 'control' || command.action !== 'request_close') reject('invalid_request', 'expected native Issue closure request')
    const taskId = command.taskId
    authorize(snapshot, taskId, actor)
    if (Object.values(snapshot.operations).some(op => op.taskId === taskId && requiresReconciliation(op))) {
      reject('operation_uncertain', 'reconcile existing effects before closing the native Issue')
    }
    const { managed, workflow, issue, merge } = await closeBasis(snapshot, taskId)
    const stamp = workflow.stamp
    if (!envelope.expectedVersion || !sameStamp(envelope.expectedVersion, stamp)) reject('stale_version', 'native Issue closure inputs moved')
    const operationId = deps.ids.next('operation'), now = deps.clock.now()
    const op: Operation = {
      operationId, requestId: envelope.requestId, requestDigest, taskId, taskKey: managed.taskKey, stamp,
      action: { actionId: 'native-close-' + digest([operationId, requestDigest]), kind: 'close_native_issue', stamp,
        payload: { mergeOperationId: merge.operationId, bindingDigest: digest(managed) } },
      target: { kind: 'task', nativeRef: managed.issue, branchRef: 'refs/heads/' + own(workflow.deliveries, stamp.revisionId!)!.branch },
      state: 'planned', attempts: 0, lease: null, completion: 'accepted', receipt: null, owner: actor.principalId, createdAt: now, updatedAt: now,
    }
    const result: CommandResult = { ok: true, data: { taskId, operationId, status: 'accepted' }, projection: {
      projectId: snapshot.project.projectId, taskId, taskVersion: stamp.taskVersion, configRevision: stamp.configRevision,
      workflowPhase: 'delivered', nativeState: issue.state, freshness: { source: 'remote', fetchedAt: issue.fetchedAt, stale: false },
      waitingFor: 'external', blockers: [], needsDecision: [], nextActions: [],
    } }
    return (await deps.store.transact(snapshot.tip, draft => {
      if (!operationIsCurrent(draft, op)) reject('stale_version', 'native Issue closure basis moved before admission')
      put(draft.operations, operationId, op)
      put(draft.requests, key, { requestId: envelope.requestId, digest: requestDigest, actorId: actor.principalId, taskId, operationId, result })
      return { result, operationId }
    })).value
  }

  async function runClose(operationId: string, actor: ActorContext) {
    const snapshot = await deps.store.read(), op = own(snapshot.operations, operationId), taskId = op?.taskId
    if (!op || taskId === undefined || op.action?.kind !== 'close_native_issue' || !op.target.nativeRef) reject('not_found', 'native Issue closure operation not found')
    authorize(snapshot, taskId, actor)
    if (!nonTerminal(op)) return
    const ref = op.target.nativeRef, frozen = op.action.payload as { mergeOperationId: string; bindingDigest: string }
    const receipt = (status: ExternalOutcome['status'], detail: string): ExternalOutcome => ({
      status, evidence: { nativeRef: ref, source: 'native', detail, evidenceLevel: 'operator-attested', observedAt: deps.clock.now() },
    })
    const inspect = async () => {
      const basis = await closeBasis(await deps.store.read(), taskId)
      if (digest(basis.managed) === frozen.bindingDigest && basis.merge.operationId === frozen.mergeOperationId && basis.issue.state === 'closed') {
        return receipt('confirmed', 'Native Issue closed after the verified delivery merge')
      }
      return receipt('uncertain', 'Native Issue closure is not yet verified')
    }
    await new OperationJournal({ ...deps, actor }).runOperation(operationId, {
      async execute(claimed, signal) {
        const latest = await deps.store.read()
        const basis = await closeBasis(latest, taskId).catch(() => null)
        if (!basis || !operationIsCurrent(latest, claimed) || digest(basis.managed) !== frozen.bindingDigest ||
            basis.merge.operationId !== frozen.mergeOperationId || (await deps.store.read()).tip !== latest.tip || signal?.aborted) {
          return receipt('failed', 'Issue closure prerequisites could not be revalidated before sending a request')
        }
        if (basis.issue.state === 'closed') return receipt('confirmed', 'Native Issue is already closed after verified delivery')
        try { await basis.close(ref, signal) }
        catch (error) {
          if (error instanceof RemoteHttpError && error.outcome === 'refused' && [401, 403, 404, 409, 422].includes(error.status ?? 0)) {
            return receipt('failed', 'Provider refused the native Issue closure')
          }
          return receipt('uncertain', 'Issue closure may have applied; inspect before retrying')
        }
        return inspect()
      },
      inspect,
    })
  }

  return { plan, prepare, run, prepareClose, runClose }
}
