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
 *   - F5 late attach: a REAL WorkspaceRegistry workspace joins AFTER apply; only
 *     remote.taskflow.prepare restores it, query stays side-effect free, unknown ids are rejected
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
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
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

// F5 LATE ATTACH (T8): the workspace joins AFTER apply through the REAL installed
// WorkspaceRegistry.create (real cordis Context, in-memory domain tables — no user storage).
// The old f5.first.attach checks are REPLACED: their registry listed the project before apply,
// which cannot prove a late attach. Only remote.taskflow.prepare may restore a workspace that
// registered late; query must stay side-effect free until then.
console.log('PROBE_STAGE f5:late-attach-start')
const { WorkspaceRegistry } = await import('@deepseek-ai/dsh-workspace')
const { Service } = await import('@deepseek-ai/cordis')
const attachFixture = fixture({ after() {} })
const attachLead = buildPresetDefinition({ kind: 'lead', thresholdRatio: 0.7 })
new Taskflow(attachFixture.root).definePreset(attachLead)
const attachLedgerHead = () => attachFixture.git('rev-parse', 'refs/heads/taskflow-ledger')
// In-memory workspace domain: real registry code, no real user storage.
let domainState = { initialized: false, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] }
const domainRows = new Map()
const memoryDomain = { async open() { return {
  async close() {},
  table() { return {
    get size() { return domainRows.size },
    get: id => domainRows.get(id),
    put: async (id, record) => { domainRows.set(id, record) },
    delete: async id => { domainRows.delete(id) },
    update: async (id, apply) => { domainRows.set(id, apply(domainRows.get(id))) },
    entries: () => [...domainRows.entries()],
  } },
  global: { get: () => domainState, set: async next => { domainState = next } },
} } }
const registryEffects = []
const workspaceRegistryCtx = {
  storageDomain: memoryDomain,
  sessionPersistence: { async list() { return [] } },
  get() { return undefined },
  effect(fn) { registryEffects.push(fn); return fn },
  reflect: { provide() {} },
  logger: { info() {}, warn() {}, error() {} },
}
const workspaceRegistry = new WorkspaceRegistry(workspaceRegistryCtx)
await workspaceRegistry[Service.init]()
check('late.registry.empty.before.apply', workspaceRegistry.list().length === 0, 'the memory domain starts empty')

const attachRegistry = new Map()
const attachTools = new Map()
const attachServices = {}
const attachCtx = {
  get: key => attachServices[key],
  reflect: { provide(name, service) { attachServices[name] = service } },
  effect: fn => fn(),
  on: () => () => {},
  logger: { info() {}, error(...args) { results['attach.logger.error'] = args.join(' ').slice(0, 300) } },
}
attachServices.tools = { register(d) { attachTools.set(d.name, d); return () => {} } }
attachServices.workspaceRegistry = workspaceRegistry
attachServices.sessionQuery = { listSessions: async () => [] }
attachServices.agentPresets = {
  presetForSession: session => session?.preset,
  async register(d) { if (attachRegistry.has(d.id)) throw new Error('Duplicate agent preset: ' + d.id); attachRegistry.set(d.id, d); return () => {} },
  async readDocument(id) { if (!attachRegistry.has(id)) throw new Error('agent preset not found'); return attachRegistry.get(id) },
}
attachServices.subagents = services.subagents
attachServices.llm = services.llm
attachServices.workingDirectory = { async ensure() { return attachFixture.root } }
await roles.apply(attachCtx, config)
check('late.apply.restored.nothing', attachRegistry.size === 0, 'an empty corpus and empty registry must restore nothing at apply')

const lateWorkspace = await workspaceRegistry.create(attachFixture.root, 'Late attach')
check('late.registry.has.workspace', workspaceRegistry.get(lateWorkspace.id)?.path !== undefined, 'the real registry registered the late workspace')
const lateTaskflow = attachServices.taskflow
check('late.remote.registered', typeof lateTaskflow?.query === 'function' && typeof lateTaskflow?.prepare === 'function', 'apply registered both remote methods')
const remotePrepare = (await import('@deepseek-ai/dsh-typert-protocol')).remoteMethods(lateTaskflow).find(method => method.method === 'prepare')
check('remote.prepare.marker', remotePrepare?.invocation?.kind === 'direct'
  && remotePrepare?.resources?.workspace?.({ workspaceId: 'late-ws' }) === 'late-ws')

// ① before any prepare the dynamic lead does NOT resolve
let resolveBefore = false
try { await attachServices.agentPresets.readDocument(attachLead.id); resolveBefore = true } catch { /* not found */ }
check('late.resolve.before.prepare.notfound', !resolveBefore && !attachRegistry.has(attachLead.id), 'the dynamic lead must be unresolvable before prepare')

// ② read-only query twice: leadPreset is reported but NOTHING resolves and the ledger ref never moves
const ledgerBefore = attachLedgerHead()
const lateQuery1 = lateTaskflow.query({ workspaceId: lateWorkspace.id })
const lateQuery2 = lateTaskflow.query({ workspaceId: lateWorkspace.id })
check('late.query.readonly', lateQuery1?.ok === true && lateQuery1.leadPreset === attachLead.id
  && lateQuery2?.ok === true && attachRegistry.size === 0 && attachLedgerHead() === ledgerBefore,
  'query must not resolve or mutate (registry=' + attachRegistry.size + ', refMoved=' + (attachLedgerHead() !== ledgerBefore) + ')')

// ②b partial failure (spec §4.1): a second stored definition whose registration fails must
// still carry the already-succeeded lead id on the ok:false result — real per-definition settle.
const attachImpl = buildPresetDefinition({ kind: 'implement', thresholdRatio: 0.8 })
new Taskflow(attachFixture.root).definePreset(attachImpl)
const realAttachRegister = attachServices.agentPresets.register
let failImplRegister = true
attachServices.agentPresets.register = async d => {
  if (failImplRegister && d.id === attachImpl.id) throw new Error('register exploded for ' + d.id)
  return realAttachRegister(d)
}
const ledgerDuring = attachLedgerHead()
const partial = await lateTaskflow.prepare({ workspaceId: lateWorkspace.id })
check('late.prepare.partial.failure', partial?.ok === false
  && /register exploded/.test(String(partial.error))
  && Array.isArray(partial.ensured) && partial.ensured.includes(attachLead.id) && !partial.ensured.includes(attachImpl.id)
  && attachRegistry.has(attachLead.id) && attachLedgerHead() === ledgerDuring,
  'partial=' + JSON.stringify(partial).slice(0, 240))
failImplRegister = false

// ③ prepare restores the persisted definitions
const latePrepared = await lateTaskflow.prepare({ workspaceId: lateWorkspace.id })
check('late.prepare.ok', latePrepared?.ok === true && latePrepared.alreadyReady === false
  && Array.isArray(latePrepared.ensured) && latePrepared.ensured.includes(attachLead.id)
  && latePrepared.leadPreset === attachLead.id && latePrepared.workspace?.id === lateWorkspace.id,
  'prepare=' + JSON.stringify(latePrepared).slice(0, 200))

// ④ after prepare the lead resolves, is trusted, and can create
check('late.prepare.resolved', attachRegistry.has(attachLead.id), 'the persisted lead definition registered into the Host registry')
const lateLeadAgent = { id: 'late-lead', session: { id: 'late-lead', preset: attachLead.id } }
const lateCreate = await attachTools.get('taskflow').execute({ action: 'create', input: JSON.stringify({ title: 'late lead owns' }) }, { agent: lateLeadAgent, signal })
check('late.lead.trusted.create', JSON.parse(lateCreate.data).ownerSessionId === 'late-lead', 'create=' + String(lateCreate.detail).slice(0, 120))
const latePreparedAgain = await lateTaskflow.prepare({ workspaceId: lateWorkspace.id })
check('late.prepare.idempotent', latePreparedAgain?.ok === true && latePreparedAgain.alreadyReady === true, 'a repeated prepare reports alreadyReady')
check('late.tools.registered', ['subagent_design', 'subagent_implement', 'subagent_review_a', 'subagent_review_b', 'taskflow'].every(n => attachTools.has(n)))

// ⑤ an unregistered id is rejected; the no-filesystem proof for this boundary lives in
// tests/query-service.test.mjs (the unit stub throws if the path is touched).
const lateRejected = await lateTaskflow.prepare({ workspaceId: 'unregistered-id' })
check('late.prepare.rejects.unknown', lateRejected?.ok === false, 'rejected=' + JSON.stringify(lateRejected).slice(0, 160))
console.log('PROBE_STAGE f5:late-attach-done')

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

// Exercise the public tool entry through DSH's installed output pipeline and a real daemon.
const disposable = fixture({ after() {} })
const roleDirectory = services.workingDirectory
let taskflowService
try {
  const { main } = await import('../service/dist/src/cli/main.js')
  const { locateRepository } = await import('../service/dist/src/infrastructure/git/repository.js')
  const { startService } = await import('../service/dist/src/server/lifecycle.js')
  const code = await main(['init', '--repo', disposable.root], { out() {}, err(message) { throw new Error(message) } })
  if (code !== 0) throw new Error('disposable service fixture initialization failed')
  services.workingDirectory = { async ensure() { return disposable.root } }
  const createRequest = { action: 'service', input: JSON.stringify({ kind: 'command', envelope: {
    schemaVersion: 1, requestId: 'dsh-host-probe-create', expectedVersion: null,
    command: { kind: 'task.create', title: 'DSH tool pipeline fixture', body: '', target: null, acceptance: null, policy: null },
  } }) }
  const legacy = await call({ action: 'create', input: '{"title":"Unexpected legacy write"}' }).then(() => false, () => true)
  const offline = await call(createRequest).then(() => false, () => true)
  check('service.no_legacy_fallback', legacy && offline && disposable.git('for-each-ref', '--format=%(refname)', 'refs/heads/taskflow-ledger') === '')
  taskflowService = await startService({ repository: await locateRepository(disposable.root) })
  const created = await call(createRequest)
  check('service.tool.create', created.ok && parse(created.data).data.taskId === 1)
  check('service.tool.pipeline', pipelineOk('taskflow', createRequest, created))
  const queryRequest = { action: 'service', input: JSON.stringify({ kind: 'query', query: { kind: 'status', taskId: 1, cursor: null, limit: 1 } }) }
  const status = await call(queryRequest)
  check('service.tool.status', status.ok && parse(status.data).data.title === 'DSH tool pipeline fixture' && pipelineOk('taskflow', queryRequest, status))
  const serviceRequest = (kind, envelope) => ({ action: 'service', input: JSON.stringify({ kind, envelope }) })
  const stamp = parse(status.data).data.stamp
  const dispatchRequest = serviceRequest('dispatch', {
    schemaVersion: 1, requestId: 'dsh-host-probe-design', expectedVersion: stamp,
    command: { kind: 'assignment.transition', action: 'prepare', taskId: 1, role: 'design',
      reviewerId: null, assignmentId: null, sessionRef: null, reason: null },
  })
  const dispatched = await call(dispatchRequest)
  check('service.role.dispatch.pipeline', dispatched.ok && pipelineOk('taskflow', dispatchRequest, dispatched), dispatched.detail)
  const boundSession = parse(dispatched.data).data.sessionRef.session
  const child = { id: boundSession, session: { id: boundSession, preset: 'taskflow-design-r0p8' } }
  const ackRequest = serviceRequest('command', {
    schemaVersion: 1, requestId: 'dsh-host-probe-ack', expectedVersion: stamp,
    command: { kind: 'assignment.transition', action: 'ack' },
  })
  const ack = await call(ackRequest, child)
  check('service.role.ack.pipeline', ack.ok && pipelineOk('taskflow', ackRequest, ack), ack.detail)
} finally {
  services.workingDirectory = roleDirectory
  if (taskflowService) await taskflowService.stop()
  try { rmSync(disposable.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) }
  catch (error) { console.warn('Host probe retained its disposable fixture:', disposable.root, error.code) }
}

// defineTool compile (real ASAR compiler)
const { defineTool } = await import('@deepseek-ai/dsh-tools')
const compiled = defineTool({ name: 'taskflow-probe', description: 'probe', parameters: { action: { type: 'string', required: true } }, output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } }, render: () => [{ type: 'text', text: 'x' }] }, execute: async () => ({ ok: true }) })
check('defineTool.compile', typeof compiled.execute === 'function')

console.log('HOST-PROBE ' + JSON.stringify(results, null, 2))
if (process.exitCode === 1) console.log('HOST-PROBE FAILED')
else console.log('HOST-PROBE ALL OK')
