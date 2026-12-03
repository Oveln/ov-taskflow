import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import test from 'node:test'
import { checkConfigSchema } from '../src/contracts/config.ts'
import type { CheckoutAttestation, NativeCheck, RemoteCheckRequirement } from '../src/contracts/model.ts'
import { verifyNativeCheck } from '../src/domain/ci.ts'
import { authenticateCheckoutAttestation, checkoutAttestationBytes } from '../src/domain/checkout-evidence.ts'
import { deriveWorkflow } from '../src/domain/workflow.ts'
import { scenario } from './helpers.ts'

const sourceHead = 'a'.repeat(40), targetHead = 'b'.repeat(40), mergeHead = 'c'.repeat(40)
const at = '2026-12-02T00:00:00.000Z', now = Date.parse(at)
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const checkoutKey = publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')
const requirement: RemoteCheckRequirement = { instance: 'https://api.github.com', project: 'owner/repo', name: 'tests', kind: 'check-run', trustedSource: { provider: 'github', appId: '10', workflowId: '20' }, revisionKind: 'head', checkoutKey }
const claim: CheckoutAttestation = {
  version: 1, instance: requirement.instance, project: requirement.project, repositoryId: '100', pullRequestId: '200',
  checkId: 'check-30', checkName: 'tests', source: requirement.trustedSource, runId: '40',
  attemptKind: 'workflow-run', attempt: 1, revisionKind: 'head', oid: sourceHead, sourceHead, targetHead,
}
function proofFor(changes: Partial<CheckoutAttestation> = {}) {
  const signedClaim = { ...claim, ...changes }
  const attestation = { claim: signedClaim, signature: sign(null, checkoutAttestationBytes(signedClaim), privateKey).toString('base64url') }
  const verified = authenticateCheckoutAttestation(attestation, checkoutKey)
  assert.ok(verified)
  return { runId: signedClaim.runId, runAttempt: signedClaim.attempt, artifactId: '50', digest: verified.digest, attestation }
}
const evidence: NativeCheck = {
  id: 'check-30', name: 'tests', head: sourceHead, provider: 'github', status: 'completed', conclusion: 'success',
  detailsUrl: 'https://github.com/owner/repo/actions/runs/40', startedAt: at, completedAt: at, fetchedAt: at,
  provenance: { instance: requirement.instance, project: requirement.project, kind: requirement.kind, source: requirement.trustedSource, runId: '40', runAttempt: 1, repositoryId: '100', pullRequestId: '200' },
  testedRevision: { kind: 'head', oid: sourceHead, sourceHead, targetHead: null, proof: proofFor() },
}
const expected = { sourceHead, targetHead, mergeGroup: null, now }

test('check_configuration_distinguishes_local_argv_from_remote_trusted_source_requirements', () => {
  assert.equal(checkConfigSchema.safeParse({ id: 'unit', source: 'local', argv: ['node', '--test'] }).success, true)
  assert.equal(checkConfigSchema.safeParse({ id: 'unit', source: 'remote', requirement }).success, true)
  assert.equal(checkConfigSchema.safeParse({ id: 'unit', source: 'remote', argv: ['node', '--test'] }).success, false)
  assert.equal(checkConfigSchema.safeParse({ id: 'unit', source: 'local', requirement }).success, false)
  assert.equal(checkConfigSchema.safeParse({ id: 'unit', source: 'forgejo', requirement }).success, false)
  assert.equal(checkConfigSchema.safeParse({ id: 'unit', source: 'remote', requirement: { ...requirement, instance: 'https://user:secret@example.invalid/' } }).success, false)
})

test('native_ci_requires_exact_trusted_origin_revision_run_and_fresh_success_evidence', () => {
  assert.equal(verifyNativeCheck(requirement, evidence, expected).accepted, true)
  const wrong: NativeCheck[] = [
    { ...evidence, head: targetHead },
    { ...evidence, name: 'another-test' },
    { ...evidence, provenance: { ...evidence.provenance!, project: 'attacker/repo' } },
    { ...evidence, provenance: { ...evidence.provenance!, source: { provider: 'github', appId: '999', workflowId: '20' } } },
    { ...evidence, provenance: { ...evidence.provenance!, runAttempt: 2 } },
    { ...evidence, testedRevision: { kind: 'unknown' } },
    { ...evidence, testedRevision: undefined },
    { ...evidence, fetchedAt: undefined },
    { ...evidence, status: 'in_progress', conclusion: null },
    { ...evidence, conclusion: 'neutral' },
    { ...evidence, conclusion: 'skipped' },
  ]
  for (const changed of wrong) assert.equal(verifyNativeCheck(requirement, changed, expected).accepted, false, JSON.stringify(changed))
  assert.equal(verifyNativeCheck(requirement, evidence, { ...expected, now: now + 30_001 }).reason, 'stale')
  assert.equal(verifyNativeCheck(requirement, evidence, { ...expected, now: now - 1 }).reason, 'stale')
})

test('head_test_merge_and_merge_group_evidence_have_distinct_revision_bindings', () => {
  assert.ok(evidence.testedRevision && evidence.testedRevision.kind !== 'unknown')
  const testMerge: NativeCheck = { ...evidence, testedRevision: { ...evidence.testedRevision, kind: 'test-merge', oid: mergeHead, targetHead, proof: proofFor({ revisionKind: 'test-merge', oid: mergeHead }) } }
  assert.equal(verifyNativeCheck(requirement, testMerge, expected).accepted, false)
  const mergeRequirement = { ...requirement, revisionKind: 'test-merge' as const }
  assert.equal(verifyNativeCheck(mergeRequirement, testMerge, expected).accepted, true)
  assert.equal(verifyNativeCheck(mergeRequirement, testMerge, { ...expected, targetHead: 'e'.repeat(40) }).accepted, false)
  const group: NativeCheck = { ...evidence, head: mergeHead, testedRevision: { ...evidence.testedRevision, kind: 'merge-group', oid: mergeHead, targetHead, proof: proofFor({ revisionKind: 'merge-group', oid: mergeHead }) } }
  const groupRequirement = { ...requirement, revisionKind: 'merge-group' as const }
  assert.equal(verifyNativeCheck(groupRequirement, group, expected).accepted, false)
  assert.equal(verifyNativeCheck(groupRequirement, group, { ...expected, mergeGroup: mergeHead }).accepted, true)
})

test('workflow_remote_gate_cannot_be_unlocked_by_a_local_style_green_attempt_or_stale_native_evidence', () => {
  const f = scenario({ policy: { designRequired: false, acceptanceRequired: false, checks: [{ id: 'native', source: 'remote', requirement }] }, facts: { now } })
  const attempt = f.facts.workflow.checkAttempts['attempt-native']!
  assert.equal(deriveWorkflow(f.task, f.facts, f.policy).phase, 'checks')
  assert.equal(attempt.state, 'passed')
  assert.ok(evidence.testedRevision && evidence.testedRevision.kind !== 'unknown')
  attempt.nativeEvidence = { ...evidence, head: attempt.head, testedRevision: { ...evidence.testedRevision, oid: attempt.head, sourceHead: attempt.head, proof: proofFor({ oid: attempt.head, sourceHead: attempt.head, targetHead: f.facts.workflow.stamp.baseOid! }) } }
  assert.equal(deriveWorkflow(f.task, f.facts, f.policy).phase, 'merge_pending')
  assert.equal(deriveWorkflow(f.task, { ...f.facts, now: now + 30_001 }, f.policy).phase, 'checks')
})

test('checkout proof rejects tampering, foreign signers and replay against a different native run', () => {
  assert.ok(evidence.testedRevision && evidence.testedRevision.kind !== 'unknown')
  const proof = proofFor()
  const check = (replacement: typeof proof) => verifyNativeCheck(requirement, {
    ...evidence, testedRevision: { kind: 'head', oid: sourceHead, sourceHead, targetHead: null, proof: replacement },
  }, expected)
  assert.equal(verifyNativeCheck({ ...requirement, checkoutKey: undefined }, evidence, expected).reason, 'invalid_evidence')
  const foreignKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')
  assert.equal(verifyNativeCheck({ ...requirement, checkoutKey: foreignKey }, evidence, expected).reason, 'invalid_evidence')
  assert.equal(check({ ...proof, digest: 'e'.repeat(64) }).reason, 'invalid_evidence')
  assert.equal(check({ ...proof, attestation: { ...proof.attestation, claim: { ...claim, oid: targetHead } } }).reason, 'invalid_evidence')
  assert.equal(check(proofFor({ pullRequestId: '201' })).reason, 'wrong_source')
  assert.equal(check(proofFor({ attemptKind: 'job' })).reason, 'wrong_source')
  assert.equal(verifyNativeCheck(requirement, evidence, { ...expected, targetHead: 'e'.repeat(40) }).reason, 'wrong_revision')
})
