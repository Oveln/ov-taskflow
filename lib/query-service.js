import { queryWorkspace } from './query.js'
import { repository } from './git.js'

const QUERY_REMOTE = {
  name: 'query',
  resources: { workspace: request => request.workspaceId },
}

const PREPARE_REMOTE = {
  name: 'prepare',
  resources: { workspace: request => request.workspaceId },
}

const fail = error => ({ ok: false, error: String(error?.message || error).slice(0, 500) })
const clip = (value, max = 200) => (typeof value === 'string' ? value.slice(0, max) : value)

/**
 * Restore ONLY already-persisted taskflow state for one REGISTERED workspace: the ledger's
 * stored preset definitions register into the Host preset registry, trusted-lead authority
 * and child lifecycle mappings recover — no preset is defined, the ledger is never written,
 * and no child session is dispatched. The exact workspaceId must already be registered; the
 * workspace's path is resolved only AFTER the registration check, so unregistered ids cause
 * no filesystem access. Idempotent by construction (the restore probes before it registers).
 */
export async function prepareWorkspace(workspaceRegistry, request = {}, restoreRepo) {
  try {
    const workspaceId = request?.workspaceId
    if (typeof workspaceId !== 'string' || !workspaceId.trim()) return fail(new Error('需要已登记的 DSH 工作区 workspaceId'))
    if (typeof restoreRepo !== 'function') return fail(new Error('restoreRepo 服务不可用，无法恢复已持久化的 Taskflow 状态'))
    const workspace = workspaceRegistry?.get?.(workspaceId)
    if (!workspace || typeof workspace.path !== 'string') return fail(new Error('DSH 工作区不存在或不可用'))
    let repo
    try { repo = repository(workspace.path).root } catch (error) { return fail(error) }
    const restored = await restoreRepo(repo)
    const ensured = Array.isArray(restored?.ensured) ? restored.ensured : []
    // Partial failure (spec §4.1): a failed registration still carries the ids that registered.
    if (restored?.error !== undefined && restored?.error !== null) {
      return { ok: false, error: String(restored.error?.message || restored.error).slice(0, 500), ensured }
    }
    return {
      ok: true,
      workspace: { id: workspaceId, title: clip(workspace.title || workspace.path) },
      repo,
      ensured,
      leadPreset: restored?.leadPreset ?? null,
      alreadyReady: restored?.alreadyReady === true,
    }
  } catch (error) { return fail(error) }
}

/** Decorate one service method with a Remote marker (shared by query and prepare). */
function decorateRemoteMethod(Remote, ServiceClass, method, options) {
  const initializers = []
  const descriptor = Object.getOwnPropertyDescriptor(ServiceClass.prototype, method)
  const context = {
    kind: 'method',
    name: method,
    static: false,
    private: false,
    access: { has: instance => method in instance, get: instance => instance[method] },
    addInitializer(initializer) { initializers.push(initializer) },
  }
  const replacement = Remote(options)(descriptor.value, context)
  if (typeof replacement === 'function') Object.defineProperty(ServiceClass.prototype, method, { ...descriptor, value: replacement })
  return initializers
}

/** Register the bounded query + prepare endpoints under remote.taskflow.{query,prepare}. */
export function registerTaskflowRemote(ctx, { Remote, TypertRemoteService, restoreRepo }) {
  if (typeof Remote !== 'function' || typeof TypertRemoteService !== 'function') throw new Error('DSH Typert Remote API is unavailable')
  const initializers = []

  class TaskflowRemoteService extends TypertRemoteService {
    constructor(context) {
      super(context, 'taskflow')
      this.workspaceRegistry = context.get('workspaceRegistry')
      this.restoreRepo = restoreRepo
      for (const initialize of initializers) initialize.call(this)
    }

    query(request) {
      return queryWorkspace(this.workspaceRegistry, request)
    }

    async prepare(request) {
      return prepareWorkspace(this.workspaceRegistry, request, this.restoreRepo)
    }
  }

  initializers.push(...decorateRemoteMethod(Remote, TaskflowRemoteService, 'query', QUERY_REMOTE))
  initializers.push(...decorateRemoteMethod(Remote, TaskflowRemoteService, 'prepare', PREPARE_REMOTE))
  return new TaskflowRemoteService(ctx)
}
