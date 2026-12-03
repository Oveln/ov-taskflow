import test from 'node:test'
import assert from 'node:assert/strict'

import { parseCommand } from '../src/contracts/commands.ts'
import { parseConfig } from '../src/contracts/config.ts'
import { branchNameSchema, branchRefSchema, taskKeySchema, oidSchema } from '../src/contracts/model.ts'
import { fileProcess } from './process-fixture.ts'

// The design's minimal configuration example, copied verbatim from
// docs/superpowers/specs/2026-11-30-taskflow-service-design.md section 5.
const validConfig = {
  schemaVersion: 1,
  minimumWriterProtocol: 1,
  backend: { type: 'local' },
  repository: { targetBranch: 'main' },
  workflow: {
    designRequired: true,
    reviewers: [
      { id: 'behavior', focus: '需求、行为与边界' },
      { id: 'quality', focus: '代码、测试与回归' },
    ],
    checks: [{ id: 'test', source: 'local', argv: ['node', '--test'] }],
    acceptanceRequired: true,
    maxActiveTasks: 4,
    maxRepairRounds: 3,
    minimumDecisionEvidence: 'operator-attested',
  },
}

test('accepts_exact_design_config', () => {
  const parsed = parseConfig(validConfig)
  assert.equal(parsed.backend.type, 'local')
  assert.deepEqual(parsed, validConfig)
})

test('rejects_unknown_backend_and_duplicate_reviewers', () => {
  assert.throws(() => parseConfig({ ...validConfig, backend: { type: 'other' } }))
  assert.throws(() => parseConfig({ ...validConfig, workflow: { ...validConfig.workflow, reviewers: [{ id: 'a' }, { id: 'a' }] } }))
  assert.throws(() =>
    parseConfig({
      ...validConfig,
      workflow: {
        ...validConfig.workflow,
        reviewers: [
          { id: 'a', focus: 'requirements' },
          { id: 'a', focus: 'quality' },
        ],
      },
    }),
  )
})

test('requires_request_id_and_expected_version_for_existing_tasks', () => {
  const expectedVersion = {
    taskVersion: 1,
    requirementsVersion: 1,
    feedbackVersion: 0,
    configRevision: 0,
    designHash: null,
    revisionId: null,
    head: null,
    targetRef: null,
    baseOid: null,
  }
  const envelope = {
    schemaVersion: 1,
    requestId: 'req-1',
    expectedVersion,
    command: { kind: 'feedback', taskId: 1, sourceRef: 'user', rawText: 'change it', targetRole: 'implement' },
  }
  assert.equal(parseCommand(envelope).command.kind, 'feedback')
  assert.throws(() => parseCommand({ ...envelope, requestId: '' }))
  assert.throws(() => parseCommand({ ...envelope, expectedVersion: null }))
  assert.throws(() => parseCommand({ ...envelope, command: { kind: 'not.a.command' } }))
  const created = parseCommand({
    schemaVersion: 1,
    requestId: 'req-2',
    expectedVersion: null,
    command: { kind: 'task.create', title: 'new task', body: '', target: null, acceptance: null, policy: null },
  })
  assert.equal(created.command.kind, 'task.create')
})

test('refuses_array_shaped_oid', () => {
  const sha1 = 'a'.repeat(40)
  const sha256 = '0123456789abcdef'.repeat(4)
  assert.equal(oidSchema.parse(sha1), sha1)
  assert.equal(oidSchema.parse(sha256), sha256)
  assert.throws(() => oidSchema.parse([sha1]))
  assert.throws(() => oidSchema.parse({ sha: sha1 }))
  assert.throws(() => oidSchema.parse('a'.repeat(39)))
  assert.throws(() => oidSchema.parse('A'.repeat(40)))
  assert.throws(() => oidSchema.parse('z'.repeat(40)))
  assert.throws(() => oidSchema.parse(sha1 + 'a'))
})

test('branch_schema_matches_real_git_including_unicode_and_components', () => {
  for (const name of ['main', '功能/任务', 'emoji/🚀', 'feature/.hidden', 'feature/x.lock/next', 'x.lock', 'HEAD', '-bad', 'a..b', 'a@{b', 'a/b.', 'a//b', 'a\\b', 'a b']) {
    const git = fileProcess('git', ['check-ref-format', '--branch', name], process.cwd())
    assert.equal(branchNameSchema.safeParse(name).success, git.status === 0, name)
    if (git.status === 0) assert.equal(branchRefSchema.parse('refs/heads/' + name), 'refs/heads/' + name)
  }
})

test('task_keys_reject_windows_devices_but_keep_safe_prefixes', () => {
  for (const key of ['con', 'prn', 'aux', 'nul', 'com1', 'com9', 'lpt1', 'lpt9']) assert.equal(taskKeySchema.safeParse(key).success, false, key)
  for (const key of ['task-con', 'task-nul', 'task-com1', 'task-lpt1', 'com0', 'lpt10']) assert.equal(taskKeySchema.safeParse(key).success, true, key)
})

// --- Policy overrides share the configuration uniqueness rules (fix round 1, finding I1) ---

const expectedVersion = {
  taskVersion: 2,
  requirementsVersion: 1,
  feedbackVersion: 0,
  configRevision: 1,
  designHash: null,
  revisionId: null,
  head: null,
  targetRef: null,
  baseOid: null,
}

function workflowPolicy(overrides: { reviewers?: unknown; checks?: unknown } = {}) {
  return {
    designRequired: true,
    reviewers: [
      { id: 'behavior', focus: 'requirements and boundaries' },
      { id: 'quality', focus: 'code, tests and regressions' },
    ],
    checks: [{ id: 'test', source: 'local', argv: ['node', '--test'] }],
    acceptanceRequired: true,
    maxActiveTasks: 4,
    maxRepairRounds: 3,
    minimumDecisionEvidence: 'operator-attested',
    ...overrides,
  }
}

type PolicyRoute = 'create' | 'adopt' | 'update'

// Every route that accepts a policy override goes through the same public parseCommand entry point.
function policyOverrideEnvelope(route: PolicyRoute, policy: unknown) {
  const base = { schemaVersion: 1, requestId: `req-${route}` }
  if (route === 'create') {
    return { ...base, expectedVersion: null, command: { kind: 'task.create', title: 'task', body: '', target: null, acceptance: null, policy } }
  }
  if (route === 'adopt') {
    return {
      ...base,
      expectedVersion: null,
      command: {
        kind: 'task.adopt',
        nativeRef: { type: 'github', instance: 'gh', project: 'owner/repo', objectType: 'issue', nativeId: '12' },
        pullRequestRef: null,
        target: null,
        acceptance: null,
        policy,
      },
    }
  }
  return {
    ...base,
    expectedVersion,
    command: { kind: 'task.update', taskId: 1, title: 'updated title', body: null, acceptance: null, policy, target: null },
  }
}

const POLICY_ROUTES: PolicyRoute[] = ['create', 'adopt', 'update']

test('rejects_duplicate_reviewer_ids_in_policy_override', () => {
  const duplicated = workflowPolicy({
    reviewers: [
      { id: 'behavior', focus: 'requirements and boundaries' },
      { id: 'behavior', focus: 'code, tests and regressions' },
    ],
  })
  for (const route of POLICY_ROUTES) {
    assert.throws(() => parseCommand(policyOverrideEnvelope(route, duplicated)), /duplicate reviewer id/, `duplicate reviewer ids must be refused on ${route}`)
  }
})

test('rejects_duplicate_check_ids_in_policy_override', () => {
  const duplicated = workflowPolicy({
    checks: [
      { id: 'test', source: 'local', argv: ['node', '--test'] },
      { id: 'test', source: 'remote', requirement: { instance: 'https://api.github.com', project: 'owner/repo', name: 'tests', kind: 'check-run', trustedSource: { provider: 'github', appId: '10', workflowId: '20' }, revisionKind: 'head' } },
    ],
  })
  for (const route of POLICY_ROUTES) {
    assert.throws(() => parseCommand(policyOverrideEnvelope(route, duplicated)), /duplicate check id/, `duplicate check ids must be refused on ${route}`)
  }
})

test('accepts_unique_policy_override_through_public_command_paths', () => {
  for (const route of POLICY_ROUTES) {
    const parsed = parseCommand(policyOverrideEnvelope(route, workflowPolicy()))
    const command = parsed.command
    if (command.kind !== 'task.create' && command.kind !== 'task.adopt' && command.kind !== 'task.update') {
      assert.fail(`unexpected command kind ${command.kind} on ${route}`)
    }
    assert.deepEqual(
      command.policy?.reviewers.map((reviewer) => reviewer.id),
      ['behavior', 'quality'],
      `unique reviewer ids must survive parsing on ${route}`,
    )
    assert.deepEqual(
      command.policy?.checks.map((check) => check.id),
      ['test'],
      `unique check ids must survive parsing on ${route}`,
    )
  }
})
