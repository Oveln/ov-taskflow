import { z } from 'zod'

import type { BackendRef, BackendType, ExternalOutcome, NativeCheck, NativePullRequest, NativeTask, Oid, Operation, RemoteCheckRequirement } from './model.ts'
import {
  backendRefSchema,
  backendTypeSchema,
  branchRefSchema,
  contentHashSchema,
  entityChangeSchema,
  idSchema,
  jsonValueSchema,
  localPullRequestSchema,
  nativeBranchTipSchema,
  nativeMergeTargetSchema,
  oidSchema,
  operationSchema,
  projectRecordSchema,
  taskKeySchema,
  taskIdSchema,
  timestampSchema,
  targetBindingSchema,
  taskSchema,
  workflowStateSchema,
  workflowEventSchema,
} from './model.ts'
import { projectConfigSchema } from './config.ts'

export const projectTargetSchema = z.strictObject({
  type: backendTypeSchema,
  instance: idSchema,
  project: idSchema,
})
export type ProjectTarget = z.infer<typeof projectTargetSchema>

export const nativeIssueCreationSchema = z.strictObject({
  project: projectTargetSchema,
  title: z.string().trim().min(1).max(240).refine(value => !/[\r\n]/.test(value)),
  body: z.string().max(60_000),
  marker: contentHashSchema,
})
export type NativeIssueCreation = z.infer<typeof nativeIssueCreationSchema>
export interface NativeIssueCreationResult {
  outcome: ExternalOutcome
  issue: NativeTask | null
}
export interface NativeIssueWriter {
  create(input: NativeIssueCreation, signal?: AbortSignal): Promise<NativeIssueCreationResult>
  inspect(input: NativeIssueCreation): Promise<NativeIssueCreationResult>
}

export const nativeIssueUpdateSchema = z.strictObject({
  ref: backendRefSchema, revision: idSchema, bindingDigest: contentHashSchema, desiredDigest: contentHashSchema,
  fields: z.strictObject({
    title: z.string().trim().min(1).max(240).refine(value => !/[\r\n]/.test(value)).optional(),
    body: z.string().max(60_100).optional(),
  }).refine(fields => fields.title !== undefined || fields.body !== undefined),
})
export interface NativeIssueEditor {
  patch(ref: BackendRef, fields: z.infer<typeof nativeIssueUpdateSchema>['fields'], signal?: AbortSignal): Promise<void>
}

export const nativePrPublicationSchema = z.strictObject({
  project: projectTargetSchema,
  issueNumber: z.number().int().positive(),
  taskRef: branchRefSchema,
  targetRef: branchRefSchema,
  head: oidSchema,
  baseOid: oidSchema,
  marker: contentHashSchema,
  title: z.string().min(1).max(240),
  existing: backendRefSchema.nullable(),
})
export type NativePrPublication = z.infer<typeof nativePrPublicationSchema>
export interface NativePullRequestWriter {
  publish(input: NativePrPublication, signal?: AbortSignal): Promise<ExternalOutcome>
  inspect(input: NativePrPublication): Promise<ExternalOutcome>
}

export const nativePrMergeSchema = nativeMergeTargetSchema.omit({ targetGuard: true }).extend({
  marker: contentHashSchema,
})
export type NativePrMerge = z.infer<typeof nativePrMergeSchema>
export interface NativePullRequestMerger {
  execute(input: NativePrMerge, signal?: AbortSignal): Promise<ExternalOutcome>
  inspect(input: NativePrMerge): Promise<ExternalOutcome>
}

/** Capabilities a backend actually proved; a missing capability must fail, never degrade silently. */
export const backendCapabilitiesSchema = z.strictObject({
  taskQuery: z.boolean(),
  taskMutation: z.boolean(),
  pullRequestQuery: z.boolean(),
  pullRequestPublication: z.boolean(),
  reviewQuery: z.boolean(),
  checksQuery: z.boolean(),
  conditionalUpdate: z.boolean(),
  expectedHeadMerge: z.boolean(),
  markerReconcile: z.boolean(),
  /** Guarantees are operation-specific. A read ETag never implies a supported write condition. */
  guards: z.strictObject({
    taskUpdate: z.enum(['atomic-version', 'refresh-only', 'unsupported']),
    taskClose: z.enum(['atomic-version', 'refresh-only', 'unsupported']),
    pullRequestUpdate: z.enum(['atomic-version', 'refresh-only', 'unsupported']),
    mergeHead: z.boolean(),
    mergeTarget: z.boolean(),
  }),
})
export type BackendCapabilities = z.infer<typeof backendCapabilitiesSchema>

export const nativeQuerySchema = z.strictObject({
  project: projectTargetSchema,
  state: z.enum(['open', 'closed', 'all']),
  cursor: idSchema.nullable(),
  limit: z.number().int().min(1).max(100),
})
export type NativeQuery = z.infer<typeof nativeQuerySchema>

export interface Page<T> {
  items: T[]
  cursor: string | null
  hasMore: boolean
}

export function pageSchema<T extends z.ZodType>(item: T) {
  return z.strictObject({
    items: z.array(item),
    cursor: idSchema.nullable(),
    hasMore: z.boolean(),
  })
}

export const backendMutationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('task.create'),
    target: projectTargetSchema,
    title: z.string().min(1),
    body: z.string(),
  }),
  z.strictObject({
    kind: z.literal('task.update'),
    ref: backendRefSchema,
    title: z.string().min(1).nullable(),
    body: z.string().nullable(),
  }),
  z.strictObject({
    kind: z.literal('task.close'),
    ref: backendRefSchema,
    reason: z.string().min(1).nullable(),
  }),
  z.strictObject({
    kind: z.literal('pull_request.create'),
    target: projectTargetSchema,
    title: z.string().min(1),
    body: z.string(),
    source: nativeBranchTipSchema,
    targetBranch: nativeBranchTipSchema,
  }),
  z.strictObject({
    kind: z.literal('pull_request.update'),
    ref: backendRefSchema,
    title: z.string().min(1).nullable(),
    body: z.string().nullable(),
  }),
  z.strictObject({
    kind: z.literal('pull_request.merge'),
    ref: backendRefSchema,
    source: nativeBranchTipSchema,
    targetBranch: nativeBranchTipSchema,
    method: z.enum(['merge', 'squash', 'rebase']),
  }),
  z.strictObject({
    kind: z.literal('comment.create'),
    ref: backendRefSchema,
    body: z.string().min(1),
  }),
]).superRefine((value, ctx) => {
  if (value.kind !== 'pull_request.create' && value.kind !== 'pull_request.merge') return
  const target = value.targetBranch.repository, source = value.source.repository
  const configured = value.kind === 'pull_request.create' ? value.target : value.ref
  if (source.type !== target.type || source.instance !== target.instance || configured.type !== target.type || configured.instance !== target.instance || configured.project !== target.project || value.kind === 'pull_request.merge' && value.ref.objectType !== 'pr') {
    ctx.addIssue({ code: 'custom', path: ['targetBranch'], message: 'PR source and target must belong to the configured native platform and target repository' })
  }
})
export type BackendMutation = z.infer<typeof backendMutationSchema>

/** Versions the mutation was planned against; a stale basis must be re-read, not overwritten. */
export const backendBasisSchema = z.strictObject({
  ref: backendRefSchema.nullable(),
  expectedRevision: idSchema.nullable(),
  expectedHead: oidSchema.nullable(),
  /** Only an adapter-proven conditional-write mechanism may consume this token. */
  writeCondition: z.strictObject({ kind: z.literal('atomic-version'), token: idSchema }).nullable().optional(),
})
export type BackendBasis = z.infer<typeof backendBasisSchema>

export const externalIntentSchema = z.strictObject({
  intentId: idSchema,
  kind: z.enum([
    'task.create',
    'task.update',
    'task.close',
    'pull_request.create',
    'pull_request.update',
    'pull_request.merge',
    'comment.create',
    'branch.push',
  ]),
  /** Stable marker persisted before the side effect so reconcile can find it again. */
  marker: idSchema,
  target: z.strictObject({
    nativeRef: backendRefSchema.nullable(),
    project: projectTargetSchema.nullable(),
    branchRef: branchRefSchema.nullable(),
  }),
  payload: jsonValueSchema,
})
export type ExternalIntent = z.infer<typeof externalIntentSchema>

/** A backend either produces local changes (same transaction) or one external intent (outside the lock). */
export const backendPlanSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('local'), changes: z.array(entityChangeSchema) }),
  z.strictObject({ mode: z.literal('external'), intent: externalIntentSchema }),
])
export type BackendPlan = z.infer<typeof backendPlanSchema>

/** Canonical local Git identity. These machine paths never enter the metadata branch. */
export interface RepositoryIdentity {
  worktree: string
  gitDir: string
  commonDir: string
  objectFormat: 'sha1' | 'sha256'
}

export interface InitResult {
  tip: Oid
  project: z.infer<typeof projectRecordSchema>
  initialized: boolean
}

/** Request result lives in the same commit as its local effects. */
export const requestRecordSchema = z.strictObject({
  requestId: idSchema,
  digest: contentHashSchema,
  actorId: idSchema,
  taskId: z.number().int().positive(),
  operationId: idSchema,
  operationIds: z.array(idSchema).optional(),
  /** A prepare intent whose side effects have not completed yet; recovery may only finish it. */
  pending: z.boolean().optional(),
  result: jsonValueSchema,
})
export type RequestRecord = z.infer<typeof requestRecordSchema>

/** Ledger-owned registration. Native content and state are read from the provider. */
export const managedNativeTaskSchema = z.strictObject({
  taskId: taskIdSchema,
  taskKey: taskKeySchema,
  issue: backendRefSchema,
  pullRequest: backendRefSchema.nullable(),
  target: targetBindingSchema,
  acceptancePlanId: idSchema.nullable(),
  createdAt: timestampSchema,
  requirementsDigest: contentHashSchema.optional(),
})
export type ManagedNativeTask = z.infer<typeof managedNativeTaskSchema>

/** Whole project state read from refs/heads/ov-taskflow. Entity containers are Records, never Maps. */
export const projectSnapshotSchema = z.strictObject({
  tip: oidSchema,
  /** Live Git target facts, resolved by storage and never persisted as a second authority. */
  repository: targetBindingSchema,
  project: projectRecordSchema,
  config: projectConfigSchema,
  localTasks: z.record(idSchema, taskSchema),
  localPullRequests: z.record(idSchema, localPullRequestSchema),
  managedNativeTasks: z.record(idSchema, managedNativeTaskSchema).optional(),
  workflows: z.record(taskKeySchema, workflowStateSchema),
  operations: z.record(idSchema, operationSchema),
  /** Keyed by sha256(requestId), so every opaque caller id is safe as a record key. */
  requests: z.record(contentHashSchema, requestRecordSchema),
  events: z.record(idSchema, workflowEventSchema),
})
export type ProjectSnapshot = z.infer<typeof projectSnapshotSchema>

export interface BackendRegistry {
  get(type: BackendType): TaskBackend | Promise<TaskBackend>
}

export interface TaskBackend {
  issueWriter?: NativeIssueWriter
  issueEditor?: NativeIssueEditor
  pullRequestWriter?: NativePullRequestWriter
  pullRequestMerger?: NativePullRequestMerger
  closeIssue?(ref: BackendRef, signal?: AbortSignal): Promise<void>
  capabilities(): BackendCapabilities
  listTasks(query: NativeQuery): Promise<Page<NativeTask>>
  getTask(ref: BackendRef): Promise<NativeTask>
  planMutation(mutation: BackendMutation, basis: BackendBasis): BackendPlan
  execute(intent: ExternalIntent, signal?: AbortSignal): Promise<ExternalOutcome>
  inspect(operation: Operation): Promise<ExternalOutcome>
  getPullRequest(ref: BackendRef): Promise<NativePullRequest>
  /** Observe CI associated with the exact native PR head. The observation can lack checkout evidence. */
  getChecks(ref: BackendRef, head: Oid, requirement?: RemoteCheckRequirement, base?: Oid): Promise<NativeCheck[]>
}

/** External execution port; adapters supply evidence, not a business phase. */
export interface OperationExecutor {
  execute(op: Operation, signal?: AbortSignal): Promise<ExternalOutcome>
  inspect(op: Operation): Promise<ExternalOutcome>
}

export interface BranchPublicationExecutor extends OperationExecutor {
  verifyBasis(input: Pick<NativePrPublication, 'project' | 'taskRef' | 'targetRef' | 'head' | 'baseOid'>): Promise<boolean>
}

export interface GitProjectStore {
  read(): Promise<ProjectSnapshot>
  transact<T>(expectedTip: Oid, update: (draft: ProjectSnapshot) => T): Promise<{ tip: Oid; value: T }>
}
