import assert from 'node:assert/strict'
import test from 'node:test'
import { backendBasisSchema, backendCapabilitiesSchema, backendMutationSchema } from '../src/contracts/backend.ts'
import { nativePullRequestSchema } from '../src/contracts/model.ts'
import { platformTime } from './platform-fixture.ts'

test('remote_pr_mutations_require_complete_source_and_target_identities_including_forks', () => {
  const repository = { type: 'github', instance: 'https://api.github.com', project: 'owner/project', nativeId: '100' }
  const source = { repository: { ...repository, project: 'fork/project', nativeId: '200' }, ref: 'refs/heads/feature', oid: 'a'.repeat(40) }
  const targetBranch = { repository, ref: 'refs/heads/main', oid: 'b'.repeat(40) }
  const valid = { kind: 'pull_request.create', target: { type: 'github', instance: repository.instance, project: repository.project }, title: 'Change', body: '', source, targetBranch }
  assert.equal(backendMutationSchema.safeParse(valid).success, true)
  assert.equal(backendMutationSchema.safeParse({ ...valid, source: undefined, sourceBranch: 'feature' }).success, false)
  const ref = { ...repository, objectType: 'pr', nativeNumber: 3 }
  const observed = { ref, displayNumber: 3, title: 'Change', sourceBranch: 'feature', targetRef: targetBranch.ref, head: source.oid, baseOid: targetBranch.oid, draft: false, state: 'open', revision: 'observation-digest', fetchedAt: platformTime, source, target: targetBranch }
  assert.equal(nativePullRequestSchema.safeParse(observed).success, true)
  assert.equal(nativePullRequestSchema.safeParse({ ...observed, source: { ...source, oid: 'c'.repeat(40) } }).success, false)
  assert.equal(nativePullRequestSchema.safeParse({ ...observed, target: { ...targetBranch, repository: source.repository } }).success, false)
})

test('observed_revision_and_atomic_write_token_are_independent_and_guards_are_per_operation', () => {
  const basis = backendBasisSchema.parse({ ref: null, expectedRevision: 'observed-content-hash', expectedHead: null, writeCondition: null })
  assert.equal(basis.writeCondition, null)
  assert.equal(backendBasisSchema.safeParse({ ...basis, writeCondition: { kind: 'etag-read', token: 'validator' } }).success, false)
  const capabilities = { taskQuery: true, taskMutation: true, pullRequestQuery: true, pullRequestPublication: true, reviewQuery: false, checksQuery: false, conditionalUpdate: false, expectedHeadMerge: true, markerReconcile: true, guards: { taskUpdate: 'refresh-only', taskClose: 'refresh-only', pullRequestUpdate: 'refresh-only', mergeHead: true, mergeTarget: false } }
  assert.equal(backendCapabilitiesSchema.parse(capabilities).guards.mergeTarget, false)
  assert.equal(backendCapabilitiesSchema.safeParse({ ...capabilities, guards: undefined }).success, false)
})
