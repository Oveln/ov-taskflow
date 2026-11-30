import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { RepositoryIdentity } from '../contracts/backend.ts'
import type { Oid, Operation, OperationState } from '../contracts/model.ts'
import { git, runGit } from '../infrastructure/git/runner.ts'
import { GitProjectStore, METADATA_REF, SUBJECT_PREFIX } from '../infrastructure/git/store.ts'

/**
 * Final-ledger handover for a single-writer project.
 *
 * The old writer freezes its metadata ref and exports the authoritative tip, the complete commit
 * chain, every tree blob hash, the full operation set and every non-terminal / uncertain operation.
 * A receiving clone must already contain that exact final tip and the full chain; it then validates
 * the manifest, publishes one owner-change commit with an old-OID compare-and-swap and only then
 * claims the local writer identity. A clone without the final tip stays read-only.
 */

export interface HandoverArtifact {
  path: string
  hash: Oid
  bytes: number
}

export interface HandoverOperation {
  operationId: string
  state: OperationState
  requestDigest: string
}

export interface HandoverManifest {
  schemaVersion: 1
  finalTip: Oid
  owner: string
  refs: Record<string, Oid>
  history: Oid[]
  requiredArtifacts: HandoverArtifact[]
  operations: HandoverOperation[]
  uncertainOperations: string[]
}

export interface HandoverReceipt {
  status: 'accepted'
  finalTip: Oid
  previousOwner: string
  previousLocalOwner: string | null
  owner: string
  handoverTip: Oid
  readOnly: false
  uncertainOperations: string[]
}

export type RecoveryStatus = 'ready' | 'final_ledger_required' | 'needs_init' | 'needs_reconciliation'

export interface RecoveryReceipt {
  status: RecoveryStatus
  message: string
  readOnly: boolean
  owner: string | null
  uncertainOperations: string[]
}

export interface RollbackReceipt {
  status: 'rolled_back' | 'needs_reconciliation'
  message: string
  externalEffects: string[]
  readOnly: boolean
}

const HANDOVER_DIRECTORY = 'ov-taskflow'
const NON_TERMINAL: ReadonlySet<OperationState> = new Set(['planned', 'in_flight', 'uncertain'])
const DIRECTORY_MODE = 0o700
const FILE_MODE = 0o600

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

/** A manifest that cannot prove the complete final ledger is refused, never partially accepted. */
function refuse(detail: string): never {
  throw new Error('final_ledger_required: ' + detail)
}

function localDirectory(repo: RepositoryIdentity): string {
  return join(repo.commonDir, HANDOVER_DIRECTORY)
}

function ownerPath(repo: RepositoryIdentity): string {
  return join(localDirectory(repo), 'owner.json')
}

async function refTip(repo: RepositoryIdentity, name: string): Promise<Oid | null> {
  const result = await runGit(repo.worktree, ['rev-parse', '--verify', '--quiet', name])
  if (result.status === 1) return null
  if (result.status !== 0) throw new Error('invalid_ref: ' + name)
  return result.stdout.toString('utf8').trim() as Oid
}

async function localOwner(repo: RepositoryIdentity): Promise<string | null> {
  try {
    const raw: unknown = JSON.parse(await readFile(ownerPath(repo), 'utf8'))
    const writerId = raw !== null && typeof raw === 'object' && 'writerId' in raw ? (raw as { writerId?: unknown }).writerId : undefined
    if (typeof writerId === 'string' && writerId.length > 0) return writerId
    throw new Error('invalid local writer identity')
  } catch (error) {
    if (isCode(error, 'ENOENT')) return null
    throw new Error('corrupt_local_writer_identity: ' + messageOf(error), { cause: error })
  }
}

async function writeLocalOwner(repo: RepositoryIdentity, writerId: string): Promise<void> {
  const directory = localDirectory(repo)
  await mkdir(directory, { recursive: true, mode: DIRECTORY_MODE })
  const temporary = join(directory, 'owner.json.tmp-' + randomUUID())
  await writeFile(temporary, JSON.stringify({ writerId }), { mode: FILE_MODE })
  await rename(temporary, ownerPath(repo))
}

async function readSnapshot(repo: RepositoryIdentity) {
  return (await GitProjectStore.open(repo)).read()
}

/** The full commit chain is part of the frozen ledger; a shallow or truncated clone cannot be accepted. */
async function historyOf(repo: RepositoryIdentity, tip: Oid): Promise<Oid[]> {
  const shallow = await runGit(repo.worktree, ['rev-parse', '--is-shallow-repository'])
  if (shallow.status !== 0) refuse('cannot determine whether this clone has the complete history')
  if (shallow.stdout.toString('utf8').trim() === 'true') refuse('a shallow clone cannot prove the full commit chain')
  const result = await runGit(repo.worktree, ['rev-list', tip])
  if (result.status !== 0) refuse('the final tip does not have a complete object chain in this clone')
  return result.stdout.toString('utf8').split('\n').map(line => line.trim()).filter(Boolean)
}

/** Every authority file at the final tip is pinned by path, blob hash and byte size. */
async function artifactsOf(repo: RepositoryIdentity, tip: Oid): Promise<HandoverArtifact[]> {
  const result = await runGit(repo.worktree, ['ls-tree', '-r', '-z', '--long', '--full-tree', tip])
  if (result.status !== 0) refuse('cannot enumerate the final tip tree')
  const artifacts: HandoverArtifact[] = []
  for (const record of result.stdout.toString('utf8').split('\0').filter(Boolean)) {
    const match = /^(100644) blob ([0-9a-f]{40}|[0-9a-f]{64})\s+(\d+)\t(.+)$/u.exec(record)
    if (match === null) refuse('the final tip contains an unsupported tree entry')
    const [, , hash, bytes, path] = match
    if (!hash || !bytes || !path) refuse('the final tip contains an unreadable tree entry')
    artifacts.push({ path, hash: hash as Oid, bytes: Number(bytes) })
  }
  return artifacts.sort((left, right) => left.path.localeCompare(right.path))
}

function operationRecords(operations: Record<string, Operation>): HandoverOperation[] {
  return Object.values(operations)
    .map(operation => ({ operationId: operation.operationId, state: operation.state, requestDigest: operation.requestDigest }))
    .sort((left, right) => left.operationId.localeCompare(right.operationId))
}

function uncertainOperations(operations: Record<string, Operation>): string[] {
  return Object.values(operations)
    .filter(operation => NON_TERMINAL.has(operation.state))
    .map(operation => operation.operationId)
    .sort()
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/**
 * Freeze the authoritative final tip as a portable manifest. This is a pure read and must be run
 * after the old writer has stopped; it never changes a ref, the owner identity or any operation.
 */
export async function exportHandover(repo: RepositoryIdentity): Promise<HandoverManifest> {
  const finalTip = await refTip(repo, METADATA_REF)
  if (finalTip === null) throw new Error('needs_init: there is no refs/heads/ov-taskflow final tip to hand over')
  const snapshot = await readSnapshot(repo)
  if (snapshot.tip !== finalTip) throw new Error('stale_version: the final tip moved while exporting')
  const writer = await localOwner(repo)
  if (writer === null || writer !== snapshot.project.writerId) {
    throw new Error('authorization_required: only the current writer can export the final ledger')
  }
  const history = await historyOf(repo, finalTip)
  const requiredArtifacts = await artifactsOf(repo, finalTip)
  return {
    schemaVersion: 1,
    finalTip,
    owner: snapshot.project.writerId,
    refs: { [METADATA_REF]: finalTip },
    history,
    requiredArtifacts,
    operations: operationRecords(snapshot.operations),
    uncertainOperations: uncertainOperations(snapshot.operations),
  }
}

/**
 * Publish the single owner-change commit. The old OID is the compare-and-swap precondition, so a
 * writer that advanced the ledger between export and acceptance invalidates the handover.
 */
async function publishOwnerChange(repo: RepositoryIdentity, finalTip: Oid, snapshot: Awaited<ReturnType<typeof readSnapshot>>, newOwner: string): Promise<Oid> {
  const directory = localDirectory(repo)
  await mkdir(directory, { recursive: true, mode: DIRECTORY_MODE })
  const index = join(directory, 'handover-index-' + randomUUID())
  const env = {
    GIT_INDEX_FILE: index,
    GIT_AUTHOR_NAME: 'Taskflow Service',
    GIT_AUTHOR_EMAIL: 'taskflow@localhost',
    GIT_COMMITTER_NAME: 'Taskflow Service',
    GIT_COMMITTER_EMAIL: 'taskflow@localhost',
  }
  try {
    await git(repo.worktree, ['read-tree', finalTip], { env })
    const project = { ...snapshot.project, writerId: newOwner, revision: snapshot.project.revision + 1 }
    const blob = await git(repo.worktree, ['hash-object', '-w', '--stdin'], { input: JSON.stringify(project, null, 2) + '\n', env })
    await git(repo.worktree, ['update-index', '--add', '--cacheinfo', '100644,' + blob + ',project.json'], { env })
    const tree = await git(repo.worktree, ['write-tree'], { env })
    const tip = (await git(repo.worktree, ['-c', 'commit.gpgSign=false', 'commit-tree', tree, '-p', finalTip], { input: SUBJECT_PREFIX + newOwner + '\n', env })) as Oid
    const update = await runGit(repo.worktree, ['update-ref', METADATA_REF, tip, finalTip])
    if (update.status !== 0) refuse('the metadata ref moved while accepting; retry with a fresh manifest')
    return tip
  } finally {
    await rm(index, { force: true })
  }
}

/**
 * Accept a frozen final ledger. Validation covers the commit existence, the authoritative ref, the
 * full history, the complete tree, the owner marker and the exact operation / unknown-operation set.
 * Only after every check passes does it commit one owner change with the old tip as CAS precondition
 * and claim the new local writer identity. Partial or unknown manifests keep the clone read-only.
 */
export async function acceptHandover(repo: RepositoryIdentity, manifest: HandoverManifest): Promise<HandoverReceipt> {
  if (manifest === null || typeof manifest !== 'object') throw new Error('invalid_request: handover manifest must be an object')
  if (manifest.schemaVersion !== 1) refuse('unsupported handover manifest schema')
  if (typeof manifest.finalTip !== 'string' || typeof manifest.owner !== 'string') refuse('manifest does not declare a final tip and owner')
  if (!Array.isArray(manifest.history) || !Array.isArray(manifest.requiredArtifacts) || !Array.isArray(manifest.operations) || !Array.isArray(manifest.uncertainOperations)) {
    refuse('manifest is missing the history, artifacts, operations or unknown-operation set')
  }

  const commit = await runGit(repo.worktree, ['cat-file', '-e', manifest.finalTip + '^{commit}'])
  if (commit.status !== 0) refuse('the manifest final tip is not present in this clone')
  const actualTip = await refTip(repo, METADATA_REF)
  if (actualTip === null || actualTip !== manifest.finalTip) {
    refuse('refs/heads/ov-taskflow does not point at the exported final tip; this clone is behind')
  }

  const history = await historyOf(repo, manifest.finalTip)
  if (!sameStrings(history, manifest.history)) refuse('the manifest does not contain the complete commit chain')

  let snapshot: Awaited<ReturnType<typeof readSnapshot>>
  try {
    snapshot = await readSnapshot(repo)
  } catch (error) {
    refuse('the final tip cannot be read as a complete ledger: ' + messageOf(error))
  }
  if (snapshot.tip !== manifest.finalTip) refuse('the ledger moved while it was being validated')

  const refs = manifest.refs
  if (refs === null || typeof refs !== 'object' || Object.keys(refs).length !== 1 || refs[METADATA_REF] !== manifest.finalTip) {
    refuse('the manifest refs do not identify exactly the authoritative final tip')
  }
  if (manifest.owner !== snapshot.project.writerId) refuse('the manifest owner does not match the final-tip writer marker')

  const actualArtifacts = await artifactsOf(repo, manifest.finalTip)
  const actualByPath = new Map(actualArtifacts.map(artifact => [artifact.path, artifact]))
  if (manifest.requiredArtifacts.length !== actualArtifacts.length) refuse('the manifest artifact list is partial')
  for (const artifact of manifest.requiredArtifacts) {
    const actual = actualByPath.get(artifact.path)
    if (!actual || actual.hash !== artifact.hash || actual.bytes !== artifact.bytes) {
      refuse('the manifest artifact ' + artifact.path + ' does not match the final tip')
    }
  }

  const actualOperations = new Map(Object.values(snapshot.operations).map(operation => [operation.operationId, operation]))
  const manifestOperations = new Map<string, HandoverOperation>()
  for (const operation of manifest.operations) {
    if (typeof operation.operationId !== 'string' || manifestOperations.has(operation.operationId)) refuse('the manifest repeats or omits an operation identifier')
    manifestOperations.set(operation.operationId, operation)
  }
  if (manifestOperations.size !== actualOperations.size) refuse('the manifest does not carry every operation')
  for (const [operationId, operation] of actualOperations) {
    const declared = manifestOperations.get(operationId)
    if (!declared || declared.state !== operation.state || declared.requestDigest !== operation.requestDigest) {
      refuse('the manifest operation ' + operationId + ' does not match the final tip')
    }
  }
  const actualUncertain = uncertainOperations(snapshot.operations)
  const declaredUncertain = [...new Set(manifest.uncertainOperations)].sort()
  if (!sameStrings(actualUncertain, declaredUncertain)) refuse('the manifest does not carry every non-terminal or uncertain operation')

  const currentLocalOwner = await localOwner(repo)
  if (currentLocalOwner !== null && currentLocalOwner !== manifest.owner) {
    throw new Error('handover_owner_conflict: this clone already holds a different writer identity')
  }

  const newOwner = randomUUID()
  const handoverTip = await publishOwnerChange(repo, manifest.finalTip, snapshot, newOwner)
  try {
    // Prove the new commit is readable by the same rules the store enforces before claiming it.
    await GitProjectStore.open(repo)
  } catch (error) {
    await runGit(repo.worktree, ['update-ref', METADATA_REF, manifest.finalTip, handoverTip])
    throw new Error('handover_failed: the owner change did not produce a valid ledger: ' + messageOf(error), { cause: error })
  }
  try {
    await writeLocalOwner(repo, newOwner)
  } catch (error) {
    await runGit(repo.worktree, ['update-ref', METADATA_REF, manifest.finalTip, handoverTip])
    throw error
  }
  await writeFile(join(localDirectory(repo), 'handover.json'), JSON.stringify({
    schemaVersion: 1,
    finalTip: manifest.finalTip,
    handoverTip,
    previousOwner: manifest.owner,
    previousLocalOwner: currentLocalOwner,
    owner: newOwner,
    uncertainOperations: actualUncertain,
  }) + '\n', { mode: FILE_MODE }).catch(() => undefined)

  return {
    status: 'accepted',
    finalTip: manifest.finalTip,
    previousOwner: manifest.owner,
    previousLocalOwner: currentLocalOwner,
    owner: newOwner,
    handoverTip,
    readOnly: false,
    uncertainOperations: actualUncertain,
  }
}

/**
 * Read-only handover readiness. It never writes an owner identity: a clone without an accepted
 * final ledger, or one holding another live identity, is reported read-only.
 */
export async function recoverHandover(repo: RepositoryIdentity): Promise<RecoveryReceipt> {
  const tip = await refTip(repo, METADATA_REF)
  if (tip === null) {
    return { status: 'needs_init', message: 'no refs/heads/ov-taskflow ledger exists in this clone', readOnly: true, owner: null, uncertainOperations: [] }
  }
  let snapshot: Awaited<ReturnType<typeof readSnapshot>>
  try {
    snapshot = await readSnapshot(repo)
  } catch (error) {
    return { status: 'final_ledger_required', message: 'the metadata ledger cannot be read; a final ledger handover is required: ' + messageOf(error), readOnly: true, owner: null, uncertainOperations: [] }
  }
  const uncertain = uncertainOperations(snapshot.operations)
  const writer = await localOwner(repo)
  if (writer === null || writer !== snapshot.project.writerId) {
    return { status: 'final_ledger_required', message: 'this clone has no accepted writer handover; import the final ledger manifest and accept it', readOnly: true, owner: null, uncertainOperations: uncertain }
  }
  if (uncertain.length > 0) {
    return { status: 'needs_reconciliation', message: uncertain.length + ' non-terminal or uncertain operation(s) must be reconciled before normal progress', readOnly: false, owner: writer, uncertainOperations: uncertain }
  }
  return { status: 'ready', message: 'the final ledger and the accepted writer identity are present', readOnly: false, owner: writer, uncertainOperations: [] }
}

/** Confirmed local Git facts are reversible by a ref rollback; platform side effects are not. */
function isExternalEffect(operation: Operation): boolean {
  if (operation.state === 'failed') return false
  if (NON_TERMINAL.has(operation.state)) return true
  if (operation.receipt?.evidence.source !== 'git') return true
  return operation.target.nativeRef !== null && operation.target.nativeRef.type !== 'local'
}

/**
 * Release an accepted handover back to the frozen final tip only when no external effect was
 * observed. A platform effect is never claimed as undone; the caller must reconcile it first.
 */
export async function rollbackHandover(repo: RepositoryIdentity, receipt: HandoverReceipt): Promise<RollbackReceipt> {
  if (receipt === null || typeof receipt !== 'object' || receipt.status !== 'accepted') {
    throw new Error('invalid_request: rollback requires an accepted handover receipt')
  }
  const current = await refTip(repo, METADATA_REF)
  if (current !== receipt.handoverTip) throw new Error('handover_tip_moved: the metadata ref no longer points at the accepted owner change')
  const writer = await localOwner(repo)
  if (writer !== receipt.owner) throw new Error('handover_owner_conflict: the local writer identity does not match the accepted handover')

  const snapshot = await readSnapshot(repo)
  const externalEffects = Object.values(snapshot.operations).filter(isExternalEffect).map(operation => operation.operationId).sort()
  if (externalEffects.length > 0) {
    return {
      status: 'needs_reconciliation',
      message: 'external platform effects were not undone; reconcile operation(s) ' + externalEffects.join(', ') + ' before any rollback',
      externalEffects,
      readOnly: false,
    }
  }

  const reset = await runGit(repo.worktree, ['update-ref', METADATA_REF, receipt.finalTip, receipt.handoverTip])
  if (reset.status !== 0) throw new Error('handover_tip_moved: the metadata ref moved during rollback')
  const previousLocalOwner = receipt.previousLocalOwner ?? null
  if (previousLocalOwner === null) await rm(ownerPath(repo), { force: true })
  else await writeLocalOwner(repo, previousLocalOwner)
  await rm(join(localDirectory(repo), 'handover.json'), { force: true })
  return {
    status: 'rolled_back',
    message: 'only local ownership was rolled back; no external platform effect was claimed as undone',
    externalEffects: [],
    readOnly: previousLocalOwner === null,
  }
}
