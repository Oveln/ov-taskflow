import type { BackendRegistry, NativeQuery, Page } from '../../contracts/backend.ts'
import type { Clock, Freshness } from '../../contracts/commands.ts'
import type { BackendRef, NativeTask } from '../../contracts/model.ts'
import { digest, reject } from '../../domain/review.ts'
import { nativeIdentity, RemoteCache } from './cache.ts'
import type { CachedObservation, NativeObservation } from './cache.ts'

export const REMOTE_POLL_INTERVAL_MS = 15_000
export const REMOTE_STALE_AFTER_MS = 30_000
export interface ObservedNative {
  observation: NativeObservation
  freshness: Freshness
  lastError: CachedObservation['lastError']
}

/** Only refresh may supply mutation inputs. Cached reads are explicitly stale after any read failure. */
export class RemoteSynchronizer {
  private readonly backends: BackendRegistry
  private readonly cache: RemoteCache
  private readonly clock: Clock
  constructor(backends: BackendRegistry, cache: RemoteCache, clock: Clock) { this.backends = backends; this.cache = cache; this.clock = clock }

  async refresh(ref: BackendRef): Promise<NativeObservation> {
    try {
      const backend = await this.backends.get(ref.type), capabilities = backend.capabilities()
      if (ref.objectType !== 'issue' && ref.objectType !== 'pr' || ref.objectType === 'issue' && !capabilities.taskQuery || ref.objectType === 'pr' && !capabilities.pullRequestQuery) reject('capability_missing', 'native object read capability is unavailable')
      const observation: NativeObservation = ref.objectType === 'issue' ? { kind: 'task', value: await backend.getTask(ref) } : { kind: 'pull_request', value: await backend.getPullRequest(ref) }
      if (nativeIdentity(observation.value.ref) !== nativeIdentity(ref) || ref.nativeNumber !== undefined && observation.value.ref.nativeNumber !== ref.nativeNumber) reject('remote_conflict', 'native observation differs from the requested identity')
      await this.cache.put(observation)
      return observation
    } catch (error) {
      try { await this.cache.noteFailure(ref) } catch { /* Cache failure cannot turn a failed native read into authority. */ }
      throw error
    }
  }

  async discover(query: NativeQuery): Promise<Page<NativeTask>> {
    const backend = await this.backends.get(query.project.type)
    if (!backend.capabilities().taskQuery) reject('capability_missing', 'native discovery is unavailable')
    const page = await backend.listTasks(query)
    for (const task of page.items) {
      if (digest([task.ref.type, task.ref.instance, task.ref.project, task.ref.objectType]) !== digest([query.project.type, query.project.instance, query.project.project, 'issue'])) reject('remote_conflict', 'discovery returned a foreign native object')
      await this.cache.put({ kind: 'task', value: task })
    }
    return page
  }

  async read(ref: BackendRef): Promise<ObservedNative> {
    try {
      const observation = await this.refresh(ref)
      const age = Date.parse(this.clock.now()) - Date.parse(observation.value.fetchedAt)
      return { observation, freshness: { source: 'remote', fetchedAt: observation.value.fetchedAt, stale: age < 0 || age > REMOTE_STALE_AFTER_MS }, lastError: null }
    } catch (error) {
      const cached = await this.readCached(ref)
      if (!cached) throw error
      return cached
    }
  }

  async readCached(ref: BackendRef): Promise<ObservedNative | null> {
    const cached = await this.cache.get(ref)
    return cached ? { ...cached, freshness: { source: 'cache', fetchedAt: cached.observation.value.fetchedAt, stale: true } } : null
  }
}
