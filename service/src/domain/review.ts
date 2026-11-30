import { createHash } from 'node:crypto'
import type { WorkflowPolicy } from '../contracts/config.ts'
import type { Command, ErrorCode } from '../contracts/commands.ts'
import type { ActorContext, Assignment, DeliveryRevision, EvidenceLevel, Review, SessionRef, VersionStamp, WorkflowState } from '../contracts/model.ts'

/** Expected business rejection. Only this class is converted to CommandResult by the application. */
export class BusinessError extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode, message: string) { super(code + ': ' + message); this.code = code }
}
export function reject(code: ErrorCode, message: string): never { throw new BusinessError(code, message) }
export function own<T>(record: Record<string, T>, key: string): T | undefined { return Object.hasOwn(record, key) ? record[key] : undefined }
export function put<T>(record: Record<string, T>, key: string, value: T): void { Object.defineProperty(record, key, { value, writable: true, enumerable: true, configurable: true }) }
export function digest(value: unknown): string { return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex') }
export function evidenceAtLeast(actual: EvidenceLevel, minimum: EvidenceLevel): boolean {
  const rank = (level: EvidenceLevel): number => level === 'host-verified' ? 3 : level === 'assignment-scoped' ? 2 : level === 'operator-attested' ? 1 : 0
  return rank(actual) >= rank(minimum)
}
/** taskVersion changes for display edits; semantic gate inputs have their own counters. */
export function stampMatches(evidence: VersionStamp | undefined, current: VersionStamp, delivery = true): boolean {
  if (!evidence) return false
  const keys = ['requirementsVersion', 'feedbackVersion', 'configRevision', 'designHash', 'targetRef', 'baseOid'] as const
  return keys.every(key => evidence[key] === current[key]) && (!delivery || (evidence.revisionId === current.revisionId && evidence.head === current.head))
}
/** Compares persisted timestamps by instant; lexical ISO order is wrong across offsets. */
export function compareTime(a: string, b: string): number { return Date.parse(a) - Date.parse(b) }
export function sameSession(a: SessionRef | null, b: SessionRef | null): boolean { return a !== null && b !== null && a.harness === b.harness && a.installation === b.installation && a.session === b.session }
export function currentDelivery(workflow: WorkflowState): DeliveryRevision | undefined { return workflow.stamp.revisionId === null ? undefined : own(workflow.deliveries, workflow.stamp.revisionId) }
export function independentReviewer(workflow: WorkflowState, assignment: Assignment, delivery: DeliveryRevision | undefined): boolean {
  const implementer = delivery?.assignmentId ? own(workflow.assignments, delivery.assignmentId) : undefined
  return !!implementer && implementer.role === 'implement' && !!implementer.principalId && !!assignment.principalId && assignment.principalId !== implementer.principalId && assignment.sessionRef !== null && implementer.sessionRef !== null && !sameSession(assignment.sessionRef, implementer.sessionRef)
}
export interface BoundAssignmentOptions {
  /** Lifecycle states that may act; defaults to the accepted/running dispatch states. */
  states?: readonly Assignment['state'][]
  /** A freshly prepared assignment has no session yet; the capability may bind it on acknowledgement. */
  allowUnboundSession?: boolean
}
/**
 * The single actor authorization path: the caller-supplied role/assignment strings are ignored and
 * identity is derived from the persisted assignment + already-verified ActorContext.
 */
export function boundAssignment(workflow: WorkflowState, actor: ActorContext, role: Assignment['role'], stamp: VersionStamp, options: BoundAssignmentOptions = {}): Assignment {
  const assignment = actor.assignmentId === null ? undefined : own(workflow.assignments, actor.assignmentId)
  const states = options.states ?? ['accepted', 'running']
  const sessionMatches = assignment === undefined
    ? false
    : assignment.sessionRef === null
      ? actor.sessionRef === null || options.allowUnboundSession === true
      : sameSession(assignment.sessionRef, actor.sessionRef)
  if (actor.role !== role || !assignment || assignment.taskKey !== workflow.taskKey || assignment.role !== role || assignment.principalId !== actor.principalId || !sessionMatches || !states.includes(assignment.state) || !stampMatches(assignment.stamp, stamp, role === 'review' || role === 'acceptance')) reject('authorization_required', 'actor must match a current bound ' + role + ' assignment')
  if (!evidenceAtLeast(actor.evidenceLevel, assignment.evidenceLevel)) reject('authorization_required', 'actor evidence is below the persisted assignment scope')
  return assignment
}
function latestReview(workflow: WorkflowState, stamp: VersionStamp, policy: WorkflowPolicy, reviewerId: string): Review | undefined {
  const reviews = Object.values(workflow.reviews).filter(review => {
    const assignment = own(workflow.assignments, review.assignmentId)
    return review.taskKey === workflow.taskKey && review.revisionId === stamp.revisionId && stampMatches(review.stamp, stamp) && review.policyDigest === digest(policy) && assignment?.role === 'review' && assignment.reviewerId === reviewerId && stampMatches(assignment.stamp, stamp) && independentReviewer(workflow, assignment, currentDelivery(workflow))
  })
  return reviews.sort((a, b) => compareTime(a.submittedAt, b.submittedAt)).at(-1)
}
export function reviewRequestsChanges(workflow: WorkflowState, stamp: VersionStamp, policy: WorkflowPolicy): boolean { return policy.reviewers.some(line => latestReview(workflow, stamp, policy, line.id)?.verdict === 'request_changes') }
export function reviewsSatisfied(workflow: WorkflowState, stamp: VersionStamp, policy: WorkflowPolicy): boolean {
  return !Object.values(workflow.findings).some(finding => finding.status === 'open' || finding.status === 'fixed') && policy.reviewers.every(line => latestReview(workflow, stamp, policy, line.id)?.verdict === 'approve')
}
export function submitReview(workflow: WorkflowState, command: Extract<Command, { kind: 'review.submit' }>, actor: ActorContext, stamp: VersionStamp, policy: WorkflowPolicy, now: string, nextId: (prefix: string) => string): Review {
  const assignment = boundAssignment(workflow, actor, 'review', stamp)
  if (!policy.reviewers.some(line => line.id === assignment.reviewerId) || !independentReviewer(workflow, assignment, currentDelivery(workflow))) reject('authorization_required', 'reviewer must be a configured independent logical line')
  if (command.revisionId !== stamp.revisionId) reject('stale_version', 'review revision is not current')
  if (!evidenceAtLeast(actor.evidenceLevel, command.evidenceLevel)) reject('authorization_required', 'cannot promote evidence provenance')
  // An approval is terminal for this review assignment. Accepting an approval that still leaves a
  // fixed finding from this line unverified would make the same-version supplement impossible.
  if (command.verdict === 'approve') {
    if (command.findings.length > 0) reject('invalid_request', 'an approval cannot introduce new findings')
    const resolved = new Set(command.resolutions.map(resolution => resolution.findingId))
    const unresolved = Object.values(workflow.findings).filter(finding => {
      if (finding.status !== 'fixed' || finding.fixedInRevisionId !== command.revisionId) return false
      const originalReview = own(workflow.reviews, finding.reviewId)
      const originalLine = originalReview ? own(workflow.assignments, originalReview.assignmentId) : undefined
      return originalLine?.reviewerId === assignment.reviewerId && !resolved.has(finding.findingId)
    })
    if (unresolved.length > 0) reject('invalid_request', 'approval requires every fixed finding from this review line to be resolved: ' + unresolved.map(finding => finding.findingId).join(', '))
  }
  const resolved = new Set<string>()
  for (const resolution of command.resolutions) {
    if (resolved.has(resolution.findingId)) reject('invalid_request', 'duplicate finding resolution')
    resolved.add(resolution.findingId)
    const finding = own(workflow.findings, resolution.findingId)
    if (!finding) reject('not_found', 'finding not found')
    const originalReview = own(workflow.reviews, finding.reviewId)
    const originalLine = originalReview ? own(workflow.assignments, originalReview.assignmentId) : undefined
    if (!originalLine?.reviewerId || originalLine.reviewerId !== assignment.reviewerId) reject('authorization_required', 'only the original logical reviewer line may resolve a finding')
    if (resolution.status === 'fixed') reject('authorization_required', 'fixed requires implementer delivery.submit with a new revision')
    if (resolution.status === 'verified' && (finding.status !== 'fixed' || finding.fixedInRevisionId !== stamp.revisionId)) reject('stale_version', 'verification requires a fix on this revision')
    finding.status = resolution.status; finding.updatedAt = now
  }
  const reviewId = nextId('review'), findingIds: string[] = []
  for (const input of command.findings) {
    if (!input.summary.trim()) reject('invalid_request', 'finding summary cannot be blank')
    const findingId = nextId('finding'); findingIds.push(findingId)
    put(workflow.findings, findingId, { findingId, taskKey: workflow.taskKey, reviewId, revisionId: command.revisionId, severity: input.severity, summary: input.summary, evidence: input.evidence, status: 'open', repairIntent: null, createdAt: now, updatedAt: now })
  }
  const review: Review = { reviewId, taskKey: workflow.taskKey, revisionId: command.revisionId, assignmentId: assignment.assignmentId, verdict: command.verdict, findingIds, stamp: { ...stamp }, policyDigest: digest(policy), evidenceLevel: command.evidenceLevel, submittedAt: now }
  put(workflow.reviews, reviewId, review)
  assignment.state = 'submitted'
  assignment.updatedAt = now
  return review
}
