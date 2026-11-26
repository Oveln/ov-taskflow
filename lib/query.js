/**
 * Bounded read-only query payloads shared by the Host command (roles.js) and future UI query
 * endpoint. Every function returns a result object ({ ok, ...payload } | { ok: false, error })
 * and never throws: the caller (slash command / remote command) must always be able to render
 * a failure shape instead of crashing. Payloads are capped so a command result — which persists
 * into the session log as command/run + command/done — never grows without bound.
 */
import { Taskflow } from './taskflow.js'
import { repository } from './git.js'

const MAX_LIST = 100
const MAX_TIMELINE = 100
const MAX_TEXT = 2000
const MAX_PATCH_CHARS = 100_000
export const MAX_RESULT_CHARS = 256_000

const fail = error => ({ ok: false, error: String(error?.message || error).slice(0, 500) })
const clip = (value, max = MAX_TEXT) => (typeof value === 'string' ? value.slice(0, max) : value)

function clipPatch(patch, label) {
  if (patch.length <= MAX_PATCH_CHARS) return { patch, truncated: false }
  return {
    patch: patch.slice(0, MAX_PATCH_CHARS) + `\n…[截断：${label} 超过 ${MAX_PATCH_CHARS} 字符上限；完整内容请用本地 git 读取该固定提交]`,
    truncated: true,
  }
}

function revisionSummary(revision) {
  return {
    index: revision.index,
    base: revision.base,
    head: revision.head,
    branch: revision.branch,
    summary: clip(revision.summary),
    created: revision.created,
    requirementsVersion: revision.requirementsVersion,
    feedbackVersion: revision.feedbackVersion,
    reviewers: revision.reviewers,
    reviews: revision.reviews,
    findings: revision.findings.map(f => ({ ...f, body: clip(f.body), evidence: clip(f.evidence) })),
    checks: revision.checks.map(c => ({ ...c, output: clip(c.output, 4000) })),
    artifacts: revision.artifacts,
    filesCount: revision.files.length,
  }
}

export function queryList(flow, options = {}) {
  try {
    const limit = Math.min(Math.max(Number(options.limit) || MAX_LIST, 1), MAX_LIST)
    const tasks = flow.list().slice(0, limit).map(task => ({
      id: task.id,
      title: task.title,
      status: task.status,
      updated: task.updated,
      owner: task.ownerSessionId,
      revisions: task.pr?.revisions.length || 0,
    }))
    // The PREPARED lead snapshot id — the pre-create entry a UI needs to open a NEW main Session
    // with the configured threshold (read-only; preparation happens via the supported definePreset
    // entry, which maintains the selection pointer separately from the immutable definitions).
    // Newest-by-time over the definitions is only the fallback for ledgers written before the
    // pointer existed; a re-prepared older threshold must win over a newer stale definition.
    const store = flow.store.read()
    const preparedLead = store.selection?.lead
    const storedPresets = store.presets || {}
    const latestLead = (typeof preparedLead === 'string' && storedPresets[preparedLead]?.kind === 'lead')
      ? preparedLead
      : Object.values(storedPresets).filter(p => p.kind === 'lead').sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))[0]?.id || null
    return { ok: true, repo: flow.repo, common: flow.store.common, count: tasks.length, tasks, leadPreset: latestLead }
  } catch (error) { return fail(error) }
}

export function queryTask(flow, id) {
  try {
    const task = flow.get(id)
    return {
      ok: true,
      repo: flow.repo,
      task: {
        id: task.id,
        title: task.title,
        status: task.status,
        description: clip(task.description || '', 4000),
        acceptance: task.acceptance,
        requiredChecks: task.requiredChecks,
        owner: task.ownerSessionId,
        dependsOn: task.dependsOn,
        paused: Boolean(task.paused),
        created: task.created,
        updated: task.updated,
        worktree: task.worktree || null,
        // Bounded role/dispatch diagnostics: identities and snapshot pointers only — no prompt bodies.
        bindings: Object.fromEntries(Object.entries(task.bindings || {}).map(([role, b]) => [role, {
          childId: b.childId,
          name: b.name,
          cwd: b.cwd,
          preset: b.preset,
          created: b.created,
          route: b.route ? { provider: b.route.provider, model: b.route.model, reasoningEffort: b.route.reasoningEffort || '', thresholdRatio: b.route.thresholdRatio } : null,
          review: b.review || null,
        }])),
        operations: Object.fromEntries(Object.entries(task.operations || {}).map(([operationId, o]) => [operationId, {
          role: o.role,
          state: o.state,
          phase: o.phase || null,
          childId: o.childId || null,
          at: o.at,
          error: clip(o.error, 300),
        }])),
        timeline: task.timeline.slice(-MAX_TIMELINE),
        pr: task.pr ? { number: task.pr.number, branch: task.pr.branch, revisions: task.pr.revisions.map(revisionSummary) } : null,
      },
    }
  } catch (error) { return fail(error) }
}

/**
 * Parse the read-only /taskflow command grammar. Only the fixed-position syntax tokens are
 * parsed; the diff path tail is preserved VERBATIM (internal spaces and CJK names included).
 */
export function parseQueryCommand(line) {
  const input = String(line ?? '').trim()
  if (!input) return { kind: 'list' }
  // `diff <taskId> <revision>` alone lists the revision files; a path tail is preserved verbatim.
  const diff = input.match(/^diff\s+(\d+)\s+(\d+)(?:\s+([\s\S]+))?$/)
  if (diff) return { kind: 'diff', taskId: Number(diff[1]), revision: Number(diff[2]), path: diff[3] }
  if (/^\d+$/.test(input)) return { kind: 'task', taskId: Number(input) }
  return { kind: 'unknown', token: input.split(/\s+/)[0] }
}

export function queryDiff(flow, id, revision, path) {
  try {
    const index = Number(revision)
    if (!path) {
      const task = flow.get(id)
      const target = task.pr?.revisions.find(r => r.index === index)
      if (!target) throw new Error(`PR 版本 ${revision} 不存在`)
      return { ok: true, repo: flow.repo, taskId: task.id, revision: index, files: target.files }
    }
    const diff = flow.diff(id, index, path)
    const { patch, truncated } = clipPatch(diff.patch, `diff ${path}@r${index}`)
    return { ok: true, repo: flow.repo, taskId: Number(id), revision: index, base: diff.base, head: diff.head, path: diff.path, previousPath: diff.previousPath, kind: diff.kind, status: diff.status, reason: diff.reason, patch, truncated }
  } catch (error) { return fail(error) }
}

/** Serialize a query payload for a CommandResult text with a hard length cap and failure shape. */
export function toResultText(payload) {
  const text = JSON.stringify(payload)
  if (text.length <= MAX_RESULT_CHARS) return text
  return JSON.stringify({ ok: false, error: `查询结果超过 ${MAX_RESULT_CHARS} 字符上限，请缩小范围（指定任务 id / revision / path）` })
}

/** Convenience used by Host-side callers that only know a repo path. */
export function queryRepo(repo) { return { flow: new Taskflow(repo), queryList, queryTask, queryDiff } }

/** Query one registered DSH workspace; callers cannot supply a filesystem path. */
export function queryWorkspace(workspaceRegistry, request = {}) {
  try {
    const workspaceId = request?.workspaceId
    if (typeof workspaceId !== 'string' || !workspaceId.trim()) throw new Error('需要已登记的 DSH 工作区 workspaceId')
    const workspace = workspaceRegistry?.get?.(workspaceId)
    if (!workspace || typeof workspace.path !== 'string') throw new Error('DSH 工作区不存在或不可用')
    const repo = repository(workspace.path).root
    const flow = new Taskflow(repo)
    let payload
    if (request.taskId === undefined) payload = queryList(flow, { limit: request.limit })
    else if (request.path !== undefined || request.revision !== undefined) {
      payload = queryDiff(flow, request.taskId, request.revision ?? 1, request.path)
    } else payload = queryTask(flow, request.taskId)
    if (!payload.ok) return payload
    const result = { ...payload, workspace: { id: workspaceId, title: clip(workspace.title || workspace.path, 200) } }
    if (JSON.stringify(result).length > MAX_RESULT_CHARS) return fail(new Error(`查询结果超过 ${MAX_RESULT_CHARS} 字符上限`))
    return result
  } catch (error) { return fail(error) }
}
