import { z } from 'zod'

/** Canonical Git object id: 40 characters (sha1) or 64 characters (sha256), lowercase hex. */
export const oidSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, 'expected a 40 or 64 character lowercase hexadecimal Git object id')
export type Oid = z.infer<typeof oidSchema>

/** Internal entity identifiers are opaque service-encoded strings, never paths. */
export const idSchema = z.string().min(1)
export type EntityId = z.infer<typeof idSchema>

/** Task display numbers keep the historical numbering of the old plugin. */
export const taskIdSchema = z.number().int().positive()
export type TaskId = z.infer<typeof taskIdSchema>

/** Filesystem-safe task keys are always encoded by the service, never copied from remote input. */
export const taskKeySchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'taskKey is encoded by the service and must be filesystem safe')
  .refine((value) => !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(value), 'Windows device names are not safe task keys')
export type TaskKey = z.infer<typeof taskKeySchema>

export const counterSchema = z.number().int().nonnegative()
export type Counter = z.infer<typeof counterSchema>

export const contentHashSchema = z.string().regex(/^[0-9a-f]{64}$/, 'expected a lowercase sha256 hex digest')
export type ContentHash = z.infer<typeof contentHashSchema>

// Git check-ref-format --branch rules; Unicode is valid and must not be ASCII-normalized.
function isBranchName(value: string): boolean {
  if (/[\x00-\x20\x7f~^:?*\[\\]/u.test(value)) return false
  if (value === 'HEAD' || value.startsWith('-') || value.endsWith('.')) return false
  if (value.includes('..') || value.includes('@{')) return false
  return value.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'))
}

export const branchNameSchema = z.string().min(1).refine(isBranchName, 'invalid Git branch name')
export type BranchName = z.infer<typeof branchNameSchema>

export const branchRefSchema = z
  .string()
  .min(1)
  .refine((value) => value.startsWith('refs/heads/') && isBranchName(value.slice('refs/heads/'.length)), 'expected a refs/heads/... branch ref')
export type BranchRef = z.infer<typeof branchRefSchema>

/** ISO-8601 timestamps with an explicit offset; time always comes from an injected Clock. */
export const timestampSchema = z.iso.datetime({ offset: true })
export type Timestamp = z.infer<typeof timestampSchema>

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

/** Untyped-but-bounded payload used for payload passthrough and projections. */
export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([z.null(), z.boolean(), z.number(), z.string(), z.array(jsonValueSchema), z.record(z.string(), jsonValueSchema)]),
)

/** Evidence provenance levels; a client can never promote its own string to host-verified. */
export const evidenceLevelSchema = z.enum(['host-verified', 'assignment-scoped', 'operator-attested'])
export type EvidenceLevel = z.infer<typeof evidenceLevelSchema>

export const roleSchema = z.enum(['coordinator', 'design', 'implement', 'review', 'acceptance'])
export type Role = z.infer<typeof roleSchema>

export const checkSourceSchema = z.enum(['local', 'remote'])
export type CheckSource = z.infer<typeof checkSourceSchema>

/** Harness / installation / session namespace that owns a continuation. */
export const sessionRefSchema = z.strictObject({
  harness: idSchema,
  installation: idSchema,
  session: idSchema,
})
export type SessionRef = z.infer<typeof sessionRefSchema>

export const actorContextSchema = z.strictObject({
  principalId: idSchema,
  role: roleSchema,
  assignmentId: idSchema.nullable(),
  scopes: z.array(idSchema),
  evidenceLevel: evidenceLevelSchema,
  sessionRef: sessionRefSchema.nullable(),
})
export type ActorContext = z.infer<typeof actorContextSchema>

export const backendTypeSchema = z.enum(['local', 'github', 'forgejo'])
export type BackendType = z.infer<typeof backendTypeSchema>

export const objectTypeSchema = z.enum(['issue', 'pr'])
export type NativeObjectType = z.infer<typeof objectTypeSchema>

/**
 * Identity of a native object. Display numbers are stored separately so GitHub issue #12,
 * PR #12 and local #12 can never be confused.
 */
export const backendRefSchema = z.strictObject({
  type: backendTypeSchema,
  instance: idSchema,
  project: idSchema,
  objectType: objectTypeSchema,
  nativeId: idSchema,
  /** Remote REST locators are display numbers, distinct from the immutable native database id. */
  nativeNumber: z.number().int().positive().optional(),
})
export type BackendRef = z.infer<typeof backendRefSchema>

export const nativeTaskStateSchema = z.enum(['open', 'closed'])
export type NativeTaskState = z.infer<typeof nativeTaskStateSchema>

/** Version stamp bound to a decision, proof or side effect. Fields must be present; null means not applicable. */
export const versionStampSchema = z.strictObject({
  taskVersion: counterSchema,
  requirementsVersion: counterSchema,
  feedbackVersion: counterSchema,
  configRevision: counterSchema,
  designHash: contentHashSchema.nullable(),
  revisionId: idSchema.nullable(),
  head: oidSchema.nullable(),
  targetRef: branchRefSchema.nullable(),
  baseOid: oidSchema.nullable(),
})
export type VersionStamp = z.infer<typeof versionStampSchema>

/**
 * Local capability scope: one bearer credential bound to one assignment version, role and session.
 * CapabilityStore persists only its hash plus this scope; it never enters the Git ledger.
 */
export const assignmentScopeSchema = z.strictObject({
  projectId: idSchema,
  taskId: taskIdSchema,
  taskKey: taskKeySchema,
  role: roleSchema,
  assignmentId: idSchema,
  principalId: idSchema,
  reviewerId: idSchema.nullable(),
  writerId: idSchema,
  sessionRef: sessionRefSchema.nullable(),
  evidenceLevel: evidenceLevelSchema,
  stamp: versionStampSchema,
  expiresAt: timestampSchema.nullable(),
})
export type AssignmentScope = z.infer<typeof assignmentScopeSchema>

/** Read-only observation of a native task; never a second writable authority. */
export const nativeTaskSchema = z.strictObject({
  ref: backendRefSchema,
  displayNumber: z.number().int().positive(),
  title: z.string(),
  body: z.string(),
  state: nativeTaskStateSchema,
  revision: idSchema,
  fetchedAt: timestampSchema,
  labels: z.array(z.strictObject({ id: idSchema, name: z.string() })).optional(),
})
export type NativeTask = z.infer<typeof nativeTaskSchema>

export const nativeRepositorySchema = z.strictObject({
  type: backendTypeSchema,
  instance: idSchema,
  project: idSchema,
  nativeId: idSchema,
})
export type NativeRepository = z.infer<typeof nativeRepositorySchema>

export const nativeBranchTipSchema = z.strictObject({
  repository: nativeRepositorySchema,
  ref: branchRefSchema,
  oid: oidSchema,
})
export type NativeBranchTip = z.infer<typeof nativeBranchTipSchema>

export const nativeMergePolicySchema = z.strictObject({
  method: z.enum(['merge', 'squash']),
  targetGuard: z.enum(['atomic', 'refresh-only']),
})
export const nativeMergeTargetSchema = nativeMergePolicySchema.extend({
  ref: backendRefSchema, source: nativeBranchTipSchema, target: nativeBranchTipSchema,
})
export type NativeMergeTarget = z.infer<typeof nativeMergeTargetSchema>

export const nativePullRequestStateSchema = z.enum(['open', 'closed', 'merged'])
export type NativePullRequestState = z.infer<typeof nativePullRequestStateSchema>

export const nativePullRequestSchema = z.strictObject({
  ref: backendRefSchema,
  displayNumber: z.number().int().positive(),
  title: z.string(),
  sourceBranch: branchNameSchema,
  targetRef: branchRefSchema,
  head: oidSchema,
  baseOid: oidSchema,
  draft: z.boolean(),
  state: nativePullRequestStateSchema,
  revision: idSchema,
  fetchedAt: timestampSchema,
  /** Old records remain readable. Remote adapters must supply both complete repository identities. */
  source: nativeBranchTipSchema.optional(),
  target: nativeBranchTipSchema.optional(),
  mergeCommit: oidSchema.nullable().optional(),
}).superRefine((value, ctx) => {
  if (value.ref.nativeNumber !== undefined && value.ref.nativeNumber !== value.displayNumber) ctx.addIssue({ code: 'custom', path: ['displayNumber'], message: 'PR display number differs from its native locator' })
  if (value.source && (value.source.ref !== 'refs/heads/' + value.sourceBranch || value.source.oid !== value.head || value.source.repository.type !== value.ref.type || value.source.repository.instance !== value.ref.instance)) ctx.addIssue({ code: 'custom', path: ['source'], message: 'source identity differs from PR platform, instance, branch or head' })
  if (value.target && (value.target.ref !== value.targetRef || value.target.oid !== value.baseOid || value.target.repository.type !== value.ref.type || value.target.repository.instance !== value.ref.instance || value.target.repository.project !== value.ref.project)) ctx.addIssue({ code: 'custom', path: ['target'], message: 'target identity differs from PR repository, branch or base' })
})
export type NativePullRequest = z.infer<typeof nativePullRequestSchema>

export const nativeCheckConclusionSchema = z.enum([
  'success',
  'failure',
  'neutral',
  'cancelled',
  'skipped',
  'timed_out',
  'action_required',
])
export type NativeCheckConclusion = z.infer<typeof nativeCheckConclusionSchema>

export const nativeInstanceUrlSchema = z.url().refine(value => {
  const url = new URL(value)
  return !url.username && !url.password && !url.search && !url.hash && (url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))
}, 'native instance must use a credential-free HTTPS URL or loopback fixture')

export const trustedCheckSourceSchema = z.discriminatedUnion('provider', [
  z.strictObject({ provider: z.literal('github'), appId: idSchema, workflowId: idSchema }),
  z.strictObject({ provider: z.literal('forgejo'), actorId: idSchema, workflowId: idSchema }),
])
export const remoteCheckRequirementSchema = z.strictObject({
  instance: nativeInstanceUrlSchema, project: idSchema, name: idSchema,
  kind: z.enum(['check-run', 'actions-job', 'commit-status']),
  trustedSource: trustedCheckSourceSchema,
  revisionKind: z.enum(['head', 'test-merge', 'merge-group']),
  trigger: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional(),
  /** Base64url DER SubjectPublicKeyInfo for a separately controlled CI evidence signer. */
  checkoutKey: z.string().regex(/^[A-Za-z0-9_-]{59}$/).optional(),
})
export type RemoteCheckRequirement = z.infer<typeof remoteCheckRequirementSchema>

export const checkoutAttestationSchema = z.strictObject({
  version: z.literal(1),
  instance: nativeInstanceUrlSchema,
  project: idSchema,
  repositoryId: idSchema,
  pullRequestId: idSchema,
  checkId: idSchema,
  checkName: idSchema,
  source: trustedCheckSourceSchema,
  runId: idSchema,
  attemptKind: z.enum(['workflow-run', 'job']),
  attempt: z.number().int().positive(),
  revisionKind: z.enum(['head', 'test-merge', 'merge-group']),
  oid: oidSchema,
  sourceHead: oidSchema,
  targetHead: oidSchema,
})
export const signedCheckoutAttestationSchema = z.strictObject({
  claim: checkoutAttestationSchema,
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
})
export type CheckoutAttestation = z.infer<typeof checkoutAttestationSchema>

export const testedRevisionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('unknown') }),
  z.strictObject({
    kind: z.enum(['head', 'test-merge', 'merge-group']), oid: oidSchema, sourceHead: oidSchema,
    targetHead: oidSchema.nullable(),
    proof: z.strictObject({
      runId: idSchema, runAttempt: z.number().int().positive(), artifactId: idSchema, digest: contentHashSchema,
      attestation: signedCheckoutAttestationSchema.optional(),
    }),
  }),
])

/** Remote CI observation bound to an exact head; it never substitutes for local checks. */
export const nativeCheckSchema = z.strictObject({
  id: idSchema,
  name: idSchema,
  head: oidSchema,
  provider: z.enum(['github', 'forgejo']),
  status: z.enum(['queued', 'in_progress', 'completed', 'unknown']),
  conclusion: nativeCheckConclusionSchema.nullable(),
  detailsUrl: z.url().nullable(),
  startedAt: timestampSchema.nullable(),
  completedAt: timestampSchema.nullable(),
  /** Provider metadata displayed for observation only. It does not authorize a workflow gate. */
  observation: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('github-check-run'), appId: idSchema.nullable(), suiteId: idSchema.nullable() }),
    z.strictObject({
      kind: z.literal('forgejo-actions-job'), runId: idSchema, workflowId: idSchema, actorId: idSchema.nullable(),
      jobAttempt: z.number().int().positive().nullable(),
    }),
  ]).optional(),
  /** Association head and actual tested revision are separate facts. Missing provenance cannot pass. */
  provenance: z.strictObject({
    instance: nativeInstanceUrlSchema, project: idSchema, kind: z.enum(['check-run', 'actions-job', 'commit-status']),
    source: trustedCheckSourceSchema,
    runId: idSchema, runAttempt: z.number().int().positive(),
    repositoryId: idSchema.optional(),
    pullRequestId: idSchema.optional(),
    trigger: z.string().optional(),
  }).optional(),
  testedRevision: testedRevisionSchema.optional(),
  fetchedAt: timestampSchema.optional(),
})
export type NativeCheck = z.infer<typeof nativeCheckSchema>

/** Stable project identity and writer attribution stored in project.json. */
export const projectRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  projectId: idSchema,
  configRevision: counterSchema,
  revision: counterSchema,
  writerId: idSchema,
  writerProtocol: z.literal(1),
  createdAt: timestampSchema,
})
export type ProjectRecord = z.infer<typeof projectRecordSchema>

export const targetBindingSchema = z.strictObject({
  targetRef: branchRefSchema,
  baseOid: oidSchema,
})
export type TargetBinding = z.infer<typeof targetBindingSchema>

export const taskSchema = z.strictObject({
  taskId: taskIdSchema,
  taskKey: taskKeySchema,
  projectId: idSchema,
  backendRef: backendRefSchema,
  displayNumber: z.number().int().positive(),
  title: z.string().min(1),
  body: z.string(),
  nativeState: nativeTaskStateSchema,
  target: targetBindingSchema,
  acceptancePlanId: idSchema.nullable(),
  managed: z.boolean(),
  taskVersion: z.number().int().positive(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
})
export type Task = z.infer<typeof taskSchema>

export const localPullRequestSchema = z.strictObject({
  localPullRequestId: idSchema,
  taskKey: taskKeySchema,
  backendRef: backendRefSchema,
  sourceBranch: branchNameSchema,
  targetRef: branchRefSchema,
  head: oidSchema,
  baseOid: oidSchema,
  state: z.enum(['open', 'merged', 'closed']),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
})
export type LocalPullRequest = z.infer<typeof localPullRequestSchema>

export const designSnapshotSchema = z.strictObject({
  designId: idSchema,
  stamp: versionStampSchema.optional(),
  policyDigest: contentHashSchema.optional(),
  taskKey: taskKeySchema,
  revisionId: idSchema,
  designHash: contentHashSchema,
  content: z.string().min(1),
  evidenceLevel: evidenceLevelSchema,
  submittedAt: timestampSchema,
})
export type DesignSnapshot = z.infer<typeof designSnapshotSchema>

export const decisionKindSchema = z.enum(['design', 'acceptance', 'merge'])
export type DecisionKind = z.infer<typeof decisionKindSchema>

export const decisionSchema = z.strictObject({
  decisionId: idSchema,
  requestId: idSchema,
  verdict: z.enum(['approved', 'rejected']),
  evidenceLevel: evidenceLevelSchema,
  evidence: z.string().min(1),
  decidedBy: idSchema,
  decidedAt: timestampSchema,
})
export type Decision = z.infer<typeof decisionSchema>

export const localMergeTargetSchema = z.strictObject({
  targetRef: branchRefSchema,
  baseOid: oidSchema,
  worktreeId: contentHashSchema,
})
export type LocalMergeTarget = z.infer<typeof localMergeTargetSchema>

export const decisionRequestSchema = z.strictObject({
  requestId: idSchema,
  stamp: versionStampSchema.optional(),
  taskKey: taskKeySchema,
  kind: decisionKindSchema,
  revisionId: idSchema.nullable(),
  contentHash: contentHashSchema,
  head: oidSchema.nullable(),
  targetRef: branchRefSchema.nullable(),
  policyDigest: contentHashSchema,
  mergeTarget: localMergeTargetSchema.optional(),
  nativeMergeTarget: nativeMergeTargetSchema.optional(),
  state: z.enum(['pending', 'decided', 'superseded']),
  decision: decisionSchema.nullable(),
  createdAt: timestampSchema,
})
export type DecisionRequest = z.infer<typeof decisionRequestSchema>

export const assignmentStateSchema = z.enum([
  'prepared',
  'dispatch_uncertain',
  'accepted',
  'running',
  'submitted',
  'failed',
  'cancelled',
])
export type AssignmentState = z.infer<typeof assignmentStateSchema>

export const assignmentSchema = z.strictObject({
  assignmentId: idSchema,
  operationId: idSchema.optional(),
  workspaceId: idSchema.optional(),
  principalId: idSchema.optional(),
  reviewerId: idSchema.nullable().optional(),
  stamp: versionStampSchema.optional(),
  taskKey: taskKeySchema,
  role: roleSchema,
  state: assignmentStateSchema,
  sessionRef: sessionRefSchema.nullable(),
  evidenceLevel: evidenceLevelSchema,
  reason: z.string().min(1).nullable(),
  preparedAt: timestampSchema,
  updatedAt: timestampSchema,
})
export type Assignment = z.infer<typeof assignmentSchema>

export const fixDeclarationSchema = z.strictObject({
  findingId: idSchema,
  summary: z.string().min(1),
})
export type FixDeclaration = z.infer<typeof fixDeclarationSchema>

export const deliveryRevisionSchema = z.strictObject({
  revisionId: idSchema,
  assignmentId: idSchema.optional(),
  stamp: versionStampSchema.optional(),
  policyDigest: contentHashSchema.optional(),
  taskKey: taskKeySchema,
  branch: branchNameSchema,
  head: oidSchema,
  baseOid: oidSchema,
  targetRef: branchRefSchema,
  requirementVersions: z.strictObject({
    requirementsVersion: counterSchema,
    feedbackVersion: counterSchema,
    designHash: contentHashSchema.nullable(),
  }),
  fixes: z.array(fixDeclarationSchema),
  submittedAt: timestampSchema,
})
export type DeliveryRevision = z.infer<typeof deliveryRevisionSchema>

export const reviewVerdictSchema = z.enum(['approve', 'request_changes'])
export type ReviewVerdict = z.infer<typeof reviewVerdictSchema>

export const reviewSchema = z.strictObject({
  reviewId: idSchema,
  stamp: versionStampSchema.optional(),
  policyDigest: contentHashSchema.optional(),
  taskKey: taskKeySchema,
  revisionId: idSchema,
  assignmentId: idSchema,
  verdict: reviewVerdictSchema,
  findingIds: z.array(idSchema),
  evidenceLevel: evidenceLevelSchema,
  submittedAt: timestampSchema,
})
export type Review = z.infer<typeof reviewSchema>

export const findingSeveritySchema = z.enum(['blocking', 'major', 'minor'])
export type FindingSeverity = z.infer<typeof findingSeveritySchema>

export const findingStatusSchema = z.enum(['open', 'fixed', 'verified', 'dismissed'])
export type FindingStatus = z.infer<typeof findingStatusSchema>

export const findingSchema = z.strictObject({
  findingId: idSchema,
  taskKey: taskKeySchema,
  reviewId: idSchema,
  revisionId: idSchema,
  severity: findingSeveritySchema,
  summary: z.string().min(1),
  evidence: z.string().min(1).nullable(),
  status: findingStatusSchema,
  repairIntent: z.string().min(1).nullable(),
  fixedInRevisionId: idSchema.optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
})
export type Finding = z.infer<typeof findingSchema>

export const checkDefinitionSchema = z.discriminatedUnion('source', [
  z.strictObject({ id: idSchema, source: z.literal('local'), argv: z.array(z.string().min(1)).min(1), required: z.boolean(), timeoutMs: z.number().int().positive().nullable() }),
  z.strictObject({ id: idSchema, source: z.literal('remote'), requirement: remoteCheckRequirementSchema, required: z.boolean(), timeoutMs: z.null() }),
])
export type CheckDefinition = z.infer<typeof checkDefinitionSchema>

export const checkPlanSchema = z.strictObject({
  planId: idSchema,
  stamp: versionStampSchema.optional(),
  policyDigest: contentHashSchema.optional(),
  taskKey: taskKeySchema,
  revisionId: idSchema,
  digest: contentHashSchema,
  checks: z.array(checkDefinitionSchema).min(1),
  createdAt: timestampSchema,
  /** Set in the same transaction as a rerun of another equally bound current plan. */
  supersededAt: timestampSchema.nullable().optional(),
})
export type CheckPlan = z.infer<typeof checkPlanSchema>

export const checkAttemptStateSchema = z.enum(['pending', 'passed', 'failed', 'error'])
export type CheckAttemptState = z.infer<typeof checkAttemptStateSchema>

export const checkAttemptSchema = z.strictObject({
  attemptId: idSchema,
  operationId: idSchema.optional(),
  actionId: idSchema.optional(),
  stamp: versionStampSchema.optional(),
  taskKey: taskKeySchema,
  planId: idSchema,
  revisionId: idSchema,
  checkId: idSchema,
  head: oidSchema,
  state: checkAttemptStateSchema,
  exitCode: z.number().int().nullable(),
  outputDigest: contentHashSchema.nullable(),
  startedAt: timestampSchema,
  completedAt: timestampSchema.nullable(),
  nativeEvidence: nativeCheckSchema.optional(),
  nativeEvidenceVerdict: z.enum([
    'verified', 'invalid_evidence', 'wrong_source', 'wrong_revision', 'stale', 'not_successful',
    'no_observation', 'ambiguous_observation', 'checkout_proof_missing',
  ]).optional(),
})
export type CheckAttempt = z.infer<typeof checkAttemptSchema>

export const acceptanceKindSchema = z.enum(['web-app', 'cli', 'library', 'documentation'])
export type AcceptanceKind = z.infer<typeof acceptanceKindSchema>

export const acceptancePlanSchema = z.strictObject({
  planId: idSchema,
  taskKey: taskKeySchema,
  kind: acceptanceKindSchema,
  deliverableEvidence: z.string().min(1),
  demoCommand: z.string().min(1).nullable(),
  environment: z.string().min(1).nullable(),
  checklist: z.array(z.string().min(1)).min(1),
  frozenAt: timestampSchema,
})
export type AcceptancePlan = z.infer<typeof acceptancePlanSchema>

export const acceptanceRunSchema = z.strictObject({
  runId: idSchema,
  stamp: versionStampSchema.optional(),
  policyDigest: contentHashSchema.optional(),
  taskKey: taskKeySchema,
  planId: idSchema,
  revisionId: idSchema,
  head: oidSchema,
  workspaceId: idSchema,
  artifactIds: z.array(idSchema),
  addressOrCommand: z.string().min(1),
  hostJobRef: idSchema.nullable(),
  state: z.enum(['running', 'stopped', 'failed']),
  evidenceLevel: evidenceLevelSchema,
  submittedAt: timestampSchema,
  updatedAt: timestampSchema,
})
export type AcceptanceRun = z.infer<typeof acceptanceRunSchema>

export const artifactSchema = z.strictObject({
  artifactId: idSchema,
  taskKey: taskKeySchema,
  mediaType: idSchema,
  storageRef: idSchema,
  hash: contentHashSchema,
  bytes: z.number().int().nonnegative(),
  createdAt: timestampSchema,
})
export type Artifact = z.infer<typeof artifactSchema>

/** Durable source-message -> continuation identity; a replay reads this, never re-plans. */
export const feedbackContinuationSchema = z.strictObject({
  role: roleSchema,
  reviewerId: idSchema.nullable(),
  assignmentId: idSchema.nullable(),
  operationId: idSchema.nullable(),
  actionId: idSchema.nullable(),
  sessionRef: sessionRefSchema.nullable(),
  waitingFor: z.enum(['harness_dispatch', 'continuation_unavailable']),
  reason: z.string().min(1).nullable(),
  feedbackIds: z.array(idSchema),
})
export type FeedbackContinuation = z.infer<typeof feedbackContinuationSchema>

export const feedbackSchema = z.strictObject({
  feedbackId: idSchema,
  taskKey: taskKeySchema,
  sourceRef: idSchema,
  rawText: z.string().min(1),
  targetRole: roleSchema,
  adopted: z.boolean(),
  createdAt: timestampSchema,
  continuation: feedbackContinuationSchema.optional(),
})
export type Feedback = z.infer<typeof feedbackSchema>

export const evidenceSchema = z.strictObject({
  nativeRef: backendRefSchema.optional(),
  mergeCommit: oidSchema.optional(),
  source: z.enum(['host', 'native', 'git', 'operator']),
  detail: z.string().min(1),
  evidenceLevel: evidenceLevelSchema,
  observedAt: timestampSchema,
})
export type Evidence = z.infer<typeof evidenceSchema>

/** Outcome of one external side effect; uncertain is a first-class result, never a silent success. */
export const externalOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('confirmed'), evidence: evidenceSchema }),
  z.strictObject({ status: z.literal('pending'), evidence: evidenceSchema }),
  z.strictObject({ status: z.literal('failed'), evidence: evidenceSchema }),
  z.strictObject({ status: z.literal('uncertain'), evidence: evidenceSchema }),
])
export type ExternalOutcome = z.infer<typeof externalOutcomeSchema>

export const operationStateSchema = z.enum(['planned', 'in_flight', 'confirmed', 'failed', 'uncertain'])
export type OperationState = z.infer<typeof operationStateSchema>

export const operationTargetSchema = z.strictObject({
  kind: z.enum(['task', 'pull_request', 'branch', 'merge', 'comment']),
  nativeRef: backendRefSchema.nullable(),
  branchRef: branchRefSchema.nullable(),
})
export type OperationTarget = z.infer<typeof operationTargetSchema>

export const actionKindSchema = z.enum([
  'dispatch_assignment',
  'prepare_workspace',
  'run_checks',
  'publish_delivery',
  'request_decision',
  'merge_delivery',
  'create_native_issue',
  'update_native_issue',
  'close_native_issue',
  'sync_native',
  'cleanup_workspace',
  'notify_user',
])
export type ActionKind = z.infer<typeof actionKindSchema>

export const actionSchema = z.strictObject({
  actionId: idSchema,
  kind: actionKindSchema,
  stamp: versionStampSchema,
  payload: jsonValueSchema,
})
export type Action = z.infer<typeof actionSchema>

/** Frozen side-effect intent and evidence; local business receipts may already be completed. */
export const operationSchema = z.strictObject({
  operationId: idSchema,
  requestDigest: contentHashSchema,
  /** Optional additions keep A1-A3 ledger records readable. New external intents fill all fields. */
  requestId: idSchema.optional(),
  taskId: taskIdSchema.optional(),
  taskKey: taskKeySchema.optional(),
  action: actionSchema.optional(),
  frozenRequest: jsonValueSchema.optional(),
  claim: z.strictObject({ actorId: idSchema, role: roleSchema, taskId: taskIdSchema }).optional(),
  lease: z.strictObject({ ownerInstanceId: idSchema, expiresAt: timestampSchema }).nullable().optional(),
  history: z.array(z.strictObject({ outcome: externalOutcomeSchema, stale: z.boolean(), recordedAt: timestampSchema })).optional(),
  completion: z.enum(['accepted', 'confirmed', 'completed']).optional(),
  stamp: versionStampSchema,
  target: operationTargetSchema,
  state: operationStateSchema,
  attempts: z.number().int().nonnegative(),
  receipt: externalOutcomeSchema.nullable(),
  owner: idSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
})
export type Operation = z.infer<typeof operationSchema>

export const entityKindSchema = z.enum([
  'task',
  'pull_request',
  'workflow',
  'assignment',
  'design',
  'decision_request',
  'decision',
  'delivery_revision',
  'review',
  'finding',
  'check_plan',
  'check_attempt',
  'acceptance_plan',
  'acceptance_run',
  'artifact',
  'feedback',
  'operation',
])
export type EntityKind = z.infer<typeof entityKindSchema>

export const entityChangeSchema = z.strictObject({
  entity: entityKindSchema,
  id: idSchema,
  change: z.enum(['upsert', 'delete']),
  value: jsonValueSchema,
})
export type EntityChange = z.infer<typeof entityChangeSchema>

export const workflowEventSchema = z.strictObject({
  eventId: idSchema,
  taskKey: taskKeySchema,
  type: idSchema,
  revisionId: idSchema.nullable(),
  at: timestampSchema,
  payload: jsonValueSchema,
})
export type WorkflowEvent = z.infer<typeof workflowEventSchema>

/** A business transition: state changes embedded in one Git transaction, side effects only as actions. */
export const transitionSchema = z.strictObject({
  entityChanges: z.array(entityChangeSchema),
  events: z.array(workflowEventSchema),
  actions: z.array(actionSchema),
})
export type Transition = z.infer<typeof transitionSchema>

export const workflowPhaseSchema = z.enum([
  'awaiting_design',
  'awaiting_design_decision',
  'implement',
  'review',
  'changes_requested',
  'checks',
  'ready',
  'awaiting_acceptance_material',
  'awaiting_acceptance',
  'merge_pending',
  'delivered',
])
export type WorkflowPhase = z.infer<typeof workflowPhaseSchema>

export const blockerCodeSchema = z.enum([
  'paused',
  'stopped',
  'conflict',
  'capability_missing',
  'agent_unavailable',
  'continuation_unavailable',
  'external_change',
  'uncertain_operation',
  'missing_evidence',
  'needs_publish',
  'needs_target_worktree',
  'needs_manual_merge',
  'needs_issue_close',
  'closed_externally',
])
export type BlockerCode = z.infer<typeof blockerCodeSchema>

/** A blocking reason is separate from the phase and from the native open/closed state. */
export const blockerSchema = z.strictObject({
  code: blockerCodeSchema,
  detail: z.string().min(1),
})
export type Blocker = z.infer<typeof blockerSchema>

export const waitingForSchema = z.enum(['none', 'harness_dispatch', 'user_decision', 'user_acceptance', 'external', 'operation_uncertain'])
export type WaitingFor = z.infer<typeof waitingForSchema>

export const decisionNeedSchema = z.strictObject({
  requestId: idSchema,
  kind: decisionKindSchema,
  reason: z.string().min(1),
  mergeTarget: localMergeTargetSchema.optional(),
  nativeMergeTarget: nativeMergeTargetSchema.optional(),
  nativeMergeTargetHash: contentHashSchema.optional(),
})
export type DecisionNeed = z.infer<typeof decisionNeedSchema>

export function recordOf<T extends z.ZodType>(value: T): z.ZodRecord<z.ZodString, T> {
  return z.record(idSchema, value)
}

export const localMergeRecordSchema = z.strictObject({
  operationId: idSchema,
  requestId: idSchema,
  target: localMergeTargetSchema,
  stamp: versionStampSchema,
  candidate: oidSchema,
  confirmedAt: timestampSchema.nullable(),
})
export type LocalMergeRecord = z.infer<typeof localMergeRecordSchema>

export const workflowStateSchema = z.strictObject({
  taskKey: taskKeySchema,
  taskId: taskIdSchema,
  revisionId: idSchema,
  phase: workflowPhaseSchema,
  blockers: z.array(blockerSchema),
  stamp: versionStampSchema,
  paused: z.boolean(),
  waitingFor: waitingForSchema,
  assignments: recordOf(assignmentSchema),
  designs: recordOf(designSnapshotSchema),
  decisionRequests: recordOf(decisionRequestSchema),
  decisions: recordOf(decisionSchema),
  deliveries: recordOf(deliveryRevisionSchema),
  reviews: recordOf(reviewSchema),
  findings: recordOf(findingSchema),
  checkPlans: recordOf(checkPlanSchema),
  checkAttempts: recordOf(checkAttemptSchema),
  acceptancePlans: recordOf(acceptancePlanSchema),
  acceptanceRuns: recordOf(acceptanceRunSchema),
  localMerge: localMergeRecordSchema.optional(),
  artifacts: recordOf(artifactSchema),
  feedback: recordOf(feedbackSchema),
  updatedAt: timestampSchema,
})
export type WorkflowState = z.infer<typeof workflowStateSchema>
