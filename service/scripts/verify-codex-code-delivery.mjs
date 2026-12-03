import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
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
delete environment.CODEX_WINDOWS_REGISTERED_CORE
const output = process.argv[2]
let turn = 0
async function recordTurn(cwd, args, capability, result) {
  if (!output) return
  const redact = value => capability ? String(value ?? '').split(capability).join('[REDACTED]') : String(value ?? '')
  const prefix = output + '.turn-' + String(++turn).padStart(2, '0')
  await writeFile(prefix + '.jsonl', redact(result.stdout))
  await writeFile(prefix + '.stderr.txt', redact(result.stderr))
  await writeFile(prefix + '.json', JSON.stringify({
    cwd, argv: args, exit: result.code ?? 0, signal: result.signal ?? null,
  }, null, 2) + '\n')
}
async function git(...args) { return run('git', args, { cwd: root, env: environment, windowsHide: true, timeout: 15000 }) }
function ok(result) {
  if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
  return result.data
}
async function codex(cwd, args, capability) {
  const argv = ['exec', '-C', cwd, '--add-dir', cwd,
    ...(process.platform === 'win32' ? ['-c', 'windows.sandbox="elevated"'] : []),
    '-c', 'projects.' + JSON.stringify(cwd) + '.trust_level="trusted"', ...args]
  try {
    const processResult = run(process.platform === 'win32' ? 'codex.exe' : 'codex', argv, {
      cwd, windowsHide: true, timeout: 180000, maxBuffer: 2 * 1024 * 1024,
      env: capability ? { ...environment, OV_TASKFLOW_CAPABILITY: capability } : environment,
    })
    processResult.child.stdin.end()
    const output = await processResult
    await recordTurn(cwd, argv, capability, output)
    return output.stdout.split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line))
  } catch (error) {
    await recordTurn(cwd, argv, capability, error)
    const events = typeof error.stdout === 'string' ? error.stdout.split(/\r?\n/).filter(line => line.startsWith('{')) : []
    const terminal = events.map(line => { try { return JSON.parse(line) } catch { return {} } }).findLast(event => event.type === 'error' || event.type === 'turn.failed')
    throw new Error('Codex fixture exited ' + String(error.code ?? error.signal) + ' ' + String(terminal?.error?.message ?? terminal?.message ?? '').slice(0, 300))
  }
}
await git('init', '--initial-branch=main', '--separate-git-dir', root + '-git-metadata')
await git('config', 'user.name', 'Taskflow fixture')
await git('config', 'user.email', 'fixture@example.invalid')
await writeFile(join(root, 'README.md'), 'Synthetic implementation fixture. No project source.\n')
await git('add', '--', 'README.md')
await git('commit', '-m', 'Synthetic fixture')
const repository = await locateRepository(root)
await initializeProject(repository, {
  schemaVersion: 1, minimumWriterProtocol: 1, backend: { type: 'local' }, repository: { targetBranch: 'main' },
  workflow: { designRequired: false, reviewers: [{ id: 'behavior', focus: 'CLI output' }, { id: 'quality', focus: 'Source scope and clarity' }],
    checks: [{ id: 'fixture-check', source: 'local', argv: [process.execPath, '-e', "const result = require('node:child_process').spawnSync(process.execPath, ['feature.mjs'], { encoding: 'utf8' }); require('node:assert/strict').equal(result.stdout.trim(), 'ready')"] }],
    acceptanceRequired: false,
    maxActiveTasks: 1, maxRepairRounds: 2, minimumDecisionEvidence: 'operator-attested' },
}, issuer)
const store = await GitProjectStore.open(repository)
const service = await startService({ repository })
const receipt = { fixture: root, stage: 'initialized' }
const save = async () => { if (output) await writeFile(output, JSON.stringify(receipt, null, 2) + '\n') }
try {
  const client = new AppClient(service)
  await save()
  const command = (requestId, expectedVersion, payload) => client.execute({ schemaVersion: 1, requestId, expectedVersion, command: payload })
  const status = async () => ok(await client.query({ kind: 'status', taskId: 1, cursor: null, limit: 1 }))
  const workflow = async () => (await store.read()).workflows['task-1']
  ok(await command('codex-repair-create', null, { kind: 'task.create', title: 'Synthetic implementation task', body: 'Prepare to implement one line in the fixture.', target: null, acceptance: null, policy: null }))
  const baseline = await codex(root, ['--ignore-user-config', '--sandbox', 'workspace-write', '--json', 'Reply with TASKFLOW_FIXTURE_READY. Do not call any tools.'])
  const session = baseline.find(event => event.type === 'thread.started')?.thread_id
  assert.match(session ?? '', /^[0-9a-f-]{36}$/)
  assert.ok(baseline.some(event => event.type === 'turn.completed'))
  const sessionRef = { harness: 'codex-cli', installation: 'isolated-feedback-fixture', session }
  async function prepare(requestId) {
    return ok(await command(requestId, (await status()).stamp, { kind: 'assignment.transition', action: 'prepare', taskId: 1, role: 'implement', reviewerId: null, assignmentId: null, sessionRef, reason: null })).packet
  }
  async function roleTurn(packet, ref, sandbox, tools, writableTools, prompt) {
    assert.ok(packet.capability?.secret)
    const options = [
      '--ignore-user-config', '--sandbox', sandbox, '--json',
      '-c', 'sandbox_mode=' + JSON.stringify(sandbox),
      '-c', 'mcp_servers.taskflow.url="' + service.origin + '/mcp"',
      '-c', 'mcp_servers.taskflow.bearer_token_env_var="OV_TASKFLOW_CAPABILITY"',
      '-c', 'mcp_servers.taskflow.required=true',
      '-c', 'mcp_servers.taskflow.enabled_tools=' + JSON.stringify(tools),
      '-c', 'shell_environment_policy.exclude=["OV_TASKFLOW_CAPABILITY"]',
    ]
    for (const tool of writableTools) options.push('-c', 'mcp_servers.taskflow.tools.' + tool + '.approval_mode="approve"')
    const events = await codex(packet.workspacePath, [...options, 'resume', ref.session, prompt], packet.capability.secret)
    assert.ok(events.some(event => event.type === 'thread.started' && event.thread_id === ref.session))
    assert.ok(events.some(event => event.type === 'turn.completed'))
    return events.filter(event => event.type === 'item.completed').map(event => event.item)
  }
  function successfulCall(items, tool) {
    return items.some(item => item?.type === 'mcp_tool_call' && item.tool === tool && item.status === 'completed' && !item.result?.is_error)
  }
  async function deliver(packet, requestId, expected, continuation) {
    const written = await roleTurn(packet, sessionRef, 'workspace-write', ['taskflow_context'], [],
      'This is the assigned synthetic fixture. Call taskflow_context for taskId 1 and assignmentId ' + packet.assignmentId +
      '. ' + (continuation ? 'Apply the previously delivered feedback.' : 'Create the initial expected-to-fail implementation.') +
      ' Create or replace only feature.mjs with one line of JavaScript that prints ' + JSON.stringify(expected) +
      ' and a newline under Node.js. The assigned checkout is ' + JSON.stringify(packet.workspacePath) +
      '. Do not commit or modify any other file. Report when written.')
    assert.ok(successfulCall(written, 'taskflow_context'))
    const cwd = packet.workspacePath
    try { await readFile(join(cwd, 'feature.mjs'), 'utf8') }
    catch (error) {
      const reply = written.findLast(item => item?.type === 'agent_message')?.text
      throw new Error('Implementation file was not written. Codex response: ' + String(reply).slice(0, 400), { cause: error })
    }
    const observed = await run(process.execPath, ['feature.mjs'], { cwd, env: environment, timeout: 5000 })
    assert.equal(observed.stdout.trim(), expected)
    const fileStatus = (await git('-C', cwd, 'status', '--porcelain')).stdout.trim()
    assert.match(fileStatus, /^(?:\?\?|M) feature\.mjs$/)
    await git('-C', cwd, 'add', '--', 'feature.mjs')
    await git('-C', cwd, '-c', 'commit.gpgSign=false', 'commit', '-m', 'Synthetic Codex implementation ' + expected)
    const head = (await git('-C', cwd, 'rev-parse', 'HEAD')).stdout.trim()
    const input = { requestId, expectedVersion: (await status()).stamp, command: { taskId: 1, fixes: [] } }
    const submitted = await roleTurn(packet, sessionRef, 'read-only', ['taskflow_delivery_submit'], ['taskflow_delivery_submit'],
      'Submit the already committed synthetic implementation through taskflow_delivery_submit with these exact arguments: ' +
      JSON.stringify(input) + '. Do not edit files or run shell commands.')
    assert.ok(successfulCall(submitted, 'taskflow_delivery_submit'))
    const current = await workflow()
    const delivery = current.deliveries[current.stamp.revisionId]
    assert.equal(delivery.head, head)
    assert.equal(delivery.assignmentId, packet.assignmentId)
    assert.equal(current.assignments[packet.assignmentId].sessionRef.session, session)
    return { head, revisionId: current.stamp.revisionId, output: observed.stdout.trim() }
  }
  async function runCheck(delivery, planId, expected) {
    ok(await command('codex-' + planId, (await status()).stamp, { kind: 'check.run', taskId: 1, revisionId: delivery.revisionId, planId, checkId: 'fixture-check', attemptId: null }))
    const attempt = Object.values((await workflow()).checkAttempts).find(item => item.planId === planId)
    assert.equal(attempt?.head, delivery.head)
    assert.equal(attempt?.state, expected)
    return { id: attempt.attemptId, state: attempt.state, exitCode: attempt.exitCode }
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
  const initialDelivery = await deliver(first, 'codex-initial-delivery', 'draft', false)
  const failedCheck = await runCheck(initialDelivery, 'initial-check', 'failed')
  Object.assign(receipt, { stage: 'initial-check-failed', initialDelivery, failedCheck })
  await save()
  const marker = 'Replace the draft output with exactly ready followed by a newline.'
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
  const repaired = await deliver(next, 'codex-repaired-delivery', 'ready', true)
  assert.notEqual(repaired.head, initialDelivery.head)
  const passedCheck = await runCheck(repaired, 'repair-check', 'passed')
  assert.match(await readFile(join(next.workspacePath, 'feature.mjs'), 'utf8'), /ready/)
  Object.assign(receipt, { stage: 'repaired-check-passed', repaired, passedCheck })
  await save()
  console.log(JSON.stringify(receipt))
} catch (error) {
  receipt.failure = { message: error.message, code: error.code ?? null }
  await save()
  throw error
} finally {
  await service.stop()
}
