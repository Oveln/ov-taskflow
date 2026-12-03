import type { CommandEnvelope, CommandResult, Query, QueryResult } from '../contracts/commands.ts'
import { commandEnvelopeSchema, commandResultSchema, queryResultSchema, querySchema } from '../contracts/commands.ts'
import type { ServiceEndpoint } from '../server/lifecycle.ts'
import { discoverService } from '../server/lifecycle.ts'
import { locateRepository } from '../infrastructure/git/repository.ts'
import { actorContextSchema } from '../contracts/model.ts'

/** Discover an existing daemon from the calling workspace, without initializing or starting it. */
export async function connectTaskflow(workspace: string): Promise<AppClient> {
  return new AppClient(await discoverService(await locateRepository(workspace)))
}

/** Callers supply a credential. Actor identity is resolved exclusively inside the service. */
export class AppClient {
  private readonly endpoint: ServiceEndpoint
  private readonly credential: string
  constructor(endpoint: ServiceEndpoint, credential = endpoint.controlToken) {
    if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(endpoint.origin)) throw new Error('invalid_request: loopback endpoint required')
    this.endpoint = endpoint
    this.credential = credential
  }
  private async request(path: string, input?: unknown): Promise<unknown> {
    const response = await fetch(this.endpoint.origin + path, {
      method: input === undefined ? 'GET' : 'POST', redirect: 'error',
      headers: { Authorization: 'Bearer ' + this.credential, ...(input === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: input === undefined ? undefined : JSON.stringify(input), signal: AbortSignal.timeout(60_000),
    })
    if (!response.ok) throw new Error('service_unavailable: HTTP ' + response.status)
    return response.json() as Promise<unknown>
  }
  async execute(envelope: CommandEnvelope): Promise<CommandResult> {
    return commandResultSchema.parse(await this.request('/commands', commandEnvelopeSchema.parse(envelope)))
  }
  async identity() { return actorContextSchema.parse(await this.request('/actor')) }
  withCapability(secret: string): AppClient {
    return new AppClient(this.endpoint, secret)
  }
  async browserUrl(): Promise<string> {
    const value = await this.request('/browser-ticket', {})
    if (!value || typeof value !== 'object' || !('ticket' in value) || typeof value.ticket !== 'string' || !/^[a-f0-9]{64}$/.test(value.ticket)) throw new Error('service_unavailable: invalid browser ticket')
    return this.endpoint.origin + '/#ticket=' + value.ticket
  }
  async query(query: Query): Promise<QueryResult> {
    return queryResultSchema.parse(await this.request('/api?query=' + encodeURIComponent(JSON.stringify(querySchema.parse(query)))))
  }
}
