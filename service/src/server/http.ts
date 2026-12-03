import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Application } from '../contracts/commands.ts'
import { commandEnvelopeSchema, querySchema } from '../contracts/commands.ts'
import type { ActorContext } from '../contracts/model.ts'
import { BusinessError } from '../domain/review.ts'
import { serveAsset } from './assets.ts'

export interface AuthVerifier {
  verifyBearer(secret: string): Promise<ActorContext | null>
}
export interface ServiceIdentity { projectId: string; instanceNonce: string; writerId: string }
export type HttpHandler = (request: IncomingMessage, response: ServerResponse) => Promise<void>
interface BrowserGrant { token: string; expiresAt: number }
const MAX_BODY_BYTES = 1024 * 1024

function reply(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" })
  response.end(JSON.stringify(value))
}
async function body(request: IncomingMessage): Promise<unknown> {
  if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') throw new Error('unsupported_content_type')
  const parts: Buffer[] = []
  let length = 0
  for await (const part of request) {
    const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part)
    length += bytes.length
    if (length > MAX_BODY_BYTES) throw new Error('body_too_large')
    parts.push(bytes)
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown
}

/** Transport verifies the actor once per request. Browser grants carry read access only. */
export function createHttpHandler(app: Application, auth: AuthVerifier, options: { origin: () => string; identity: ServiceIdentity; now?: () => number }): HttpHandler {
  const tickets = new Map<string, BrowserGrant>(), sessions = new Map<string, BrowserGrant>()
  const now = options.now ?? Date.now
  function prune(grants: Map<string, BrowserGrant>): void {
    for (const [key, grant] of grants) if (grant.expiresAt <= now()) grants.delete(key)
    while (grants.size >= 256) grants.delete(grants.keys().next().value!)
  }
  return async (request, response) => {
    try {
      const origin = options.origin()
      if (request.headers.host !== new URL(origin).host || request.headers.origin !== undefined && request.headers.origin !== origin) {
        reply(response, 403, { error: 'invalid_origin' }); return
      }
      const url = new URL(request.url ?? '/', origin)
      if (await serveAsset(request, response, url.pathname)) return
      if (url.pathname === '/health' && request.method === 'GET') { reply(response, 200, options.identity); return }
      prune(tickets); prune(sessions)
      if (url.pathname === '/browser-session' && request.method === 'POST') {
        const input = await body(request)
        const ticket = typeof input === 'object' && input !== null && 'ticket' in input && typeof input.ticket === 'string' ? input.ticket : ''
        const grant = tickets.get(ticket)
        tickets.delete(ticket)
        if (!grant || grant.expiresAt <= now()) { reply(response, 403, { error: 'invalid_ticket' }); return }
        const session = randomBytes(32).toString('hex')
        if (!await auth.verifyBearer(grant.token)) { reply(response, 403, { error: 'authorization_required' }); return }
        sessions.set(session, { token: grant.token, expiresAt: now() + 60 * 60 * 1000 })
        response.setHeader('Set-Cookie', 'taskflow_read=' + session + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600')
        reply(response, 200, { readOnly: true }); return
      }
      const authorization = request.headers.authorization
      const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : null
      let actor: ActorContext | null = token ? await auth.verifyBearer(token) : null
      let readOnly = false
      if (!actor && !authorization) {
        const cookie = request.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith('taskflow_read='))?.slice('taskflow_read='.length)
        const grant = cookie && sessions.get(cookie)
        if (grant && grant.expiresAt > now()) { actor = await auth.verifyBearer(grant.token); readOnly = true }
      }
      if (!actor) { reply(response, 401, { error: 'authorization_required' }); return }
      if (url.pathname === '/actor' && request.method === 'GET') { reply(response, 200, actor); return }
      if (url.pathname === '/browser-ticket' && request.method === 'POST') {
        if (readOnly) { reply(response, 403, { error: 'read_only' }); return }
        const ticket = randomBytes(32).toString('hex')
        tickets.set(ticket, { token: token!, expiresAt: now() + 60_000 })
        reply(response, 200, { ticket, expiresInSeconds: 60 }); return
      }
      if (url.pathname === '/api' && request.method === 'GET') {
        const input = querySchema.safeParse(JSON.parse(url.searchParams.get('query') ?? 'null'))
        if (!input.success) { reply(response, 400, { error: 'invalid_request' }); return }
        reply(response, 200, await app.query(input.data, actor)); return
      }
      if (url.pathname === '/commands' && request.method === 'POST') {
        if (readOnly) { reply(response, 403, { error: 'read_only' }); return }
        const input = commandEnvelopeSchema.safeParse(await body(request))
        if (!input.success) { reply(response, 400, { error: 'invalid_request' }); return }
        reply(response, 200, await app.execute(input.data, actor)); return
      }
      reply(response, 404, { error: 'not_found' })
    } catch (error) {
      if (response.headersSent || response.destroyed) return
      if (error instanceof BusinessError) { reply(response, error.code === 'authorization_required' ? 403 : 400, { error: error.code }); return }
      if (error instanceof SyntaxError) { reply(response, 400, { error: 'invalid_json' }); return }
      if (error instanceof Error && error.message === 'unsupported_content_type') { reply(response, 415, { error: error.message }); return }
      if (error instanceof Error && error.message === 'body_too_large') { reply(response, 413, { error: error.message }); return }
      reply(response, 500, { error: 'service_unavailable' })
    }
  }
}
