import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import type { BranchPublicationExecutor, ProjectSnapshot, RepositoryIdentity } from '../contracts/backend.ts'
import { remoteProjectOf } from '../contracts/config.ts'
import type { ActorContext } from '../contracts/model.ts'
import type { Clock, IdSource } from '../contracts/commands.ts'
import { createApplication } from '../application/service.ts'
import { createAssignmentService } from '../application/assignments.ts'
import { withAssignmentPackets } from '../application/dispatch.ts'
import { BusinessError } from '../domain/review.ts'
import { GitProjectStore, readLocalWriter } from '../infrastructure/git/store.ts'
import { WorkspaceManager } from '../infrastructure/workspaces.ts'
import { CheckRunner } from '../infrastructure/checks.ts'
import { CapabilityStore, systemSecretSource } from './auth.ts'
import { createHttpHandler } from './http.ts'
import { assertPrivateFile, ensurePrivateDirectory } from './permissions.ts'
import { createMcpEndpoint } from '../mcp/http.ts'
import { publishRuntimeRecord, withRuntimeGate } from './runtime.ts'
import { createBackendRegistry, resolveRemoteGitCredential } from '../backends/remote/registry.ts'
import type { CredentialResolver } from '../backends/remote/registry.ts'
import { createBranchPublisher } from '../infrastructure/git/publication.ts'
import { observeNativeWorkflow, withNativeTask } from '../application/native-workflow.ts'
import { RemoteSynchronizer } from '../backends/remote/sync.ts'
import { RemoteCache } from '../backends/remote/cache.ts'

const endpointSchema = z.strictObject({
  schemaVersion: z.literal(1), projectId: z.uuid(), writerId: z.uuid(), pid: z.number().int().positive(),
  origin: z.string().refine(value => /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value) && Number(new URL(value).port) <= 65535),
  instanceNonce: z.string().regex(/^[0-9a-f]{64}$/), controlToken: z.string().regex(/^[0-9a-f]{64}$/),
})
export type ServiceEndpoint = z.infer<typeof endpointSchema>
export interface ServiceHandle extends ServiceEndpoint { ownsProcess: boolean; stop(): Promise<void> }
export interface ServiceOptions { repository: RepositoryIdentity; port?: number; clock?: Clock; ids?: IdSource; remoteCredential?: CredentialResolver; branchPublisher?: BranchPublicationExecutor }
const runtimeDirectory = (repo: RepositoryIdentity) => join(repo.commonDir, 'ov-taskflow', 'runtime')
const lockSchema = z.strictObject({ pid: z.number().int().positive(), instanceNonce: z.string().regex(/^[0-9a-f]{64}$/) })
function isCode(error: unknown, code: string): boolean { return error instanceof Error && 'code' in error && error.code === code }

/** Discovery never sends a credential before the private record and live identity agree. */
export async function discoverService(repository: RepositoryIdentity): Promise<ServiceEndpoint> {
  const store = await GitProjectStore.open(repository), snapshot = await store.read()
  const directory = runtimeDirectory(repository), path = join(directory, 'endpoint.json')
  assertPrivateFile(path, { trustedRoot: repository.worktree })
  const record = endpointSchema.parse(JSON.parse(await readFile(path, 'utf8')))
  if (record.projectId !== snapshot.project.projectId || record.writerId !== snapshot.project.writerId || await readLocalWriter(repository) !== record.writerId) throw new Error('service_unavailable: service belongs to another project writer')
  const response = await fetch(record.origin + '/health', { signal: AbortSignal.timeout(2000), redirect: 'error' })
  if (!response.ok) throw new Error('service_unavailable: instance handshake failed')
  const identity: unknown = await response.json()
  if (typeof identity !== 'object' || identity === null || !('projectId' in identity) || !('writerId' in identity) || !('instanceNonce' in identity) || identity.projectId !== record.projectId || identity.writerId !== record.writerId || identity.instanceNonce !== record.instanceNonce) throw new Error('service_unavailable: port was reused or instance identity differs')
  return record
}

/** Foreground loopback daemon. Runtime lock is shared by all linked worktrees. */
export async function startService(options: ServiceOptions): Promise<ServiceHandle> {
  return withRuntimeGate(options.repository, () => startServiceWithinGate(options))
}

async function startServiceWithinGate(options: ServiceOptions): Promise<ServiceHandle> {
  const repository = options.repository
  const store = await GitProjectStore.open(repository), snapshot = await store.read()
  if (await readLocalWriter(repository) !== snapshot.project.writerId) throw new Error('authorization_required: this machine does not own the project writer')
  const directory = runtimeDirectory(repository)
  ensurePrivateDirectory(directory, { trustedRoot: repository.worktree })
  const lockPath = join(directory, 'service.lock'), endpointPath = join(directory, 'endpoint.json')
  const instanceNonce = randomBytes(32).toString('hex'), controlToken = randomBytes(32).toString('hex')
  try { await publishRuntimeRecord(lockPath, { pid: process.pid, instanceNonce }) }
  catch (error) {
    if (!isCode(error, 'EEXIST')) throw error
    // A startup may be publishing its record. Existing processes are never killed or displaced.
    for (let attempt = 0; attempt < 20; attempt++) {
      try { return { ...await discoverService(repository), ownsProcess: false, stop: async () => {} } }
      catch { if (attempt < 19) await wait(50) }
    }
    throw new Error('service_unavailable: runtime lock exists without a verified live instance; explicit recovery is required')
  }
  let listening = false
  try {
  const identity = { projectId: snapshot.project.projectId, writerId: snapshot.project.writerId, instanceNonce }
  const clock = options.clock ?? { now: () => new Date().toISOString() }, ids = options.ids ?? { next: (prefix: string) => prefix + '-' + randomUUID() }
  const deps = { repository, store, clock, ids }, runner = new CheckRunner(deps)
  const backend = snapshot.config.backend
  const backends = createBackendRegistry(backend, clock, options.remoteCredential)
  const remote = new RemoteSynchronizer(backends, new RemoteCache(repository, clock), clock)
  const nativeView = async (current: ProjectSnapshot, taskId: number) => withNativeTask(current, await observeNativeWorkflow(remote, clock, current, taskId))
  const workspace = new WorkspaceManager({ ...deps, nativeView })
  let branchPublisher = options.branchPublisher
  if (!branchPublisher && backend.type !== 'local' && !options.remoteCredential) {
    const instance = backend.type === 'github' ? 'https://github.com' : backend.baseUrl.replace(/\/$/, '')
    const url = instance + '/' + encodeURIComponent(backend.owner) + '/' + encodeURIComponent(backend.repository) + '.git'
    branchPublisher = createBranchPublisher(repository, { project: remoteProjectOf(backend), url, credential: () => resolveRemoteGitCredential(backend) }, clock)
  }
  const core = createApplication({ ...deps, workspace, executor: runner, branchPublisher, backends })
  const capabilities = new CapabilityStore({ directory: join(directory, 'capabilities'), trustedRoot: repository.worktree, clock, ids, secrets: systemSecretSource() })
  const app = withAssignmentPackets(core, createAssignmentService({ ...deps, workspace, capabilities, execute: core.execute, nativeView }))
  const coordinator: ActorContext = { principalId: 'local-operator', role: 'coordinator', scopes: ['project:' + identity.projectId], assignmentId: null, sessionRef: null, evidenceLevel: 'operator-attested' }
  let origin = '', published = false, stopped = false
  let shutdown: Promise<void> | undefined
  const verifier = {
    verifyBearer: async (secret: string) => {
      const current = await store.read()
      if (current.project.writerId !== identity.writerId || await readLocalWriter(repository) !== identity.writerId) return null
      const supplied = Buffer.from(secret), expected = Buffer.from(controlToken)
      if (supplied.length === expected.length && timingSafeEqual(supplied, expected)) return coordinator
      try {
        const actor = await capabilities.verify(secret, { projectId: identity.projectId, writerId: identity.writerId })
        const assignment = Object.values(current.workflows).flatMap(workflow => Object.values(workflow.assignments)).find(item => item.assignmentId === actor.assignmentId)
        // The ledger is authoritative even if the process stopped before credential cleanup.
        if (!assignment || ['failed', 'cancelled'].includes(assignment.state)) {
          if (actor.assignmentId !== null) await capabilities.revokeAssignment(actor.assignmentId)
          return null
        }
        if (assignment.principalId !== actor.principalId || assignment.role !== actor.role) return null
        // A trusted coordinator may bind a real host session after minting the token, before ack.
        // This is operator-attested routing, never an upgrade to host-verified provenance.
        return actor.sessionRef === null ? { ...actor, sessionRef: assignment.sessionRef } : actor
      }
      catch (error) { if (error instanceof BusinessError && error.code === 'authorization_required') return null; throw error }
    },
  }
  const handler = createHttpHandler(app, verifier, { identity, origin: () => origin })
  const mcp = createMcpEndpoint(app, verifier, () => origin)
  const server = createServer((request, response) => {
    const endpoint = request.url?.split('?')[0] === '/mcp' ? mcp.handle : handler
    void endpoint(request, response).catch(() => {
      if (!response.headersSent && !response.destroyed) { response.writeHead(500, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ error: 'service_unavailable' })) }
    })
  })
  server.requestTimeout = 30_000
  server.headersTimeout = 10_000
  async function release(): Promise<void> {
    if (published) {
      const saved = endpointSchema.parse(JSON.parse(await readFile(endpointPath, 'utf8')))
      if (saved.instanceNonce !== instanceNonce) throw new Error('service_unavailable: runtime ownership changed')
      await rm(endpointPath)
      published = false
    }
    const saved = lockSchema.parse(JSON.parse(await readFile(lockPath, 'utf8')))
    if (saved.instanceNonce !== instanceNonce) throw new Error('service_unavailable: runtime lock ownership changed')
    await rm(lockPath)
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(options.port ?? 0, '127.0.0.1', () => { server.off('error', reject); resolve() })
    })
    listening = true
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('service_unavailable: loopback port unavailable')
    origin = 'http://127.0.0.1:' + address.port
    const endpoint = endpointSchema.parse({ schemaVersion: 1, ...identity, origin, pid: process.pid, controlToken })
    await publishRuntimeRecord(endpointPath, endpoint)
    published = true
    return { ...endpoint, ownsProcess: true, stop: async () => {
      if (stopped) return
      if (shutdown) return shutdown
      shutdown = (async () => {
        const closed = server.listening ? new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : Promise.resolve()
        server.closeIdleConnections()
        const cleanup = await Promise.allSettled([closed, mcp.close(), runner.dispose()])
        const failures = cleanup.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'service_unavailable: shutdown is incomplete')
        await release()
        stopped = true
      })()
      try { await shutdown } finally { shutdown = undefined }
    } }
  } catch (error) {
    await mcp.close()
    server.closeAllConnections()
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    listening = false
    await runner.dispose()
    await release()
    throw error
  }
  } catch (error) {
    // Constructors can fail before the server's cleanup scope exists. A live server keeps its lock.
    if (!listening) {
      try {
        const saved = lockSchema.parse(JSON.parse(await readFile(lockPath, 'utf8')))
        if (saved.instanceNonce === instanceNonce) await rm(lockPath)
      } catch (cleanupError) { if (!isCode(cleanupError, 'ENOENT')) throw new AggregateError([error, cleanupError], 'service_unavailable: startup and cleanup failed') }
    }
    throw error
  }
}

/** Recover only records of a demonstrably exited process. No process is signalled or displaced. */
export async function recoverService(repository: RepositoryIdentity): Promise<{ recovered: boolean; removed: string[] }> {
  return withRuntimeGate(repository, async () => {
    const snapshot = await (await GitProjectStore.open(repository)).read()
    if (await readLocalWriter(repository) !== snapshot.project.writerId) throw new Error('authorization_required: this machine does not own the project writer')
    const directory = runtimeDirectory(repository)
    const lockPath = join(directory, 'service.lock'), endpointPath = join(directory, 'endpoint.json')
    async function record<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
      try { await readFile(path, 'utf8') } catch (error) { if (isCode(error, 'ENOENT')) return null; throw error }
      assertPrivateFile(path, { trustedRoot: repository.worktree })
      return schema.parse(JSON.parse(await readFile(path, 'utf8')))
    }
    const lock = await record(lockPath, lockSchema), endpoint = await record(endpointPath, endpointSchema)
    if (!lock && !endpoint) return { recovered: false, removed: [] }
    if (endpoint && (endpoint.projectId !== snapshot.project.projectId || endpoint.writerId !== snapshot.project.writerId || lock && (lock.pid !== endpoint.pid || lock.instanceNonce !== endpoint.instanceNonce))) throw new Error('service_unavailable: runtime records disagree about ownership')
    const pid = lock?.pid ?? endpoint!.pid
    try { process.kill(pid, 0); throw new Error('service_unavailable: runtime owner is still alive') }
    catch (error) { if (!isCode(error, 'ESRCH')) throw error }
    const removed: string[] = []
    if (endpoint) { await rm(endpointPath); removed.push('endpoint') }
    if (lock) { await rm(lockPath); removed.push('lock') }
    return { recovered: true, removed }
  })
}
