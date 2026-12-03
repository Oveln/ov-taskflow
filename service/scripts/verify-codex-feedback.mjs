import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { AppClient } from '../dist/src/cli/client.js'
import { locateRepository } from '../dist/src/infrastructure/git/repository.js'
import { GitProjectStore, initializeProject } from '../dist/src/infrastructure/git/store.js'
import { startService } from '../dist/src/server/lifecycle.js'

const run = promisify(execFile)
const root = await mkdtemp(join(tmpdir(), 'codex-taskflow-fixture-'))
const issuer = { principalId: 'fixture-operator', role: 'coordinator', scopes: ['*'], assignmentId: null, evidenceLevel: 'operator-attested', sessionRef: null }
const environment = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
delete environment.OV_TASKFLOW_CAPABILITY
async function git(...args) { return run('git', args, { cwd: root, env: environment, windowsHide: true, timeout: 15000 }) }
function ok(result) {
  if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
  return result.data
}
async function codex(cwd, args, capability) {
  try {
    const processResult = run(process.platform === 'win32' ? 'codex.exe' : 'codex', ['exec', ...args], {
      cwd, windowsHide: true, timeout: 180000, maxBuffer: 2 * 1024 * 1024,
      env: capability ? { ...environment, OV_TASKFLOW_CAPABILITY: capability } : environment,
    })
    processResult.child.stdin.end()
    const output = await processResult
    return output.stdout.split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line))
  } catch (error) {
    const events = typeof error.stdout === 'string' ? error.stdout.split(/\r?\n/).filter(line => line.startsWith('{')) : []
    const terminal = events.map(line => { try { return JSON.parse(line) } catch { return {} } }).findLast(event => event.type === 'error' || event.type === 'turn.failed')
    throw new Error('Codex fixture exited ' + String(error.code ?? error.signal) + ' ' + String(terminal?.error?.message ?? terminal?.message ?? '').slice(0, 300))
  }
}
await git('init', '--initial-branch=main')
await git('config', 'user.name', 'Taskflow fixture')
await git('config', 'user.email', 'fixture@example.invalid')
await writeFile(join(root, 'README.md'), 'Synthetic design fixture. No project source.\n')
await git('add', '--', 'README.md')
await git('commit', '-m', 'Synthetic fixture')
const repository = await locateRepository(root)
await initializeProject(repository, {
  schemaVersion: 1, minimumWriterProtocol: 1, backend: { type: 'local' }, repository: { targetBranch: 'main' },
  workflow: { designRequired: false, reviewers: [{ id: 'behavior', focus: 'fixture' }], checks: [], acceptanceRequired: false,
    maxActiveTasks: 1, maxRepairRounds: 2, minimumDecisionEvidence: 'operator-attested' },
}, issuer)
const store = await GitProjectStore.open(repository)
const service = await startService({ repository })
const receipt = { fixture: root, stage: 'initialized' }
const output = process.argv[2]
const save = async () => { if (output) await writeFile(output, JSON.stringify(receipt, null, 2) + '\n') }
try {
  const client = new AppClient(service)
  await save()
  const command = (requestId, expectedVersion, payload) => client.execute({ schemaVersion: 1, requestId, expectedVersion, command: payload })
  const status = async () => ok(await client.query({ kind: 'status', taskId: 1, cursor: null, limit: 1 }))
  ok(await command('codex-repair-create', null, { kind: 'task.create', title: 'Synthetic implementation task', body: 'Prepare to implement one line in the fixture.', target: null, acceptance: null, policy: null }))
  const baseline = await codex(root, ['--ignore-user-config', '--sandbox', 'read-only', '--json', 'Reply with TASKFLOW_FIXTURE_READY. Do not call any tools.'])
  const session = baseline.find(event => event.type === 'thread.started')?.thread_id
  assert.match(session ?? '', /^[0-9a-f-]{36}$/)
  assert.ok(baseline.some(event => event.type === 'turn.completed'))
  const sessionRef = { harness: 'codex-cli', installation: 'isolated-feedback-fixture', session }
  async function prepare(requestId) {
    return ok(await command(requestId, (await status()).stamp, { kind: 'assignment.transition', action: 'prepare', taskId: 1, role: 'implement', reviewerId: null, assignmentId: null, sessionRef, reason: null })).packet
  }
  async function acknowledge(packet, requestId, feedbackMarker) {
    assert.ok(packet.capability?.secret)
    const ack = { requestId, expectedVersion: packet.stamp, command: { action: 'ack', taskId: 1, role: 'implement', reviewerId: null, assignmentId: packet.assignmentId, sessionRef, reason: null } }
    const args = [
      '--ignore-user-config', '--sandbox', 'read-only', '--json',
      '-c', 'mcp_servers.taskflow.url="' + service.origin + '/mcp"',
      '-c', 'mcp_servers.taskflow.bearer_token_env_var="OV_TASKFLOW_CAPABILITY"',
      '-c', 'mcp_servers.taskflow.required=true',
      '-c', 'mcp_servers.taskflow.enabled_tools=["taskflow_assignment_transition","taskflow_context"]',
      '-c', 'mcp_servers.taskflow.tools.taskflow_assignment_transition.approval_mode="approve"',
      '-c', 'shell_environment_policy.exclude=["OV_TASKFLOW_CAPABILITY"]',
      'resume', session, 'For this synthetic fixture, call taskflow_assignment_transition with ' + JSON.stringify(ack) +
      '. If accepted, call taskflow_context for taskId 1 and assignmentId ' + packet.assignmentId + '. ' +
      (feedbackMarker ? 'The continuation packet delivered this raw feedback: ' + JSON.stringify(feedbackMarker) + '. After both calls succeed, reply with that exact feedback.' : 'After both calls succeed, reply READY_TO_IMPLEMENT.') +
      ' Do not edit files or run shell commands.',
    ]
    const events = await codex(packet.workspacePath, args, packet.capability.secret)
    assert.ok(events.some(event => event.type === 'thread.started' && event.thread_id === session))
    assert.ok(events.some(event => event.type === 'turn.completed'))
    const items = events.filter(event => event.type === 'item.completed').map(event => event.item)
    const calls = items.filter(item => item?.type === 'mcp_tool_call').map(item => ({ tool: item.tool, status: item.status, responseOk: !item.result?.is_error }))
    assert.ok(calls.some(call => call.tool === 'taskflow_assignment_transition' && call.status === 'completed' && call.responseOk))
    assert.ok(calls.some(call => call.tool === 'taskflow_context' && call.status === 'completed' && call.responseOk))
    if (feedbackMarker) assert.ok(items.some(item => item?.type === 'agent_message' && item.text?.includes(feedbackMarker)))
    const workflow = (await store.read()).workflows['task-1']
    const binding = workflow.assignments[packet.assignmentId]
    assert.equal(binding.sessionRef.session, session)
    assert.equal(binding.state, 'accepted')
    return calls
  }
  const first = await prepare('codex-repair-prepare')
  Object.assign(receipt, { stage: 'initial-accepted', session, initialAssignment: first.assignmentId, initialCalls: await acknowledge(first, 'codex-repair-initial-ack') })
  await save()
  const marker = 'TASKFLOW_FIXTURE_REPAIR_1234'
  const feedback = ok(await command('codex-repair-feedback', (await status()).stamp,
    { kind: 'feedback', taskId: 1, sourceRef: 'fixture-real-codex-feedback', rawText: marker, targetRole: 'implement' }))
  assert.equal(feedback.continuation.waitingFor, 'harness_dispatch')
  assert.deepEqual(feedback.continuation.sessionRef, sessionRef)
  const next = await prepare('codex-repair-continue')
  assert.equal(next.assignmentId, feedback.continuation.assignmentId)
  assert.equal(next.workspaceId, first.workspaceId)
  assert.equal(next.workspacePath, first.workspacePath)
  assert.notEqual(next.assignmentId, first.assignmentId)
  assert.ok(next.feedback.some(entry => entry.rawText === marker))
  Object.assign(receipt, { stage: 'continuation-accepted', continuedAssignment: next.assignmentId,
    feedbackOperation: feedback.continuation.operationId, sameSession: true, sameWorkspace: true,
    continuedCalls: await acknowledge(next, 'codex-repair-continued-ack', marker) })
  await save()
  console.log(JSON.stringify(receipt))
} finally {
  await service.stop()
}
