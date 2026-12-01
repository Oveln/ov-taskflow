import { z } from 'zod'

import type { BackendRef, BackendType, ExternalOutcome, NativeCheck, NativePullRequest, NativeTask, Oid, Operation } from './model.ts'
import {
  backendRefSchema,
  backendTypeSchema,
  branchNameSchema,
  branchRefSchema,
  contentHashSchema,
  entityChangeSchema,
  idSchema,
  jsonValueSchema,
  localPullRequestSchema,
  oidSchema,
  operationSchema,
  projectRecordSchema,
  taskKeySchema,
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
    sourceBranch: branchNameSchema,
    targetRef: branchRefSchema,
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
    expectedHead: oidSchema,
    targetRef: branchRefSchema,
  }),
  z.strictObject({
    kind: z.literal('comment.create'),
    ref: backendRefSchema,
    body: z.string().min(1),
  }),
])
export type BackendMutation = z.infer<typeof backendMutationSchema>

/** Versions the mutation was planned against; a stale basis must be re-read, not overwritten. */
export const backendBasisSchema = z.strictObject({
  ref: backendRefSchema.nullable(),
  expectedRevision: idSchema.nullable(),
  expectedHead: oidSchema.nullable(),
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

/** Whole project state read from refs/heads/ov-taskflow. Entity containers are Records, never Maps. */
export const projectSnapshotSchema = z.strictObject({
  tip: oidSchema,
  /** Live Git target facts, resolved by storage and never persisted as a second authority. */
  repository: targetBindingSchema,
  project: projectRecordSchema,
  config: projectConfigSchema,
  localTasks: z.record(idSchema, taskSchema),
  localPullRequests: z.record(idSchema, localPullRequestSchema),
  workflows: z.record(taskKeySchema, workflowStateSchema),
  operations: z.record(idSchema, operationSchema),
  /** Keyed by sha256(requestId), so every opaque caller id is safe as a record key. */
  requests: z.record(contentHashSchema, requestRecordSchema),
  events: z.record(idSchema, workflowEventSchema),
})
export type ProjectSnapshot = z.infer<typeof projectSnapshotSchema>

export interface BackendRegistry {
  get(type: BackendType): TaskBackend
}

export interface TaskBackend {
  capabilities(): BackendCapabilities
  listTasks(query: NativeQuery): Promise<Page<NativeTask>>
  getTask(ref: BackendRef): Promise<NativeTask>
  planMutation(mutation: BackendMutation, basis: BackendBasis): BackendPlan
  execute(intent: ExternalIntent, signal?: AbortSignal): Promise<ExternalOutcome>
  inspect(operation: Operation): Promise<ExternalOutcome>
  getPullRequest(ref: BackendRef): Promise<NativePullRequest>
  getChecks(ref: BackendRef, head: Oid): Promise<NativeCheck[]>
}

/** External execution port; adapters supply evidence, not a business phase. */
export interface OperationExecutor {
  execute(op: Operation, signal?: AbortSignal): Promise<ExternalOutcome>
  inspect(op: Operation): Promise<ExternalOutcome>
}

export interface GitProjectStore {
  read(): Promise<ProjectSnapshot>
  transact<T>(expectedTip: Oid, update: (draft: ProjectSnapshot) => T): Promise<{ tip: Oid; value: T }>
}
