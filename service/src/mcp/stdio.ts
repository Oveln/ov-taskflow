import { randomUUID } from 'node:crypto'
import { link, open, readFile, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import type { ServeStdioOptions } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import { commandEnvelopeSchema, commandResultSchema } from '../contracts/commands.ts'
import type { CommandEnvelope, CommandResult } from '../contracts/commands.ts'
import type { ActorContext } from '../contracts/model.ts'
import { actorContextSchema } from '../contracts/model.ts'
import { digest } from '../domain/review.ts'
import { assertPrivateFile, ensurePrivateDirectory } from '../server/permissions.ts'
import { createClientMcpServer } from './tools.ts'
import type { ToolClient } from './tools.ts'

export interface BridgeOptions {
  pendingDirectory: string
  trustedRoot: string
  projectId: string
  writerId: string
  /** Retrieved through authenticated service introspection. Daemon credential rotation keeps this identity. */
  actor: ActorContext
  transport?: ServeStdioOptions['transport']
  onerror?: (error: Error) => void
}
const pendingSchema = z.strictObject({ schemaVersion: z.literal(1), identity: z.string(), envelope: commandEnvelopeSchema })
function isExists(error: unknown): boolean { return error instanceof Error && 'code' in error && error.code === 'EEXIST' }

/** Persist the original application identity before sending. JSON-RPC request IDs never create intent. */
export function createResumableClient(client: ToolClient, options: BridgeOptions): ToolClient & { resumePending(): Promise<void> } {
  const identity = digest({ projectId: options.projectId, writerId: options.writerId, actor: actorContextSchema.parse(options.actor) })
  const directory = join(options.pendingDirectory, identity)
  const permissions = { trustedRoot: options.trustedRoot }
  ensurePrivateDirectory(directory, permissions)
  async function read(path: string) {
    assertPrivateFile(path, permissions)
    if ((await stat(path)).size > 1024 * 1024) throw new Error('invalid_request: pending bridge request exceeds size bound')
    const record = pendingSchema.parse(JSON.parse(await readFile(path, 'utf8')))
    if (record.identity !== identity) throw new Error('authorization_required: pending bridge identity differs')
    return record
  }
  async function execute(input: CommandEnvelope): Promise<CommandResult> {
    const envelope = commandEnvelopeSchema.parse(input)
    const path = join(directory, digest(envelope.requestId) + '.json')
    const temporary = join(directory, randomUUID() + '.tmp')
    const payload = JSON.stringify({ schemaVersion: 1, identity, envelope })
    if (Buffer.byteLength(payload) > 1024 * 1024) throw new Error('invalid_request: pending bridge request exceeds size bound')
    const file = await open(temporary, 'wx', 0o600)
    try { await file.writeFile(payload); await file.sync() } finally { await file.close() }
    try {
      try { await link(temporary, path) }
      catch (error) { if (!isExists(error)) throw error }
    } finally { await rm(temporary, { force: true }) }
    const persisted = await read(path)
    if (digest(persisted.envelope) !== digest(envelope)) throw new Error('request_digest_mismatch: pending bridge requestId has different inputs')
    const result = commandResultSchema.parse(await client.execute(persisted.envelope))
    // A transport failure leaves the original envelope for the next bridge connection.
    await rm(path, { force: true })
    return result
  }
  return {
    execute,
    query: query => client.query(query),
    resumePending: async () => {
      const files = (await readdir(directory)).filter(name => /^[0-9a-f]{64}\.json$/.test(name)).sort()
      if (files.length > 128) throw new Error('service_unavailable: too many pending bridge requests')
      for (const name of files) {
        const record = await read(join(directory, name))
        if (name !== digest(record.envelope.requestId) + '.json') throw new Error('invalid_request: pending request file identity differs')
        await execute(record.envelope)
      }
    },
  }
}

export async function serveMcpBridge(client: ToolClient, options: BridgeOptions) {
  const resumable = createResumableClient(client, options)
  await resumable.resumePending()
  return serveStdio(() => createClientMcpServer(resumable), { transport: options.transport, onerror: options.onerror })
}
