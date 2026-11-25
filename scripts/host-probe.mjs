#!/usr/bin/env node
/**
 * Host-peer import/schema probe for the ov-taskflow bundle.
 *
 * Run with the installed DeepSeek Harness runtime (Electron-as-Node) so `@deepseek-ai/*` peers
 * resolve from the installed ASAR — no node_modules copies, no install:
 *
 *   ELECTRON_RUN_AS_NODE=1 "C:\Users\Oveln\AppData\Local\Programs\DeepSeek Harness\resources\DeepSeek Harness.exe" ^
 *     scripts/host-probe.mjs
 *
 * Optional env: DSH_HOST_ROOT (default: the installed app.asar/dsh directory).
 * This is import/schema/compile evidence only. It does NOT mount the bundle into a live Host;
 * mount-level acceptance belongs to the plugin_manager flow and is reported separately.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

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

const results = {}
const note = (name, value) => { results[name] = value }

const roles = await import(pathToFileURL(join(packageDir, 'lib', 'roles.js')).href)
note('roles.apply', typeof roles.apply)
note('roles.exports', Object.keys(roles).sort())
if (typeof roles.apply !== 'function') throw new Error('roles.apply missing')

const { Config } = await import(pathToFileURL(join(packageDir, 'lib', 'config.js')).href)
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
try {
  const value = validate(sample)
  note('config.validate', 'ok')
  // volatile fields come back as refs ({ get }) in schemastery/cordis — unwrap like the Host half does.
  const unwrap = field => (field && typeof field.get === 'function' ? field.get() : field)
  const reviewers = unwrap(value?.reviewers)
  note('config.reviewers', Array.isArray(reviewers) ? reviewers.map(r => r.id).join(',') : `unexpected: ${typeof reviewers}`)
  note('config.leadThreshold', unwrap(value?.lead)?.thresholdRatio)
} catch (error) {
  note('config.validate', `error: ${String(error?.message || error).slice(0, 200)}`)
}

const { buildPresetDefinition, roleKind, presetSnapshotId } = await import(pathToFileURL(join(packageDir, 'lib', 'compaction.js')).href)
const definition = buildPresetDefinition({ kind: roleKind('review-a'), thresholdRatio: 0.8 })
const compactionRow = definition.plugins.find(row => row.id === 'compaction').config.find(row => row.id === 'compaction-basic')
note('preset.snapshotId', presetSnapshotId('review', 0.8))
note('preset.thresholdRatio', compactionRow.config.thresholdRatio)

const runtime = await import(pathToFileURL(join(packageDir, 'lib', 'runtime.js')).href)
note('runtime.TaskflowRuntime', typeof runtime.TaskflowRuntime)
const query = await import(pathToFileURL(join(packageDir, 'lib', 'query.js')).href)
note('query.queryList', typeof query.queryList)

// defineTool compile evidence: the same author-spec style the plugin registers must compile.
const { defineTool } = await import('@deepseek-ai/dsh-tools')
const compiled = defineTool({
  name: 'taskflow',
  description: 'probe compile',
  parameters: { action: { type: 'string', required: true, description: 'action' }, taskId: { type: 'number' } },
  output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, kind: { type: 'string' } } }, render: () => [{ type: 'text', text: 'probe' }] },
  execute: async () => ({ ok: true }),
})
note('defineTool.compile', typeof compiled.execute === 'function' ? 'ok' : 'unexpected')

console.log('HOST-PROBE ' + JSON.stringify(results, null, 2))
