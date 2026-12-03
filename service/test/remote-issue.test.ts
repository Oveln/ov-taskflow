import assert from 'node:assert/strict'
import test from 'node:test'
import { createApplication } from '../src/application/service.ts'
import { ForgejoBackend } from '../src/backends/forgejo/index.ts'
import { GitHubBackend } from '../src/backends/github/index.ts'
import type { CommandEnvelope } from '../src/contracts/commands.ts'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { GitProjectStore, initializeProject } from '../src/infrastructure/git/store.ts'
import { repoFixture, unwrap } from './helpers.ts'
import { actor, config } from './local-fixture.ts'
import { forgejoPlatformFixture, githubIssue, platformFixture, platformTime } from './platform-fixture.ts'

for (const type of ['github', 'forgejo'] as const) {
  test(type + ' Issue creation and update journal each write and confirm only verified native state', async t => {
    const repo = await repoFixture(t), repository = await locateRepository(repo.root)
    const connect = type === 'forgejo' ? forgejoPlatformFixture : platformFixture
    let issue = githubIssue, visible = type === 'github', creates = 0, ambiguous = false
    let issueReads = 0, driftAt = -1, patchLoss = false
    const patches: unknown[] = []
    const remote = await connect(t, (request, response) => {
      const url = new URL(request.url!, 'http://fixture')
      if (request.method === 'POST' && url.pathname.endsWith('/issues')) {
        creates++
        let body = ''
        request.setEncoding('utf8')
        request.on('data', chunk => { body += chunk })
        request.on('end', () => {
          issue = { ...githubIssue, ...JSON.parse(body), ...(type === 'forgejo' ? { pull_request: null } : {}) }
          if (type === 'forgejo') request.socket.destroy()
          else { response.writeHead(201); response.end(JSON.stringify(issue)) }
        })
      } else if (request.method === 'PATCH' && url.pathname.endsWith('/issues/7')) {
        let body = ''
        request.setEncoding('utf8')
        request.on('data', chunk => { body += chunk })
        request.on('end', () => {
          const fields = JSON.parse(body)
          patches.push(fields)
          issue = { ...issue, ...fields }
          if (patchLoss) request.socket.destroy()
          else response.end(JSON.stringify(issue))
        })
      } else if (url.pathname.endsWith('/issues')) {
        response.end(JSON.stringify(!visible ? [] : ambiguous ? [issue, { ...issue, id: 102, number: 8 }] : [issue]))
      } else if (url.pathname.endsWith('/issues/7') && visible) {
        issueReads++
        response.end(JSON.stringify(issueReads === driftAt ? { ...issue, updated_at: '2026-12-02T00:01:00.000Z' } : issue))
      }
      else { response.writeHead(404); response.end('{}') }
    })
    const clock = { now: () => platformTime }
    const options = { owner: 'Owner', repository: 'Project', credential: async () => 'fixture-secret', clock }
    const backend = type === 'forgejo' ? await ForgejoBackend.connect({ ...options, baseUrl: remote.origin })
      : new GitHubBackend({ ...options, apiRoot: remote.origin + '/' })
    // The hosted GitHub project uses a fixed instance identity. The test transport uses
    // loopback, so adapt the project input to that transport at the provider boundary.
    const port = backend.issueWriter!
    const provider = Object.create(backend) as typeof backend
    if (type === 'github') {
      const loopbackProject = { type, instance: remote.origin, project: 'owner/project' }
      const map = async (result: ReturnType<typeof port.create>) => {
        const value = await result
        if (!value.issue) return value
        const ref = { ...value.issue.ref, instance: 'https://api.github.com' }
        return { issue: { ...value.issue, ref }, outcome: { ...value.outcome, evidence: { ...value.outcome.evidence, nativeRef: ref } } }
      }
      Object.defineProperty(provider, 'issueWriter', { value: {
        create: (input: Parameters<typeof port.create>[0], signal?: AbortSignal) => map(port.create({ ...input, project: loopbackProject }, signal)),
        inspect: (input: Parameters<typeof port.inspect>[0]) => map(port.inspect({ ...input, project: loopbackProject })),
      } })
      const editor = backend.issueEditor!, getTask = backend.getTask.bind(backend)
      Object.defineProperty(provider, 'issueEditor', { value: {
        patch: (ref: Parameters<typeof editor.patch>[0], fields: Parameters<typeof editor.patch>[1], signal?: AbortSignal) =>
          editor.patch({ ...ref, instance: remote.origin }, fields, signal),
      } })
      Object.defineProperty(provider, 'getTask', { value: async (ref: Parameters<typeof getTask>[0]) => {
        const task = await getTask({ ...ref, instance: remote.origin })
        return { ...task, ref }
      } })
    }
    const configured = type === 'forgejo' ? { type, baseUrl: remote.origin, owner: 'Owner', repository: 'Project', credentialRef: 'fixture' } as const
      : { type, owner: 'Owner', repository: 'Project', credentialRef: 'fixture' } as const
    await initializeProject(repository, { ...config, backend: configured }, actor)
    let sequence = 0
    const connectApp = async () => createApplication({ backends: { get: () => provider }, store: await GitProjectStore.open(repository),
      repository, workspace: null, executor: null, clock, ids: { next: kind => kind + '-' + ++sequence } })
    const app = await connectApp()
    const envelope = { schemaVersion: 1, requestId: 'create-native-issue', expectedVersion: null,
      command: { kind: 'task.create', title: 'Synthetic creation', body: 'First\r\nSecond', target: null, acceptance: null, policy: null } } satisfies CommandEnvelope
    const first = await app.execute(envelope, actor)
    const store = await GitProjectStore.open(repository)
    if (type === 'forgejo') {
      assert.equal(unwrap<{ status: string }>(first).status, 'uncertain')
      const pending = await store.read()
      assert.deepEqual(pending.managedNativeTasks ?? {}, {})
      assert.equal(Object.values(pending.operations)[0]?.attempts, 1)
      const duplicate = await app.execute({ ...envelope, requestId: 'another-create' }, actor)
      assert.equal(duplicate.ok ? null : duplicate.error.code, 'operation_uncertain')
      const conflict = await app.execute({ ...envelope, command: { ...envelope.command, title: 'Different input' } }, actor)
      assert.equal(conflict.ok ? null : conflict.error.code, 'request_digest_mismatch')
      const expectedVersion = Object.values(pending.operations)[0]!.stamp
      const crossCommand = await app.execute({ ...envelope, expectedVersion, command: { kind: 'task.sync', taskId: 1 } }, actor)
      assert.equal(crossCommand.ok ? null : crossCommand.error.code, 'request_digest_mismatch')
      const restarted = await connectApp()
      assert.deepEqual(await restarted.execute(envelope, actor), first)
      visible = true
      ambiguous = true
      assert.deepEqual(await restarted.execute(envelope, actor), first)
      ambiguous = false
    }
    const completed = await (await connectApp()).execute(envelope, actor)
    const id = unwrap<{ taskId: number; operationId: string }>(completed)
    assert.equal(id.taskId, 1)
    assert.equal(creates, 1)
    assert.match(issue.body, /^<!-- ov-taskflow-issue:[a-f0-9]{64} -->\n\nFirst\nSecond$/)
    const after = await store.read()
    assert.equal(after.managedNativeTasks?.['1']?.issue.nativeId, '101')
    assert.equal(after.operations[id.operationId]?.state, 'confirmed')
    assert.equal(after.operations[id.operationId]?.attempts, 1)
    assert.deepEqual(after.localTasks, {})
    assert.deepEqual(await app.execute(envelope, actor), completed)
    assert.equal(creates, 1)

    const update = {
      schemaVersion: 1, requestId: 'edit-native-title', expectedVersion: after.workflows['task-1']!.stamp,
      command: { kind: 'task.update', taskId: 1, title: 'Edited title', body: null, acceptance: null, policy: null, target: null },
    } satisfies CommandEnvelope
    driftAt = issueReads + 2
    const staleUpdate = { ...update, requestId: 'stale-provider-edit' }
    const refused = await app.execute(staleUpdate, actor)
    assert.equal(unwrap<{ status: string }>(refused).status, 'failed')
    assert.deepEqual(patches, [])

    patchLoss = type === 'forgejo'
    const started = unwrap<{ status: string; operationId: string }>(await app.execute(update, actor))
    if (patchLoss) {
      assert.equal(started.status, 'uncertain')
      assert.equal((await store.read()).workflows['task-1']!.stamp.requirementsVersion, update.expectedVersion.requirementsVersion)
      const sent = issue
      issue = { ...sent, body: 'Unexpected concurrent body edit' }
      const unresolved = await (await connectApp()).execute(update, actor)
      assert.equal(unwrap<{ status: string }>(unresolved).status, 'uncertain')
      const blocked = await app.execute({ ...update, requestId: 'new-update' }, actor)
      assert.equal(blocked.ok ? null : blocked.error.code, 'operation_uncertain')
      const sync = await app.execute({ ...update, requestId: 'sync-during-update', command: { kind: 'task.sync', taskId: 1 } }, actor)
      assert.equal(sync.ok ? null : sync.error.code, 'operation_uncertain')
      issue = sent
    }
    const updated = await (await connectApp()).execute(update, actor)
    assert.equal(unwrap<{ status: string }>(updated).status, 'confirmed')
    assert.deepEqual(patches, [{ title: 'Edited title' }])
    assert.equal(issue.title, 'Edited title')
    assert.match(issue.body, /First\nSecond$/)
    const edited = await store.read()
    assert.equal(edited.workflows['task-1']!.stamp.requirementsVersion, update.expectedVersion.requirementsVersion + 1)
    assert.equal(edited.operations[started.operationId]?.state, 'confirmed')
    assert.equal(edited.operations[started.operationId]?.attempts, 1)
    assert.deepEqual(await app.execute(update, actor), updated)
    assert.deepEqual(await app.execute(staleUpdate, actor), refused)
  })
}
