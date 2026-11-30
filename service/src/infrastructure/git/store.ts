import { randomUUID, createHash } from 'node:crypto'
import { mkdir, mkdtemp, open, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { projectSnapshotSchema } from '../../contracts/backend.ts'
import type { GitProjectStore as StorePort, RepositoryIdentity, ProjectSnapshot, InitResult } from '../../contracts/backend.ts'
import { parseConfig } from '../../contracts/config.ts'
import type { ProjectConfig } from '../../contracts/config.ts'
import { actorContextSchema, oidSchema } from '../../contracts/model.ts'
import type { ActorContext, Oid } from '../../contracts/model.ts'
import { git, runGit } from './runner.ts'

export const METADATA_REF = 'refs/heads/ov-taskflow'
const localIdentitySchema = z.strictObject({ writerId: z.uuid() })
export const SUBJECT_PREFIX = 'ov-taskflow service v1 '
const digest = (value: string): string => createHash('sha256').update(value).digest('hex')
const localDirectory = (repo: RepositoryIdentity): string => join(repo.commonDir, 'ov-taskflow')

export async function readLocalWriter(repo: RepositoryIdentity): Promise<string | null> {
  try { return localIdentitySchema.parse(JSON.parse(await readFile(join(localDirectory(repo), 'owner.json'), 'utf8'))).writerId }
  catch (error) { if (isCode(error, 'ENOENT')) return null; throw new Error('invalid_local_writer_identity', { cause: error }) }
}
function isCode(error: unknown, code: string): boolean { return error instanceof Error && 'code' in error && error.code === code }
async function withLock<T>(repo: RepositoryIdentity, update: () => Promise<T>): Promise<T> {
  const dir = localDirectory(repo)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  let lock
  try { lock = await open(join(dir, 'write.lock'), 'wx', 0o600) }
  catch (error) { if (isCode(error, 'EEXIST')) throw new Error('store_busy: metadata writer lock is held; stale locks require explicit recovery'); throw error }
  try { await lock.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })); return await update() }
  finally { await lock.close(); await rm(join(dir, 'write.lock')) }
}
/** Git 2.31 porcelain is line based. Worktree paths and optional reasons stay opaque. */
export function metadataBranchCheckedOut(output: string): boolean {
  const text = output.replaceAll('\r\n', '\n')
  const invalid = (): never => { throw new Error('worktree_porcelain_unparseable: refusing metadata mutation') }
  if (/[\0\r]/.test(text)) invalid()
  let records = 0, active = false, hasHead = false, occupied = false
  let mode: 'bare' | 'detached' | 'branch' | null = null
  const finish = (): void => {
    if (active && (mode === null || (mode === 'bare' ? hasHead : !hasHead))) invalid()
    active = false; hasHead = false; mode = null
  }
  for (const line of text.split('\n')) {
    if (line === '') { finish(); continue }
    if (line.startsWith('worktree ')) {
      if (active || line.length === 'worktree '.length) invalid()
      active = true; records++; continue
    }
    if (!active) invalid()
    if (/^HEAD (?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(line)) {
      if (hasHead || mode === 'bare') invalid()
      hasHead = true
    } else if (line === 'bare' || line === 'detached' || /^branch refs\/heads\/[^\x00-\x20\x7f]+$/.test(line)) {
      if (mode !== null) invalid()
      mode = line === 'bare' || line === 'detached' ? line : 'branch'
      occupied ||= line === 'branch ' + METADATA_REF
    } else if (line !== 'locked' && !line.startsWith('locked ') && line !== 'prunable' && !line.startsWith('prunable ')) invalid()
  }
  finish()
  if (records === 0) invalid()
  return occupied
}
export async function assertWritableWorktrees(repo: RepositoryIdentity): Promise<void> {
  const result = await git(repo.worktree, ['worktree', 'list', '--porcelain'])
  if (metadataBranchCheckedOut(result)) throw new Error('metadata_branch_checked_out: release the metadata branch before mutation')
}
async function refTip(repo: RepositoryIdentity): Promise<Oid | null> {
  const result = await runGit(repo.worktree, ['rev-parse', '--verify', '--quiet', METADATA_REF])
  if (result.status === 1) return null
  if (result.status !== 0) throw new Error('invalid_metadata_ref')
  return oidSchema.parse(result.stdout.toString('utf8').trim())
}

function filesOf(snapshot: ProjectSnapshot): Record<string, unknown> {
  const files: Record<string, unknown> = { 'project.json': snapshot.project, 'config.json': snapshot.config }
  for (const task of Object.values(snapshot.localTasks)) files['tasks/' + task.taskId + '.json'] = task
  for (const [id, pr] of Object.entries(snapshot.localPullRequests)) files['pull-requests/' + digest(id) + '.json'] = pr
  for (const workflow of Object.values(snapshot.workflows)) files['workflow/' + workflow.taskKey + '/state.json'] = workflow
  for (const [id, operation] of Object.entries(snapshot.operations)) files['operations/' + digest(id) + '.json'] = operation
  for (const [id, request] of Object.entries(snapshot.requests)) files['requests/' + id + '.json'] = request
  for (const event of Object.values(snapshot.events)) files['workflow/' + event.taskKey + '/events/' + digest(event.eventId) + '.json'] = event
  return files
}

function validate(snapshot: ProjectSnapshot): ProjectSnapshot {
  const parsed = projectSnapshotSchema.parse(snapshot)
  const numbers = new Set<number>(), keys = new Set<string>()
  for (const [id, task] of Object.entries(parsed.localTasks)) {
    if (id !== String(task.taskId) || numbers.has(task.taskId) || keys.has(task.taskKey) || task.projectId !== parsed.project.projectId || task.backendRef.type !== 'local' || task.backendRef.project !== task.projectId || task.backendRef.instance !== task.projectId || task.backendRef.objectType !== 'issue' || task.backendRef.nativeId !== id) throw new Error('corrupt_metadata: invalid local task identity')
    numbers.add(task.taskId); keys.add(task.taskKey)
    const workflow = parsed.workflows[task.taskKey]
    if (!workflow || workflow.taskId !== task.taskId || workflow.taskKey !== task.taskKey || workflow.stamp.taskVersion !== task.taskVersion) throw new Error('corrupt_metadata: missing or inconsistent workflow')
  }
  for (const [key, workflow] of Object.entries(parsed.workflows)) if (key !== workflow.taskKey || !numbers.has(workflow.taskId)) throw new Error('corrupt_metadata: orphan workflow')
  for (const [id, operation] of Object.entries(parsed.operations)) if (id !== operation.operationId) throw new Error('corrupt_metadata: operation identity mismatch')
  for (const [id, request] of Object.entries(parsed.requests)) if (id !== digest(request.requestId) || !parsed.operations[request.operationId] || !parsed.localTasks[String(request.taskId)]) throw new Error('corrupt_metadata: orphan request')
  for (const [id, event] of Object.entries(parsed.events)) if (id !== event.eventId || !keys.has(event.taskKey)) throw new Error('corrupt_metadata: orphan workflow event')
  return parsed
}

async function publish(repo: RepositoryIdentity, snapshot: ProjectSnapshot, oldTip: Oid | null): Promise<Oid> {
  const temp = await mkdtemp(join(localDirectory(repo), 'transaction-'))
  try {
    const env = { GIT_INDEX_FILE: join(temp, 'index'), GIT_AUTHOR_NAME: 'Taskflow Service', GIT_AUTHOR_EMAIL: 'taskflow@localhost', GIT_COMMITTER_NAME: 'Taskflow Service', GIT_COMMITTER_EMAIL: 'taskflow@localhost' }
    await git(repo.worktree, ['read-tree', '--empty'], { env })
    const entries: string[] = []
    for (const [path, value] of Object.entries(filesOf(snapshot)).sort(([a], [b]) => a.localeCompare(b))) {
      const input = JSON.stringify(value, null, 2) + '\n'
      if (Buffer.byteLength(input, 'utf8') > 2 * 1024 * 1024) throw new Error('invalid_request: metadata_entity_too_large')
      const oid = await git(repo.worktree, ['hash-object', '-w', '--stdin'], { input, env })
      entries.push('100644 ' + oid + '	' + path + '\0')
    }
    await git(repo.worktree, ['update-index', '-z', '--index-info'], { input: entries.join(''), env })
    const tree = await git(repo.worktree, ['write-tree'], { env })
    const args = ['-c', 'commit.gpgSign=false', 'commit-tree', tree]
    if (oldTip) args.push('-p', oldTip)
    const tip = oidSchema.parse(await git(repo.worktree, args, { input: SUBJECT_PREFIX + snapshot.project.writerId + '\n', env }))
    await assertWritableWorktrees(repo)
    const expected = oldTip ?? '0'.repeat(repo.objectFormat === 'sha1' ? 40 : 64)
    // Publish metadata and immutable code evidence in one Git ref transaction.
    const protectedRefs = new Map<string, string>()
    for (const task of Object.values(snapshot.localTasks)) protectedRefs.set('refs/ov-taskflow/tasks/' + task.taskKey + '/base', task.target.baseOid)
    for (const workflow of Object.values(snapshot.workflows)) for (const revision of Object.values(workflow.deliveries)) {
      const prefix = 'refs/ov-taskflow/revisions/' + digest(revision.revisionId)
      for (const [ref, oid] of [[prefix + '/head', revision.head], [prefix + '/base', revision.baseOid]] as const) {
        if (protectedRefs.has(ref) && protectedRefs.get(ref) !== oid) throw new Error('stale_version: revision protection identity collision')
        protectedRefs.set(ref, oid)
      }
    }
    const commands = ['start', 'update ' + METADATA_REF + ' ' + tip + ' ' + expected]
    const observedRefs = new Map<string, string>()
    if (protectedRefs.size) {
      const refs = await git(repo.worktree, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/ov-taskflow/'])
      for (const line of refs.split(String.fromCharCode(10)).filter(Boolean)) {
        const [ref, oid] = line.split(' ')
        if (!ref || !oid) throw new Error('protected_ref_read_failed')
        observedRefs.set(ref, oid)
      }
    }
    for (const [ref, oid] of protectedRefs) {
      const observed = observedRefs.get(ref)
      if (observed === undefined) commands.push('create ' + ref + ' ' + oid)
      else {
        if (observed !== oid) throw new Error('stale_version: protected code ref does not match frozen evidence')
        commands.push('verify ' + ref + ' ' + oid)
      }
    }
    // The trailing empty command supplies the final newline; Git rejects commit without it.
    commands.push('prepare', 'commit', '')
    const result = await runGit(repo.worktree, ['update-ref', '--stdin'], { input: commands.join(String.fromCharCode(10)) })
    if (result.status !== 0) throw new Error('stale_version: metadata ref compare-and-swap failed')
    return tip
  } finally { await rm(temp, { recursive: true, force: true }) }
}

export class GitProjectStore implements StorePort {
  readonly repository: RepositoryIdentity
  private constructor(repo: RepositoryIdentity) { this.repository = repo }
  static async open(repo: RepositoryIdentity): Promise<GitProjectStore> {
    const store = new GitProjectStore(repo)
    await store.read()
    return store
  }
  async read(): Promise<ProjectSnapshot> {
    const repo = this.repository, tip = await refTip(repo)
    if (tip === null) throw new Error('needs_init: initialize this repository first')
    const subject = await git(repo.worktree, ['show', '-s', '--format=%s', tip])
    if (!subject.startsWith(SUBJECT_PREFIX)) throw new Error('external_metadata_change: non-service metadata commit')
    const result = await runGit(repo.worktree, ['ls-tree', '-rz', '--full-tree', tip])
    if (result.status !== 0) throw new Error('corrupt_metadata: cannot read tree')
    const raw: { project?: unknown; config?: unknown; localTasks: Record<string, unknown>; localPullRequests: Record<string, unknown>; workflows: Record<string, unknown>; operations: Record<string, unknown>; requests: Record<string, unknown>; events: Record<string, unknown> } = { localTasks: {}, localPullRequests: {}, workflows: {}, operations: {}, requests: {}, events: {} }
    const seen = new Set<string>()
    for (const entry of result.stdout.toString('utf8').split('\0').filter(Boolean)) {
      const match = /^(100644) blob ([0-9a-f]+)	(.+)$/u.exec(entry)
      if (!match) throw new Error('corrupt_metadata: unexpected tree entry')
      const [, , blob, path] = match
      if (!blob || !path || seen.has(path)) throw new Error('corrupt_metadata: duplicate path')
      seen.add(path)
      const value: unknown = JSON.parse(await git(repo.worktree, ['cat-file', 'blob', blob], { maxBytes: 2 * 1024 * 1024 }))
      if (path === 'project.json') raw.project = value
      else if (path === 'config.json') raw.config = value
      else {
        if (typeof value !== 'object' || value === null) throw new Error('corrupt_metadata: expected entity object')
        const object = value as Record<string, unknown>
        let container: Record<string, unknown>, id: unknown
        if (/^tasks\/[1-9][0-9]*\.json$/.test(path)) { container = raw.localTasks; id = String(object.taskId) }
        else if (/^pull-requests\/[0-9a-f]{64}\.json$/.test(path)) { container = raw.localPullRequests; id = object.localPullRequestId }
        else if (/^workflow\/[a-z0-9-]+\/state\.json$/.test(path)) { container = raw.workflows; id = object.taskKey }
        else if (/^operations\/[0-9a-f]{64}\.json$/.test(path)) { container = raw.operations; id = object.operationId }
        else if (/^requests\/[0-9a-f]{64}\.json$/.test(path)) { container = raw.requests; id = typeof object.requestId === 'string' ? digest(object.requestId) : null }
        else if (/^workflow\/[a-z0-9-]+\/events\/[0-9a-f]{64}\.json$/.test(path)) { container = raw.events; id = object.eventId }
        else throw new Error('corrupt_metadata: unknown schema path ' + path)
        if (typeof id !== 'string' || Object.hasOwn(container, id)) throw new Error('corrupt_metadata: duplicate entity')
        Object.defineProperty(container, id, { value, writable: true, enumerable: true, configurable: true })
      }
    }
    const config = parseConfig(raw.config)
    const repository = { targetRef: 'refs/heads/' + config.repository.targetBranch, baseOid: oidSchema.parse(await git(repo.worktree, ['rev-parse', '--verify', 'refs/heads/' + config.repository.targetBranch + '^{commit}'])) }
    const snapshot = validate(projectSnapshotSchema.parse({ tip, repository, ...raw }))
    if (subject !== SUBJECT_PREFIX + snapshot.project.writerId) throw new Error('external_metadata_change: writer marker mismatch')
    const canonical = Object.keys(filesOf(snapshot)).sort()
    if (JSON.stringify([...seen].sort()) !== JSON.stringify(canonical)) throw new Error('corrupt_metadata: entity path mismatch')
    return snapshot
  }
  async transact<T>(expectedTip: Oid, update: (draft: ProjectSnapshot) => T): Promise<{ tip: Oid; value: T }> {
    oidSchema.parse(expectedTip)
    return withLock(this.repository, async () => {
      await assertWritableWorktrees(this.repository)
      const before = await this.read()
      const writerId = await readLocalWriter(this.repository)
      if (writerId === null || before.project.writerId !== writerId) throw new Error('authorization_required: this clone is read-only until explicit writer handoff')
      if (before.tip !== expectedTip) throw new Error('stale_version: metadata tip moved; re-read and revalidate')
      const draft = structuredClone(before)
      const value = update(draft)
      if (value instanceof Promise) throw new Error('invalid_request: transaction callback must be synchronous')
      if (JSON.stringify(draft.project) !== JSON.stringify(before.project) || draft.tip !== before.tip || JSON.stringify(draft.repository) !== JSON.stringify(before.repository)) throw new Error('invalid_request: project identity and snapshot tip are program-owned')
      if (draft.config.repository.targetBranch !== before.config.repository.targetBranch) throw new Error('capability_missing: target branch changes require explicit retarget/migration')
      draft.project.revision += 1
      if (JSON.stringify(draft.config) !== JSON.stringify(before.config)) {
        if (draft.config.backend.type !== before.config.backend.type) throw new Error('capability_missing: backend changes require explicit migration')
        draft.project.configRevision += 1
      }
      const next = validate(draft)
      const tip = await publish(this.repository, next, before.tip)
      return { tip, value }
    })
  }
}

export async function initializeProject(repo: RepositoryIdentity, configuration: ProjectConfig, actor: ActorContext): Promise<InitResult> {
  actorContextSchema.parse(actor)
  if (actor.role !== 'coordinator' || !actor.scopes.includes('*')) throw new Error('authorization_required: local operator required')
  const config = parseConfig(configuration)
  if (config.backend.type !== 'local') throw new Error('capability_missing: only local backend is available')
  return withLock(repo, async () => {
    await assertWritableWorktrees(repo)
    if (await refTip(repo) !== null) {
      const snapshot = await (await GitProjectStore.open(repo)).read()
      if (snapshot.project.writerId !== await readLocalWriter(repo)) throw new Error('authorization_required: writer handoff required')
      if (JSON.stringify(snapshot.config) !== JSON.stringify(config)) throw new Error('invalid_config: already initialized with different configuration')
      return { tip: snapshot.tip, project: snapshot.project, initialized: false }
    }
    // Beta ruling: refs/heads/taskflow-ledger is ignored, never converted or used as a gate.
    const target = await runGit(repo.worktree, ['rev-parse', '--verify', 'refs/heads/' + config.repository.targetBranch + '^{commit}'])
    if (target.status !== 0) throw new Error('invalid_config: target branch must identify an existing commit')
    const base = oidSchema.parse(target.stdout.toString('utf8').trim())
    let writerId = await readLocalWriter(repo)
    if (writerId === null) {
      writerId = randomUUID()
      const file = await open(join(localDirectory(repo), 'owner.json'), 'wx', 0o600)
      try { await file.writeFile(JSON.stringify({ writerId })) } finally { await file.close() }
    }
    const snapshot: ProjectSnapshot = { tip: base, repository: { targetRef: 'refs/heads/' + config.repository.targetBranch, baseOid: base }, project: { schemaVersion: 1, projectId: randomUUID(), revision: 0, configRevision: 0, writerId, writerProtocol: 1, createdAt: new Date().toISOString() }, config, localTasks: {}, localPullRequests: {}, workflows: {}, operations: {}, requests: {}, events: {} }
    const tip = await publish(repo, validate(snapshot), null)
    return { tip, project: snapshot.project, initialized: true }
  })
}
