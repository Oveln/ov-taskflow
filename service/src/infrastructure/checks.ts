import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join, relative, resolve, isAbsolute } from 'node:path'
import type { GitProjectStore, OperationExecutor, ProjectSnapshot, RepositoryIdentity } from '../contracts/backend.ts'
import type { CheckAction, Clock, IdSource } from '../contracts/commands.ts'
import { checkActionSchema } from '../contracts/commands.ts'
import type { CheckAttempt, CheckDefinition, ExternalOutcome, Operation } from '../contracts/model.ts'
import { checkPlanSchema } from '../contracts/model.ts'
import { BusinessError, digest, own, reject, stampMatches } from '../domain/review.ts'
import { currentStamp, factsFromSnapshot } from '../domain/workflow.ts'
import { operationIsCurrent, sameStamp } from '../engine/operations.ts'
import { git } from './git/runner.ts'
import { locateRepository, needsSeparateCheckout } from './git/repository.ts'
import { readLocalWriter } from './git/store.ts'
import { ProcessManager, ProcessStartError } from './processes.ts'
import type { ProcessRef } from './processes.ts'
type LocalCheckDefinition = Extract<CheckDefinition, { source: 'local' }>
export type { CheckAction } from '../contracts/commands.ts'
export interface CheckOutcome {
  state: 'passed' | 'failed' | 'error' | 'unknown'
  exitCode: number | null
  output: string
  head: string
  stale: boolean
}
export interface CheckDeps { repository: RepositoryIdentity; store: GitProjectStore; clock: Clock; ids: IdSource; git?: typeof git }
function object(value: unknown): Record<string, unknown> | undefined { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined }
function samePath(a: string, b: string): boolean { return process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b) }
function within(root: string, path: string): boolean { const part = relative(root, path); return part !== '' && !part.startsWith('..') && !isAbsolute(part) }
export interface FileIdentity { dev: bigint; ino: bigint }
async function entryIdentity(path: string): Promise<FileIdentity> { const stats = await lstat(path, { bigint: true }); return { dev: stats.dev, ino: stats.ino } }
function sameIdentity(a: FileIdentity | undefined, b: FileIdentity | undefined): boolean { return !!a && !!b && a.dev === b.dev && a.ino === b.ino }
/** Thrown only when ownership of the check area cannot be proved; every other preparation error is a definite non-pass. */
class CheckAreaUnowned extends Error {}

/** Pending attempts are metadata facts, execution evidence is produced only by owned processes.
 * Unknown effects cannot be resent by reopening the service or by replaying JSON from a caller. */
export class CheckRunner implements OperationExecutor {
  private readonly deps: CheckDeps
  private readonly processes: ProcessManager
  private readonly root: string
  private readonly runs = new Map<string, Promise<CheckOutcome>>()
  private readonly executing = new Set<string>()
  constructor(deps: CheckDeps) { this.deps = deps; this.root = join(deps.repository.commonDir, 'ov-taskflow', 'checks'); this.processes = new ProcessManager({ ...deps, root: join(this.root, 'processes') }) }
  processRefs(): ProcessRef[] { return this.processes.refs() }
  async dispose(): Promise<void> { await this.processes.dispose(); await Promise.allSettled([...this.runs.values()]) }
  private unknown(action: CheckAction): CheckOutcome { return { state: 'unknown', exitCode: null, output: '', head: action.stamp.head ?? '', stale: false } }
  runCheck(input: CheckAction, signal?: AbortSignal): Promise<CheckOutcome> {
    // Parse/clone synchronously: a caller cannot mutate an input while pending IO is resolving.
    const action = checkActionSchema.parse(input), key = digest(action)
    const prior = this.runs.get(key)
    if (prior) return prior
    const running = this.perform(action, signal)
    this.runs.set(key, running)
    return running
  }
  private evidence(status: ExternalOutcome['status'], detail: string): ExternalOutcome { return { status, evidence: { source: 'host', detail, evidenceLevel: 'operator-attested', observedAt: this.deps.clock.now() } } }
  async execute(op: Operation, signal?: AbortSignal): Promise<ExternalOutcome> {
    const parsed = checkActionSchema.safeParse(op.action)
    if (!parsed.success || op.state !== 'in_flight' || op.attempts < 1) return this.evidence('uncertain', 'check execution requires a persisted claimed operation')
    const result = await this.runCheck(parsed.data, signal)
    return this.receipt(result)
  }
  async inspect(op: Operation): Promise<ExternalOutcome> {
    const parsed = checkActionSchema.safeParse(op.action)
    if (!parsed.success || op.attempts === 0 || op.state === 'planned') return this.evidence('uncertain', 'unclaimed check has no owned process evidence')
    const key = digest(parsed.data), run = this.runs.get(key)
    if (!run) return this.evidence('uncertain', 'original process ownership and termination cannot be proved in this host instance')
    if (this.executing.has(key)) return this.evidence('pending', 'confirmed owned check is still running')
    return this.receipt(await run)
  }
  private receipt(result: CheckOutcome): ExternalOutcome {
    return this.evidence(result.stale || result.state === 'unknown' ? 'uncertain' : result.state === 'passed' ? 'confirmed' : 'failed', 'check exit=' + String(result.exitCode) + '; outputDigest=' + digest(result.output) + (result.stale ? '; inputs moved' : ''))
  }
  private validate(snapshot: ProjectSnapshot, action: CheckAction): { op: Operation; definitions: LocalCheckDefinition[] } {
    const task = own(snapshot.localTasks, String(action.payload.taskId)), w = task && own(snapshot.workflows, task.taskKey)
    if (!task || !w || !action.stamp.head || !action.stamp.revisionId) reject('stale_version', 'check requires a current delivery')
    const current = currentStamp(task, factsFromSnapshot(snapshot, task, w))
    if (!sameStamp(action.stamp, current)) reject('stale_version', 'check inputs moved')
    const plan = own(w.checkPlans, action.payload.planId), delivery = own(w.deliveries, action.stamp.revisionId)
    if (!plan || plan.supersededAt != null || !plan.stamp || !sameStamp(plan.stamp, current) || plan.revisionId !== current.revisionId || plan.taskKey !== task.taskKey || plan.policyDigest !== digest(snapshot.config.workflow) || plan.digest !== digest(snapshot.config.workflow.checks) || !delivery || delivery.head !== current.head || !stampMatches(delivery.stamp, current)) reject('stale_version', 'check plan or delivered head is no longer current')
    const definitions = plan.checks.filter(check => action.payload.checkId === null || check.id === action.payload.checkId)
    if (!definitions.length || definitions.some(check => check.source !== 'local' || !snapshot.config.workflow.checks.some(policy => policy.id === check.id && policy.source === 'local' && digest(policy.argv) === digest(check.argv)))) reject('capability_missing', 'check is not a configured local executable')
    const op = Object.values(snapshot.operations).find(op => op.action?.actionId === action.actionId && digest(op.action) === digest(action) && op.taskId === task.taskId && op.taskKey === task.taskKey)
    if (!op || op.state !== 'in_flight' || op.attempts < 1 || (op.history ?? []).some(entry => entry.outcome.status === 'uncertain') || !operationIsCurrent(snapshot, op)) reject('operation_uncertain', 'check requires its exact active claimed intent')
    const frozen = object(op.frozenRequest), frozenPlan = checkPlanSchema.safeParse(frozen?.checkPlan)
    if (!frozen || digest(frozen.config) !== digest(snapshot.config) || digest(frozen.task) !== digest(task) || digest(frozen.feedback) !== digest(w.feedback) || !frozenPlan.success || digest(frozenPlan.data) !== digest(plan)) reject('stale_version', 'frozen check inputs moved')
    return { op, definitions: structuredClone(definitions.filter((check): check is LocalCheckDefinition => check.source === 'local')) }
  }
  private async transaction<T>(fn: (draft: ProjectSnapshot) => T): Promise<T> {
    for (let n = 0; ; n++) {
      const s = await this.deps.store.read()
      try { return (await this.deps.store.transact(s.tip, fn)).value }
      catch (error) {
        if (n >= 31 || !(error instanceof Error) || error instanceof BusinessError || !/^(stale_version|store_busy):/.test(error.message)) throw error
        // Wait for the existing writer; never steal or remove its lock. Revalidate the fresh
        // snapshot on every retry, and only retry metadata work, never a process effect.
        await new Promise<void>(done => setTimeout(done, 50))
      }
    }
  }
  /** Acquire the nonce tombstone before checkout. Unknown only when the area is not provably ours. */
  private async prepareRunArea(action: CheckAction, operationId: string): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    if (!samePath(await realpath(this.root), this.root) || !within(await realpath(this.deps.repository.commonDir), await realpath(this.root))) throw new CheckAreaUnowned('check area is redirected')
    const record = join(this.root, digest(action.actionId) + '.json')
    let handle
    try { handle = await open(record, 'wx', 0o600) } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') throw new CheckAreaUnowned('check tombstone already exists for another operation')
      throw error
    }
    let identity: FileIdentity | undefined, failure: unknown
    try {
      const stats = await handle.stat({ bigint: true })
      identity = { dev: stats.dev, ino: stats.ino }
      await handle.writeFile(JSON.stringify({ action, operationId, hostInstance: this.processes.hostInstance }))
    } catch (error) { failure = error }
    try { await handle.close() } catch (error) { if (failure === undefined) failure = error }
    if (failure !== undefined) {
      // Close first, then remove only the exact file this handle created; an unprovable path is preserved.
      try { if (identity && sameIdentity(identity, await entryIdentity(record))) await rm(record, { force: true }) } catch { /* preserve */ }
      throw failure
    }
  }
  /** Complete the same pending attempts as error/127 after an effect-free preparation failure. */
  private async completeAreaFailure(action: CheckAction, attempts: CheckAttempt[], operationId: string): Promise<CheckOutcome> {
    const output = 'check preparation failed'
    await this.transaction(draft => {
      for (const attempt of attempts) {
        const w = draft.workflows[attempt.taskKey], saved = w && own(w.checkAttempts, attempt.attemptId)
        if (!saved || saved.operationId !== operationId || saved.state !== 'pending') continue
        saved.state = 'error'
        saved.exitCode = 127
        saved.outputDigest = digest(output)
        saved.completedAt = this.deps.clock.now()
      }
    })
    return { state: 'error', exitCode: 127, output, head: action.stamp.head ?? '', stale: false }
  }
  private async perform(action: CheckAction, signal?: AbortSignal): Promise<CheckOutcome> {
    const key = digest(action)
    this.executing.add(key)
    try {
      if (await readLocalWriter(this.deps.repository) !== (await this.deps.store.read()).project.writerId) return this.unknown(action)
      let selected: { op: Operation; definitions: LocalCheckDefinition[] }
      try { selected = this.validate(await this.deps.store.read(), action) } catch { return this.unknown(action) }
      const attempts = await this.transaction(draft => {
        const { op, definitions } = this.validate(draft, action), w = draft.workflows[draft.localTasks[String(action.payload.taskId)]!.taskKey]!
        // A previous attempt from this exact intent is proof to inspect, never permission to resend.
        if (Object.values(w.checkAttempts).some(attempt => attempt.operationId === op.operationId || attempt.state === 'pending' && attempt.head === action.stamp.head && attempt.revisionId === action.stamp.revisionId && definitions.some(d => d.id === attempt.checkId))) return null
        return definitions.map(definition => {
          let id = this.deps.ids.next('check-attempt')
          while (own(w.checkAttempts, id)) id = this.deps.ids.next('check-attempt')
          const latest = Object.values(w.checkAttempts).filter(a => a.checkId === definition.id).reduce((n, a) => Math.max(n, Date.parse(a.startedAt)), 0)
          const startedAt = new Date(Math.max(Date.parse(this.deps.clock.now()), latest + 1)).toISOString()
          const attempt: CheckAttempt = { attemptId: id, operationId: op.operationId, actionId: action.actionId, stamp: { ...action.stamp }, taskKey: w.taskKey, planId: action.payload.planId, revisionId: action.stamp.revisionId!, checkId: definition.id, head: action.stamp.head!, state: 'pending', exitCode: null, outputDigest: null, startedAt, completedAt: null }
          w.checkAttempts[id] = attempt
          return attempt
        })
      })
      if (!attempts) return this.unknown(action)
      try { await this.prepareRunArea(action, selected.op.operationId) }
      catch (error) {
        // Ownership that cannot be proved (redirected root, a tombstone of another operation) stays
        // unknown. A provably effect-free preparation failure is a definite non-pass of this same
        // attempt, never a permanent uncertain interruption.
        if (error instanceof CheckAreaUnowned) return this.unknown(action)
        return await this.completeAreaFailure(action, attempts, selected.op.operationId)
      }
      const outcomes: CheckOutcome[] = []
      for (const attempt of attempts) {
        const definition = selected.definitions.find(d => d.id === attempt.checkId)!
        let outcome = await this.executeAttempt(action, definition, signal)
        const stale = await this.transaction(draft => {
          let stale = false
          try { this.validate(draft, action) } catch { stale = true }
          const w = draft.workflows[attempt.taskKey], saved = w && own(w.checkAttempts, attempt.attemptId)
          if (!saved || saved.operationId !== selected.op.operationId || saved.state !== 'pending') return true
          // Lost ownership remains pending/unknown, withdrawing old green without inventing an exit.
          if (outcome.state !== 'unknown') {
            saved.state = stale ? 'error' : outcome.state
            saved.exitCode = outcome.exitCode; saved.outputDigest = digest(outcome.output); saved.completedAt = this.deps.clock.now()
          }
          return stale
        })
        outcome = { ...outcome, stale, state: stale && outcome.state === 'passed' ? 'error' : outcome.state }
        outcomes.push(outcome)
        // Keep the remaining attempts pending until the interrupted batch can be reconciled.
        if (outcome.state === 'unknown' || stale) break
      }
      const decisive = outcomes.find(o => o.state === 'unknown' || o.stale) ?? outcomes.find(o => o.state !== 'passed') ?? outcomes[0]!
      return { ...decisive, output: outcomes.map(o => o.output).join('\n').slice(0, 64000), stale: outcomes.some(o => o.stale) }
    } finally { this.executing.delete(key) }
  }
  private async executeAttempt(action: CheckAction, definition: LocalCheckDefinition, signal?: AbortSignal): Promise<CheckOutcome> {
    let temporary: string | undefined, cwd: string | undefined, registered = false, cleanup = true, ownershipProven = true
    let ownerNonce: string | undefined, ownerWritten = false, areaIdentity: FileIdentity | undefined, checkoutIdentity: FileIdentity | undefined, adminGitDir: string | undefined
    let outcome: CheckOutcome = { state: 'error', exitCode: 127, output: 'check preparation failed', head: action.stamp.head!, stale: false }
    try {
      if (signal?.aborted) return { ...outcome, state: 'failed', exitCode: 130, output: '' }
      temporary = await mkdtemp(join(this.root, 'attempt-'))
      areaIdentity = await entryIdentity(temporary)
      cwd = join(temporary, 'checkout')
      ownerNonce = this.deps.ids.next('check-area')
      await writeFile(join(temporary, 'owner'), ownerNonce, { mode: 0o600 })
      ownerWritten = true
      const invoke = this.deps.git ?? git
      const { commonDir, worktree } = this.deps.repository
      const separate = needsSeparateCheckout(cwd)
      const args = separate ? ['--git-dir=.'] : []
      args.push('-c', 'core.longpaths=true', '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=' + temporary, 'worktree', 'add', '--detach')
      if (separate) args.push('--no-checkout')
      args.push(separate ? relative(commonDir, cwd) : cwd, action.stamp.head!)
      await invoke(separate ? commonDir : worktree, args)
      registered = true
      const identity = await locateRepository(cwd)
      adminGitDir = identity.gitDir
      checkoutIdentity = await entryIdentity(cwd)
      if (!samePath(identity.commonDir, commonDir) || !samePath(identity.worktree, cwd) ||
          !samePath((await readFile(join(adminGitDir, 'gitdir'), 'utf8')).trim(), join(cwd, '.git')) ||
          await git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']) !== action.stamp.head ||
          (await readFile(join(temporary, 'owner'), 'utf8')) !== ownerNonce) throw new Error('check_area_ownership_moved')
      if (separate) {
        const entries = await readdir(cwd)
        if (entries.length !== 1 || entries[0] !== '.git') throw new Error('check_area_ownership_moved')
        await git(cwd, ['-c', 'core.longpaths=true', '-c', 'core.autocrlf=false', 'read-tree', '-m', '-u', action.stamp.head!])
      }
      if ((await git(cwd, ['status', '--porcelain'])).length) throw new Error('check_area_ownership_moved')
      this.validate(await this.deps.store.read(), action)
      if (signal?.aborted) return { ...outcome, state: 'failed', exitCode: 130, output: '' }
      const child = await this.processes.start(Object.freeze([...definition.argv]), cwd, { timeoutMs: definition.timeoutMs, signal })
      const result = await child.result
      cleanup = result.terminationConfirmed
      outcome = { state: !result.terminationConfirmed ? 'unknown' : result.exitCode === 0 ? 'passed' : result.exitCode === 127 ? 'error' : 'failed', exitCode: result.terminationConfirmed ? result.exitCode : null, output: result.output, head: action.stamp.head!, stale: false }
    } catch (error) {
      cleanup = !(error instanceof ProcessStartError) || error.terminationConfirmed
      outcome = { ...outcome, exitCode: cleanup ? signal?.aborted ? 130 : 127 : null, state: !cleanup ? 'unknown' : signal?.aborted ? 'failed' : 'error' }
    }
    finally {
      if (cleanup && temporary) {
        // Re-prove exactly what was created before any deletion: the nonce, the directory identity
        // recorded at creation, and the registered admin gitdir/worktree identity. Any drift,
        // replacement or unreadable proof preserves everything and reports unknown; never force-remove.
        try {
          if (!within(this.root, temporary) || !areaIdentity || !samePath(await realpath(temporary), temporary) || (await lstat(temporary)).isSymbolicLink() || !sameIdentity(areaIdentity, await entryIdentity(temporary))) throw new Error('check_cleanup_refused')
          if (ownerWritten && (await readFile(join(temporary, 'owner'), 'utf8')) !== ownerNonce) throw new Error('check_cleanup_refused')
          if (registered) {
            if (!cwd || !checkoutIdentity || !adminGitDir) throw new Error('check_cleanup_refused')
            const identity = await locateRepository(cwd)
            if (!samePath(identity.commonDir, this.deps.repository.commonDir) || !samePath(identity.worktree, cwd) || !samePath(identity.gitDir, adminGitDir) || !sameIdentity(checkoutIdentity, await entryIdentity(cwd))) throw new Error('check_cleanup_refused')
            await git(this.deps.repository.worktree, ['worktree', 'remove', '--force', cwd])
          }
          await rm(temporary, { recursive: true, force: true })
        } catch { ownershipProven = false /* preserve an area whose ownership cannot be proved */ }
      }
    }
    if (!ownershipProven) return { ...outcome, state: 'unknown', exitCode: null, stale: false }
    return outcome
  }
}
