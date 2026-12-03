import assert from 'node:assert/strict'
import test from 'node:test'
import { detectForgejoCapabilities } from '../src/backends/forgejo/capabilities.ts'
import { ForgejoBackend } from '../src/backends/forgejo/index.ts'
import { forgejoSchema, forgejoVersion, platformFixture } from './platform-fixture.ts'

test('forgejo_read_capabilities_require_matching_version_and_actual_endpoint_and_field_shapes', () => {
  const actual = detectForgejoCapabilities(forgejoVersion.version, forgejoSchema)
  assert.equal(actual.capabilities.taskQuery, true)
  assert.equal(actual.capabilities.taskMutation, true)
  assert.equal(actual.capabilities.pullRequestQuery, true)
  assert.equal(actual.schemaSupportsExpectedHead, true)
  assert.equal(actual.capabilities.expectedHeadMerge, true)
  assert.equal(actual.capabilities.guards.mergeTarget, false, 'the head guard does not bind the target tip')
  assert.equal(detectForgejoCapabilities('99.0.0', forgejoSchema).capabilities.taskQuery, false)
  assert.equal(detectForgejoCapabilities('16.0.7', forgejoSchema).capabilities.pullRequestQuery, false)
  const otherVersion = structuredClone(forgejoSchema) as { info: { version: string } }
  otherVersion.info.version = '16.0.7'
  assert.equal(detectForgejoCapabilities('16.0.7', otherVersion).schemaSupportsExpectedHead, true)
  assert.equal(detectForgejoCapabilities('16.0.7', otherVersion).capabilities.expectedHeadMerge, false)
  const missing = structuredClone(forgejoSchema) as { definitions: Record<string, { properties: Record<string, unknown> }> }
  delete missing.definitions.Issue!.properties.labels
  delete missing.definitions.MergePullRequestOption!.properties.head_commit_id
  const partial = detectForgejoCapabilities(forgejoVersion.version, missing)
  assert.equal(partial.capabilities.taskQuery, false)
  assert.equal(partial.capabilities.taskMutation, false)
  assert.equal(partial.capabilities.pullRequestQuery, true)
  assert.equal(partial.schemaSupportsExpectedHead, false)
  assert.equal(partial.capabilities.guards.mergeHead, false)
  assert.notEqual(partial.openapiDigest, actual.openapiDigest)
})

test('forgejo_unknown_instances_refuse_native_reads_before_requesting_repository_objects', async t => {
  const f = await platformFixture(t, (request, response) => {
    if (request.url === '/api/v1/version') response.end(JSON.stringify({ version: '99.0.0' }))
    else response.end(JSON.stringify(forgejoSchema))
  })
  const backend = await ForgejoBackend.connect({ baseUrl: f.origin, owner: 'Owner', repository: 'Project', credential: async () => 'fixture-secret' })
  assert.equal(backend.contractEvidence().version, '99.0.0')
  assert.equal(backend.capabilities().taskQuery, false)
  await assert.rejects(() => backend.listTasks({ project: { type: 'forgejo', instance: f.origin, project: 'owner/project' }, state: 'open', limit: 10, cursor: null }), /capability_missing/)
  assert.equal(f.requests.length, 2)
  assert.ok(f.requests.every(request => !request.path.includes('/repos/')))
})
