import type { ProjectSnapshot, RepositoryIdentity } from '../contracts/backend.ts'
import type { ActorContext } from '../contracts/model.ts'
import { actorContextSchema, oidSchema } from '../contracts/model.ts'
import type { Query, QueryResult, ResultProjection } from '../contracts/commands.ts'
import { querySchema } from '../contracts/commands.ts'
import { git, runGit } from '../infrastructure/git/runner.ts'

export function projectQuery(snapshot: ProjectSnapshot, input: Query, actorInput: ActorContext): QueryResult {
  const query = querySchema.parse(input), actor = actorContextSchema.parse(actorInput)
  if (!actor.scopes.includes('*') && !actor.scopes.includes('project:' + snapshot.project.projectId) && !actor.scopes.includes('task:' + query.taskId)) return { ok: false, error: { code: 'authorization_required', message: 'query requires project or task scope', detail: null }, projection: null }
  const task = snapshot.localTasks[String(query.taskId)]
  if (!task) return { ok: false, error: { code: 'not_found', message: 'task not found', detail: null }, projection: null }
  const workflow = snapshot.workflows[task.taskKey]
  if (!workflow) return { ok: false, error: { code: 'invalid_config', message: 'task workflow missing', detail: null }, projection: null }
  const needsDecision = Object.values(workflow.decisionRequests).filter(request => request.state === 'pending').slice(0, 100).map(request => ({ requestId: request.requestId, kind: request.kind, reason: 'pending ' + request.kind + ' decision' }))
  const projection: ResultProjection = { projectId: snapshot.project.projectId, taskId: task.taskId, taskVersion: task.taskVersion, configRevision: snapshot.project.configRevision, nativeState: task.nativeState, workflowPhase: workflow.phase, freshness: { source: 'local', fetchedAt: task.updatedAt, stale: false }, waitingFor: workflow.waitingFor, blockers: workflow.blockers.slice(0, 100), needsDecision, nextActions: [] }
  if (query.kind !== 'status') return { ok: false, error: { code: 'capability_missing', message: 'this query requires a later workflow stage', detail: null }, projection }
  return { ok: true, data: { taskId: task.taskId, taskKey: task.taskKey, title: task.title.slice(0, 4096), body: task.body.slice(0, 4096), omittedCount: Math.max(0, task.title.length - 4096) + Math.max(0, task.body.length - 4096), target: task.target }, projection }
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
