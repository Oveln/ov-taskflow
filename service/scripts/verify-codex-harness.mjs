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
  workflow: { designRequired: true, reviewers: [{ id: 'behavior', focus: 'fixture' }], checks: [], acceptanceRequired: false,
    maxActiveTasks: 1, maxRepairRounds: 2, minimumDecisionEvidence: 'operator-attested' },
}, issuer)
const store = await GitProjectStore.open(repository)
const service = await startService({ repository })
const receipt = { root, started: false, resumed: false, designRecorded: false }
const save = async () => { if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(receipt, null, 2) + '\n') }
try {
  const client = new AppClient(service)
  ok(await client.execute({ schemaVersion: 1, requestId: 'codex-fixture-create', expectedVersion: null,
    command: { kind: 'task.create', title: 'Synthetic design task', body: 'Design an additional line of fixture text.', target: null, acceptance: null, policy: null } }))
  const baseline = await codex(root, ['--ignore-user-config','--sandbox','read-only','--json','Reply with TASKFLOW_FIXTURE_READY. This is an isolated synthetic test. Do not call any tools.'])
  const session = baseline.find(event => event.type === 'thread.started')?.thread_id
  assert.match(session ?? '', /^[0-9a-f-]{36}$/)
  assert.ok(baseline.some(event => event.type === 'turn.completed'))
  Object.assign(receipt, { started: true, session })
  await save()
  console.log('Codex fixture session started: ' + session)
  const status = ok(await client.query({ kind: 'status', taskId: 1, cursor: null, limit: 1 }))
  const sessionRef = { harness: 'codex-cli', installation: 'isolated-fixture', session }
  const { packet } = ok(await client.execute({ schemaVersion: 1, requestId: 'codex-fixture-design', expectedVersion: status.stamp,
    command: { kind: 'assignment.transition', action: 'prepare', taskId: 1, role: 'design', reviewerId: null, assignmentId: null, sessionRef, reason: null } }))
  assert.ok(packet.capability && packet.workspacePath)
  const ack = { requestId: 'codex-fixture-ack', expectedVersion: packet.stamp,
    command: { action: 'ack', taskId: 1, role: 'design', reviewerId: null, assignmentId: packet.assignmentId, sessionRef, reason: null } }
  const argumentsForResume = [
    '--ignore-user-config', '--sandbox', 'read-only', '--json',
    '-c', 'mcp_servers.taskflow.url="' + service.origin + '/mcp"',
    '-c', 'mcp_servers.taskflow.bearer_token_env_var="OV_TASKFLOW_CAPABILITY"',
    '-c', 'mcp_servers.taskflow.required=true',
    '-c', 'mcp_servers.taskflow.enabled_tools=["taskflow_assignment_transition","taskflow_context","taskflow_design_submit"]',
    '-c', 'mcp_servers.taskflow.tools.taskflow_assignment_transition.approval_mode="approve"',
    '-c', 'mcp_servers.taskflow.tools.taskflow_design_submit.approval_mode="approve"',
    '-c', 'shell_environment_policy.exclude=["OV_TASKFLOW_CAPABILITY"]',
    'resume', session,
    'Run only Taskflow MCP tools for this isolated fixture. Call taskflow_assignment_transition with ' + JSON.stringify(ack) +
      '. If it succeeds, call taskflow_context for taskId 1 and assignmentId ' + packet.assignmentId +
      ', then call taskflow_design_submit with requestId codex-fixture-design-submit, exact expectedVersion from context, and command {taskId:1, content:"Append one line of synthetic fixture text to README.md.", evidenceLevel:"assignment-scoped"}. Do not edit files or run shell commands. Report the two MCP results.',
  ]
  const resumed = await codex(packet.workspacePath, argumentsForResume, packet.capability.secret)
  receipt.resumed = resumed.some(event => event.type === 'thread.started' && event.thread_id === session)
  receipt.toolCalls = resumed.filter(event => event.type === 'item.completed' && event.item?.type === 'mcp_tool_call')
    .map(event => ({ tool: event.item.tool, status: event.item.status }))
  const final = (await store.read()).workflows['task-1']
  receipt.designRecorded = Object.values(final.designs).some(design => design.content.includes('synthetic fixture text') && design.evidenceLevel === 'assignment-scoped')
  receipt.sameBoundSession = final.assignments[packet.assignmentId].sessionRef?.session === session
  await save()
  assert.ok(receipt.resumed && receipt.designRecorded && receipt.sameBoundSession)
  console.log(JSON.stringify(receipt))
} finally {
  await service.stop()
}
