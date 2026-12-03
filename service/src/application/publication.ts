import type { BranchPublicationExecutor, ManagedNativeTask, OperationExecutor, ProjectSnapshot } from '../contracts/backend.ts'
import { nativePrPublicationSchema } from '../contracts/backend.ts'
import type { ApplicationDeps, CommandEnvelope, CommandResult } from '../contracts/commands.ts'
import type { ActorContext, NativeTask, Operation } from '../contracts/model.ts'
import { remoteProjectOf } from '../contracts/config.ts'
import { REMOTE_STALE_AFTER_MS } from '../backends/remote/sync.ts'
import type { RemoteSynchronizer } from '../backends/remote/sync.ts'
import { currentDelivery, digest, own, put, reject, stampMatches } from '../domain/review.ts'
import { nonTerminal, requiresReconciliation } from '../domain/operation.ts'
import { OperationJournal, operationIsCurrent, sameStamp } from '../engine/operations.ts'
import { branchPublicationSchema } from '../infrastructure/git/publication.ts'
import type { BranchPublication } from '../infrastructure/git/publication.ts'
import { confirmedManagedBranchHead, nativeRequirementsDigest } from './native-workflow.ts'

function authorizesPublication(actor: ActorContext, snapshot: ProjectSnapshot, taskId: number): void {
  if (actor.role !== 'coordinator' || !actor.scopes.some(scope => scope === '*' || scope === 'project:' + snapshot.project.projectId || scope === 'task:' + taskId)) {
    reject('authorization_required', 'remote publication requires coordinator task or project scope')
  }
}

function publications(snapshot: ProjectSnapshot, managed: ManagedNativeTask): Operation[] {
  return Object.values(snapshot.operations).filter(op => op.taskId === managed.taskId && op.taskKey === managed.taskKey &&
    op.action?.kind === 'publish_delivery' && op.target.kind === 'branch' && digest(op.target.nativeRef) === digest(managed.issue))
}

export function createPublicationService(deps: ApplicationDeps, remote: RemoteSynchronizer, publisher: BranchPublicationExecutor) {
  const verifyAge = (timestamp: string): void => {
    const age = Date.parse(deps.clock.now()) - Date.parse(timestamp)
    if (!Number.isFinite(age) || age < 0 || age > REMOTE_STALE_AFTER_MS) reject('stale_version', 'native observation is outside the publication freshness window')
  }
  async function verifyProvider(managed: ManagedNativeTask, input: BranchPublication): Promise<NativeTask> {
    const issue = await remote.refresh(managed.issue)
    if (issue.kind !== 'task' || issue.value.state !== 'open') reject('remote_conflict', 'publication requires an open native issue')
    verifyAge(issue.value.fetchedAt)
    if (managed.requirementsDigest !== nativeRequirementsDigest(issue.value)) reject('stale_version', 'native Issue requirements changed before publication')
    if (managed.pullRequest) {
      const pr = await remote.refresh(managed.pullRequest)
      if (pr.kind !== 'pull_request' || pr.value.state !== 'open') reject('remote_conflict', 'publication requires an open associated pull request')
      const { value } = pr
      verifyAge(value.fetchedAt)
      if (!value.source || !value.target || value.source.repository.nativeId !== value.target.repository.nativeId ||
          value.source.repository.project !== input.project.project || value.source.ref !== input.taskRef ||
          value.target.ref !== input.targetRef || value.target.oid !== input.baseOid ||
          value.source.oid !== input.expectedRemoteHead && value.source.oid !== input.head) {
        reject('remote_conflict', 'associated pull request differs from the task branch or target publication basis')
      }
    }
    return issue.value
  }

  async function run(operationId: string, actor: ActorContext): Promise<void> {
    const snapshot = await deps.store.read(), op = own(snapshot.operations, operationId)
    if (!op || op.action?.kind !== 'publish_delivery' || !['branch', 'pull_request'].includes(op.target.kind) || op.taskId === undefined) reject('not_found', 'remote publication operation not found')
    authorizesPublication(actor, snapshot, op.taskId)
    const managed = own(snapshot.managedNativeTasks ?? {}, String(op.taskId))
    if (!managed) reject('not_found', 'managed native task not found')
    if (op.state === 'confirmed' || op.state === 'failed') return
    const prIntent = op.target.kind === 'pull_request' ? nativePrPublicationSchema.parse(op.action.payload) : null
    const prWriter = prIntent ? (await deps.backends.get(managed.issue.type)).pullRequestWriter : null
    if (prIntent && !prWriter) reject('capability_missing', 'remote repository does not expose supported PR publication')
    const current = new OperationJournal({ ...deps, actor })
    const executor: OperationExecutor = {
      async execute(claimed, signal) {
        const input = prIntent ? { ...prIntent, expectedRemoteHead: prIntent.head } : branchPublicationSchema.parse(claimed.action?.payload)
        try {
          const issue = await verifyProvider(managed, input)
          if (prIntent && !await publisher.verifyBasis(prIntent)) reject('stale_version', 'remote source or target branch moved before PR creation')
          const latest = await deps.store.read()
          const frozen = claimed.frozenRequest as { nativeRevision?: string; bindingDigest?: string } | undefined
          const currentBinding = own(latest.managedNativeTasks ?? {}, String(managed.taskId))
          if (frozen?.nativeRevision !== issue.revision || !currentBinding || frozen.bindingDigest !== digest(currentBinding) ||
              !operationIsCurrent(latest, claimed)) reject('stale_version', 'publication basis changed before sending the push')
        } catch {
          return { status: 'failed', evidence: { source: 'native', evidenceLevel: 'operator-attested', observedAt: deps.clock.now(), detail: 'Publication basis could not be revalidated before sending a write' } }
        }
        return prIntent ? prWriter!.publish(prIntent, signal) : publisher.execute(claimed, signal)
      },
      inspect: operation => prIntent ? prWriter!.inspect(prIntent) : publisher.inspect(operation),
    }
    await current.runOperation(operationId, executor)
  }

  async function prepare(snapshot: ProjectSnapshot, envelope: CommandEnvelope, actor: ActorContext, key: string, requestDigest: string): Promise<{ result: CommandResult; operationId: string }> {
    if (envelope.command.kind !== 'delivery.publish' && envelope.command.kind !== 'pull_request.publish') reject('invalid_request', 'expected remote publication')
    const publishPR = envelope.command.kind === 'pull_request.publish'
    const taskId = envelope.command.taskId, backend = snapshot.config.backend
    authorizesPublication(actor, snapshot, taskId)
    const managed = own(snapshot.managedNativeTasks ?? {}, String(taskId)), workflow = managed && own(snapshot.workflows, managed.taskKey)
    if (!managed || !workflow || backend.type === 'local') reject('not_found', 'managed remote task not found')
    const delivery = currentDelivery(workflow)
    if (!delivery || !envelope.expectedVersion || !sameStamp(envelope.expectedVersion, workflow.stamp)) reject('stale_version', 'publication requires the current frozen delivery stamp')
    const operations = publications(snapshot, managed)
    if (Object.values(snapshot.operations).some(op => op.taskId === managed.taskId &&
        (requiresReconciliation(op) || op.action?.kind === 'publish_delivery' && nonTerminal(op)))) {
      reject('operation_uncertain', 'resume the existing task operation before creating a new publication')
    }
    const input = branchPublicationSchema.parse({
      project: remoteProjectOf(backend), taskRef: 'refs/heads/' + delivery.branch, targetRef: delivery.targetRef, head: delivery.head,
      baseOid: delivery.baseOid, expectedRemoteHead: confirmedManagedBranchHead(snapshot, managed),
    })
    if (input.taskRef !== 'refs/heads/ov-taskflow-tasks/' + managed.taskKey || input.taskRef === input.targetRef) reject('invalid_request', 'frozen delivery branch is outside the managed task namespace')
    if (publishPR) {
      if (!(await deps.backends.get(backend.type)).pullRequestWriter) reject('capability_missing', 'remote repository does not expose supported PR publication')
      if (!managed.issue.nativeNumber || input.expectedRemoteHead !== input.head ||
          !operations.some(op => op.state === 'confirmed' && op.receipt?.status === 'confirmed' && stampMatches(op.stamp, workflow.stamp))) {
        reject('stale_version', 'PR publication requires a confirmed push of the current frozen delivery')
      }
    }
    const issue = await verifyProvider(managed, input)
    const now = deps.clock.now(), operationId = deps.ids.next('operation')
    const payload = publishPR ? nativePrPublicationSchema.parse({
      project: input.project, taskRef: input.taskRef, targetRef: input.targetRef, head: input.head, baseOid: input.baseOid,
      issueNumber: managed.issue.nativeNumber, existing: managed.pullRequest,
      title: ('Taskflow: ' + issue.title).slice(0, 240),
      marker: digest({ projectId: snapshot.project.projectId, taskKey: managed.taskKey, requestId: envelope.requestId }),
    }) : input
    const op: Operation = {
      operationId, requestId: envelope.requestId, requestDigest, taskId, taskKey: managed.taskKey, stamp: workflow.stamp,
      action: { actionId: 'publish-' + digest([managed.taskKey, envelope.requestId]), kind: 'publish_delivery', stamp: workflow.stamp, payload },
      target: { kind: publishPR ? 'pull_request' : 'branch', nativeRef: managed.issue, branchRef: input.taskRef },
      state: 'planned', attempts: 0, receipt: null, lease: null, completion: 'accepted', owner: actor.principalId, createdAt: now, updatedAt: now,
    }
    if (!operationIsCurrent(snapshot, op)) reject('stale_version', 'publication is blocked by its current workflow or configured base')
    op.frozenRequest = { nativeRevision: issue.revision, bindingDigest: digest(managed) }
    const result: CommandResult = {
      ok: true, data: { status: 'accepted', taskId, operationId },
      projection: {
        projectId: snapshot.project.projectId, taskId, taskVersion: workflow.stamp.taskVersion, configRevision: snapshot.project.configRevision,
        nativeState: issue.state, workflowPhase: workflow.phase, freshness: { source: 'remote', fetchedAt: issue.fetchedAt, stale: false },
        waitingFor: 'external', blockers: [], needsDecision: [], nextActions: [],
      },
    }
    return (await deps.store.transact(snapshot.tip, draft => {
      if (!operationIsCurrent(draft, op)) reject('stale_version', 'publication basis moved before admission')
      if (own(draft.operations, operationId)) reject('invalid_config', 'publication operation identity already exists')
      put(draft.operations, operationId, op)
      put(draft.requests, key, { requestId: envelope.requestId, digest: requestDigest, actorId: actor.principalId, taskId, operationId, result })
      return { result, operationId }
    })).value
  }
  return { prepare, run }
}
