import type { NativeCheck, Oid, RemoteCheckRequirement } from '../contracts/model.ts'
import { nativeCheckSchema, remoteCheckRequirementSchema } from '../contracts/model.ts'
import { digest } from './review.ts'
import { authenticateCheckoutAttestation } from './checkout-evidence.ts'

export const NATIVE_CHECK_FRESHNESS_MS = 30_000
export interface ExpectedCheckRevision { sourceHead: Oid; targetHead: Oid; mergeGroup: Oid | null; now: number }
export interface CheckEvidenceVerdict { accepted: boolean; reason: 'verified' | 'invalid_evidence' | 'wrong_source' | 'wrong_revision' | 'stale' | 'not_successful' }

/** Pure gate over adapter-verified native observations and trusted checkout evidence. */
export function verifyNativeCheck(requirementInput: RemoteCheckRequirement, input: NativeCheck, expected: ExpectedCheckRevision): CheckEvidenceVerdict {
  const requirementResult = remoteCheckRequirementSchema.safeParse(requirementInput), parsed = nativeCheckSchema.safeParse(input)
  if (!requirementResult.success || !parsed.success) return { accepted: false, reason: 'invalid_evidence' }
  const requirement = requirementResult.data, check = parsed.data, provenance = check.provenance, tested = check.testedRevision
  if (!provenance || check.provider !== requirement.trustedSource.provider || check.name !== requirement.name || provenance.instance !== requirement.instance || provenance.project !== requirement.project || provenance.kind !== requirement.kind || digest(provenance.source) !== digest(requirement.trustedSource) || requirement.trigger !== undefined && provenance.trigger !== requirement.trigger) return { accepted: false, reason: 'wrong_source' }
  if (!tested || tested.kind === 'unknown' || tested.kind !== requirement.revisionKind || tested.sourceHead !== expected.sourceHead || tested.proof.runId !== provenance.runId || tested.proof.runAttempt !== provenance.runAttempt) return { accepted: false, reason: 'wrong_revision' }
  const attestation = authenticateCheckoutAttestation(tested.proof.attestation, requirement.checkoutKey)
  if (!attestation || attestation.digest !== tested.proof.digest) return { accepted: false, reason: 'invalid_evidence' }
  const claim = attestation.claim
  if (claim.instance !== provenance.instance || claim.project !== provenance.project || claim.repositoryId !== provenance.repositoryId ||
      claim.pullRequestId !== provenance.pullRequestId || claim.checkId !== check.id || claim.checkName !== check.name ||
      digest(claim.source) !== digest(provenance.source) || claim.runId !== provenance.runId || claim.attempt !== provenance.runAttempt ||
      claim.attemptKind !== (check.provider === 'github' ? 'workflow-run' : 'job')) return { accepted: false, reason: 'wrong_source' }
  if (claim.revisionKind !== tested.kind || claim.oid !== tested.oid || claim.sourceHead !== expected.sourceHead || claim.targetHead !== expected.targetHead) return { accepted: false, reason: 'wrong_revision' }
  const associatedHead = tested.kind === 'merge-group' ? expected.mergeGroup : expected.sourceHead
  if (!associatedHead || check.head !== associatedHead || tested.kind === 'head' && tested.oid !== expected.sourceHead || tested.kind !== 'head' && tested.targetHead !== expected.targetHead || tested.kind === 'merge-group' && tested.oid !== expected.mergeGroup) return { accepted: false, reason: 'wrong_revision' }
  const fetched = check.fetchedAt === undefined ? NaN : Date.parse(check.fetchedAt)
  const completed = check.completedAt === null ? NaN : Date.parse(check.completedAt)
  if (!Number.isFinite(expected.now) || !Number.isFinite(fetched) || !Number.isFinite(completed) || fetched > expected.now || fetched < completed || expected.now - fetched > NATIVE_CHECK_FRESHNESS_MS) return { accepted: false, reason: 'stale' }
  if (check.status !== 'completed' || check.conclusion !== 'success') return { accepted: false, reason: 'not_successful' }
  return { accepted: true, reason: 'verified' }
}
