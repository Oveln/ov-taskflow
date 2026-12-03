import { z } from 'zod'

import type { ActorContext, TaskId } from './model.ts'
import {
  acceptanceKindSchema,
  actionKindSchema,
  backendRefSchema,
  blockerSchema,
  branchNameSchema,
  branchRefSchema,
  contentHashSchema,
  counterSchema,
  decisionNeedSchema,
  evidenceLevelSchema,
  idSchema,
  jsonValueSchema,
  nativeTaskStateSchema,
  oidSchema,
  roleSchema,
  sessionRefSchema,
  signedCheckoutAttestationSchema,
  taskIdSchema,
  timestampSchema,
  taskKeySchema,
  versionStampSchema,
  waitingForSchema,
  workflowPhaseSchema,
} from './model.ts'
import type { BackendRegistry, GitProjectStore, RepositoryIdentity } from './backend.ts'
import { workflowPolicySchema } from './config.ts'

export const errorCodeSchema = z.enum([
  'invalid_request',
  'invalid_config',
  'stale_version',
  'remote_conflict',
  'operation_uncertain',
  'capability_missing',
  'service_unavailable',
  'needs_init',
  'authorization_required',
  'request_digest_mismatch',
  'not_found',
  'unsupported_command',
  'internal_error',
  'continuation_unavailable',
  'workspace_conflict',
  'workspace_dirty',
])
export type ErrorCode = z.infer<typeof errorCodeSchema>

export const commandErrorSchema = z.strictObject({
  code: errorCodeSchema,
  message: z.string().min(1),
  detail: jsonValueSchema.nullable(),
})
export type CommandError = z.infer<typeof commandErrorSchema>

export const actionSummarySchema = z.strictObject({
  actionId: idSchema,
  kind: actionKindSchema,
  label: z.string().min(1).nullable(),
})
export type ActionSummary = z.infer<typeof actionSummarySchema>

/** Freshness of the observed remote state; stale observations stay visible but never unlock gates. */
export const freshnessSchema = z.strictObject({
  source: z.enum(['local', 'remote', 'cache']),
  fetchedAt: timestampSchema.nullable(),
  stale: z.boolean(),
})
export type Freshness = z.infer<typeof freshnessSchema>

/** Bounded projection returned with every command and query result (design section 10). */
export const resultProjectionSchema = z.strictObject({
  projectId: idSchema.nullable(),
  taskId: taskIdSchema.nullable(),
  taskVersion: counterSchema.nullable(),
  configRevision: counterSchema.nullable(),
  nativeState: nativeTaskStateSchema.nullable(),
  workflowPhase: workflowPhaseSchema.nullable(),
  freshness: freshnessSchema,
  waitingFor: waitingForSchema,
  blockers: z.array(blockerSchema),
  needsDecision: z.array(decisionNeedSchema),
  nextActions: z.array(actionSummarySchema),
})
export type ResultProjection = z.infer<typeof resultProjectionSchema>

const commandResultBody = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), data: jsonValueSchema, projection: resultProjectionSchema }),
  z.strictObject({ ok: z.literal(false), error: commandErrorSchema, projection: resultProjectionSchema.nullable() }),
])

export const commandResultSchema = commandResultBody
export type CommandResult = z.infer<typeof commandResultSchema>
export const queryResultSchema = commandResultBody
export type QueryResult = z.infer<typeof queryResultSchema>

// ---------------------------------------------------------------------------
// Typed command payloads. Local names map 1:1 onto the public MCP tool names.
// ---------------------------------------------------------------------------

export const targetOverrideSchema = z.strictObject({
  targetRef: branchRefSchema,
  baseOid: oidSchema,
})
export type TargetOverride = z.infer<typeof targetOverrideSchema>

export const acceptancePlanInputSchema = z.strictObject({
  kind: acceptanceKindSchema,
  deliverableEvidence: z.string().min(1),
  demoCommand: z.string().min(1).nullable(),
  environment: z.string().min(1).nullable(),
  checklist: z.array(z.string().min(1)).min(1),
})
export type AcceptancePlanInput = z.infer<typeof acceptancePlanInputSchema>

/**
 * A policy override uses the project configuration policy schema itself, so reviewer / check
 * identifier uniqueness is validated by exactly one implementation (parseConfig and the commands
 * share it) instead of a second, weaker copy.
 */
export const policyInputSchema = workflowPolicySchema
export type PolicyInput = z.infer<typeof policyInputSchema>

export const reviewFindingInputSchema = z.strictObject({
  severity: z.enum(['blocking', 'major', 'minor']),
  summary: z.string().min(1),
  evidence: z.string().min(1).nullable(),
})
export type ReviewFindingInput = z.infer<typeof reviewFindingInputSchema>

export const reviewResolutionSchema = z.strictObject({
  findingId: idSchema,
  status: z.enum(['fixed', 'verified', 'dismissed']),
  note: z.string().min(1),
})
export type ReviewResolution = z.infer<typeof reviewResolutionSchema>

export const artifactInputSchema = z.strictObject({
  mediaType: idSchema,
  storageRef: idSchema,
  hash: contentHashSchema,
  bytes: z.number().int().nonnegative(),
})
export type ArtifactInput = z.infer<typeof artifactInputSchema>

const taskCreateCommand = z.strictObject({
  kind: z.literal('task.create'),
  title: z.string().min(1),
  body: z.string(),
  target: targetOverrideSchema.nullable(),
  acceptance: acceptancePlanInputSchema.nullable(),
  policy: policyInputSchema.nullable(),
})

const taskAdoptCommand = z.strictObject({
  kind: z.literal('task.adopt'),
  nativeRef: backendRefSchema,
  pullRequestRef: backendRefSchema.nullable(),
  target: targetOverrideSchema.nullable(),
  acceptance: acceptancePlanInputSchema.nullable(),
  policy: policyInputSchema.nullable(),
})

const taskUpdateCommand = z.strictObject({
  kind: z.literal('task.update'),
  taskId: taskIdSchema,
  title: z.string().min(1).nullable(),
  body: z.string().nullable(),
  acceptance: acceptancePlanInputSchema.nullable(),
  policy: policyInputSchema.nullable(),
  target: targetOverrideSchema.nullable(),
})

const feedbackCommand = z.strictObject({
  kind: z.literal('feedback'),
  taskId: taskIdSchema,
  sourceRef: idSchema,
  rawText: z.string().min(1),
  targetRole: roleSchema,
})

export const assignmentActionSchema = z.enum(['prepare', 'bind_session', 'ack', 'start', 'resume', 'fail', 'cancel'])
export type AssignmentAction = z.infer<typeof assignmentActionSchema>

/**
 * prepare generates the assignment and operation identity; a caller never chooses it.
 * ack/start/resume/fail carry the assignment identity and are authorized from the persisted
 * assignment + verified capability, not from the caller-supplied role/session strings here.
 */
const assignmentTransitionCommand = z
  .strictObject({
    kind: z.literal('assignment.transition'),
    action: assignmentActionSchema,
    taskId: taskIdSchema,
    assignmentId: idSchema.nullable(),
    reviewerId: idSchema.nullable(),
    role: roleSchema,
    sessionRef: sessionRefSchema.nullable(),
    reason: z.string().min(1).nullable(),
  })
  .superRefine((value, ctx) => {
    if (value.action === 'prepare' && value.assignmentId !== null) {
      ctx.addIssue({ code: 'custom', message: 'prepare generates the assignmentId; callers must not supply one', path: ['assignmentId'] })
    }
    if (value.action !== 'prepare' && value.assignmentId === null) {
      ctx.addIssue({ code: 'custom', message: 'assignment.transition requires the assignmentId except when preparing', path: ['assignmentId'] })
    }
  })

const designSubmitCommand = z.strictObject({
  kind: z.literal('design.submit'),
  taskId: taskIdSchema,
  revisionId: idSchema.optional(),
  designHash: contentHashSchema.optional(),
  content: z.string().min(1),
  evidenceLevel: evidenceLevelSchema,
})

const deliverySubmitCommand = z.strictObject({
  kind: z.literal('delivery.submit'),
  taskId: taskIdSchema,
  revisionId: idSchema.optional(),
  branch: branchNameSchema.optional(),
  head: oidSchema.optional(),
  baseOid: oidSchema.optional(),
  targetRef: branchRefSchema.optional(),
  fixes: z.array(z.strictObject({ findingId: idSchema, summary: z.string().min(1) })),
})

const reviewSubmitCommand = z.strictObject({
  kind: z.literal('review.submit'),
  taskId: taskIdSchema,
  revisionId: idSchema,
  verdict: z.enum(['approve', 'request_changes']),
  findings: z.array(reviewFindingInputSchema),
  resolutions: z.array(reviewResolutionSchema),
  evidenceLevel: evidenceLevelSchema,
})

const acceptanceSubmitCommand = z.strictObject({
  kind: z.literal('acceptance.submit'),
  taskId: taskIdSchema,
  planId: idSchema,
  revisionId: idSchema,
  head: oidSchema,
  workspaceId: idSchema,
  artifacts: z.array(artifactInputSchema),
  addressOrCommand: z.string().min(1),
  hostJobRef: idSchema.nullable(),
  state: z.enum(['running', 'stopped', 'failed']),
  evidenceLevel: evidenceLevelSchema,
})

const decisionRecordCommand = z.strictObject({
  kind: z.literal('decision.record'),
  taskId: taskIdSchema,
  requestId: idSchema,
  targetWorktreeId: contentHashSchema.optional(),
  nativeMergeTargetHash: contentHashSchema.optional(),
  verdict: z.enum(['approved', 'rejected']),
  evidence: z.string().min(1),
  evidenceLevel: evidenceLevelSchema,
})

const mergePrepareCommand = z.strictObject({ kind: z.literal('merge.prepare'), taskId: taskIdSchema })
const deliveryPublishCommand = z.strictObject({ kind: z.literal('delivery.publish'), taskId: taskIdSchema })
const pullRequestPublishCommand = z.strictObject({ kind: z.literal('pull_request.publish'), taskId: taskIdSchema })
const taskSyncCommand = z.strictObject({ kind: z.literal('task.sync'), taskId: taskIdSchema })
const mergeRunCommand = z.strictObject({ kind: z.literal('merge.run'), taskId: taskIdSchema, decisionRequestId: idSchema })

const checkRunCommand = z.strictObject({
  kind: z.literal('check.run'),
  taskId: taskIdSchema,
  revisionId: idSchema,
  planId: idSchema,
  checkId: idSchema.nullable(),
  attemptId: idSchema.nullable(),
})
const checkSyncCommand = z.strictObject({
  kind: z.literal('check.sync'),
  taskId: taskIdSchema,
  revisionId: idSchema,
  planId: idSchema,
  checkId: idSchema,
  attestation: signedCheckoutAttestationSchema.nullable(),
})

const controlCommand = z.strictObject({
  kind: z.literal('control'),
  taskId: taskIdSchema,
  action: z.enum(['pause', 'resume', 'request_close']),
  reason: z.string().min(1),
})

const advanceCommand = z.strictObject({
  kind: z.literal('advance'),
  taskId: taskIdSchema,
})

export const commandSchema = z
  .discriminatedUnion('kind', [
    taskCreateCommand,
    taskAdoptCommand,
    taskSyncCommand,
    taskUpdateCommand,
    feedbackCommand,
    assignmentTransitionCommand,
    designSubmitCommand,
    deliverySubmitCommand,
    deliveryPublishCommand,
    pullRequestPublishCommand,
    reviewSubmitCommand,
    acceptanceSubmitCommand,
    mergePrepareCommand,
    mergeRunCommand,
    decisionRecordCommand,
    checkRunCommand,
    checkSyncCommand,
    controlCommand,
    advanceCommand,
  ])
  .superRefine((value, ctx) => {
    if (value.kind !== 'task.update') return
    const fields = [value.title, value.body, value.acceptance, value.policy, value.target]
    if (fields.every((field) => field === null)) {
      ctx.addIssue({ code: 'custom', message: 'task.update requires at least one changed field' })
    }
  })
export type Command = z.infer<typeof commandSchema>
export type CommandKind = Command['kind']

/** Commands that create a brand-new task have no prior version to compare against. */
const COMMANDS_WITHOUT_EXPECTED_VERSION: ReadonlySet<CommandKind> = new Set(['task.create', 'task.adopt'])

export const commandEnvelopeSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    requestId: idSchema,
    expectedVersion: versionStampSchema.nullable(),
    command: commandSchema,
  })
  .superRefine((value, ctx) => {
    if (!COMMANDS_WITHOUT_EXPECTED_VERSION.has(value.command.kind) && value.expectedVersion === null) {
      ctx.addIssue({
        code: 'custom',
        message: `command '${value.command.kind}' requires expectedVersion; retries must present the version they were computed against`,
        path: ['expectedVersion'],
      })
    }
  })
export type CommandEnvelope = z.infer<typeof commandEnvelopeSchema>

/** Validate a command envelope from any transport; a missing requestId or expectedVersion is refused. */
export function parseCommand(value: unknown): CommandEnvelope {
  return commandEnvelopeSchema.parse(value)
}

// ---------------------------------------------------------------------------
// Read-only queries never claim actions or change native state.
// ---------------------------------------------------------------------------

export const querySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('discover'), state: z.enum(['all', 'open', 'closed']), cursor: idSchema.nullable(), limit: z.number().int().min(1).max(100) }),
  z.strictObject({ kind: z.literal('tasks'), cursor: idSchema.nullable(), limit: z.number().int().min(1).max(100) }),
  z.strictObject({ kind: z.literal('evidence'), taskId: taskIdSchema, section: z.enum(['designs', 'decisions', 'deliveries', 'reviews', 'findings', 'checks', 'acceptance']), cursor: idSchema.nullable(), limit: z.number().int().min(1).max(100) }),
  z.strictObject({ kind: z.literal('operation'), taskId: taskIdSchema, operationId: idSchema }),
  z.strictObject({ kind: z.literal('status'), taskId: taskIdSchema, cursor: idSchema.nullable(), limit: z.number().int().min(1).max(100) }),
  z.strictObject({ kind: z.literal('context'), taskId: taskIdSchema, assignmentId: idSchema }),
  z.strictObject({ kind: z.literal('diff'), taskId: taskIdSchema, revisionId: idSchema.nullable(), cursor: idSchema.nullable(), limit: z.number().int().min(1).max(100) }),
  z.strictObject({ kind: z.literal('events'), taskId: taskIdSchema, cursor: idSchema.nullable(), limit: z.number().int().min(1).max(100) }),
  z.strictObject({ kind: z.literal('artifacts'), taskId: taskIdSchema, cursor: idSchema.nullable(), limit: z.number().int().min(1).max(100) }),
])
export type Query = z.infer<typeof querySchema>
export type QueryKind = Query['kind']

export const progressSchema = z.strictObject({
  taskId: taskIdSchema,
  taskVersion: counterSchema,
  workflowPhase: workflowPhaseSchema,
  waitingFor: waitingForSchema,
  blockers: z.array(blockerSchema),
  needsDecision: z.array(decisionNeedSchema),
  nextActions: z.array(actionSummarySchema),
})
export type Progress = z.infer<typeof progressSchema>

export interface Clock {
  now(): string
}

export interface IdSource {
  next(prefix: string): string
}

/** Bearer-secret entropy is injected too: business code never reads ambient randomness. */
export interface SecretSource {
  nextSecret(): string
}

/**
 * Application ports are transport agnostic and DSH free. Workspace and executor ports are owned by
 * B1 / B3; until then they stay opaque generics so this package does not invent their contracts.
 */
export interface ApplicationDeps<TWorkspace = unknown, TExecutor = unknown> {
  branchPublisher?: import('./backend.ts').BranchPublicationExecutor
  store: GitProjectStore
  backends: BackendRegistry
  workspace: TWorkspace
  executor: TExecutor
  repository?: RepositoryIdentity
  clock: Clock
  ids: IdSource
}

/** Frozen check identity; commands never supply argv, process references or trusted results. */
export const checkActionSchema = z.strictObject({
  actionId: idSchema, kind: z.literal('run_checks'), stamp: versionStampSchema,
  payload: z.strictObject({ taskId: taskIdSchema, planId: idSchema, checkId: idSchema.nullable() }),
})
export type CheckAction = z.infer<typeof checkActionSchema>

/** Portable workspace intent. Machine paths exist only in the verified local DTO / local registry. */
export const workspaceRoleSchema = roleSchema.exclude(['coordinator'])
export const workspaceActionSchema = z.strictObject({
  actionId: idSchema,
  kind: z.literal('prepare_workspace'),
  stamp: versionStampSchema,
  payload: z.strictObject({ workspaceId: idSchema, taskId: taskIdSchema, taskKey: taskKeySchema, role: workspaceRoleSchema }),
})
export type WorkspaceAction = z.infer<typeof workspaceActionSchema>
export const verifiedWorkspaceSchema = z.strictObject({
  workspaceId: idSchema, taskId: taskIdSchema, taskKey: taskKeySchema, role: workspaceRoleSchema,
  cwd: z.string().min(1), commonDir: z.string().min(1), branch: branchNameSchema.nullable(),
  head: oidSchema, stamp: versionStampSchema,
})
export type VerifiedWorkspace = z.infer<typeof verifiedWorkspaceSchema>
export const attachWorkspaceSchema = z.strictObject({ action: workspaceActionSchema, cwd: z.string().min(1) })
export type AttachWorkspace = z.infer<typeof attachWorkspaceSchema>
export interface WorkspacePort {
  ensure(action: WorkspaceAction): Promise<VerifiedWorkspace>
  verify(workspaceId: string, stamp: z.infer<typeof versionStampSchema>): Promise<VerifiedWorkspace>
  attach(input: AttachWorkspace, actor: ActorContext): Promise<VerifiedWorkspace>
}

export interface Application {
  execute(envelope: CommandEnvelope, actor: ActorContext): Promise<CommandResult>
  query(query: Query, actor: ActorContext): Promise<QueryResult>
  advance(taskId: TaskId, actor: ActorContext): Promise<Progress>
}
