import { setTimeout as wait } from 'node:timers/promises'

export interface RemoteHttpOptions {
  apiRoot: string
  credential: () => Promise<string>
  authorization: 'Bearer' | 'token'
  headers?: Readonly<Record<string, string>>
  timeoutMs?: number
  maxBytes?: number
  maxRetryDelayMs?: number
}

export interface RemoteResponse {
  status: number
  body: unknown
  etag: string | null
  next: string | null
}

/** Error bodies and native URLs can contain secrets or user data and never enter this message. */
export class RemoteHttpError extends Error {
  readonly status: number | null
  readonly outcome: 'refused' | 'unavailable' | 'uncertain'
  readonly retryAfterMs: number | null
  constructor(status: number | null, outcome: RemoteHttpError['outcome'], retryAfterMs: number | null = null) {
    super('remote_http_' + outcome + (status === null ? '' : ' (' + status + ')'))
    this.name = 'RemoteHttpError'
    this.status = status
    this.outcome = outcome
    this.retryAfterMs = retryAfterMs
  }
}

function retryDelay(headers: Headers): number | null {
  const retry = headers.get('retry-after')
  if (retry !== null) {
    const seconds = Number(retry)
    if (retry.trim() !== '' && Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000)
    const date = Date.parse(retry)
    if (Number.isFinite(date)) return Math.max(0, date - Date.now())
  }
  if (headers.get('x-ratelimit-remaining') === '0') {
    const reset = Number(headers.get('x-ratelimit-reset'))
    if (Number.isFinite(reset) && reset > 0) return Math.max(0, Math.ceil(reset * 1000 - Date.now()))
  }
  return null
}

function nextLink(header: string | null): string | null {
  if (header === null) return null
  // Both providers emit URI references inside angle brackets. Commas inside a URI stay inside it.
  for (const link of header.matchAll(/<([^<>]+)>\s*((?:;\s*[^,]*)?)(?:,|$)/g)) {
    const relation = /(?:^|;)\s*rel\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(link[2]!)
    if ((relation?.[1] ?? relation?.[2] ?? '').split(/\s+/).includes('next')) return link[1]!
  }
  return null
}

/** Fixed-origin transport. Mutations are sent once and their unknown outcomes require reconciliation. */
export class RemoteHttp {
  private readonly root: URL
  private readonly options: RemoteHttpOptions
  constructor(options: RemoteHttpOptions) {
    const root = new URL(options.apiRoot)
    if (root.username || root.password || root.search || root.hash || !root.pathname.endsWith('/') ||
      root.protocol !== 'https:' && !(root.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(root.hostname))) {
      throw new Error('invalid_config: remote API requires a credential-free HTTPS root or loopback fixture')
    }
    const headers = new Headers(options.headers)
    for (const name of ['authorization', 'cookie', 'host', 'proxy-authorization']) {
      if (headers.has(name)) throw new Error('invalid_config: credential headers belong to the transport')
    }
    this.root = root
    this.options = options
  }

  /** Pagination remains on the exact collection, including its original filters and page size. */
  continuation(value: string, collection: string, pagination: { alias?: RegExp; extraKeys?: readonly string[] } = {}): string {
    const original = this.url(collection), next = this.url(new URL(value, original).href)
    if (next.pathname !== original.pathname && !pagination.alias?.test(next.pathname)) throw new RemoteHttpError(null, 'refused')
    for (const key of new Set([...original.searchParams.keys(), ...next.searchParams.keys()])) {
      const movable = key === 'page' || key === 'cursor' || pagination.extraKeys?.includes(key)
      if (movable ? next.searchParams.getAll(key).length > 1 : JSON.stringify(next.searchParams.getAll(key)) !== JSON.stringify(original.searchParams.getAll(key))) {
        throw new RemoteHttpError(null, 'refused')
      }
    }
    // A provider may use a canonical alias in Link. Always request our fixed configured collection.
    next.pathname = original.pathname
    return next.href
  }

  private url(value: string): URL {
    const url = new URL(value, this.root)
    if (url.origin !== this.root.origin || !url.pathname.startsWith(this.root.pathname) || url.username || url.password || url.hash ||
      /%(?:2f|5c|00)/i.test(url.pathname) || [...url.searchParams.keys()].some(key => /^(?:token|access_token|authorization|sudo)$/i.test(key))) {
      throw new RemoteHttpError(null, 'refused')
    }
    return url
  }

  async request(method: 'GET' | 'POST' | 'PATCH' | 'PUT', path: string, body?: unknown, signal?: AbortSignal): Promise<RemoteResponse> {
    const url = this.url(path)
    if (method === 'GET' && body !== undefined) throw new Error('invalid_request: GET cannot carry a mutation body')
    const input = body === undefined ? undefined : JSON.stringify(body)
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted()
      const headers = new Headers(this.options.headers)
      const secret = await this.options.credential()
      if (!secret || /[\r\n]/.test(secret)) throw new Error('authorization_required: remote credential unavailable')
      headers.set('Authorization', this.options.authorization + ' ' + secret)
      headers.set('Accept', headers.get('Accept') ?? 'application/json')
      if (input !== undefined) headers.set('Content-Type', 'application/json')
      const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 15_000)
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
      let response: Response
      try {
        response = await fetch(url, { method, headers, body: input, redirect: 'manual', signal: combined })
      } catch {
        throw new RemoteHttpError(null, method === 'GET' ? 'unavailable' : 'uncertain')
      }
      const delay = retryDelay(response.headers)
      const limited = response.status === 429 || response.status === 403 && delay !== null
      if (limited && method === 'GET' && attempt < 2 && delay !== null && delay <= (this.options.maxRetryDelayMs ?? 2000)) {
        await response.body?.cancel()
        await wait(Math.max(25, delay), undefined, { signal: combined })
        continue
      }
      if (!response.ok && response.status !== 304) {
        await response.body?.cancel()
        const refused = response.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status)
        throw new RemoteHttpError(response.status, method === 'GET' ? 'unavailable' : refused ? 'refused' : 'uncertain', delay)
      }
      const chunks: Uint8Array[] = []
      let bytes = 0
      const maxBytes = this.options.maxBytes ?? 2 * 1024 * 1024
      try {
        if (Number(response.headers.get('content-length')) > maxBytes) throw new Error('output_limit')
        if (response.body) {
          for await (const chunk of response.body) {
            bytes += chunk.byteLength
            if (bytes > maxBytes) throw new Error('output_limit')
            chunks.push(chunk)
          }
        }
        const text = Buffer.concat(chunks, bytes).toString('utf8')
        const result: unknown = text.length ? JSON.parse(text) : null
        return { status: response.status, body: result, etag: response.headers.get('etag'), next: nextLink(response.headers.get('link')) }
      } catch {
        await response.body?.cancel().catch(() => {})
        throw new RemoteHttpError(response.status, method === 'GET' ? 'unavailable' : 'uncertain')
      }
    }
  }
}
