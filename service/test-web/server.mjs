import { createServer } from 'node:http'
import { createHttpHandler } from '../dist/src/server/http.js'

const origin = 'http://127.0.0.1:17931'
const projection = { projectId: 'web-fixture', taskId: 1, taskVersion: 1, configRevision: 1, nativeState: 'closed', workflowPhase: 'review', freshness: { source: 'local', fetchedAt: '2026-12-02T00:00:00Z', stale: false }, waitingFor: 'review', blockers: [{ code: 'missing_review', detail: 'quality 审核未完成' }], needsDecision: [], nextActions: [] }
const malicious = '<img src=x onerror="window.injected=true">'
const task = { taskId: 1, title: malicious, body: '等待独立审核', stamp: { head: 'a'.repeat(40), revisionId: 'revision-1' }, compliance: 'unmet' }
const success = data => ({ ok: true, data, projection })
const app = {
  query: async query => {
    if (query.kind === 'tasks') return success({ items: [success(task)], cursor: null, omittedCount: 0 })
    if (query.kind === 'status') return success(task)
    if (query.kind === 'diff') return success({ files: [{ path: query.cursor ? 'second.ts' : 'first.ts', patch: '+ safe code', binary: false, truncated: false }], cursor: query.cursor ? null : '10', omittedCount: query.cursor ? 0 : 1 })
    if (query.kind === 'evidence') return success({ items: [{ id: 'evidence-1', current: false, evidence: { summary: malicious, revisionId: 'revision-old', url: 'javascript:window.injected=true', evidenceLevel: 'operator-attested' } }], cursor: null, omittedCount: 0 })
    return success({ items: [], cursor: null, omittedCount: 0 })
  },
  execute: async () => { throw new Error('browser must never mutate') },
}
const actor = { principalId: 'web-fixture', role: 'coordinator', assignmentId: null, scopes: ['*'], evidenceLevel: 'operator-attested', sessionRef: null }
const handler = createHttpHandler(app, { verifyBearer: async token => token === 'web-fixture-secret' ? actor : null }, { origin: () => origin, identity: { projectId: 'web-fixture', writerId: 'fixture', instanceNonce: 'fixture' } })
const server = createServer((request, response) => { void handler(request, response) })
server.listen(17931, '127.0.0.1')
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.closeAllConnections(); server.close(() => process.exit()) })
