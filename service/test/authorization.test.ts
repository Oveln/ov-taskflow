import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CapabilityStore } from '../src/server/auth.ts'
import type { CapabilitySecret } from '../src/server/auth.ts'
import { assessDirectoryPermissions, assessFilePermissions } from '../src/server/permissions.ts'
import type { TestContext } from 'node:test'
import type { AssignmentScope } from '../src/contracts/model.ts'
import type { CommandEnvelope } from '../src/contracts/commands.ts'
import { actorContextSchema } from '../src/contracts/model.ts'
import { decide } from '../src/domain/decisions.ts'
import { privateDirectoryFixture, scenario } from './helpers.ts'

const NOW = '2026-11-30T12:00:00Z'

function session(id: string) {
  return { harness: 'fixture', installation: 'test', session: id }
}

function scope(overrides: Partial<AssignmentScope> = {}): AssignmentScope {
  return {
    projectId: 'project',
    taskId: 1,
    taskKey: 'task-1',
    role: 'implement',
    assignmentId: 'implement-assignment',
    principalId: 'implementer',
    reviewerId: null,
    writerId: 'writer-a',
    sessionRef: session('implement'),
    evidenceLevel: 'assignment-scoped',
    stamp: { taskVersion: 1, requirementsVersion: 1, feedbackVersion: 0, configRevision: 0, designHash: null, revisionId: 'revision-1', head: 'b'.repeat(40), targetRef: 'refs/heads/main', baseOid: 'a'.repeat(40) },
    expiresAt: null,
    ...overrides,
  }
}

function storeFixture(t: TestContext) {
  const trustedRoot = privateDirectoryFixture(t, 'authorization-root', tmpdir())
  const directory = privateDirectoryFixture(t, 'authorization-store', trustedRoot)
  let id = 0
  let secret = 0
  const clock = { now: () => NOW }
  const ids = { next: (prefix: string) => prefix + '-' + ++id }
  const secrets = { nextSecret: () => 'test-capability-secret-' + String(++secret).padStart(2, '0') + '-' + 'z'.repeat(40) }
  const store = new CapabilityStore({ directory, trustedRoot, clock, ids, secrets })
  const reopen = (now = NOW) => new CapabilityStore({ directory, trustedRoot, clock: { now: () => now }, ids, secrets })
  return { directory, trustedRoot, clock, ids, seals: secrets, store, reopen }
}

function reviewEnvelope(f: ReturnType<typeof scenario>, evidenceLevel: 'host-verified' | 'assignment-scoped' | 'operator-attested' = 'assignment-scoped', requestId = 'spoofed-review-1'): CommandEnvelope {
  return {
    schemaVersion: 1,
    requestId,
    expectedVersion: { ...f.facts.workflow.stamp },
    command: { kind: 'review.submit', taskId: 1, revisionId: 'revision-1', verdict: 'approve', findings: [], resolutions: [], evidenceLevel },
  }
}

test('capability_store_persists_only_a_hash_and_verifies_after_restart', async (t) => {
  const f = storeFixture(t)
  const issued: CapabilitySecret = await f.store.issue(scope())
  assert.ok(issued.secret.length >= 32)
  assert.equal(issued.scope.assignmentId, 'implement-assignment')

  const names = readdirSync(f.directory).filter((name) => name.endsWith('.json'))
  assert.equal(names.length, 1)
  const raw = readFileSync(join(f.directory, names[0]!), 'utf8')
  assert.equal(raw.includes(issued.secret), false, 'raw bearer secret must never be persisted')
  const record = JSON.parse(raw)
  assert.equal(record.secret, undefined)
  assert.equal(record.secretHash, createHash('sha256').update(issued.secret).digest('hex'))
  assert.equal(record.scope.assignmentId, 'implement-assignment')

  // A fresh process (new instance over the same directory) can still verify the bearer token.
  const actor = await f.reopen().verify(issued.secret)
  assert.equal(actorContextSchema.safeParse(actor).success, true)
  assert.equal(actor.role, 'implement')
  assert.equal(actor.assignmentId, 'implement-assignment')
  assert.equal(actor.principalId, 'implementer')
  assert.equal(actor.evidenceLevel, 'assignment-scoped')
  assert.deepEqual([...actor.scopes].sort(), ['project:project', 'task:1'])

  await assert.rejects(() => f.reopen().verify('forged-secret-' + 'q'.repeat(40)), /authorization_required/)
  const directoryAssessment = assessDirectoryPermissions(f.directory, { trustedRoot: f.trustedRoot })
  assert.equal(directoryAssessment.private, true, directoryAssessment.detail)
  const fileAssessment = assessFilePermissions(join(f.directory, names[0]!), { trustedRoot: f.trustedRoot })
  assert.equal(fileAssessment.private, true, fileAssessment.detail)
  if (process.platform !== 'win32') {
    assert.equal(statSync(f.directory).mode & 0o077, 0, 'capability directory must not be group/world accessible')
    assert.equal(statSync(join(f.directory, names[0]!)).mode & 0o077, 0, 'capability file must not be group/world accessible')
  }
})

test('expired_and_revoked_capabilities_are_refused', async (t) => {
  const f = storeFixture(t)
  const expiring = await f.store.issue(scope({ assignmentId: 'expired-assignment', expiresAt: '2026-11-30T13:00:00Z' }))
  assert.equal((await f.store.verify(expiring.secret)).assignmentId, 'expired-assignment')
  await assert.rejects(() => f.reopen('2026-11-30T14:00:00Z').verify(expiring.secret), /authorization_required/)

  const live = await f.store.issue(scope({ assignmentId: 'revokable-assignment', expiresAt: null }))
  assert.equal((await f.store.verify(live.secret)).assignmentId, 'revokable-assignment')
  assert.equal(await f.store.revokeAssignment('revokable-assignment'), 1)
  await assert.rejects(() => f.store.verify(live.secret), /authorization_required/)
})

test('concurrent_assignment_issuance_returns_one_secret_and_retries_cannot_undo_revocation', async t => {
  const f = storeFixture(t)
  const results = await Promise.all(Array.from({ length: 3 }, () => f.store.issueForAssignment(scope())))
  const issued = results.filter((result): result is CapabilitySecret => result !== null)
  assert.equal(issued.length, 1)
  assert.equal(readdirSync(f.directory).filter(name => name.endsWith('.json')).length, 1)
  assert.equal((await f.store.verify(issued[0]!.secret)).assignmentId, scope().assignmentId)
  assert.equal(await f.reopen().issueForAssignment(scope()), null)
  assert.equal(await f.store.revokeAssignment(scope().assignmentId), 1)
  await assert.rejects(() => f.reopen().issueForAssignment(scope()), /continuation_unavailable/)
  await assert.rejects(() => f.store.verify(issued[0]!.secret), /authorization_required/)
  const otherProject = await f.store.issueForAssignment(scope({ projectId: 'other-project' }))
  assert.ok(otherProject)
  assert.equal((await f.store.verify(otherProject.secret)).scopes.includes('project:other-project'), true)
})

test('handover_invalidates_the_previous_owner_capability', async (t) => {
  const f = storeFixture(t)
  const issued = await f.store.issue(scope({ writerId: 'writer-a' }))
  assert.equal((await f.store.verify(issued.secret, { projectId: 'project', writerId: 'writer-a' })).principalId, 'implementer')
  await assert.rejects(() => f.store.verify(issued.secret, { projectId: 'project', writerId: 'writer-b' }), /authorization_required/)
  await assert.rejects(() => f.store.verify(issued.secret, { projectId: 'other-project', writerId: 'writer-a' }), /authorization_required/)

  const old = await f.store.issue(scope({ writerId: 'writer-old', assignmentId: 'old-owner-assignment' }))
  assert.equal(await f.store.revokeWriter('writer-old'), 1)
  await assert.rejects(() => f.store.verify(old.secret), /authorization_required/)
  const next = await f.store.issue(scope({ writerId: 'writer-new', assignmentId: 'new-owner-assignment' }))
  assert.equal((await f.store.verify(next.secret)).assignmentId, 'new-owner-assignment')
})

/** File-backed icacls invocation: this host denies named-pipe child capture. */
function icacls(argv: string[]): { status: number | null; stdout: string } {
  const directory = mkdtempSync(join(process.cwd(), '.b3-icacls-'))
  try {
    const out = join(directory, 'out')
    writeFileSync(out, '')
    const fd = openSync(out, 'w')
    try {
      const result = spawnSync('icacls', argv, { stdio: ['ignore', fd, fd], windowsHide: true, timeout: 15_000 })
      return { status: result.status, stdout: readFileSync(out, 'utf8') }
    } finally {
      closeSync(fd)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * A genuinely untrusted existing directory, built with real platform primitives.
 *
 * POSIX: a real directory with group/world write. The POSIX evaluator only reads the mode, so this
 * directory stays non-private regardless of trustedRoot and is never asserted private afterwards.
 * Windows: a real writable directory explicitly widened with a broad principal via icacls. Hosts
 * whose token cannot change DACLs (low-integrity sandboxes) must already present a verified real
 * ACL difference for the directory versus the trusted root; otherwise this fails loudly instead of
 * skipping or relying on an unchecked inherited sandbox SID.
 */
function untrustedCapabilityDirectory(t: TestContext, trustedRoot: string): string {
  if (process.platform !== 'win32') {
    const directory = mkdtempSync(join(process.cwd(), '.b3-untrusted-capability-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    chmodSync(directory, 0o777)
    const assessment = assessDirectoryPermissions(directory)
    assert.equal(assessment.private, false, 'fixture must be a real untrusted directory: ' + assessment.detail)
    assert.match(assessment.detail, /group\/world permissions/i)
    const withTrustedRoot = assessDirectoryPermissions(directory, { trustedRoot })
    assert.equal(withTrustedRoot.private, false, 'POSIX does not become private by swapping trustedRoot')
    return directory
  }
  const directory = mkdtempSync(join(tmpdir(), 'taskflow-unsafe-capability-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const grant = icacls([directory, '/grant', '*S-1-1-0:(OI)(CI)(W)'])
  const assessment = assessDirectoryPermissions(directory, { trustedRoot })
  assert.equal(assessment.private, false, (grant.status === 0
    ? 'an explicitly granted broad write principal must make the fixture untrusted: '
    : 'the host denied the explicit DACL grant and presents no real ACL difference; it cannot construct a genuinely untrusted directory: ') + assessment.detail)
  assert.match(assessment.detail, /can write the credential store but cannot write the trusted project root/i)
  return directory
}

test('capability_store_rejects_an_existing_untrusted_directory', async (t) => {
  // A directory another local principal can write is part of the authentication trust boundary:
  // it must be refused before issuance or verification, even if a valid-looking record exists.
  // The fixture is built per platform with real primitives and verified with the real evaluator;
  // the store must then refuse that exact directory (the standalone check is only a precondition).
  const trustedRoot = privateDirectoryFixture(t, 'authorization-boundary', tmpdir())
  const directory = untrustedCapabilityDirectory(t, trustedRoot)
  const crafted = 'crafted-secret-' + 'k'.repeat(40)
  writeFileSync(join(directory, createHash('sha256').update(crafted).digest('hex') + '.json'), JSON.stringify({
    schemaVersion: 1,
    capabilityId: 'crafted-capability',
    secretHash: createHash('sha256').update(crafted).digest('hex'),
    scope: scope(),
    status: 'active',
    issuedAt: NOW,
    expiresAt: null,
    revokedAt: null,
  }), { mode: 0o600 })
  let id = 0
  const store = new CapabilityStore({ directory, trustedRoot, clock: { now: () => NOW }, ids: { next: (prefix: string) => prefix + '-' + ++id }, secrets: { nextSecret: () => 'fresh-secret-' + 'm'.repeat(40) } })
  // Restore the specific boundary diagnostic: the code alone (or a bare authorization_required)
  // would not prove the refusal came from the credential-directory trust boundary.
  await assert.rejects(() => store.issue(scope()), (error: unknown) => error instanceof Error && 'code' in error && error.code === 'authorization_required' && /capability directory/i.test(error.message) && /not private/i.test(error.message))
  await assert.rejects(() => store.verify(crafted), /capability directory|permission|private|trust|authorization_required/i)
})

test('implementer_cannot_review_or_verify', async (t) => {
  const f = storeFixture(t)
  const issued = await f.store.issue(scope())
  const actor = await f.store.verify(issued.secret)
  assert.equal(actor.role, 'implement')

  const snapshot = scenario()
  const command = reviewEnvelope(snapshot, 'assignment-scoped', 'implementer-review-1')
  assert.throws(() => decide(snapshot.snapshot, command, snapshot.implementer), /authorization_required/)
  assert.throws(() => decide(snapshot.snapshot, command, actor), /authorization_required/)

  // A resolution is a review-line action; a role/assignment mismatch must never verify it.
  const g = scenario()
  g.facts.workflow.findings.finding = {
    findingId: 'finding', taskKey: 'task-1', reviewId: 'review-behavior', revisionId: 'revision-1', severity: 'major',
    summary: 'bug', evidence: null, status: 'fixed', repairIntent: 'repair', fixedInRevisionId: 'revision-1',
    createdAt: g.task.createdAt, updatedAt: g.task.updatedAt,
  }
  const verifyCommand = reviewEnvelope(g, 'assignment-scoped', 'implementer-verify-1')
  if (verifyCommand.command.kind !== 'review.submit') throw new Error('fixture')
  verifyCommand.command.resolutions = [{ findingId: 'finding', status: 'verified', note: 'self-verified' }]
  assert.throws(() => decide(g.snapshot, verifyCommand, g.implementer), /authorization_required/)
  assert.throws(() => decide(g.snapshot, verifyCommand, actor), /authorization_required/)
})

test('spoofed_session_does_not_upgrade_evidence', async (t) => {
  const f = storeFixture(t)
  const review = await f.store.issue(scope({
    role: 'review', assignmentId: 'review-behavior', principalId: 'reviewer-behavior', reviewerId: 'behavior',
    sessionRef: session('review-behavior'), evidenceLevel: 'assignment-scoped',
  }))
  const verified = await f.store.verify(review.secret)
  assert.equal(verified.role, 'review')
  assert.equal(verified.evidenceLevel, 'assignment-scoped')

  const snapshot = scenario()
  // The caller cannot award itself a stronger provenance than the verified capability carries.
  assert.throws(() => decide(snapshot.snapshot, reviewEnvelope(snapshot, 'host-verified'), verified), /authorization_required/)
  // A forged session reference cannot be substituted for the bound reviewer session.
  assert.throws(() => decide(snapshot.snapshot, reviewEnvelope(snapshot, 'assignment-scoped'), { ...verified, sessionRef: session('other') }), /authorization_required/)
  // Caller-supplied role/assignment strings cannot turn an implementer into a reviewer.
  assert.throws(() => decide(snapshot.snapshot, reviewEnvelope(snapshot, 'assignment-scoped'), { ...verified, role: 'implement', assignmentId: 'implement' }), /authorization_required/)

  // A shared operator-attested credential is reported as operator-attested and never upgraded.
  const shared = await f.store.issue(scope({
    role: 'review', assignmentId: 'review-quality', principalId: 'reviewer-quality', reviewerId: 'quality',
    sessionRef: session('review-quality'), evidenceLevel: 'operator-attested',
  }))
  assert.equal((await f.store.verify(shared.secret)).evidenceLevel, 'operator-attested')
})
