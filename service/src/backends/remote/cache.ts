import { randomUUID } from 'node:crypto'
import { open, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import type { RepositoryIdentity } from '../../contracts/backend.ts'
import type { Clock } from '../../contracts/commands.ts'
import type { BackendRef } from '../../contracts/model.ts'
import { backendRefSchema, nativePullRequestSchema, nativeTaskSchema, timestampSchema } from '../../contracts/model.ts'
import { digest, reject } from '../../domain/review.ts'
import { assertPrivateFile, ensurePrivateDirectory } from '../../server/permissions.ts'

export const nativeObservationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('task'), value: nativeTaskSchema }),
  z.strictObject({ kind: z.literal('pull_request'), value: nativePullRequestSchema }),
])
export type NativeObservation = z.infer<typeof nativeObservationSchema>
const cachedObservationSchema = z.strictObject({
  schemaVersion: z.literal(1), observation: nativeObservationSchema,
  lastError: z.strictObject({ code: z.literal('remote_unavailable'), observedAt: timestampSchema }).nullable(),
})
export type CachedObservation = z.infer<typeof cachedObservationSchema>
const maxBytes = 2 * 1024 * 1024
const isCode = (error: unknown, code: string): boolean => error instanceof Error && 'code' in error && error.code === code

/** Identity is independent of object property order and preserves Issue/PR namespaces. */
export function nativeIdentity(input: BackendRef): string {
  const ref = backendRefSchema.parse(input)
  if (ref.type === 'local') reject('invalid_request', 'native cache is for remote observations')
  return digest([ref.type, ref.instance, ref.project, ref.objectType, ref.nativeId])
}

/** Rebuildable common-dir observations. This store has no access to metadata publication. */
export class RemoteCache {
  private readonly directory: string
  private readonly repository: RepositoryIdentity
  private readonly clock: Clock
  private readonly pending = new Map<string, Promise<void>>()
  constructor(repository: RepositoryIdentity, clock: Clock) {
    this.repository = repository
    this.directory = join(repository.commonDir, 'ov-taskflow', 'cache', 'native')
    this.clock = clock
  }

  async get(ref: BackendRef): Promise<CachedObservation | null> {
    const path = join(this.directory, nativeIdentity(ref) + '.json')
    try {
      if ((await stat(path)).size > maxBytes) return null
      assertPrivateFile(path, { trustedRoot: this.repository.worktree })
      let raw: unknown
      try { raw = JSON.parse(await readFile(path, 'utf8')) }
      catch (error) { if (error instanceof SyntaxError) return null; throw error }
      const parsed = cachedObservationSchema.safeParse(raw)
      if (!parsed.success) return null
      const found = parsed.data.observation.value.ref
      if (nativeIdentity(found) !== nativeIdentity(ref) || ref.nativeNumber !== undefined && ref.nativeNumber !== found.nativeNumber) return null
      return parsed.data
    } catch (error) { if (isCode(error, 'ENOENT')) return null; throw error }
  }

  private serialize(ref: BackendRef, update: () => Promise<CachedObservation | null>): Promise<void> {
    const key = nativeIdentity(ref), prior = this.pending.get(key) ?? Promise.resolve()
    const next = prior.catch(() => {}).then(async () => {
      const value = await update()
      if (value === null) return
      const text = JSON.stringify(cachedObservationSchema.parse(value))
      if (Buffer.byteLength(text) > maxBytes) reject('invalid_request', 'native observation exceeds the cache limit')
      ensurePrivateDirectory(this.directory, { trustedRoot: this.repository.worktree })
      const path = join(this.directory, key + '.json'), temporary = path + '.' + randomUUID() + '.tmp'
      try {
        const file = await open(temporary, 'wx', 0o600)
        try { await file.writeFile(text); await file.sync() } finally { await file.close() }
        for (let attempt = 0; ; attempt++) {
          try { await rename(temporary, path); break }
          catch (error) {
            if (process.platform !== 'win32' || attempt >= 15 || !['EPERM', 'EBUSY', 'EACCES'].some(code => isCode(error, code))) throw error
            await wait(10)
          }
        }
      } finally { await rm(temporary, { force: true }) }
    })
    this.pending.set(key, next)
    void next.finally(() => { if (this.pending.get(key) === next) this.pending.delete(key) }).catch(() => {})
    return next
  }

  put(input: NativeObservation): Promise<void> {
    const observation = nativeObservationSchema.parse(input)
    const expectedType = observation.kind === 'task' ? 'issue' : 'pr'
    if (observation.value.ref.objectType !== expectedType) reject('invalid_request', 'native observation object type is inconsistent')
    return this.serialize(observation.value.ref, async () => ({ schemaVersion: 1, observation, lastError: null }))
  }

  noteFailure(ref: BackendRef): Promise<void> {
    return this.serialize(ref, async () => {
      const prior = await this.get(ref)
      return prior ? { ...prior, lastError: { code: 'remote_unavailable', observedAt: this.clock.now() } } : null
    })
  }
}
