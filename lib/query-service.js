import { queryWorkspace } from './query.js'

const QUERY_REMOTE = {
  name: 'query',
  resources: { workspace: request => request.workspaceId },
}

function decorateQuery(Remote, ServiceClass) {
  const initializers = []
  const descriptor = Object.getOwnPropertyDescriptor(ServiceClass.prototype, 'query')
  const context = {
    kind: 'method',
    name: 'query',
    static: false,
    private: false,
    access: { has: instance => 'query' in instance, get: instance => instance.query },
    addInitializer(initializer) { initializers.push(initializer) },
  }
  const replacement = Remote(QUERY_REMOTE)(descriptor.value, context)
  if (typeof replacement === 'function') Object.defineProperty(ServiceClass.prototype, 'query', { ...descriptor, value: replacement })
  return initializers
}

/** Register the bounded query endpoint under remote.taskflow.query. */
export function registerTaskflowQuery(ctx, { Remote, TypertRemoteService }) {
  if (typeof Remote !== 'function' || typeof TypertRemoteService !== 'function') throw new Error('DSH Typert Remote API is unavailable')
  const initializers = []

  class TaskflowQueryService extends TypertRemoteService {
    constructor(context) {
      super(context, 'taskflow')
      this.workspaceRegistry = context.get('workspaceRegistry')
      for (const initialize of initializers) initialize.call(this)
    }

    query(request) {
      return queryWorkspace(this.workspaceRegistry, request)
    }
  }

  initializers.push(...decorateQuery(Remote, TaskflowQueryService))
  return new TaskflowQueryService(ctx)
}
