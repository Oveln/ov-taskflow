import type { NativeIssueCreationResult, ProjectSnapshot } from '../contracts/backend.ts'
import { nativeIssueCreationSchema } from '../contracts/backend.ts'
import type { ApplicationDeps, CommandEnvelope, CommandResult } from '../contracts/commands.ts'
import { acceptancePlanInputSchema, commandResultSchema } from '../contracts/commands.ts'
import { remoteProjectOf } from '../contracts/config.ts'
import type { ActorContext, NativeTask, Operation } from '../contracts/model.ts'
import { nonTerminal } from '../domain/operation.ts'
import { digest, own, put, reject } from '../domain/review.ts'
import { OperationJournal, operationIsCurrent } from '../engine/operations.ts'
import { nativeRegistrationResult, registerNativeTask } from './adoption.ts'
import type { InitializeWorkflow } from './adoption.ts'

export const issueCreationOperationId = (requestKey: string): string => 'native-issue-' + requestKey

export async function createNativeIssue(
  deps: ApplicationDeps, snapshot: ProjectSnapshot, envelope: CommandEnvelope, actor: ActorContext,
  requestKey: string, requestDigest: string, initializeWorkflow: InitializeWorkflow,
): Promise<CommandResult> {
  const command = envelope.command, config = snapshot.config.backend
  if (command.kind !== 'task.create' || config.type === 'local') reject('invalid_request', 'expected remote Issue creation')
  const operationId = issueCreationOperationId(requestKey)
  const unregistered = (status: 'failed' | 'pending' | 'uncertain' | 'confirmed'): CommandResult => ({
    ok: true, data: { operationId, status },
    projection: { projectId: snapshot.project.projectId, taskId: null, taskVersion: null, configRevision: snapshot.project.configRevision,
      nativeState: null, workflowPhase: null, freshness: { source: 'remote', fetchedAt: null, stale: false },
      waitingFor: status === 'uncertain' ? 'operation_uncertain' : status === 'pending' ? 'external' : 'none',
      blockers: [], needsDecision: [], nextActions: [] },
  })
  let operation = own(snapshot.operations, operationId)
  if (operation && (operation.requestDigest !== requestDigest || operation.owner !== actor.principalId)) {
    reject('request_digest_mismatch', 'requestId already belongs to different input or actor')
  }
  if (operation?.state === 'failed') return unregistered('failed')
  const writer = (await deps.backends.get(config.type)).issueWriter
  if (!writer) reject('capability_missing', 'provider Issue creation is unavailable')
  if (!operation) {
    if (command.policy !== null) reject('capability_missing', 'task.create policy overrides are unavailable')
    if (envelope.expectedVersion !== null) reject('invalid_request', 'new Issue has no expected task version')
    const target = snapshot.repository
    if (command.target && (command.target.targetRef !== target.targetRef || command.target.baseOid !== target.baseOid)) {
      reject('stale_version', 'Issue creation target differs from the configured Git base')
    }
    const input = nativeIssueCreationSchema.safeParse({
      project: remoteProjectOf(config), title: command.title, body: command.body.replace(/\r\n?/g, '\n'),
      marker: digest([snapshot.project.projectId, envelope.requestId]),
    })
    if (!input.success) reject('invalid_request', 'Issue title or body exceeds the supported provider contract')
    if (Object.values(snapshot.operations).some(op => {
      if (op.action?.kind !== 'create_native_issue' || !nonTerminal(op)) return false
      const candidate = nativeIssueCreationSchema.safeParse(op.action.payload)
      return candidate.success && candidate.data.title === input.data.title && candidate.data.body === input.data.body
    })) reject('operation_uncertain', 'resume the existing Issue creation before submitting the same content')
    const now = deps.clock.now()
    const stamp = { ...target, taskVersion: 1, requirementsVersion: 1, feedbackVersion: 0,
      configRevision: snapshot.project.configRevision, designHash: null, revisionId: null, head: null }
    const planned: Operation = {
      operationId, requestId: envelope.requestId, requestDigest, stamp, owner: actor.principalId,
      action: { actionId: operationId, kind: 'create_native_issue', stamp, payload: input.data },
      frozenRequest: command.acceptance, target: { kind: 'task', nativeRef: null, branchRef: null },
      state: 'planned', attempts: 0, receipt: null, lease: null, completion: 'accepted', createdAt: now, updatedAt: now,
    }
    await deps.store.transact(snapshot.tip, draft => {
      if (!operationIsCurrent(draft, planned)) reject('stale_version', 'Issue creation basis moved before admission')
      put(draft.operations, operationId, planned)
    })
    operation = planned
  }

  const intent = nativeIssueCreationSchema.parse(operation.action?.payload)
  let observedIssue: NativeTask | null = null
  const capture = async (result: Promise<NativeIssueCreationResult>) => {
    const { issue, outcome } = await result
    observedIssue = issue
    return outcome
  }
  const journal = new OperationJournal({ ...deps, actor }, (draft, op, outcome) => {
    const issue = observedIssue
    if (!issue || digest(issue.ref) !== digest(outcome.evidence.nativeRef ?? null)) reject('remote_conflict', 'Issue creation receipt is missing its verified native identity')
    if (Object.values(draft.managedNativeTasks ?? {}).some(task =>
      task.issue.nativeId === issue.ref.nativeId || task.issue.nativeNumber === issue.ref.nativeNumber)) {
      reject('remote_conflict', 'newly created native Issue is already managed')
    }
    const now = deps.clock.now()
    const target = { targetRef: op.stamp.targetRef!, baseOid: op.stamp.baseOid! }
    const acceptance = acceptancePlanInputSchema.nullable().parse(op.frozenRequest)
    const managed = registerNativeTask(draft, issue, null, target, acceptance, now, deps.ids, initializeWorkflow)
    Object.assign(op, { taskId: managed.taskId, taskKey: managed.taskKey, target: { ...op.target, nativeRef: issue.ref } })
    const response = nativeRegistrationResult(draft, managed, issue, false, operationId)
    put(draft.requests, requestKey, {
      requestId: envelope.requestId, digest: requestDigest, actorId: actor.principalId, taskId: managed.taskId, operationId, result: response,
    })
    const eventId = deps.ids.next('event')
    put(draft.events, eventId, { eventId, taskKey: managed.taskKey, type: 'task.created', revisionId: null, at: now, payload: { operationId } })
  })
  const outcome = await journal.runOperation(operationId, {
    execute: async (claimed, signal) => {
      if (!operationIsCurrent(await deps.store.read(), claimed)) {
        return { status: 'failed', evidence: { source: 'operator', detail: 'Issue creation basis moved before the write', evidenceLevel: 'operator-attested', observedAt: deps.clock.now() } }
      }
      return capture(writer.create(intent, signal))
    },
    inspect: () => capture(writer.inspect(intent)),
  })
  const receipt = own((await deps.store.read()).requests, requestKey)
  if (outcome.status === 'confirmed' && !receipt) reject('invalid_config', 'native Issue creation is confirmed without a registration receipt')
  return receipt ? commandResultSchema.parse(receipt.result) : unregistered(outcome.status)
}
