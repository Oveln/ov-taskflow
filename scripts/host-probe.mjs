#!/usr/bin/env node
/**
 * Host contract probe for the ov-taskflow bundle (round 2 boundaries).
 *
 * Run with the installed DeepSeek Harness runtime (Electron-as-Node) so `@deepseek-ai/*` peers
 * resolve from the installed ASAR — no node_modules copies, no install:
 *   ELECTRON_RUN_AS_NODE=1 "...\DeepSeek Harness.exe" scripts/host-probe.mjs
 *
 * Real-contract coverage (narrow service injection, real ASAR methods, real temp Git):
 *   - module imports/compiles; Config schema; defineTool author-spec compile
 *   - R2: EVERY compat dispatch branch (fresh implement/design/review, continuation, reconciled
 *     start, reconciled continuation, duplicate) through the REAL ToolExecutionPipeline
 *   - F2: bound-role agents cannot create/prepare-lead; trusted lead can
 *   - F3: unlisted actions are rejected before any side effect
 *   - F5: readDocument hits restore lead authority; persisted presets are restored at apply time
 *     from the public sessionQuery.listSessions corpus — before any create/resume, no cold Agent
 *   - R12: REAL installed Inbox producer (transpiled from the ASAR source) creates persisted
 *     agent/inbox/spliced events; relay deliveries verify (including accepted-not-consumed),
 *     injected user-source markers do not
 *   - R13: ctx.on('subagent/end') wiring records lifecycle activity
 *   - N2: /taskflow diff without a path lists files; with a path stays verbatim (CJK + spaces)
 *
 * Contract evidence only — no bundle mount, no model, no browser claim.
 */
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'

const hostRoot = process.env.DSH_HOST_ROOT || 'C:/Users/Oveln/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh'
const hostParent = pathToFileURL(hostRoot.replace(/\\/g, '/') + '/__peer_probe__.mjs').href
const packageDir = dirname(dirname(fileURLToPath(import.meta.url)))
const packagePrefix = pathToFileURL(packageDir.replace(/\\/g, '/') + '/').href

const tempPrefix = pathToFileURL(tmpdir().replace(/\\/g, '/') + '/').href
registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromBundle = context.parentURL?.startsWith(packagePrefix)
    const fromTranspiled = context.parentURL?.startsWith(tempPrefix)
    if ((specifier.startsWith('@deepseek-ai/') || specifier === 'zod') && (fromBundle || fromTranspiled)) {
      return nextResolve(specifier, { ...context, parentURL: hostParent })
    }
    return nextResolve(specifier, context)
  },
})

const lib = name => pathToFileURL(join(packageDir, 'lib', name)).href
const results = {}
const check = (name, condition, detail) => { results[name] = condition ? 'ok' : `FAIL: ${detail}`; if (!condition) process.exitCode = 1 }

// ---- imports under real peer resolution ----
console.log('PROBE_STAGE imports:start')
const roles = await import(lib('roles.js'))
console.log('PROBE_STAGE imports:roles')
check('roles.apply', typeof roles.apply === 'function')
const { Config } = await import(lib('config.js'))
const { buildPresetDefinition, roleKind } = await import(lib('compaction.js'))
const runtime = await import(lib('runtime.js'))
const query = await import(lib('query.js'))
check('modules', typeof runtime.TaskflowRuntime === 'function' && typeof query.queryList === 'function')

const validate = typeof Config.validate === 'function' ? Config.validate.bind(Config) : Config
const unwrap = field => (field && typeof field.get === 'function' ? field.get() : field)
const validated = validate({ design: { provider: 'p1', model: 'm1', thresholdRatio: 0.8 }, implement: { provider: 'p2', model: 'm2', thresholdRatio: 0.7 }, reviewers: [{ id: 'a', name: 'A', enabled: true, provider: 'p3', model: 'm3', thresholdRatio: 0.8 }], lead: { thresholdRatio: 0.6 } })
check('config.validate', unwrap(validated.lead)?.thresholdRatio === 0.6)

// ---- real temp Git project + narrow-injected Host services ----
const { fixture } = await import(pathToFileURL(join(packageDir, 'tests', 'helpers.mjs')).href)
const { Taskflow } = await import(lib('taskflow.js'))
const f = fixture({ after() {} })
const flow = new Taskflow(f.root)
const parent = { id: 'lead-1', session: { id: 'lead-1', preset: 'taskflow-lead' } }
const signal = new AbortController().signal

const config = { implement: { provider: 'p2', model: 'm2', reasoningEffort: '', thresholdRatio: 0.7 }, reviewers: [{ id: 'a', name: '审核 A', focus: '需求', enabled: true, provider: 'p3', model: 'm3', reasoningEffort: '', thresholdRatio: 0.8 }], lead: { thresholdRatio: 0.9 } }

const toolsDefs = new Map(), commandDefs = new Map(), registry = new Map()
const modes = { start: 'ok', send: 'ok' }
const lifecycle = { handlers: {}, events: [] }
const searchLog = []

// R12: the REAL installed Inbox producer, transpiled in-memory from the ASAR source.
const inboxSource = readFileSync(join(hostRoot.replace(/\//g, '\\'), 'node_modules', '@deepseek-ai', 'dsh-agent-loop', 'src', 'inbox.ts'), 'utf8')
const inboxModulePath = pathToFileURL(join(tmpdir(), `taskflow-actual-inbox-${Date.now()}.mjs`))
writeFileSync(inboxModulePath, stripTypeScriptTypes(inboxSource, { mode: 'transform' }))
const { ReactLoopInbox, inboxProjectionDefinition } = await import(inboxModulePath)
const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
let inboxState = inboxProjectionDefinition.init()
const inboxEvents = []
const inbox = new ReactLoopInbox(() => inboxState, { append(type, data) { const event = { seq: inboxEvents.length + 1, type, data, time: Date.now() }; inboxState = inboxProjectionDefinition.apply(inboxState, event); inboxEvents.push(event); return event } }, { emit() {} })

console.log('PROBE_STAGE services:start')
const services = {
  tools: { register(d) { toolsDefs.set(d.name, d); return () => {} } },
  commands: { register(d) { commandDefs.set(d.name, d); return () => {} } },
  workingDirectory: { async ensure() { return f.root } },
  workspaceRegistry: { get(id) { return id === 'workspace-probe' ? { id, title: 'Probe project', path: f.root } : undefined } },
  llm: { async resolveCallConfig() {} },
  agentPresets: {
    presetForSession(session) { return session?.preset },
    async register(d) { if (registry.has(d.id)) throw new Error(`Duplicate agent preset: ${d.id}`); registry.set(d.id, d); return () => {} },
    async readDocument(id) { if (!registry.has(id)) throw new Error('preset not found'); return registry.get(id) },
  },
  subagents: {
    async startActivation(args) {
      lifecycle.events.push({ type: 'start', childId: args.childId })
      if (modes.start === 'lost') { modes.start = 'ok'; throw new Error('startup receipt lost after catalog registration') }
      return { childId: args.childId, name: args.name, messageId: 'start-msg', result: Promise.resolve({ stopReason: 'completed', output: [] }) }
    },
    async sendMessage(sender, childId, content) {
      const relay = createUserMessage({ content, source: { kind: 'agent-message', form: 'relay', senderSessionId: sender?.session?.id || sender?.id } })
      if (modes.send === 'silent') throw new Error('send refused without persistence')
      if (modes.send === 'lost') { modes.send = 'ok'; inbox.append('next-step', relay); throw new Error('send receipt lost') }
      inbox.append('next-step', relay)
      return 'send-msg'
    },
    async listDescendants() { return lifecycle.events.filter(e => e.type === 'start' && e.childId).map(e => ({ kind: 'child', id: e.childId, mode: 'continuable' })) },
  },
  sessionQuery: {
    async listSessions() { return [{ cwd: f.root }] },
    async observeSession(childId, options) {
      void options
      return { source: 'prepared', header: { id: childId }, inheritedEventCount: 0, events: inboxEvents, cursor: inboxEvents.length, projections: { values: {} }, [Symbol.dispose]() {} }
    },
  },
}
const ctx = {
  get: key => services[key],
  reflect: { provide(name, service) { services[name] = service } },
  effect: fn => fn(),
  on: (event, handler) => { lifecycle.handlers[event] = handler; return () => { delete lifecycle.handlers[event] } },
  logger: { info() {}, error(...args) { results['logger.error'] = args.join(' ').slice(0, 300) } },
}
console.log('PROBE_STAGE apply:start')
// F5: seed a stored lead definition and gate the public corpus answer behind a deferred promise.
// A non-awaiting apply would return (and let a dynamic lead resolve) while the definition is
// still unregistered; a barrier apply must return only AFTER the restore registered it.
const seededLead = buildPresetDefinition({ kind: 'lead', thresholdRatio: 0.6 })
flow.definePreset(seededLead)
let releaseCorpus
const corpusGate = new Promise(resolve => { releaseCorpus = resolve })
services.sessionQuery.listSessions = async () => { await corpusGate; return [{ cwd: f.root }] }
const applying = roles.apply(ctx, config)
check('f5.pending.while.corpus.gated', !registry.has(seededLead.id), 'the gated corpus must keep the restore unresolved')
releaseCorpus()
await applying
check('f5.barrier.restored.at.apply', registry.has(seededLead.id), 'apply must await the bootstrap restore before returning')
console.log('PROBE_STAGE f5:barrier-done')

// F5 first attach: an EMPTY corpus but the workspace registry carries the repo — the ledger's
// stored definitions must still be restored by apply alone (no cold Agent, no prior tool call).
const attachRegistry = new Map()
const attachTools = new Map()
await roles.apply({
  get: key => key === 'tools' ? { register(d) { attachTools.set(d.name, d); return () => {} } }
    : key === 'workspaceRegistry' ? { list: () => [{ path: f.root, title: 'Attach project' }] }
    : key === 'sessionQuery' ? { listSessions: async () => [] }
    : key === 'agentPresets' ? {
      presetForSession: () => undefined,
      async register(d) { if (attachRegistry.has(d.id)) throw new Error(`Duplicate agent preset: ${d.id}`); attachRegistry.set(d.id, d); return () => {} },
      async readDocument(id) { if (!attachRegistry.has(id)) throw new Error('preset not found'); return attachRegistry.get(id) },
    }
    : key === 'subagents' ? services.subagents
    : key === 'llm' ? services.llm
    : key === 'commands' ? { register() { return () => {} } }
    : undefined,
  reflect: { provide() {} },
  effect: fn => fn(),
  on: () => () => {},
  logger: { info() {}, error(...args) { results['attach.logger.error'] = args.join(' ').slice(0, 300) } },
}, config)
check('f5.first.attach.restored', attachRegistry.has(seededLead.id), 'a workspace only the registry lists must restore at apply')
check('f5.first.attach.tools', ['subagent_design', 'subagent_implement', 'subagent_review_a', 'subagent_review_b', 'taskflow'].every(n => attachTools.has(n)))
console.log('PROBE_STAGE f5:attach-done')
console.log('PROBE_STAGE apply:done')
check('subagent.end.wired', typeof lifecycle.handlers['subagent/end'] === 'function')
check('tools.registered', ['subagent_design', 'subagent_implement', 'subagent_review_a', 'subagent_review_b', 'taskflow'].every(n => toolsDefs.has(n)))
check('commands.registered', commandDefs.has('taskflow'))
console.log('PROBE_STAGE remote:import')
const remoteMethods = (await import('@deepseek-ai/dsh-typert-protocol')).remoteMethods
console.log('PROBE_STAGE remote:imported')
const taskflowRemote = services.taskflow
console.log('PROBE_STAGE remote:service', !!taskflowRemote)
console.log('PROBE_STAGE remote:methods')
// The installed `mark()` omits `exportName` when it equals the method name, so the
// real marker is `{ method: 'query', invocation, resources }` — match on `method`.
const remoteQuery = remoteMethods(taskflowRemote).find(method => method.method === 'query')
console.log('PROBE_STAGE remote:method', JSON.stringify(remoteQuery && { method: remoteQuery.method, exportName: remoteQuery.exportName, invocation: remoteQuery.invocation, resources: Object.keys(remoteQuery.resources ?? {}) }))
check('remote.query.registered', typeof taskflowRemote?.query === 'function'
  && remoteQuery?.invocation?.kind === 'direct'
  && remoteQuery?.resources?.workspace?.({ workspaceId: 'workspace-probe' }) === 'workspace-probe')
console.log('PROBE_STAGE remote:query')
const remoteQueryResult = taskflowRemote?.query({ workspaceId: 'workspace-probe', repo: 'C:/outside' })
console.log('PROBE_STAGE remote:query-result', JSON.stringify(remoteQueryResult))
check('remote.query.workspace-scoped', remoteQueryResult?.ok === true && remoteQueryResult.workspace?.id === 'workspace-probe' && remoteQueryResult.tasks?.length === 0)
const remoteQueryDenied = taskflowRemote?.query({ workspaceId: 'unlisted', repo: f.root })
check('remote.query.rejects-unlisted', remoteQueryDenied?.ok === false)

const taskflow = toolsDefs.get('taskflow')
const call = async (args, agent = parent) => taskflow.execute(args, { agent, signal })
const parse = value => JSON.parse(value)
const { ToolExecutionPipeline } = await import('@deepseek-ai/dsh-tools/pipeline')
const pipeline = new ToolExecutionPipeline({ tools: {} })
const pipelineOk = (toolName, args, value) => { try { pipeline.createSuccessResult({ token: {}, arguments: args }, toolsDefs.get(toolName), value); return true } catch (error) { results[`pipeline.${toolName}.error`] = String(error.message).slice(0, 200); return false } }

// R5/F2: create derives the owner from the trusted lead; a bound-role agent is refused.
const created = parse((await call({ action: 'create', input: JSON.stringify({ title: 'probe', requiredChecks: ['test'] }) })).data)
check('create.owner', created.ownerSessionId === 'lead-1')
const reviewerAgent = { id: 'reviewer-child', session: { id: 'reviewer-child', preset: 'taskflow-review-r0p8' } }
let reviewerCreateRejected = false
try { await call({ action: 'create', input: JSON.stringify({ title: 'role owned' }) }, reviewerAgent) } catch (error) { reviewerCreateRejected = /主 Session|lead/.test(String(error.message)) }
check('create.role.denied', reviewerCreateRejected)
// a reviewer-preset agent ALSO cannot prepare a lead snapshot
let reviewerLeadRejected = false
try { await call({ action: 'lead-preset' }, reviewerAgent) } catch (error) { reviewerLeadRejected = /主 Session|lead/.test(String(error.message)) }
check('lead.role.denied', reviewerLeadRejected)

// dispatch branches, each validated through the REAL output pipeline with its own tool definition
const implCompat = toolsDefs.get('subagent_implement')
const reviewCompat = toolsDefs.get('subagent_review_a')
const fresh = await implCompat.execute({ taskId: created.id, operationId: 'i1', prompt: '实现', cwd: f.root }, { agent: parent, signal })
check('pipeline.fresh.implement', pipelineOk('subagent_implement', {}, fresh))

// R17: feedback once, to the original implement child (before any uncertain intent exists).
const feedback = await call({ action: 'feedback', taskId: created.id, input: JSON.stringify({ text: '返回值反了', source: { sessionId: 'lead-1', messageId: 'm9' } }) })
const feedbackPayload = parse(feedback.data)
const feedbackSplices = inboxEvents.filter(e => e.type === 'agent/inbox/spliced' && JSON.stringify(e.data.inserted || []).includes('返回值反了'))
check('feedback.delivered.once', feedbackPayload.delivered === true && feedbackSplices.length === 1, `delivered=${feedbackPayload.delivered}; splices=${feedbackSplices.length}`)

// reconciled START (receipt lost but catalog proves the child)
modes.start = 'lost'
const pendingTask = parse((await call({ action: 'create', input: JSON.stringify({ title: 'lost start' }) })).data)
await implCompat.execute({ taskId: pendingTask.id, operationId: 'u1', prompt: 'start' }, { agent: parent, signal }).catch(() => {})
const reconciledStart = await implCompat.execute({ taskId: pendingTask.id, operationId: 'u1', prompt: 'start' }, { agent: parent, signal })
check('reconciled.start.result', reconciledStart.reconciled === true)
check('pipeline.reconciled.start', pipelineOk('subagent_implement', {}, reconciledStart))
check('pipeline.duplicate', pipelineOk('subagent_implement', {}, await implCompat.execute({ taskId: pendingTask.id, operationId: 'u1', prompt: 'start' }, { agent: parent, signal })))

// fresh REVIEW with the frozen review snapshot
f.git('checkout', '-b', 'task/rev'); writeFileSync(join(f.root, 'hello.txt'), 'one\n'); f.git('add', '.'); f.git('commit', '-m', 'one')
const h1 = f.git('rev-parse', 'HEAD')
const published = parse((await call({ action: 'publish', taskId: created.id, input: JSON.stringify({ branch: 'task/rev', base: f.base, head: h1 }) })).data)
check('publish.roster.route.frozen', published.pr.revisions.at(-1).reviewers[0].provider === 'p3' && published.pr.revisions.at(-1).reviewers[0].thresholdRatio === 0.8)
const reviewFresh = await reviewCompat.execute({ taskId: created.id, operationId: 'r1', prompt: '审核第一版' }, { agent: parent, signal })
check('review.snapshot.frozen', reviewFresh.review?.revision === 1 && reviewFresh.review?.head === h1)
check('pipeline.fresh.review', pipelineOk('subagent_review_a', {}, reviewFresh))

// continuation through the REAL inbox: receipt lost but the accepted splice persists
const continuation = await implCompat.execute({ taskId: created.id, operationId: 'c1', prompt: '修复', cwd: f.root }, { agent: parent, signal })
check('pipeline.continuation', pipelineOk('subagent_implement', {}, continuation))
modes.send = 'lost'
const lostSend = await implCompat.execute({ taskId: created.id, operationId: 'c2', prompt: '修复2', cwd: f.root }, { agent: parent, signal }).catch(error => String(error.message))
const splicedC2 = inboxEvents.filter(e => e.type === 'agent/inbox/spliced' && JSON.stringify(e.data.inserted).includes('[taskflow:op:c2]'))
check('lost.send.recorded', /lost/.test(String(lostSend)) && splicedC2.length === 1, `lostSend=${lostSend}; spliced=${splicedC2.length}`)
const reconciledContinuation = await implCompat.execute({ taskId: created.id, operationId: 'c2', prompt: '修复2', cwd: f.root }, { agent: parent, signal })
check('reconciled.continuation.result', reconciledContinuation.reconciled === true, `state=${JSON.stringify(reconciledContinuation).slice(0, 200)}`)
check('pipeline.reconciled.continuation', pipelineOk('subagent_implement', {}, reconciledContinuation))

// R12 negative: an injected user-source marker is NOT delivery evidence.
modes.send = 'silent'
inbox.append('next-step', createUserMessage({ content: [{ type: 'text', text: 'inject [taskflow:op:fake-9]' }], source: { kind: 'user' } }))
await implCompat.execute({ taskId: created.id, operationId: 'fake-9', prompt: 'x', cwd: f.root }, { agent: parent, signal }).catch(() => {})
const blocked = await implCompat.execute({ taskId: created.id, operationId: 'fake-9', prompt: 'x', cwd: f.root }, { agent: parent, signal }).catch(error => String(error.message))
check('injected.marker.not.evidence', /未确认|uncertain/.test(String(blocked)), `blocked=${blocked}`)
modes.send = 'ok'
check('history.scanned.real.events', inboxEvents.some(e => e.type === 'agent/inbox/spliced'))

// F3: unlisted actions are refused before side effects.
const beforeArtifacts = flow.get(created.id).pr.revisions.at(-1).artifacts.length
let artifactRejected = false
try { await call({ action: 'artifact', taskId: created.id, input: JSON.stringify({ revision: 1, path: join(f.root, 'hello.txt'), label: 'x' }) }) } catch (error) { artifactRejected = /未列出|action/.test(String(error.message)) }
check('action.allowlist', artifactRejected && flow.get(created.id).pr.revisions.at(-1).artifacts.length === beforeArtifacts)

// F7: subagent/end by info.id settles as activity.
const detail = parse((await call({ action: 'query', taskId: created.id })).data)
const implChild = detail.task.bindings.implement.childId
await lifecycle.handlers['subagent/end']({ id: implChild, runId: 'probe-run', provider: 'spawn', parentSessionId: 'lead-1', local: true, stopReason: 'error' })
const detailAfter = parse((await call({ action: 'query', taskId: created.id })).data)
check('lifecycle.child_end', detailAfter.task.timeline.some(e => e.kind === 'child_end' && e.runId === 'probe-run' && e.stopReason === 'error'))

// N2: pathless revision file list; verbatim CJK/double-space path diff.
f.git('checkout', '-b', 'task/spaces')
const filename = '中  文.txt'
writeFileSync(join(f.root, 'hello.txt'), 'double space filename\n')
writeFileSync(join(f.root, filename), 'double space filename\n'); f.git('add', '.'); f.git('commit', '-m', 'space file')
const h2 = f.git('rev-parse', 'HEAD')
const published2 = parse((await call({ action: 'publish', taskId: created.id, input: JSON.stringify({ branch: 'task/spaces', base: published.pr.revisions.at(-1).head, head: h2 }) })).data)
const revision2 = published2.pr.revisions.at(-1).index
const handler = commandDefs.get('taskflow').handler
const files = parse(await handler({ agent: parent, rawInput: ` diff ${created.id} ${revision2}`, signal }).then(r => r.text))
check('command.files.list', files.ok === true && files.files.some(file => file.path === 'hello.txt') && files.files.some(file => file.path === filename), `payload=${JSON.stringify(files).slice(0, 240)}`)
const diff = parse(await handler({ agent: parent, rawInput: ` diff ${created.id} ${revision2} ${filename}`, signal }).then(r => r.text))
check('command.space.path', diff.ok === true && diff.patch.includes('double space'))

// F5: a rebuilt plugin instance whose registry already HAS the lead definition (readDocument
// hit) must restore lead authority; its command path also re-restores the ledger definitions
// and lifecycle tracking before answering.
const latestLead = (await call({ action: 'lead-preset' }).then(r => parse(r.data))).presetId
const rebuiltTools = new Map(), rebuiltCommands = new Map(), rebuiltRegistry = new Map()
registry.forEach((value, id) => rebuiltRegistry.set(id, value)) // the Host preset registry survives plugin rebuilds
const rebuilt = {
  tools: { register(d) { rebuiltTools.set(d.name, d); return () => {} } },
  workspaceRegistry: services.workspaceRegistry,
  commands: { register(d) { rebuiltCommands.set(d.name, d); return () => {} } },
  workingDirectory: { async ensure() { return f.root } },
  agentPresets: {
    presetForSession(session) { return session?.preset },
    async register(d) { if (rebuiltRegistry.has(d.id)) throw new Error(`Duplicate agent preset: ${d.id}`); rebuiltRegistry.set(d.id, d); return () => {} },
    async readDocument(id) { if (!rebuiltRegistry.has(id)) throw new Error('preset not found'); return rebuiltRegistry.get(id) },
  },
  sessionQuery: services.sessionQuery,
  subagents: services.subagents,
}
const leadAgent = { id: 'new-lead', session: { id: 'new-lead', preset: latestLead } }
// cordis `Service` construction reads `ctx.reflect.provide` directly (not via get),
// so every ctx handed to roles.apply needs its own reflect — same as the first ctx.
await roles.apply({
  get: key => rebuilt[key],
  reflect: { provide(name, service) { rebuilt[name] = service } },
  effect: fn => fn(),
  on: () => () => {},
  logger: { info() {}, error() {} },
}, config)
check('rebuilt.remote.service', typeof rebuilt.taskflow?.query === 'function')
const rebuiltRemoteQuery = remoteMethods(rebuilt.taskflow).find(method => method.method === 'query')
check('rebuilt.remote.marker', rebuiltRemoteQuery?.invocation?.kind === 'direct'
  && rebuiltRemoteQuery?.resources?.workspace?.({ workspaceId: 'workspace-probe' }) === 'workspace-probe')
// command path restores stored presets into the rebuilt registry before answering
await rebuiltCommands.get('taskflow').handler({ agent: parent, rawInput: '', signal })
const savedPresets = new Taskflow(f.root).store.read().presets
check('presets.persisted', Object.keys(savedPresets).length >= 2 && savedPresets[latestLead] !== undefined)
const rebuiltCreate = await rebuiltTools.get('taskflow').execute({ action: 'create', input: JSON.stringify({ title: 'rebuilt lead owns' }) }, { agent: leadAgent, signal })
check('lead.readDocument.hit.trusts', parse(rebuiltCreate.data).ownerSessionId === 'new-lead')
check('bootstrap.restored.at.apply', Object.keys(savedPresets).every(id => rebuiltRegistry.has(id)), `rebuilt registry: ${[...rebuiltRegistry.keys()].join(',')}`)

// defineTool compile (real ASAR compiler)
const { defineTool } = await import('@deepseek-ai/dsh-tools')
const compiled = defineTool({ name: 'taskflow-probe', description: 'probe', parameters: { action: { type: 'string', required: true } }, output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } }, render: () => [{ type: 'text', text: 'x' }] }, execute: async () => ({ ok: true }) })
check('defineTool.compile', typeof compiled.execute === 'function')

console.log('HOST-PROBE ' + JSON.stringify(results, null, 2))
if (process.exitCode === 1) console.log('HOST-PROBE FAILED')
else console.log('HOST-PROBE ALL OK')
