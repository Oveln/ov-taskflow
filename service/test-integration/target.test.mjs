import assert from 'node:assert/strict'
import test from 'node:test'
import { observeTarget, parseTarget, runIntegration } from '../scripts/integration.mjs'

const fixture = {
  provider: 'github', purpose: 'dedicated-taskflow-test', owner: 'fixtures', repository: 'taskflow',
  credentialRef: 'gh', issue: { id: '1001', number: 1, state: 'closed' },
  pullRequest: { id: '1002', number: 2, state: 'merged', head: 'a'.repeat(40), base: 'b'.repeat(40) },
}

test('integration without an explicit test target never opens a backend', async () => {
  await assert.rejects(runIntegration(['github'], {
    env: { GH_REPO: 'fixtures/taskflow' }, connect: () => assert.fail('backend opened'),
  }), { code: 'test_target_required' })
  assert.throws(() => parseTarget('forgejo', { ...fixture, provider: 'forgejo', credentialRef: 'git-credential', baseUrl: 'https://user:token@example.invalid' }), { code: 'test_target_required' })
})

for (const provider of ['forgejo', 'github']) {
  test(provider + ' receipt is bound to the pinned objects and excludes provider content', async () => {
    const target = parseTarget(provider, provider === 'github' ? fixture : {
      ...fixture, provider, credentialRef: 'git-credential', baseUrl: 'https://forgejo.example.invalid/team/',
    })
    const { issue, pullRequest } = fixture
    const project = fixture.owner + '/' + fixture.repository
    const backend = {
      getTask: async ref => {
        assert.equal(ref.nativeId, issue.id)
        assert.equal(ref.nativeNumber, issue.number)
        assert.equal(ref.project, project)
        return { ref, displayNumber: issue.number, state: issue.state, body: 'private text' }
      },
      getPullRequest: async ref => ({
        ref, displayNumber: pullRequest.number, state: pullRequest.state,
        head: pullRequest.head, baseOid: pullRequest.base, title: 'private text',
        source: { repository: { project } }, target: { repository: { project } },
      }),
      capabilities: () => ({ expectedHeadMerge: true }),
      ...(provider === 'forgejo' ? { contractEvidence: () => ({ version: '16.0.7', openapiDigest: 'd'.repeat(64) }) } : {}),
    }
    const receipt = await observeTarget(target, async () => backend)
    assert.equal(receipt.issue.id, issue.id)
    assert.equal(receipt.pullRequest.head, pullRequest.head)
    assert.equal(receipt.contract?.version ?? null, provider === 'forgejo' ? '16.0.7' : null)
    assert.ok(!JSON.stringify(receipt).includes('private text'))
    await assert.rejects(observeTarget({
      ...target, pullRequest: { ...target.pullRequest, head: 'c'.repeat(40) },
    }, async () => backend), { code: 'remote_conflict' })
  })
}
