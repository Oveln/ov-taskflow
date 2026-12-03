import type { Query, QueryResult } from '../../src/contracts/commands.ts'

export interface BoardClient {
  query(input: Query): Promise<QueryResult>
  dispose?(): void
}

export function createBoardClient(): BoardClient {
  const pending = new Set<AbortController>()
  let disposed = false
  return {
    async query(input) {
      if (disposed) throw new Error('页面已关闭')
      const controller = new AbortController()
      pending.add(controller)
      const timeout = setTimeout(() => controller.abort(), 15_000)
      try {
        const response = await fetch('/api?query=' + encodeURIComponent(JSON.stringify(input)), { credentials: 'same-origin', redirect: 'error', signal: controller.signal })
        if (!response.ok) throw new Error(response.status === 401 ? '浏览会话已失效，请从主会话重新打开网页' : '服务连接失败（' + response.status + '）')
        const raw = await response.text()
        if (raw.length > 2 * 1024 * 1024) throw new Error('响应超过页面读取上限')
        const value: unknown = JSON.parse(raw)
        if (!value || typeof value !== 'object' || !('ok' in value) || typeof value.ok !== 'boolean') throw new Error('服务响应格式错误')
        return value as QueryResult
      } finally {
        clearTimeout(timeout)
        pending.delete(controller)
      }
    },
    dispose() { disposed = true; for (const controller of pending) controller.abort(); pending.clear() },
  }
}

/** Clear the one-use fragment before making any request or loading task content. */
export async function bootstrapBrowser(): Promise<void> {
  const fragment = new URLSearchParams(location.hash.slice(1))
  const ticket = fragment.get('ticket')
  history.replaceState(null, '', location.pathname + location.search)
  if (!ticket) return
  const response = await fetch('/browser-session', {
    method: 'POST', credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }),
  })
  if (!response.ok) throw new Error('浏览链接已失效，请从主会话重新打开网页')
}
