import test from 'node:test'
import assert from 'node:assert/strict'

import { parseCommand } from '../src/contracts/commands.ts'
import { parseConfig } from '../src/contracts/config.ts'
import { oidSchema } from '../src/contracts/model.ts'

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
