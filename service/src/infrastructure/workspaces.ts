import { mkdir, open, readFile, readdir, realpath, rename, rm, lstat } from 'node:fs/promises'
import { dirname, join, relative, resolve, isAbsolute } from 'node:path'
import { z } from 'zod'
import type { GitProjectStore, ProjectSnapshot, RepositoryIdentity } from '../contracts/backend.ts'
import type { AttachWorkspace, Clock, IdSource, VerifiedWorkspace, WorkspaceAction, WorkspacePort } from '../contracts/commands.ts'
import { attachWorkspaceSchema, workspaceActionSchema } from '../contracts/commands.ts'
import type { ActorContext, VersionStamp } from '../contracts/model.ts'
import { actorContextSchema } from '../contracts/model.ts'
import { digest, own, reject, stampMatches } from '../domain/review.ts'
import { currentStamp, factsFromSnapshot } from '../domain/workflow.ts'
import { locateRepository, needsSeparateCheckout } from './git/repository.ts'
import { git, runGit } from './git/runner.ts'
import { readLocalWriter } from './git/store.ts'

export interface WorkspaceDeps { repository: RepositoryIdentity; store: GitProjectStore; clock: Clock; ids: IdSource; nativeView?: (snapshot: ProjectSnapshot, taskId: number) => Promise<ProjectSnapshot> }
const registrationSchema = z.strictObject({
  schemaVersion: z.literal(1), action: workspaceActionSchema, projectId: z.string(), writerId: z.string(),
  nonce: z.string(), createdAt: z.string(), state: z.enum(['planned', 'created']),
})
type Registration = z.infer<typeof registrationSchema>
function code(error: unknown, value: string): boolean { return error instanceof Error && 'code' in error && error.code === value }
async function exists(path: string): Promise<boolean> { try { await lstat(path); return true } catch (error) { if (code(error, 'ENOENT')) return false; throw error } }
function samePath(a: string, b: string): boolean { return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b }
function within(root: string, path: string): boolean { const part = relative(root, path); return part !== '' && !part.startsWith('..') && !isAbsolute(part) }

/** Local-only mapping; no absolute path, receipt cwd or process fact enters the Git ledger. */
export class WorkspaceManager implements WorkspacePort {
  private readonly deps: WorkspaceDeps
  private readonly root: string
  constructor(deps: WorkspaceDeps) { this.deps = deps; this.root = join(deps.repository.commonDir, 'ov-taskflow', 'workspaces') }
  private paths(id: string) { const key = digest(id); return { cwd: join(this.root, 'trees', key.slice(0, 24)), record: join(this.root, key + '.json'), lock: join(this.root, key + '.lock') } }
  private async read(id: string): Promise<Registration | undefined> {
    try { return registrationSchema.parse(JSON.parse(await readFile(this.paths(id).record, 'utf8'))) }
    catch (error) { if (code(error, 'ENOENT')) return undefined; if (error instanceof SyntaxError || error instanceof z.ZodError) reject('workspace_conflict', 'invalid local workspace registration'); throw error }
  }
  private async save(record: Registration, initial = false): Promise<void> {
    const path = this.paths(record.action.payload.workspaceId).record
    if (initial) { const handle = await open(path, 'wx', 0o600); try { await handle.writeFile(JSON.stringify(record)) } finally { await handle.close() }; return }
    const temporary = path + '.next'
    // The per-workspace lock owns this exact temporary file, including an interrupted save.
    await rm(temporary, { force: true })
    const handle = await open(temporary, 'wx', 0o600)
    try { await handle.writeFile(JSON.stringify(record)) } finally { await handle.close() }
    await rename(temporary, path)
  }
  private async locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    let handle
    try { handle = await open(this.paths(id).lock, 'wx', 0o600) }
    catch (error) { if (code(error, 'EEXIST')) reject('service_unavailable', 'workspace is being verified or prepared; stale locks require explicit recovery'); throw error }
    try { return await fn() } finally { await handle.close(); await rm(this.paths(id).lock) }
  }
  private async validate(action: WorkspaceAction, intent: boolean): Promise<{ projectId: string; writerId: string }> {
    let snapshot = await this.deps.store.read()
    if (await readLocalWriter(this.deps.repository) !== snapshot.project.writerId) reject('authorization_required', 'workspace mutation/use requires the active local writer')
    if (this.deps.nativeView && own(snapshot.managedNativeTasks ?? {}, String(action.payload.taskId))) snapshot = await this.deps.nativeView(snapshot, action.payload.taskId)
    const task = own(snapshot.localTasks, String(action.payload.taskId)), workflow = task && own(snapshot.workflows, task.taskKey)
    if (!task || !workflow || task.taskKey !== action.payload.taskKey) reject('stale_version', 'workspace task ownership does not match')
    const current = currentStamp(task, factsFromSnapshot(snapshot, task, workflow))
    if (!stampMatches(action.stamp, current, true) || task.target.targetRef !== snapshot.repository.targetRef || task.target.baseOid !== snapshot.repository.baseOid) reject('stale_version', 'workspace stamp or frozen target is no longer current')
    if (workflow.paused || task.nativeState !== 'open') reject('stale_version', 'workspace task is paused or closed')
    if (intent && !Object.values(snapshot.operations).some(op => op.action?.actionId === action.actionId && op.state !== 'failed' && (() => { const parsed = workspaceActionSchema.safeParse(op.action); return parsed.success && digest(parsed.data) === digest(action) })() && op.taskId === task.taskId && op.taskKey === task.taskKey)) reject('stale_version', 'workspace creation requires its exact persisted intent')
    if (!action.stamp.baseOid || !action.stamp.targetRef || ['review', 'acceptance'].includes(action.payload.role) && !action.stamp.head) reject('stale_version', 'workspace requires a frozen base or delivery head')
    return { projectId: snapshot.project.projectId, writerId: snapshot.project.writerId }
  }
  private async safeCwd(id: string): Promise<string> {
    const expected = this.paths(id).cwd
    const parent = await realpath(dirname(expected))
    const common = await realpath(this.deps.repository.commonDir)
    if (!within(common, parent)) reject('workspace_conflict', 'workspace directory escapes repository common-dir')
    if (await exists(expected)) {
      const actual = await realpath(expected)
      if (!samePath(actual, expected) || !(await lstat(expected)).isDirectory()) reject('workspace_conflict', 'workspace path is redirected or occupied')
    }
    return expected
  }
  private owner(record: Registration): string { return JSON.stringify({ workspaceId: record.action.payload.workspaceId, taskKey: record.action.payload.taskKey, taskId: record.action.payload.taskId, role: record.action.payload.role, projectId: record.projectId, writerId: record.writerId, nonce: record.nonce }) }
  private branch(record: Registration): string | null { return record.action.payload.role === 'implement' ? 'ov-taskflow-tasks/' + record.action.payload.taskKey : null }
  private fixedHead(action: WorkspaceAction): string { return (action.payload.role === 'design' || action.payload.role === 'implement' ? action.stamp.baseOid : action.stamp.head)! }
  private async inspect(record: Registration, stamp: VersionStamp, prepare = false): Promise<VerifiedWorkspace> {
    const action = record.action, id = action.payload.workspaceId
    const currentAction = { ...action, stamp }
    const owner = await this.validate(currentAction, false)
    if (owner.projectId !== record.projectId || owner.writerId !== record.writerId) reject('workspace_conflict', 'workspace belongs to another project or writer')
    const delivery = action.payload.role === 'review' || action.payload.role === 'acceptance'
    if (!stampMatches(action.stamp, stamp, delivery)) reject('stale_version', 'registered workspace inputs do not match the requested stamp')
    if (!await exists(this.paths(id).cwd)) reject(action.payload.role === 'implement' ? 'continuation_unavailable' : 'workspace_conflict', 'registered workspace is missing')
    const cwd = await this.safeCwd(id)
    if (!await exists(cwd)) reject(action.payload.role === 'implement' ? 'continuation_unavailable' : 'workspace_conflict', 'registered workspace is missing')
    if (!await exists(join(cwd, '.git'))) reject('workspace_conflict', 'workspace directory is occupied by non-worktree files')
    const identity = await locateRepository(cwd)
    if (!samePath(identity.commonDir, this.deps.repository.commonDir) || !samePath(identity.worktree, cwd) || samePath(identity.gitDir, identity.commonDir)) reject('workspace_conflict', 'workspace Git common-dir or root does not match')
    const registered = await git(this.deps.repository.worktree, ['-c', 'core.quotePath=false', 'worktree', 'list', '--porcelain'])
    if (!registered.split(String.fromCharCode(10)).some(line => line.startsWith('worktree ') && samePath(resolve(line.slice(9)), cwd))) reject('workspace_conflict', 'workspace is not registered in this repository')
    const backlink = await readFile(join(identity.gitDir, 'gitdir'), 'utf8')
    if (!samePath(resolve(backlink.trim()), join(cwd, '.git'))) reject('workspace_conflict', 'workspace Git registration points to another directory')
    const symbolic = await runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    if (symbolic.status !== 0 && symbolic.status !== 1) throw new Error('workspace_symbolic_ref_failed')
    const branch = symbolic.status === 0 ? symbolic.stdout.toString('utf8').trim() : null
    if (branch !== this.branch(record)) reject('workspace_conflict', 'workspace branch/detached state does not match ownership')
    const head = await git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'])
    if (branch === null && head !== this.fixedHead(action)) reject('workspace_conflict', 'detached workspace moved from its frozen commit')
    const ancestor = await runGit(cwd, ['merge-base', '--is-ancestor', action.stamp.baseOid!, head])
    if (ancestor.status === 1) reject('workspace_conflict', 'workspace HEAD does not descend from its frozen base')
    if (ancestor.status !== 0) throw new Error('workspace_ancestry_failed')
    if (prepare && record.state === 'planned' && needsSeparateCheckout(cwd) && !await exists(join(identity.gitDir, 'index'))) {
      const entries = await readdir(cwd)
      if (head !== this.fixedHead(action) || entries.length !== 1 || entries[0] !== '.git') {
        reject('workspace_conflict', 'unpopulated workspace has unexpected content or HEAD')
      }
      // Git discovers the verified gitfile from cwd. Merge mode protects untracked files
      // even if one appears between the directory check and the checkout.
      const checkout = await runGit(cwd, ['-c', 'core.longpaths=true', '-c', 'core.autocrlf=false', 'read-tree', '-m', '-u', head])
      if (checkout.status !== 0) reject('workspace_conflict', 'Git could not populate the reserved workspace')
    }
    if ((await git(cwd, ['status', '--porcelain=v1', '--untracked-files=all'])).length) reject('workspace_dirty', 'workspace has uncommitted files; preserve them and resolve explicitly')
    // A persisted local registration is authoritative for both planned and created areas.
    // Repair its derived marker only after all path, Git, version and cleanliness checks pass.
    // Git 2.31 supports worktree add --lock, but cannot set a custom lock reason.
    const marker = join(identity.gitDir, 'ov-taskflow-owner.json'), expectedOwner = this.owner(record)
    let markerText: string | undefined
    try { markerText = await readFile(marker, 'utf8') } catch (error) { if (!code(error, 'ENOENT')) throw error }
    if (markerText !== expectedOwner) {
      const temporary = marker + '.next'
      await rm(temporary, { force: true })
      const handle = await open(temporary, 'wx', 0o600)
      try { await handle.writeFile(expectedOwner) } finally { await handle.close() }
      await rename(temporary, marker)
    }
    return { ...action.payload, cwd, commonDir: identity.commonDir, branch, head, stamp: { ...stamp } }
  }
  async ensure(input: WorkspaceAction): Promise<VerifiedWorkspace> {
    const parsed = workspaceActionSchema.safeParse(input)
    if (!parsed.success) reject('invalid_request', 'invalid workspace action')
    const action = parsed.data, id = action.payload.workspaceId
    return this.locked(id, async () => {
      const ownership = await this.validate(action, true)
      await mkdir(join(this.root, 'trees'), { recursive: true, mode: 0o700 })
      const cwd = await this.safeCwd(id)
      let record = await this.read(id)
      if (record && (record.action.payload.taskKey !== action.payload.taskKey || record.action.payload.taskId !== action.payload.taskId || record.action.payload.role !== action.payload.role || record.projectId !== ownership.projectId || record.writerId !== ownership.writerId)) reject('workspace_conflict', 'workspaceId is already owned by another task or role')
      if (record && action.payload.role === 'implement') {
        if (record.action.stamp.baseOid !== action.stamp.baseOid || record.action.stamp.targetRef !== action.stamp.targetRef) reject('stale_version', 'implementation continuation cannot silently retarget its frozen base')
        // A newly persisted current intent may rebind semantic inputs on the original area.
        // Verification alone never upgrades an old registration to a new feedback version.
        record = { ...record, action }
      }
      if (!record) {
        if (await exists(cwd)) reject('workspace_conflict', 'workspace directory already exists without ownership')
        const snapshot = await this.deps.store.read(), workflow = snapshot.workflows[action.payload.taskKey]!
        if (action.payload.role === 'implement' && Object.values(workflow.assignments).some(assignment => assignment.role === 'implement' && assignment.workspaceId !== undefined)) reject('continuation_unavailable', 'original implement workspace must be continued or explicitly attached')
        record = { schemaVersion: 1, action, ...ownership, nonce: this.deps.ids.next('workspace-owner'), createdAt: this.deps.clock.now(), state: 'planned' }
        await this.save(record, true)
      }
      if (!await exists(cwd)) {
        if (record.state === 'created') {
          if (action.payload.role === 'implement') reject('continuation_unavailable', 'original implementation workspace is missing')
          if (!stampMatches(record.action.stamp, action.stamp)) reject('stale_version', 'lost detached workspace belongs to an older frozen input')
          const registered = await git(this.deps.repository.worktree, ['-c', 'core.quotePath=false', 'worktree', 'list', '--porcelain'])
          if (registered.split(String.fromCharCode(10)).some(line => line.startsWith('worktree ') && samePath(resolve(line.slice(9)), cwd))) reject('workspace_conflict', 'lost worktree still has Git registration; explicit recovery must preserve its index')
          const reachable = await runGit(this.deps.repository.worktree, ['cat-file', '-e', this.fixedHead(action) + '^{commit}'])
          if (reachable.status !== 0) reject('stale_version', 'frozen workspace commit is unavailable')
          record = { ...record, action, state: 'planned' }
          await this.save(record)
        }
        const branch = this.branch(record)
        if (branch !== null && (await runGit(this.deps.repository.worktree, ['show-ref', '--verify', '--quiet', 'refs/heads/' + branch])).status === 0) reject('continuation_unavailable', 'implement branch already exists without its original workspace')
        const frozen = await runGit(this.deps.repository.worktree, ['cat-file', '-e', this.fixedHead(action) + '^{commit}'])
        if (frozen.status !== 0) reject('stale_version', 'frozen workspace commit is unavailable')
        const { commonDir, worktree } = this.deps.repository
        const separate = needsSeparateCheckout(cwd)
        const args = separate ? ['--git-dir=.'] : []
        args.push('-c', 'core.longpaths=true', '-c', 'core.autocrlf=false', 'worktree', 'add', '--lock')
        if (separate) args.push('--no-checkout')
        if (branch === null) args.push('--detach'); else args.push('-b', branch)
        args.push(separate ? relative(commonDir, cwd) : cwd, this.fixedHead(action))
        await git(separate ? commonDir : worktree, args)
      }
      const workspace = await this.inspect(record, action.stamp, true)
      record.state = 'created'; record.action = action
      await this.save(record)
      return workspace
    })
  }
  async verify(id: string, stamp: VersionStamp): Promise<VerifiedWorkspace> {
    return this.locked(id, async () => {
      const record = await this.read(id)
      if (!record) reject('continuation_unavailable', 'workspace registration is unavailable; explicit attachment required')
      return this.inspect(record, stamp)
    })
  }
  async attach(input: AttachWorkspace, actorInput: ActorContext): Promise<VerifiedWorkspace> {
    const parsed = attachWorkspaceSchema.safeParse(input), actor = actorContextSchema.safeParse(actorInput)
    if (!actor.success || actor.data.role !== 'coordinator') reject('authorization_required', 'workspace attach requires a coordinator')
    if (!parsed.success) reject('invalid_request', 'invalid workspace attach input')
    const { action, cwd } = parsed.data
    const snapshot = await this.deps.store.read()
    if (!actor.data.scopes.includes('*') && !actor.data.scopes.includes('project:' + snapshot.project.projectId) && !actor.data.scopes.includes('task:' + action.payload.taskId)) reject('authorization_required', 'workspace attach requires matching scope')
    if (!samePath(resolve(cwd), this.paths(action.payload.workspaceId).cwd)) reject('workspace_conflict', 'attach cwd must be the registered local workspace path')
    return this.locked(action.payload.workspaceId, async () => {
      const ownership = await this.validate(action, true)
      if (!await exists(this.paths(action.payload.workspaceId).cwd)) reject('continuation_unavailable', 'original workspace is unavailable for attachment')
      const cwd = await this.safeCwd(action.payload.workspaceId)
      let record = await this.read(action.payload.workspaceId)
      const initial = record === undefined
      if (record && (record.action.payload.workspaceId !== action.payload.workspaceId || record.action.payload.taskId !== action.payload.taskId || record.action.payload.taskKey !== action.payload.taskKey || record.action.payload.role !== action.payload.role)) reject('workspace_conflict', 'attachment intent does not own this registered workspace')
      if (!record) {
        if (!await exists(join(cwd, '.git'))) reject('continuation_unavailable', 'original workspace is unavailable for attachment')
        const identity = await locateRepository(cwd)
        if (!samePath(identity.commonDir, this.deps.repository.commonDir) || !samePath(identity.worktree, cwd)) reject('workspace_conflict', 'attached repository identity does not match')
        let marker: unknown
        try { marker = JSON.parse(await readFile(join(identity.gitDir, 'ov-taskflow-owner.json'), 'utf8')) }
        catch (error) { if (code(error, 'ENOENT') || error instanceof SyntaxError) reject('workspace_conflict', 'attachment requires intact service ownership evidence'); throw error }
        const owner = z.strictObject({ workspaceId: z.string(), taskKey: z.string(), taskId: z.number(), role: z.string(), projectId: z.string(), writerId: z.string(), nonce: z.string().min(1) }).safeParse(marker)
        if (!owner.success || owner.data.workspaceId !== action.payload.workspaceId || owner.data.taskKey !== action.payload.taskKey || owner.data.taskId !== action.payload.taskId || owner.data.role !== action.payload.role || owner.data.projectId !== ownership.projectId || owner.data.writerId !== ownership.writerId) reject('workspace_conflict', 'attachment ownership does not match the current task')
        record = { schemaVersion: 1, action, ...ownership, nonce: owner.data.nonce, createdAt: this.deps.clock.now(), state: 'created' }
      }
      const area = await this.inspect(record, action.stamp)
      if (initial) await this.save(record, true)
      return area
    })
  }
}
