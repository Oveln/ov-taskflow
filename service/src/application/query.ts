import type { ProjectSnapshot, RepositoryIdentity } from '../contracts/backend.ts'
import type { ActorContext } from '../contracts/model.ts'
import { actorContextSchema, oidSchema } from '../contracts/model.ts'
import type { Query, QueryResult, ResultProjection } from '../contracts/commands.ts'
import { querySchema } from '../contracts/commands.ts'
import { git, runGit } from '../infrastructure/git/runner.ts'
import { boundAssignment, BusinessError, compareTime, own, stampMatches } from '../domain/review.ts'
import { currentStamp, deriveWorkflow, factsFromSnapshot } from '../domain/workflow.ts'
import { noEffectProven, requiresReconciliation } from '../domain/operation.ts'
import type { JsonValue, Operation } from '../contracts/model.ts'

export function operationView(operation: Operation, taskId: number): JsonValue {
  const bounded = (value: unknown): JsonValue => {
    const raw = JSON.stringify(value ?? null)
    return raw.length <= 16384 ? JSON.parse(raw) as JsonValue : { truncated: true, preview: raw.slice(0, 16384), omittedCount: raw.length - 16384 }
  }
  return { operationId: operation.operationId, taskId, state: operation.state, attempts: operation.attempts, stamp: operation.stamp, action: bounded(operation.action), receipt: bounded(operation.receipt), history: bounded(operation.history), createdAt: operation.createdAt, updatedAt: operation.updatedAt, requiresReconciliation: requiresReconciliation(operation) }
}

export function projectQuery(snapshot: ProjectSnapshot, input: Query, actorInput: ActorContext, now?: number): QueryResult {
  const parsed = querySchema.safeParse(input), actorParsed = actorContextSchema.safeParse(actorInput)
  const failure = (code: 'invalid_request' | 'invalid_config' | 'authorization_required' | 'not_found' | 'capability_missing', message: string): QueryResult => ({ ok: false, error: { code, message, detail: null }, projection: null })
  if (!parsed.success) return failure('invalid_request', 'invalid query')
  if (!actorParsed.success) return failure('authorization_required', 'unsupported actor context')
  const query = parsed.data, actor = actorParsed.data
  const projectScope = actor.role === 'coordinator' && (actor.scopes.includes('*') || actor.scopes.includes('project:' + snapshot.project.projectId))
  if (query.kind === 'discover') return failure('capability_missing', 'native discovery requires a configured remote backend')
  if (query.kind === 'tasks') {
    const after = query.cursor === null ? 0 : Number(query.cursor)
    if (!Number.isSafeInteger(after) || after < 0 || query.cursor !== null && !/^(0|[1-9][0-9]*)$/.test(query.cursor)) return failure('invalid_request', 'invalid task cursor')
    const visible = Object.values(snapshot.localTasks).filter(task => task.taskId > after && (projectScope || actor.scopes.includes('task:' + task.taskId))).sort((a, b) => a.taskId - b.taskId)
    const items = visible.slice(0, query.limit).map(task => projectQuery(snapshot, { kind: 'status', taskId: task.taskId, cursor: null, limit: 1 }, actor, now))
    const consumed = items.length
    return { ok: true, data: { items, cursor: consumed < visible.length ? String(visible[consumed - 1]!.taskId) : null, omittedCount: Math.max(0, visible.length - consumed) } as JsonValue, projection: { projectId: snapshot.project.projectId, taskId: null, taskVersion: null, configRevision: snapshot.project.configRevision, nativeState: null, workflowPhase: null, freshness: { source: 'local', fetchedAt: null, stale: false }, waitingFor: 'none', blockers: [], needsDecision: [], nextActions: [] } }
  }
  if (!projectScope && !actor.scopes.includes('task:' + query.taskId)) return failure('authorization_required', 'query requires coordinator project scope or exact task scope')
  const task = own(snapshot.localTasks, String(query.taskId))
  if (!task) return failure('not_found', 'task not found')
  const workflow = own(snapshot.workflows, task.taskKey)
  if (!workflow) return failure('invalid_config', 'task workflow missing')
  const facts = factsFromSnapshot(snapshot, task, workflow, now)
  const derived = deriveWorkflow(task, facts, snapshot.config.workflow)
  if (derived.phase !== 'delivered' && (snapshot.repository.targetRef !== task.target.targetRef || snapshot.repository.baseOid !== task.target.baseOid)) {
    derived.blockers.push({ code: 'external_change', detail: 'target/base Git facts moved; revalidation is required' })
    derived.waitingFor = 'external'; derived.actions = []
  }
  const operations = Object.values(snapshot.operations).filter(op => op.taskId === task.taskId || op.taskId === undefined && op.target.nativeRef?.nativeId === task.backendRef.nativeId && op.target.nativeRef.project === task.backendRef.project && op.target.nativeRef.instance === task.backendRef.instance && op.target.nativeRef.type === task.backendRef.type && op.target.nativeRef.objectType === task.backendRef.objectType)
  if (operations.some(requiresReconciliation)) {
    derived.waitingFor = 'operation_uncertain'
    derived.blockers.push({ code: 'uncertain_operation', detail: 'persisted operation awaits conclusive evidence; do not resend' })
    derived.actions = []
  } else {
    const stamp = currentStamp(task, facts)
    const currentOperations = operations.filter(op => !(noEffectProven(op) && Object.keys(stamp).some(key => op.stamp[key as keyof typeof stamp] !== stamp[key as keyof typeof stamp])))
    derived.actions = derived.actions.filter(action => !currentOperations.some(op => op.action?.actionId === action.actionId || op.state === 'planned'))
  }
  const projection: ResultProjection = { projectId: snapshot.project.projectId, taskId: task.taskId, taskVersion: task.taskVersion, configRevision: snapshot.project.configRevision, nativeState: task.nativeState, workflowPhase: derived.phase, freshness: { source: 'local', fetchedAt: task.updatedAt, stale: false }, waitingFor: derived.waitingFor, blockers: derived.blockers.slice(0, 100), needsDecision: derived.needsDecision, nextActions: derived.actions.slice(0, 100).map(action => ({ actionId: action.actionId, kind: action.kind, label: null })) }
  if (query.kind === 'operation') {
    const operation = operations.find(item => item.operationId === query.operationId)
    if (!operation) return failure('not_found', 'operation does not belong to the requested task')
    return { ok: true, data: operationView(operation, task.taskId), projection }
  }
  if (query.kind === 'status') return { ok: true, data: { taskId: task.taskId, taskKey: task.taskKey, title: task.title.slice(0, 4096), body: task.body.slice(0, 4096), omittedCount: Math.max(0, task.title.length - 4096) + Math.max(0, task.body.length - 4096), target: task.target, stamp: currentStamp(task, facts), compliance: derived.compliance }, projection }
  if (query.kind === 'evidence') {
    const offset = query.cursor === null ? 0 : Number(query.cursor)
    if (!Number.isSafeInteger(offset) || offset < 0 || query.cursor !== null && !/^(0|[1-9][0-9]*)$/.test(query.cursor)) return failure('invalid_request', 'invalid evidence cursor')
    const sections = { designs: workflow.designs, decisions: workflow.decisionRequests, deliveries: workflow.deliveries, reviews: workflow.reviews, findings: workflow.findings, checks: workflow.checkAttempts, acceptance: workflow.acceptanceRuns }
    const entries = Object.entries(sections[query.section]).sort(([a], [b]) => a.localeCompare(b))
    const items = entries.slice(offset, offset + query.limit).map(([id, evidence]) => {
      const raw = JSON.stringify(evidence)
      const design = query.section === 'designs' || query.section === 'decisions' && 'kind' in evidence && evidence.kind === 'design'
      const current = 'stamp' in evidence ? stampMatches(evidence.stamp, currentStamp(task, facts), !design) : 'revisionId' in evidence && evidence.revisionId === currentStamp(task, facts).revisionId
      return { id, current, evidence: raw.length <= 16384 ? evidence : { truncated: true, preview: raw.slice(0, 16384), omittedCount: raw.length - 16384 } }
    })
    const consumed = offset + items.length
    return { ok: true, data: { items, cursor: consumed < entries.length ? String(consumed) : null, omittedCount: Math.max(0, entries.length - consumed) } as JsonValue, projection }
  }
  if (query.kind === 'context') {
    try {
      if (actor.assignmentId !== query.assignmentId) return failure('authorization_required', 'context requires the bound assignment')
      const assignment = boundAssignment(workflow, actor, actor.role, currentStamp(task, facts))
      return { ok: true, data: { taskId: task.taskId, title: task.title.slice(0, 4096), body: task.body.slice(0, 16384), assignment, stamp: currentStamp(task, facts) } as JsonValue, projection }
    } catch (error) { if (error instanceof BusinessError) return failure('authorization_required', error.message); throw error }
  }
  if (query.kind === 'events' || query.kind === 'artifacts') {
    const offset = query.cursor === null ? 0 : Number(query.cursor)
    if (!Number.isSafeInteger(offset) || offset < 0 || query.cursor !== null && !/^(0|[1-9][0-9]*)$/.test(query.cursor)) return failure('invalid_request', 'invalid pagination cursor')
    const items = query.kind === 'events' ? Object.values(snapshot.events).filter(event => event.taskKey === task.taskKey).sort((a, b) => compareTime(a.at, b.at) || a.eventId.localeCompare(b.eventId)) : Object.values(workflow.artifacts).sort((a, b) => a.artifactId.localeCompare(b.artifactId))
    const bounded = items.slice(offset, offset + query.limit).map(item => { const raw = JSON.stringify(item); return raw.length <= 16384 ? item : { truncated: true, preview: raw.slice(0, 16384), omittedCount: raw.length - 16384 } })
    const consumed = offset + bounded.length
    return { ok: true, data: { items: bounded, cursor: consumed < items.length ? String(consumed) : null, omittedCount: Math.max(0, items.length - consumed) } as JsonValue, projection }
  }
  return { ok: false, error: { code: 'capability_missing', message: query.kind + ' requires a later verified workspace stage', detail: null }, projection }
}

export interface DiffOptions { limit: number; cursor?: string | null; path?: string; maxBytes?: number }
export interface DiffFile { path: string; binary: boolean; truncated: boolean; patch: string }
export interface ProtectedDiff { base: string; head: string; files: DiffFile[]; cursor: string | null; omittedCount: number }
function assertPath(path: string): void {
  if (!path || path.includes(String.fromCharCode(92)) || path.startsWith('/') || /^[a-z]:/i.test(path) || path.includes('\0') || path.split('/').some(part => part === '..' || part === '.' || part === '')) throw new Error('invalid_request: unsafe diff path')
}
/** Exact commit OIDs, no working-tree reads, no textconv/external drivers, bounded paths and patches. */
export async function readProtectedDiff(repo: RepositoryIdentity, baseInput: string, headInput: string, options: DiffOptions): Promise<ProtectedDiff> {
  const base = oidSchema.parse(baseInput), head = oidSchema.parse(headInput)
  if (options.path !== undefined) assertPath(options.path)
  const limit = options.limit
  const offset = options.cursor == null ? 0 : Number(options.cursor)
  let remaining = options.maxBytes ?? 64 * 1024
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(remaining) || remaining < 1 || remaining > 1024 * 1024) throw new Error('invalid_request: invalid diff bound')
  for (const oid of [base, head]) await git(repo.worktree, ['cat-file', '-e', oid + '^{commit}'])
  const pathspec = options.path === undefined ? [] : [options.path]
  const raw = await runGit(repo.worktree, ['--literal-pathspecs', 'diff', '--raw', '-z', '--no-renames', '--no-abbrev', '--no-ext-diff', '--no-textconv', base, head, '--', ...pathspec], { maxBytes: 2 * 1024 * 1024 })
  if (raw.status !== 0) throw new Error('diff_failed')
  const fields = raw.stdout.toString('utf8').split('\0')
  const entries: { path: string; old: string; next: string }[] = []
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const header = fields[index], path = fields[index + 1]
    if (!header || path === undefined) continue
    const parts = header.split(' '), old = parts[2], next = parts[3]
    if (!old || !next) throw new Error('invalid_diff_record')
    assertPath(path)
    entries.push({ path, old, next })
  }
  const files: DiffFile[] = []
  for (const entry of entries.slice(offset, offset + limit)) {
    let size = 0, binary = false
    for (const oid of [entry.old, entry.next]) {
      if (/^0+$/.test(oid)) continue
      const bytes = Number(await git(repo.worktree, ['cat-file', '-s', oid]))
      size += bytes
      if (bytes <= Math.max(remaining, 8192)) {
        const content = await runGit(repo.worktree, ['cat-file', 'blob', oid], { maxBytes: Math.max(remaining, 8192) })
        if (content.status !== 0) throw new Error('diff_blob_unavailable')
        binary ||= content.stdout.subarray(0, 8192).includes(0)
      }
    }
    if (binary || size > remaining) { files.push({ path: entry.path, binary, truncated: !binary, patch: '' }); continue }
    try {
      const result = await runGit(repo.worktree, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=3', base, head, '--', entry.path], { maxBytes: Math.max(remaining, 1) })
      if (result.status !== 0) throw new Error('diff_failed')
      remaining -= result.stdout.length
      files.push({ path: entry.path, binary: false, truncated: false, patch: result.stdout.toString('utf8') })
    } catch (error) { if (!String(error).includes('git_output_limit')) throw error; files.push({ path: entry.path, binary: false, truncated: true, patch: '' }) }
  }
  const consumed = offset + files.length
  return { base, head, files, cursor: consumed < entries.length ? String(consumed) : null, omittedCount: Math.max(0, entries.length - consumed) }
}
