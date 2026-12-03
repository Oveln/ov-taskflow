import type { ManagedNativeTask, ProjectSnapshot } from '../contracts/backend.ts'
import { nativeIssueCreationSchema, nativeIssueUpdateSchema } from '../contracts/backend.ts'
import type { ApplicationDeps, CommandEnvelope, CommandResult } from '../contracts/commands.ts'
import { commandResultSchema } from '../contracts/commands.ts'
import type { ActorContext, ExternalOutcome, NativeTask, Operation } from '../contracts/model.ts'
import { RemoteHttpError } from '../backends/remote/http.ts'
import { REMOTE_STALE_AFTER_MS } from '../backends/remote/sync.ts'
import { requiresReconciliation } from '../domain/operation.ts'
import { digest, own, put, reject } from '../domain/review.ts'
import { OperationJournal, operationIsCurrent, sameStamp } from '../engine/operations.ts'
import { applyNativeRequirements, nativeRequirementsDigest } from './native-workflow.ts'

function updateBody(snapshot: ProjectSnapshot, managed: ManagedNativeTask, issue: NativeTask, requested: string): string {
  const body = requested.replace(/\r\n?/g, '\n')
  const created = Object.values(snapshot.operations).find(op => op.action?.kind === 'create_native_issue' &&
    op.taskId === managed.taskId && op.state === 'confirmed' && digest(op.target.nativeRef) === digest(issue.ref))
  if (!created) return body
  const marker = '<!-- ov-taskflow-issue:' + nativeIssueCreationSchema.parse(created.action?.payload).marker + ' -->'
  if (!issue.body.split(/\r?\n/, 1).includes(marker) || body === marker || body.startsWith(marker + '\n')) return body
  return body ? marker + '\n\n' + body : marker
}

export async function updateNativeIssue(
  deps: ApplicationDeps, snapshot: ProjectSnapshot, envelope: CommandEnvelope, actor: ActorContext,
  key: string, requestDigest: string,
): Promise<CommandResult> {
  const command = envelope.command, backendType = snapshot.config.backend.type
  if (command.kind !== 'task.update' || backendType === 'local') reject('invalid_request', 'expected a managed Issue update')
  if (actor.role !== 'coordinator' || !actor.scopes.some(scope =>
    scope === '*' || scope === 'project:' + snapshot.project.projectId || scope === 'task:' + command.taskId)) {
    reject('authorization_required', 'Issue update requires coordinator task or project scope')
  }
  const managed = own(snapshot.managedNativeTasks ?? {}, String(command.taskId))
  const workflow = managed && own(snapshot.workflows, managed.taskKey)
  if (!managed || !workflow) reject('not_found', 'managed native Issue not found')
  const prior = own(snapshot.requests, key)
  let operation = prior && own(snapshot.operations, prior.operationId)
  if (prior && operation?.action?.kind !== 'update_native_issue') reject('invalid_config', 'Issue update request has no matching operation')
  if (operation?.state === 'confirmed') return commandResultSchema.parse(prior!.result)
  const operationId = operation?.operationId ?? deps.ids.next('operation')
  const failedResponse = (saved: unknown): CommandResult => {
    const accepted = commandResultSchema.parse(saved)
    if (!accepted.ok) reject('invalid_config', 'Issue update has no successful admission receipt')
    return { ok: true,
      data: { status: 'failed', changed: false, operationId, taskId: managed.taskId, stamp: operation!.stamp, guard: 'refresh-only' },
      projection: { ...accepted.projection, waitingFor: 'none' } }
  }
  const response = (draft: ProjectSnapshot, status: ExternalOutcome['status'], issue?: NativeTask, changed?: boolean): CommandResult => {
    const current = own(draft.workflows, managed.taskKey)!
    return {
      ok: true, data: { status, changed: changed ?? false, operationId, taskId: managed.taskId, stamp: current.stamp, guard: 'refresh-only' },
      projection: {
        projectId: draft.project.projectId, taskId: managed.taskId, taskVersion: current.stamp.taskVersion,
        configRevision: draft.project.configRevision, nativeState: issue?.state ?? null, workflowPhase: current.phase,
        freshness: { source: 'remote', fetchedAt: issue?.fetchedAt ?? null, stale: false },
        waitingFor: status === 'uncertain' ? 'operation_uncertain' : status === 'pending' ? 'external' : current.waitingFor,
        blockers: current.blockers, needsDecision: [], nextActions: [],
      },
    }
  }
  if (operation?.state === 'failed') return failedResponse(prior!.result)
  const backend = await deps.backends.get(backendType), editor = backend.issueEditor
  if (!editor || backend.capabilities().guards.taskUpdate !== 'refresh-only') reject('capability_missing', 'provider Issue editing is unavailable')
  const read = async (): Promise<NativeTask> => {
    const issue = await backend.getTask(managed.issue)
    const age = Date.parse(deps.clock.now()) - Date.parse(issue.fetchedAt)
    if (!(age >= 0 && age <= REMOTE_STALE_AFTER_MS) || digest(issue.ref) !== digest(managed.issue) || issue.state !== 'open') {
      reject('remote_conflict', 'Issue update requires a fresh observation of the same open Issue')
    }
    return issue
  }
  if (!operation) {
    if (command.acceptance !== null || command.policy !== null || command.target !== null) reject('capability_missing', 'native Issue update only edits title and body')
    if (command.title === null && command.body === null) reject('invalid_request', 'Issue update requires title or body')
    if (!envelope.expectedVersion || !sameStamp(envelope.expectedVersion, workflow.stamp)) reject('stale_version', 'Issue update requires the current task stamp')
    if (Object.values(snapshot.operations).some(op => op.taskId === managed.taskId && requiresReconciliation(op))) reject('operation_uncertain', 'reconcile the existing task effect before updating the native Issue')
    const issue = await read()
    if (nativeRequirementsDigest(issue) !== managed.requirementsDigest) reject('stale_version', 'synchronize changed native requirements before updating the Issue')
    const title = command.title?.trim(), body = command.body === null ? undefined : updateBody(snapshot, managed, issue, command.body)
    const fields = { ...(title === undefined ? {} : { title }), ...(body === undefined ? {} : { body }) }
    const intent = nativeIssueUpdateSchema.safeParse({ ref: issue.ref, revision: issue.revision, bindingDigest: digest(managed),
      desiredDigest: nativeRequirementsDigest({ title: title ?? issue.title, body: body ?? issue.body }), fields })
    if (!intent.success) reject('invalid_request', 'Issue update title or body exceeds the supported provider contract')
    const now = deps.clock.now(), stamp = workflow.stamp
    const planned: Operation = {
      operationId, requestId: envelope.requestId, requestDigest, taskId: managed.taskId, taskKey: managed.taskKey, stamp,
      action: { actionId: operationId, kind: 'update_native_issue', stamp, payload: intent.data },
      target: { kind: 'task', nativeRef: managed.issue, branchRef: null }, state: 'planned', attempts: 0, receipt: null, lease: null,
      completion: 'accepted', owner: actor.principalId, createdAt: now, updatedAt: now,
    }
    await deps.store.transact(snapshot.tip, draft => {
      if (!operationIsCurrent(draft, planned)) reject('stale_version', 'Issue update basis moved before admission')
      put(draft.operations, operationId, planned)
      put(draft.requests, key, { requestId: envelope.requestId, digest: requestDigest, actorId: actor.principalId,
        taskId: managed.taskId, operationId, result: response(draft, 'pending', issue) })
    })
    operation = planned
  }

  const intent = nativeIssueUpdateSchema.parse(operation.action?.payload)
  let observed: NativeTask | undefined
  const receipt = (status: ExternalOutcome['status'], detail: string): ExternalOutcome => ({
    status, evidence: { source: 'native', nativeRef: intent.ref, evidenceLevel: 'operator-attested', observedAt: deps.clock.now(), detail },
  })
  const verify = async (): Promise<ExternalOutcome> => {
    const issue = await read().catch(() => null)
    if (!issue || nativeRequirementsDigest(issue) !== intent.desiredDigest) return receipt('uncertain', 'The provider does not verify the frozen Issue fields')
    observed = issue
    return receipt('confirmed', 'The provider verifies the desired Issue fields and unchanged companion field')
  }
  const journal = new OperationJournal({ ...deps, actor }, draft => {
    if (!observed) reject('remote_conflict', 'confirmed Issue update lacks a fresh observation')
    const binding = own(draft.managedNativeTasks ?? {}, String(managed.taskId))!
    const current = own(draft.workflows, binding.taskKey)!
    const changed = applyNativeRequirements(deps, draft, binding, current, observed, envelope.requestId)
    own(draft.requests, key)!.result = response(draft, 'confirmed', observed, changed)
  })
  const outcome = await journal.runOperation(operationId, {
    async execute(claimed, signal) {
      const issue = await read().catch(() => null)
      if (!issue || signal?.aborted || issue.revision !== intent.revision ||
          !operationIsCurrent(await deps.store.read(), claimed)) return receipt('failed', 'Issue revision or ledger basis changed before PATCH')
      if (nativeRequirementsDigest(issue) === intent.desiredDigest) { observed = issue; return receipt('confirmed', 'Issue already has the desired fields') }
      try { await editor.patch(intent.ref, intent.fields, signal) }
      catch (error) {
        if (error instanceof RemoteHttpError && error.outcome === 'refused' && [400, 401, 403, 404, 409, 422].includes(error.status ?? 0)) {
          return receipt('failed', 'Provider refused the Issue update')
        }
        return receipt('uncertain', 'Issue update may have applied; inspect its fields before any further write')
      }
      return verify()
    },
    inspect: verify,
  })
  const latest = await deps.store.read()
  const saved = own(latest.requests, key)!.result
  const state = own(latest.operations, operationId)?.state
  if (state === 'confirmed') return commandResultSchema.parse(saved)
  if (state === 'failed') return failedResponse(saved)
  return response(latest, outcome.status)
}
