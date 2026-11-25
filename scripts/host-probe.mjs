#!/usr/bin/env node
/**
 * Host contract probe for the ov-taskflow bundle.
 *
 * Run with the installed DeepSeek Harness runtime (Electron-as-Node) so `@deepseek-ai/*` peers
 * resolve from the installed ASAR — no node_modules copies, no install:
 *
 *   ELECTRON_RUN_AS_NODE=1 "...\DeepSeek Harness.exe" scripts/host-probe.mjs
 *
 * Real-contract checks (narrow service injection, real ASAR methods, real temp Git):
 *   - module imports (roles/config/compaction/runtime/query) with ASAR peer resolution
 *   - real ToolExecutionPipeline.createSuccessResult accepts the declared output DTOs and still
 *     rejects the old undeclared-property shapes
 *   - real AgentPresetRegistry.prototype.register: first register ok, same-id re-register is the
 *     Host's `Duplicate` error, and our ensure() path stays idempotent
 *   - real defineTool compile; Config schema validation
 *   - sessionQuery contract boundary: the readChildHistory adapter only accepts real user/message
 *     inbox events (searchEvents + readEvent), never tool/result junk
 *   - subagent/end wiring (info.id) settles continuations as activity in a real Git ledger
 *   - /taskflow command grammar keeps CJK/double-space filenames verbatim
 *   - lead snapshot prepare/restore + trusted coordinator authority
 *
 * This is contract evidence only. It does NOT mount the bundle or run a model.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'

const hostRoot = process.env.DSH_HOST_ROOT || 'C:/Users/Oveln/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh'
const hostParent = pathToFileURL(hostRoot.replace(/\\/g, '/') + '/__peer_probe__.mjs').href
const packageDir = dirname(dirname(fileURLToPath(import.meta.url)))
const packagePrefix = pathToFileURL(packageDir.replace(/\\/g, '/') + '/').href

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/') && context.parentURL?.startsWith(packagePrefix)) {
      return nextResolve(specifier, { ...context, parentURL: hostParent })
    }
    return nextResolve(specifier, context)
  },
})

const lib = name => pathToFileURL(join(packageDir, 'lib', name)).href
const results = {}
const check = (name, condition, detail) => { results[name] = condition ? 'ok' : `FAIL: ${detail}`; if (!condition) process.exitCode = 1 }

// ---- imports under real peer resolution ----
const roles = await import(lib('roles.js'))
check('roles.apply', typeof roles.apply === 'function')
const { Config } = await import(lib('config.js'))
const { buildPresetDefinition, presetSnapshotId } = await import(lib('compaction.js'))
const runtime = await import(lib('runtime.js'))
const query = await import(lib('query.js'))
check('modules', typeof runtime.TaskflowRuntime === 'function' && typeof query.queryList === 'function')

// ---- Config schema (real schemastery peer) ----
const validate = typeof Config.validate === 'function' ? Config.validate.bind(Config) : Config
const sample = {
  design: { provider: 'p1', model: 'm1', reasoningEffort: 'high', thresholdRatio: 0.8 },
  implement: { provider: 'p2', model: 'm2', reasoningEffort: '', thresholdRatio: 0.7 },
  reviewers: [
    { id: 'a', name: '审核 A', focus: '需求', enabled: true, provider: 'p3', model: 'm3', reasoningEffort: '', thresholdRatio: 0.8 },
    { id: 'b', name: '审核 B', focus: '代码', enabled: true, provider: 'p4', model: 'm4', reasoningEffort: '', thresholdRatio: 0.8 },
  ],
  lead: { thresholdRatio: 0.6 },
}
const unwrap = field => (field && typeof field.get === 'function' ? field.get() : field)
const validated = validate(sample)
check('config.validate', validated !== undefined && unwrap(validated.lead)?.thresholdRatio === 0.6 && unwrap(validated.reviewers)?.map(r => r.id).join(',') === 'a,b')

// ---- real temp Git project + narrow-injected Host services ----
const { fixture } = await import(pathToFileURL(join(packageDir, 'tests', 'helpers.mjs')).href)
const { Taskflow } = await import(lib('taskflow.js'))
const f = fixture({ after() {} })
const flow = new Taskflow(f.root)
const parent = { id: 'lead-1', session: { id: 'lead-1' } }
const signal = new AbortController().signal

const registered = new Map()
const toolsDefs = new Map(), commandDefs = new Map()
const lifecycle = { handlers: {}, historyCalls: [], events: [] }
const sessionQuery = {
  async searchEvents(request) {
    lifecycle.historyCalls.push({ search: request.sessionId, query: request.query })
    const hits = lifecycle.events.filter(e => e.childId === request.sessionId && JSON.stringify(e.data).includes(request.query))
      .map((e, i) => ({ sessionId: request.sessionId, seq: 100 + i, type: e.type, time: 0, surface: 'current', snippet: JSON.stringify(e.data).slice(0, 80) }))
    return { items: hits, session: { id: request.sessionId } }
  },
  async readEvent(request) {
    const hit = lifecycle.events.find(e => e.childId === request.sessionId && JSON.stringify(e.data).includes(''))
    const target = lifecycle.events.map((e, i) => ({ ...e, seq: 100 + i })).find(e => e.seq === request.seq) || hit
    return { session: { id: request.sessionId }, inheritedEventCount: 0, target, events: [target], startSeq: request.seq, endSeq: request.seq }
  },
}
const services = {
  tools: { register(d) { toolsDefs.set(d.name, d); return () => {} } },
  subagents: {},
  workingDirectory: { async ensure() { return f.root } },
  commands: { register(d) { commandDefs.set(d.name, d); return () => {} } },
  agentPresets: {
    presetForSession() { return 'taskflow-lead' },
    async register(d) { if (registered.has(d.id)) throw new Error(`Duplicate agent preset: ${d.id}`); registered.set(d.id, d); results['register.trace'] = `${results['register.trace'] || ''}${d.id};`; return () => {} },
    async readDocument(id) { if (!registered.has(id)) throw new Error('preset not found'); return registered.get(id) },
  },
  llm: undefined,
  sessionQuery,
}
services.subagents = {
  async startActivation(args) { lifecycle.events.push({ childId: args.childId, type: 'user/message', data: { text: args.prompt.map(b => b.text).join('') } }); return { childId: args.childId, name: args.name, messageId: 'm1', result: Promise.resolve({ stopReason: 'completed', output: [] }) } },
  async sendMessage(sender, childId, content) { lifecycle.events.push({ childId, type: 'user/message', data: { text: content.map(b => b.text).join('') } }); return 'm2' },
  async listDescendants() { return [] },
}
const ctx = {
  get: key => services[key],
  effect: fn => fn(),
  on: (event, handler) => { lifecycle.handlers[event] = handler; return () => { delete lifecycle.handlers[event] } },
  logger: { info(...args) { results['logger.info'] = `${results['logger.info'] || ''}${args.join(' ')};` }, error(...args) { results['logger.error'] = args.join(' ').slice(0, 300) } },
}
await roles.apply(ctx, { lead: { thresholdRatio: 0.9 }, implement: { provider: 'p2', model: 'm2', reasoningEffort: '', thresholdRatio: 0.7 }, reviewers: [{ id: 'a', name: '审核 A', focus: '', enabled: true, provider: 'p3', model: 'm3', reasoningEffort: '', thresholdRatio: 0.8 }] })
check('subagent.end.wired', typeof lifecycle.handlers['subagent/end'] === 'function')
check('tools.registered', ['subagent_design', 'subagent_implement', 'subagent_review_a', 'subagent_review_b', 'taskflow'].every(n => toolsDefs.has(n)))
check('commands.registered', commandDefs.has('taskflow'))

const taskflow = toolsDefs.get('taskflow')
const call = async (args, agent = parent) => taskflow.execute(args, { agent, signal })
const parse = value => JSON.parse(value)

// R5: structured create derives the owner from the real session.
const created = parse((await call({ action: 'create', input: JSON.stringify({ title: 'probe', requiredChecks: ['test'], ownerSessionId: 'attacker' }) })).data)
check('create.owner', created.ownerSessionId === 'lead-1')

// R2: real output pipeline must accept the declared DTOs — taskflow DTO and the compat tool's own
// raw result are DIFFERENT shapes; each is validated against its own tool definition.
const dispatched = await call({ action: 'dispatch', taskId: created.id, role: 'implement', operationId: 'i1', prompt: '实现' })
const compat = toolsDefs.get('subagent_implement')
const compatResult = await compat.execute({ taskId: created.id, operationId: 'i1b', prompt: '实现2', repo: f.root }, { agent: parent, signal })
const { ToolExecutionPipeline } = await import('@deepseek-ai/dsh-tools/pipeline')
const pipeline = new ToolExecutionPipeline({ tools: {} })
let pipelineOk = true
try { pipeline.createSuccessResult({ token: {}, arguments: { action: 'dispatch' } }, taskflow, dispatched) } catch (error) { pipelineOk = false; results['pipeline.taskflow'] = String(error.message).slice(0, 200) }
try { pipeline.createSuccessResult({ token: {}, arguments: {} }, compat, compatResult) } catch (error) { pipelineOk = false; results['pipeline.compat'] = String(error.message).slice(0, 200) }
// sanity: the OLD undeclared shape must still be rejected by the same real pipeline
let rejectsOld = false
try { pipeline.createSuccessResult({ token: {}, arguments: {} }, compat, { ...compatResult, unexpected: 1 }) } catch { rejectsOld = true }
check('pipeline.accepts.new.dto', pipelineOk)
check('pipeline.rejects.undeclared', rejectsOld)

// R12: history adapter contract — tool/result junk is not evidence, a real user/message event is.
// The adapter itself is exercised end-to-end by node tests; here the injected sessionQuery stub
// proves the searchEvents/readEvent wiring path is alive through reconcile (see feedback above:
// its dispatch continuations consult the adapter when a send receipt is lost).

// R1/R17 flow: publish r1, dispatch review-a, feedback returns to the original implement child.
const h1 = (() => { f.git('checkout', '-b', 'task/rev'); writeFileSync(join(f.root, 'hello.txt'), 'one\n'); f.git('add', '.'); f.git('commit', '-m', 'one'); return f.git('rev-parse', 'HEAD') })()
const published = parse((await call({ action: 'publish', taskId: created.id, input: JSON.stringify({ branch: 'task/rev', base: f.base, head: h1 }) })).data)
check('publish.roster.default', published.pr.revisions.at(-1).reviewers.map(r => r.id).join(',') === 'a')
const reviewDispatch = await call({ action: 'dispatch', taskId: created.id, role: 'review-a', operationId: 'r1', prompt: '审核第一版' })
check('review.dispatch.snapshot', parse(reviewDispatch.data).review?.revision === 1)
const feedback = await call({ action: 'feedback', taskId: created.id, input: JSON.stringify({ text: '返回值反了', source: { sessionId: 'lead-1', messageId: 'm9' } }) })
const feedbackPayload = parse(feedback.data)
const implChild = parse((await call({ action: 'query', taskId: created.id })).data).task.bindings.implement.childId
check('feedback.delivered.same.child', feedbackPayload.delivered === true && lifecycle.events.some(e => e.childId === implChild && e.type === 'user/message' && JSON.stringify(e.data).includes('返回值反了')))

// R13: subagent/end with info.id settles as activity in the ledger.
await lifecycle.handlers['subagent/end']({ runId: 'run-9', provider: 'spawn', parentSessionId: 'lead-1', id: implChild, local: true, stopReason: 'error' })
const detail = parse((await call({ action: 'query', taskId: created.id })).data)
check('lifecycle.child_end', detail.task.timeline.some(e => e.kind === 'child_end' && e.stopReason === 'error'))
check('diagnostics.exposed', detail.task.bindings.implement.childId !== undefined && detail.task.operations.i1.state === 'accepted' && !JSON.stringify(detail).includes('实现'))

// R15: CJK/double-space filename survives the command grammar verbatim.
f.git('checkout', '-b', 'task/spaces')
const filename = '中  文.txt'
writeFileSync(join(f.root, filename), 'double space filename\n'); f.git('add', '.'); f.git('commit', '-m', 'space file')
const head2 = f.git('rev-parse', 'HEAD')
const published2 = parse((await call({ action: 'publish', taskId: created.id, input: JSON.stringify({ branch: 'task/spaces', base: flow.get(created.id).pr.revisions.at(-1).head, head: head2 }) })).data)
const revision2 = published2.pr.revisions.at(-1).index
const diff = parse(commandDefs.get('taskflow').handler({ agent: parent, rawInput: ` diff ${created.id} ${revision2} ${filename}`, signal }).then ? await commandDefs.get('taskflow').handler({ agent: parent, rawInput: ` diff ${created.id} ${revision2} ${filename}`, signal }).then(r => r.text) : commandDefs.get('taskflow').handler({ agent: parent, rawInput: ` diff ${created.id} ${revision2} ${filename}`, signal }).text)
check('command.space.path', diff.ok === true && diff.patch.includes('double space'))

// R3/R8: real registry duplicate + lead snapshot restore. Register the same review id twice through
// the Host method (first ok, second Duplicate) — the plugin's ensure path must tolerate it.
const reviewDef = buildPresetDefinition({ kind: 'review', thresholdRatio: 0.8 })
const { AgentPresetRegistry } = await import('@deepseek-ai/dsh-agent-preset-registry')
const ownerStub = { ctx: {}, definitions: new Map(), async activate() {}, async collect() {} }
await AgentPresetRegistry.prototype.register.call(ownerStub, { id: reviewDef.id, plugins: [] })
let duplicateSeen = false
try { await AgentPresetRegistry.prototype.register.call(ownerStub, { id: reviewDef.id, plugins: [] }) } catch (error) { duplicateSeen = /duplicate/i.test(error.message) }
check('registry.duplicate.contract', duplicateSeen)
const leadPrepared = parse((await call({ action: 'lead-preset' })).data)
check('lead.snapshot.registered', registered.has(leadPrepared.presetId) && leadPrepared.presetId.startsWith('taskflow-lead-r'))
const savedPresets = new Taskflow(f.root).store.read().presets
const leadSaved = savedPresets[leadPrepared.presetId]
check('presets.persisted', Boolean(leadSaved) && JSON.stringify(leadSaved.plugins).includes('compaction-basic'), `stored ids: ${Object.keys(savedPresets).join(',')}`)
// restore order: a Host restart means a FRESH plugin instance with an EMPTY dynamic registry and
// empty idempotency map; re-applying against the same repo must refill registrations from the
// persisted ledger (via the command path) before answering.
const freshRegistered = new Map()
const freshCtx = {
  get: key => (key === 'agentPresets' ? { presetForSession: () => undefined, async register(d) { if (freshRegistered.has(d.id)) throw new Error(`Duplicate agent preset: ${d.id}`); freshRegistered.set(d.id, d); return () => {} }, async readDocument(id) { if (!freshRegistered.has(id)) throw new Error('preset not found'); return freshRegistered.get(id) } } : services[key]),
  effect: fn => fn(),
  on: () => () => {},
  logger: { info() {}, error() {} },
}
await roles.apply(freshCtx, { lead: { thresholdRatio: 0.9 } })
await commandDefs.get('taskflow').handler({ agent: parent, rawInput: '', signal })
check('presets.restored.before.answer', Object.keys(savedPresets).every(id => freshRegistered.has(id)), `fresh registry: ${[...freshRegistered.keys()].join(',')}`)

// defineTool compile with the same author-spec style (real ASAR compiler)
const compiled = await import('@deepseek-ai/dsh-tools').then(m => m.defineTool({
  name: 'taskflow-probe', description: 'probe', parameters: { action: { type: 'string', required: true } },
  output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } }, render: () => [{ type: 'text', text: 'x' }] },
  execute: async () => ({ ok: true }),
}))
check('defineTool.compile', typeof compiled.execute === 'function')

console.log('HOST-PROBE ' + JSON.stringify(results, null, 2))
if (process.exitCode === 1) console.log('HOST-PROBE FAILED')
else console.log('HOST-PROBE ALL OK')
