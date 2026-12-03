import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { AppClient } from '../src/cli/client.ts'
import { GitProjectStore, initializeProject } from '../src/infrastructure/git/store.ts'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { createResumableClient } from '../src/mcp/stdio.ts'
import { toolOutputSchema } from '../src/mcp/tools.ts'
import { startService } from '../src/server/lifecycle.ts'
import { actor, config, createEnvelope } from './local-fixture.ts'
import { repoFixture, unwrap } from './helpers.ts'

test('http_and_stdio_have_same_business_facts_and_stdio_eof_does_not_stop_daemon', async t => {
  const repo = await repoFixture(t), repository = await locateRepository(repo.root)
  await initializeProject(repository, config, actor)
  const service = await startService({ repository })
  t.after(() => service.stop())
  const environment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && entry[0] !== 'OV_TASKFLOW_CAPABILITY'))
  try {
    for (const version of ['2025-11-25', '2026-07-28']) {
      const clientOptions = { supportedProtocolVersions: [version], versionNegotiation: { mode: version === '2025-11-25' ? 'legacy' as const : { pin: version } } }
      const http = new Client({ name: 'taskflow-http-parity', version: '1.0.0' }, clientOptions)
      const stdio = new Client({ name: 'taskflow-stdio-parity', version: '1.0.0' }, clientOptions)
      const errors: Error[] = []
      stdio.onerror = error => errors.push(error)
      const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/cli/main.ts', import.meta.url)), 'mcp', '--repo', repo.root], env: environment, cwd: process.cwd(), stderr: 'pipe' })
      let stderr = ''
      transport.stderr?.on('data', chunk => { stderr += String(chunk) })
      try {
        await http.connect(new StreamableHTTPClientTransport(new URL(service.origin + '/mcp'), { authProvider: { token: async () => service.controlToken } }))
        try { await stdio.connect(transport) }
        catch (error) { throw new Error('stdio connection failed. Child stderr follows\n' + stderr, { cause: error }) }
        const [httpTools, stdioTools] = await Promise.all([http.listTools(), stdio.listTools()])
        assert.deepEqual(stdioTools.tools, httpTools.tools)
        const input = { requestId: 'parity-create-' + version, expectedVersion: null, command: { title: 'Transport parity ' + version, body: '', target: null, acceptance: null, policy: null } }
        const created = await http.callTool({ name: 'taskflow_task_create', arguments: input })
        const replayed = await stdio.callTool({ name: 'taskflow_task_create', arguments: input })
        assert.deepEqual(toolOutputSchema.parse(replayed.structuredContent), toolOutputSchema.parse(created.structuredContent))
        const query = { name: 'taskflow_tasks', arguments: { cursor: null, limit: 10 } }
        assert.deepEqual(toolOutputSchema.parse((await stdio.callTool(query)).structuredContent), toolOutputSchema.parse((await http.callTool(query)).structuredContent))
        assert.deepEqual(errors, [], 'official SDK parser must see only valid JSON-RPC on bridge stdout')
        assert.equal(stderr, '')
      } finally { await stdio.close(); await http.close() }
      assert.equal((await fetch(service.origin + '/health')).status, 200)
    }
  } finally { await service.stop() }
})

test('reconnect_reuses_pending_request_id_after_lost_receipt_and_refuses_changed_input', async t => {
  const repo = await repoFixture(t), repository = await locateRepository(repo.root)
  await initializeProject(repository, config, actor)
  const service = await startService({ repository })
  t.after(() => service.stop())
  const client = new AppClient(service)
  const options = { projectId: service.projectId, writerId: service.writerId, actor: await client.identity(), pendingDirectory: join(repository.commonDir, 'bridge-fixture'), trustedRoot: repository.worktree }
  const envelope = createEnvelope('bridge-stable-request', 'One effect through reconnect')
  let received = 0
  const dropping = createResumableClient({ query: input => client.query(input), execute: async input => { received++; await client.execute(input); throw new Error('simulated lost response') } }, options)
  try {
    await assert.rejects(dropping.execute(envelope), /simulated lost response/)
    const store = await GitProjectStore.open(repository), before = await store.read()
    assert.equal(Object.keys(before.localTasks).length, 1)
    assert.equal(received, 1)
    await assert.rejects(dropping.execute(createEnvelope(envelope.requestId, 'Different request')), /request_digest_mismatch/)
    assert.equal(received, 1)
    await service.stop()
    const restarted = await startService({ repository })
    const restartedClient = new AppClient(restarted)
    try {
      assert.notEqual(restarted.controlToken, service.controlToken)
      assert.deepEqual(await restartedClient.identity(), options.actor)
      const recoveredRequests: string[] = []
      const recovered = createResumableClient({ query: input => restartedClient.query(input), execute: async input => { recoveredRequests.push(input.requestId); return restartedClient.execute(input) } }, { ...options, actor: await restartedClient.identity() })
      await recovered.resumePending()
      assert.deepEqual(recoveredRequests, [envelope.requestId])
      assert.equal((await store.read()).tip, before.tip)
      const directory = readdirSync(options.pendingDirectory)[0]!
      assert.deepEqual(readdirSync(join(options.pendingDirectory, directory)), [])
      const tasks = unwrap<{ items: unknown[] }>(await restartedClient.query({ kind: 'tasks', cursor: null, limit: 10 }))
      assert.equal(tasks.items.length, 1)
    } finally { await restarted.stop() }
  } finally { await service.stop() }
})
