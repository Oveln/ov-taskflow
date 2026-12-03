import { createMcpHandler } from '@modelcontextprotocol/server'
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from '@modelcontextprotocol/node'
import type { Application } from '../contracts/commands.ts'
import { actorContextSchema } from '../contracts/model.ts'
import type { AuthVerifier, HttpHandler } from '../server/http.ts'
import { createScopedMcpServer } from './tools.ts'

/** The SDK creates an instance per request. Only that request's verified actor enters its closure. */
export function createMcpEndpoint(app: Application, verifier: AuthVerifier, origin: () => string): { handle: HttpHandler; close(): Promise<void> } {
  const handler = createMcpHandler(context => createScopedMcpServer(app, actorContextSchema.parse(context.authInfo?.extra?.actor)), { maxRequestBodySize: 1024 * 1024 })
  const node = toNodeHandler(handler, { maxRequestBodySize: 1024 * 1024 })
  const hostValid = localhostHostValidation(), originValid = localhostOriginValidation()
  return {
    close: () => handler.close(),
    handle: async (request, response) => {
      if (!hostValid(request, response) || !originValid(request, response)) return
      if (request.headers.host !== new URL(origin()).host || request.headers.origin !== undefined && request.headers.origin !== origin()) {
        response.writeHead(403, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ error: 'invalid_origin' })); return
      }
      const header = request.headers.authorization
      const token = header?.startsWith('Bearer ') ? header.slice(7) : null
      const actor = token && await verifier.verifyBearer(token)
      if (!actor) {
        response.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer', 'Cache-Control': 'no-store' })
        response.end(JSON.stringify({ error: 'authorization_required' })); return
      }
      // This is an SDK pass-through field populated only after local verification.
      const authenticated = Object.assign(request, { auth: { token: token!, clientId: actor.principalId, scopes: [...actor.scopes], extra: { actor } } })
      await node(authenticated, response)
    },
  }
}
