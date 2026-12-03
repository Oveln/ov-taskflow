import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { RepositoryIdentity } from '../contracts/backend.ts'
import type { Oid, Operation, OperationState } from '../contracts/model.ts'
import { oidSchema, operationSchema } from '../contracts/model.ts'
import { verifyArtifact } from '../infrastructure/artifacts.ts'
import { git, runGit } from '../infrastructure/git/runner.ts'
import { assertWritableWorktrees, GitProjectStore, METADATA_REF, protectedCodeRefs, readLocalWriter, SUBJECT_PREFIX } from '../infrastructure/git/store.ts'

/**
 * Final-ledger handover for a single-writer project.
 *
 * The old writer freezes its metadata ref and exports the authoritative tip, the complete commit
 * chain, every tree blob hash, the full operation set and every non-terminal / uncertain operation.
 * A receiving clone must already contain that exact final tip and the full chain; it then validates
 * the manifest, publishes one owner-change commit with an old-OID compare-and-swap and only then
 * claims the local writer identity. A clone without the final tip stays read-only.
 *
 * Acceptance is crash-recoverable: a pending record is written before the ref CAS, replaced by an
 * accepted record only after the local owner identity is written, and a matching pending record is
 * resumed instead of refusing the manifest.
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
  schemaVersion: 1 | 2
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

export type RecoveryStatus = 'ready' | 'final_ledger_required' | 'needs_init' | 'needs_reconciliation' | 'handover_pending'

export interface RecoveryReceipt {
  status: RecoveryStatus
  message: string
  readOnly: boolean
  owner: string | null
  uncertainOperations: string[]
  finalTip: Oid | null
  handoverTip: Oid | null
}

export interface RollbackReceipt {
  status: 'rolled_back' | 'needs_reconciliation'
  message: string
  externalEffects: string[]
  readOnly: boolean
}

interface HandoverRecord {
  schemaVersion: 1
  state: 'pending' | 'accepted'
  finalTip: Oid
  previousOwner: string
  previousLocalOwner: string | null
  newOwner: string
  handoverTip: Oid
  uncertainOperations: string[]
}

const HANDOVER_DIRECTORY = 'ov-taskflow'
const NON_TERMINAL: ReadonlySet<OperationState> = new Set(['planned', 'in_flight', 'uncertain'])
const DIRECTORY_MODE = 0o700
const FILE_MODE = 0o600

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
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

function recordPath(repo: RepositoryIdentity): string {
  return join(localDirectory(repo), 'handover.json')
}

async function refTip(repo: RepositoryIdentity, name: string): Promise<Oid | null> {
  const result = await runGit(repo.worktree, ['rev-parse', '--verify', '--quiet', name])
  if (result.status === 1) return null
  if (result.status !== 0) throw new Error('invalid_ref: ' + name)
  return result.stdout.toString('utf8').trim() as Oid
}

function parseHandoverRecord(raw: unknown): HandoverRecord {
  if (raw === null || typeof raw !== 'object') throw new Error('handover record is not an object')
  const value = raw as Record<string, unknown>
  const oid = (input: unknown): Oid => {
    if (typeof input !== 'string' || !oidSchema.safeParse(input).success) throw new Error('handover record has an invalid object id')
    return input as Oid
  }
  if (value.schemaVersion !== 1 || (value.state !== 'pending' && value.state !== 'accepted')) throw new Error('handover record schema or state is invalid')
  if (typeof value.previousOwner !== 'string' || typeof value.newOwner !== 'string') throw new Error('handover record owner is invalid')
  if (value.previousLocalOwner !== null && typeof value.previousLocalOwner !== 'string') throw new Error('handover record previous local owner is invalid')
  if (!Array.isArray(value.uncertainOperations) || !value.uncertainOperations.every(item => typeof item === 'string')) throw new Error('handover record uncertain operations are invalid')
  return {
    schemaVersion: 1,
    state: value.state,
    finalTip: oid(value.finalTip),
    previousOwner: value.previousOwner,
    previousLocalOwner: value.previousLocalOwner as string | null,
    newOwner: value.newOwner,
    handoverTip: oid(value.handoverTip),
    uncertainOperations: value.uncertainOperations as string[],
  }
}

async function readHandoverRecord(repo: RepositoryIdentity): Promise<HandoverRecord | null> {
  try {
    return parseHandoverRecord(JSON.parse(await readFile(recordPath(repo), 'utf8')))
  } catch (error) {
    if (isMissing(error)) return null
    throw new Error('corrupt_handover_record: ' + messageOf(error), { cause: error })
  }
}

async function writeHandoverRecord(repo: RepositoryIdentity, record: HandoverRecord): Promise<void> {
  const directory = localDirectory(repo)
  await mkdir(directory, { recursive: true, mode: DIRECTORY_MODE })
  const temporary = join(directory, 'handover.json.tmp-' + randomUUID())
  await writeFile(temporary, JSON.stringify(record) + '\n', { mode: FILE_MODE })
  await rename(temporary, recordPath(repo))
}

async function removeHandoverRecord(repo: RepositoryIdentity): Promise<void> {
  await rm(recordPath(repo), { force: true })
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

async function operationsAt(repo: RepositoryIdentity, artifacts: readonly HandoverArtifact[]): Promise<Record<string, Operation>> {
  const operations: Record<string, Operation> = {}
  for (const { path, hash } of artifacts) {
    if (!/^operations\/[0-9a-f]{64}\.json$/u.test(path)) continue
    let value: unknown
    try {
      value = JSON.parse(await git(repo.worktree, ['cat-file', 'blob', hash], { maxBytes: 2 * 1024 * 1024 }))
    } catch (error) {
      refuse('operation file ' + path + ' is unreadable: ' + messageOf(error))
    }
    let operation: Operation
    try {
      operation = operationSchema.parse(value)
    } catch (error) {
      refuse('operation file ' + path + ' is invalid: ' + messageOf(error))
    }
    if (Object.hasOwn(operations, operation.operationId)) refuse('the final tip repeats operation ' + operation.operationId)
    operations[operation.operationId] = operation
  }
  return operations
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

/** Exact artifact set: no duplicates, no omissions, no unknown paths and no malformed entry. */
function validateArtifacts(declaredArtifacts: HandoverArtifact[], actualArtifacts: HandoverArtifact[]): void {
  const declared: HandoverArtifact[] = []
  const seen = new Set<string>()
  for (const raw of declaredArtifacts as unknown[]) {
    if (raw === null || typeof raw !== 'object') refuse('a manifest artifact entry is malformed')
    const entry = raw as { path?: unknown; hash?: unknown; bytes?: unknown }
    if (typeof entry.path !== 'string' || entry.path.length === 0) refuse('a manifest artifact entry has no path')
    if (typeof entry.hash !== 'string' || !oidSchema.safeParse(entry.hash).success) refuse('the manifest artifact ' + entry.path + ' has an invalid hash')
    if (typeof entry.bytes !== 'number' || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0) refuse('the manifest artifact ' + entry.path + ' has invalid bytes')
    if (seen.has(entry.path)) refuse('the manifest repeats artifact ' + entry.path)
    seen.add(entry.path)
    declared.push({ path: entry.path, hash: entry.hash as Oid, bytes: entry.bytes })
  }
  declared.sort((left, right) => left.path.localeCompare(right.path))
  if (declared.length !== actualArtifacts.length) refuse('the manifest artifact list is partial')
  for (let index = 0; index < declared.length; index += 1) {
    const expected = declared[index]!, actual = actualArtifacts[index]!
    if (expected.path !== actual.path) refuse('the manifest artifact set has a missing or unknown path')
    if (expected.hash !== actual.hash || expected.bytes !== actual.bytes) refuse('the manifest artifact ' + expected.path + ' does not match the final tip')
  }
}

/** Exact operation set plus the exact non-terminal/uncertain subset. */
function validateOperations(manifest: HandoverManifest, actualOperations: Record<string, Operation>): string[] {
  const declared = new Map<string, HandoverOperation>()
  for (const raw of manifest.operations as unknown[]) {
    if (raw === null || typeof raw !== 'object') refuse('a manifest operation entry is malformed')
    const entry = raw as { operationId?: unknown; state?: unknown; requestDigest?: unknown }
    if (typeof entry.operationId !== 'string' || entry.operationId.length === 0) refuse('a manifest operation entry has no identifier')
    if (declared.has(entry.operationId)) refuse('the manifest repeats operation ' + entry.operationId)
    declared.set(entry.operationId, entry as unknown as HandoverOperation)
  }
  const actualEntries = Object.values(actualOperations)
  if (declared.size !== actualEntries.length) refuse('the manifest does not carry every operation')
  for (const operation of actualEntries) {
    const entry = declared.get(operation.operationId)
    if (!entry || entry.state !== operation.state || entry.requestDigest !== operation.requestDigest) {
      refuse('the manifest operation ' + operation.operationId + ' does not match the final tip')
    }
  }
  const actualUncertain = uncertainOperations(actualOperations)
  const declaredUncertain = [...new Set(manifest.uncertainOperations)].sort()
  if (!sameStrings(actualUncertain, declaredUncertain)) refuse('the manifest does not carry every non-terminal or uncertain operation')
  return actualUncertain
}

function validateManifestAtTip(repo: RepositoryIdentity, manifest: HandoverManifest, tip: Oid): Promise<string[]> {
  return (async () => {
    if (manifest.finalTip !== tip) refuse('the manifest final tip does not match the frozen ledger being validated')
    const history = await historyOf(repo, tip)
    if (!sameStrings(history, manifest.history)) refuse('the manifest does not contain the complete commit chain')
    const refs = manifest.refs
    if (refs === null || typeof refs !== 'object' || Array.isArray(refs) || refs[METADATA_REF] !== tip ||
        (manifest.schemaVersion === 1 && Object.keys(refs).length !== 1)) {
      refuse('the manifest refs do not identify the authoritative final tip')
    }
    const actualArtifacts = await artifactsOf(repo, tip)
    validateArtifacts(manifest.requiredArtifacts, actualArtifacts)
    const projectArtifact = actualArtifacts.find(artifact => artifact.path === 'project.json')
    if (!projectArtifact) refuse('the final tip does not contain a project record')
    let project: unknown
    try {
      project = JSON.parse(await git(repo.worktree, ['cat-file', 'blob', projectArtifact.hash], { maxBytes: 2 * 1024 * 1024 }))
    } catch (error) {
      refuse('the final-tip project record is unreadable: ' + messageOf(error))
    }
    if (project === null || typeof project !== 'object' || (project as { writerId?: unknown }).writerId !== manifest.owner) {
      refuse('the manifest owner does not match the final-tip writer marker')
    }
    const actualOperations = await operationsAt(repo, actualArtifacts)
    return validateOperations(manifest, actualOperations)
  })()
}

async function verifyTransferredEvidence(
  repo: RepositoryIdentity, snapshot: Awaited<ReturnType<typeof readSnapshot>>, manifest?: HandoverManifest,
) {
  const required = protectedCodeRefs(snapshot)
  if (manifest?.schemaVersion === 2) {
    if (Object.keys(manifest.refs).length !== required.size + 1 ||
        [...required].some(([ref, oid]) => !Object.hasOwn(manifest.refs, ref) || manifest.refs[ref] !== oid)) {
      refuse('the manifest does not identify every protected code ref in the final ledger')
    }
  }
  if (required.size) {
    const refs = await git(repo.worktree, ['for-each-ref', '--format=%(refname) %(objectname) %(objecttype) %(symref)', 'refs/ov-taskflow/'])
    const commits = new Map<string, string>()
    for (const line of refs.split(/\r?\n/)) {
      const [ref, oid, type, symbolic] = line.split(' ')
      if (ref && oid && type === 'commit' && !symbolic) commits.set(ref, oid)
    }
    for (const [ref, oid] of required) {
      if (commits.get(ref) !== oid) refuse('missing or mismatched protected code ref ' + ref)
    }
  }
  for (const workflow of Object.values(snapshot.workflows)) {
    for (const artifact of Object.values(workflow.artifacts)) {
      try { await verifyArtifact(repo.commonDir, artifact) }
      catch (error) { refuse('acceptance artifact ' + artifact.artifactId + ' is unavailable or invalid: ' + messageOf(error)) }
    }
  }
  return required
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
  const writer = await readLocalWriter(repo).catch(error => {
    throw new Error('corrupt_local_writer_identity: ' + messageOf(error), { cause: error })
  })
  if (writer === null || writer !== snapshot.project.writerId) {
    throw new Error('authorization_required: only the current writer can export the final ledger')
  }
  const history = await historyOf(repo, finalTip)
  const requiredArtifacts = await artifactsOf(repo, finalTip)
  const requiredRefs = await verifyTransferredEvidence(repo, snapshot)
  if (await refTip(repo, METADATA_REF) !== finalTip) throw new Error('stale_version: the final tip moved while exporting')
  return {
    schemaVersion: 2,
    finalTip,
    owner: snapshot.project.writerId,
    refs: { [METADATA_REF]: finalTip, ...Object.fromEntries(requiredRefs) },
    history,
    requiredArtifacts,
    operations: operationRecords(snapshot.operations),
    uncertainOperations: uncertainOperations(snapshot.operations),
  }
}

/**
 * Build one owner-change commit without moving a ref. The index lives in a private temporary
 * directory that is removed in finally, so an interrupted accept cannot leak it into the ledger.
 */
async function createOwnerChangeCommit(repo: RepositoryIdentity, finalTip: Oid, snapshot: Awaited<ReturnType<typeof readSnapshot>>, newOwner: string): Promise<Oid> {
  const directory = localDirectory(repo)
  await mkdir(directory, { recursive: true, mode: DIRECTORY_MODE })
  const temporary = await mkdtemp(join(directory, 'handover-'))
  try {
    const env = {
      GIT_INDEX_FILE: join(temporary, 'index'),
      GIT_AUTHOR_NAME: 'Taskflow Service',
      GIT_AUTHOR_EMAIL: 'taskflow@localhost',
      GIT_COMMITTER_NAME: 'Taskflow Service',
      GIT_COMMITTER_EMAIL: 'taskflow@localhost',
    }
    await git(repo.worktree, ['read-tree', finalTip], { env })
    const project = { ...snapshot.project, writerId: newOwner, revision: snapshot.project.revision + 1 }
    const blob = await git(repo.worktree, ['hash-object', '-w', '--stdin'], { input: JSON.stringify(project, null, 2) + '\n', env })
    await git(repo.worktree, ['update-index', '--add', '--cacheinfo', '100644,' + blob + ',project.json'], { env })
    const tree = await git(repo.worktree, ['write-tree'], { env })
    return (await git(repo.worktree, ['-c', 'commit.gpgSign=false', 'commit-tree', tree, '-p', finalTip], { input: SUBJECT_PREFIX + newOwner + '\n', env })) as Oid
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

/** The old OID is the compare-and-swap precondition; a moved ledger invalidates the handover. */
async function moveMetadataRef(repo: RepositoryIdentity, newTip: Oid, oldTip: Oid, requiredRefs?: ReadonlyMap<string, string>): Promise<boolean> {
  if (requiredRefs?.size) {
    const commands = ['start', 'update ' + METADATA_REF + ' ' + newTip + ' ' + oldTip]
    for (const [ref, oid] of requiredRefs) commands.push('verify ' + ref + ' ' + oid)
    commands.push('prepare', 'commit', '')
    return (await runGit(repo.worktree, ['update-ref', '--stdin'], { input: commands.join('\n') })).status === 0
  }
  const result = await runGit(repo.worktree, ['update-ref', METADATA_REF, newTip, oldTip])
  return result.status === 0
}

function receiptFor(record: HandoverRecord, uncertain: string[]): HandoverReceipt {
  return {
    status: 'accepted',
    finalTip: record.finalTip,
    previousOwner: record.previousOwner,
    previousLocalOwner: record.previousLocalOwner,
    owner: record.newOwner,
    handoverTip: record.handoverTip,
    readOnly: false,
    uncertainOperations: uncertain,
  }
}

/** Resume a pending owner change whose ref CAS already committed but whose owner write did not. */
async function resumePendingHandover(repo: RepositoryIdentity, manifest: HandoverManifest, record: HandoverRecord): Promise<HandoverReceipt> {
  await assertWritableWorktrees(repo)
  const uncertain = await validateManifestAtTip(repo, manifest, record.finalTip)
  let snapshot: Awaited<ReturnType<typeof readSnapshot>>
  try {
    snapshot = await readSnapshot(repo)
  } catch (error) {
    refuse('the pending owner change cannot be read as a complete ledger: ' + messageOf(error))
  }
  if (snapshot.tip !== record.handoverTip) refuse('the metadata ref no longer points at the pending owner change')
  if (snapshot.project.writerId !== record.newOwner) refuse('the pending owner-change writer marker does not match the pending record')
  const parent = await git(repo.worktree, ['rev-parse', record.handoverTip + '^'])
  if (parent !== record.finalTip) refuse('the pending owner change is not a direct child of the final tip')
  const changed = await git(repo.worktree, ['diff', '--name-only', record.finalTip, record.handoverTip])
  if (changed !== 'project.json') refuse('the pending owner change modified more than the owner marker')
  await verifyTransferredEvidence(repo, snapshot, manifest)

  const currentLocalOwner = await readLocalWriter(repo).catch(error => {
    throw new Error('corrupt_local_writer_identity: ' + messageOf(error), { cause: error })
  })
  if (currentLocalOwner !== null && currentLocalOwner !== record.newOwner && currentLocalOwner !== record.previousLocalOwner) {
    throw new Error('handover_owner_conflict: this clone already holds a different writer identity')
  }
  if (currentLocalOwner !== record.newOwner) {
    try {
      await writeLocalOwner(repo, record.newOwner)
    } catch (error) {
      throw new Error('handover_failed: the pending owner identity could not be written; the pending record is retained: ' + messageOf(error), { cause: error })
    }
  }
  const accepted: HandoverRecord = { ...record, state: 'accepted' }
  try {
    await writeHandoverRecord(repo, accepted)
  } catch (error) {
    throw new Error('handover_failed: ownership is active but the accepted handover record could not be written; re-run accept to finalize: ' + messageOf(error), { cause: error })
  }
  return receiptFor(accepted, uncertain)
}

/**
 * Accept a frozen final ledger. Validation covers the commit existence, the authoritative ref, the
 * full history, the complete tree, the owner marker and the exact operation / unknown-operation set.
 * A matching pending owner change is resumed instead of being refused. Partial or unknown manifests
 * keep the clone read-only.
 */
export async function acceptHandover(repo: RepositoryIdentity, manifest: HandoverManifest): Promise<HandoverReceipt> {
  if (manifest === null || typeof manifest !== 'object') throw new Error('invalid_request: handover manifest must be an object')
  if (manifest.schemaVersion !== 1 && manifest.schemaVersion !== 2) refuse('unsupported handover manifest schema')
  if (!oidSchema.safeParse(manifest.finalTip).success || typeof manifest.owner !== 'string') refuse('manifest does not declare a final tip and owner')
  if (!Array.isArray(manifest.history) || !Array.isArray(manifest.requiredArtifacts) || !Array.isArray(manifest.operations) || !Array.isArray(manifest.uncertainOperations)) {
    refuse('manifest is missing the history, artifacts, operations or unknown-operation set')
  }

  const commit = await runGit(repo.worktree, ['cat-file', '-e', manifest.finalTip + '^{commit}'])
  if (commit.status !== 0) refuse('the manifest final tip is not present in this clone')

  const pending = await readHandoverRecord(repo)
  if (pending !== null && pending.state === 'pending') {
    if (pending.finalTip !== manifest.finalTip || pending.previousOwner !== manifest.owner) {
      refuse('a different handover is pending; run recover before accepting this manifest')
    }
    const current = await refTip(repo, METADATA_REF)
    if (current === pending.handoverTip) return resumePendingHandover(repo, manifest, pending)
    if (current === pending.finalTip) {
      // The CAS never committed; discard the stale intent and accept from the frozen tip.
      await removeHandoverRecord(repo)
    } else {
      refuse('a pending handover exists but the metadata ref is neither its final tip nor its handover tip; run recover')
    }
  }

  const actualTip = await refTip(repo, METADATA_REF)
  if (actualTip === null || actualTip !== manifest.finalTip) {
    refuse('refs/heads/ov-taskflow does not point at the exported final tip; this clone is behind')
  }
  await assertWritableWorktrees(repo)
  const uncertain = await validateManifestAtTip(repo, manifest, manifest.finalTip)

  let snapshot: Awaited<ReturnType<typeof readSnapshot>>
  try {
    snapshot = await readSnapshot(repo)
  } catch (error) {
    refuse('the final tip cannot be read as a complete ledger: ' + messageOf(error))
  }
  if (snapshot.tip !== manifest.finalTip) refuse('the ledger moved while it was being validated')
  const requiredRefs = await verifyTransferredEvidence(repo, snapshot, manifest)

  const currentLocalOwner = await readLocalWriter(repo).catch(error => {
    throw new Error('corrupt_local_writer_identity: ' + messageOf(error), { cause: error })
  })
  if (currentLocalOwner !== null && currentLocalOwner !== manifest.owner) {
    throw new Error('handover_owner_conflict: this clone already holds a different writer identity')
  }

  const newOwner = randomUUID()
  const handoverTip = await createOwnerChangeCommit(repo, manifest.finalTip, snapshot, newOwner)
  const record: HandoverRecord = {
    schemaVersion: 1,
    state: 'pending',
    finalTip: manifest.finalTip,
    previousOwner: manifest.owner,
    previousLocalOwner: currentLocalOwner,
    newOwner,
    handoverTip,
    uncertainOperations: uncertain,
  }
  await writeHandoverRecord(repo, record)

  try {
    await assertWritableWorktrees(repo)
  } catch (error) {
    await removeHandoverRecord(repo)
    throw error
  }
  const moved = await moveMetadataRef(repo, handoverTip, manifest.finalTip, requiredRefs)
  if (!moved) {
    await removeHandoverRecord(repo)
    refuse('the metadata ref moved while accepting; retry with a fresh manifest')
  }

  try {
    // Prove the new commit is readable by the same rules the store enforces before claiming it.
    await GitProjectStore.open(repo)
  } catch (error) {
    const restored = await moveMetadataRef(repo, manifest.finalTip, handoverTip)
    if (restored) await removeHandoverRecord(repo)
    throw new Error('handover_failed: the owner change did not produce a valid ledger: ' + messageOf(error) + (restored ? '; the ref was restored' : '; the pending handover was retained'), { cause: error })
  }
  try {
    await writeLocalOwner(repo, newOwner)
  } catch (error) {
    const restored = await moveMetadataRef(repo, manifest.finalTip, handoverTip)
    if (restored) await removeHandoverRecord(repo)
    throw new Error('handover_failed: the local owner identity could not be written: ' + messageOf(error) + (restored ? '; the ref was restored' : '; the pending handover was retained'), { cause: error })
  }
  const accepted: HandoverRecord = { ...record, state: 'accepted' }
  try {
    await writeHandoverRecord(repo, accepted)
  } catch (error) {
    throw new Error('handover_failed: ownership is active but the accepted handover record could not be written; re-run accept to finalize: ' + messageOf(error), { cause: error })
  }
  return receiptFor(accepted, uncertain)
}

/**
 * Read-only handover readiness. It never writes an owner identity. A matching pending owner change
 * is reported as handover_pending with both tips so the caller can resume acceptance.
 */
export async function recoverHandover(repo: RepositoryIdentity): Promise<RecoveryReceipt> {
  const tip = await refTip(repo, METADATA_REF)
  let record: HandoverRecord | null
  try {
    record = await readHandoverRecord(repo)
  } catch (error) {
    return { status: 'needs_reconciliation', message: 'the local handover record cannot be read: ' + messageOf(error), readOnly: true, owner: null, uncertainOperations: [], finalTip: tip, handoverTip: null }
  }

  if (record !== null && record.state === 'pending') {
    let writer: string | null = null
    if (tip !== null) {
      try { writer = await readLocalWriter(repo) } catch { writer = null }
    }
    const ownerWritten = tip === record.handoverTip && writer === record.newOwner
    const message = tip === record.handoverTip
      ? ownerWritten
        ? 'pending handover: the owner change is active; re-run transfer --accept to finalize the accepted record'
        : 'pending handover: the owner change is committed but the local owner identity is not written; re-run transfer --accept with the matching manifest'
      : tip === record.finalTip
        ? 'pending handover: the owner change was not published; re-run transfer --accept with the matching manifest'
        : 'pending handover: the metadata ref moved away from the recorded tips; reconcile before writing'
    return { status: 'handover_pending', message, readOnly: !ownerWritten, owner: writer, uncertainOperations: record.uncertainOperations, finalTip: record.finalTip, handoverTip: record.handoverTip }
  }

  if (tip === null) {
    return { status: 'needs_init', message: 'no refs/heads/ov-taskflow ledger exists in this clone', readOnly: true, owner: null, uncertainOperations: [], finalTip: null, handoverTip: null }
  }
  let snapshot: Awaited<ReturnType<typeof readSnapshot>>
  try {
    snapshot = await readSnapshot(repo)
  } catch (error) {
    return { status: 'final_ledger_required', message: 'the metadata ledger cannot be read; a final ledger handover is required: ' + messageOf(error), readOnly: true, owner: null, uncertainOperations: [], finalTip: tip, handoverTip: null }
  }
  const uncertain = uncertainOperations(snapshot.operations)
  let writer: string | null
  try {
    writer = await readLocalWriter(repo)
  } catch (error) {
    return { status: 'final_ledger_required', message: 'the local writer identity is invalid; a final ledger handover is required: ' + messageOf(error), readOnly: true, owner: null, uncertainOperations: uncertain, finalTip: tip, handoverTip: null }
  }
  if (writer === null || writer !== snapshot.project.writerId) {
    return { status: 'final_ledger_required', message: 'this clone has no accepted writer handover; import the final ledger manifest and accept it', readOnly: true, owner: null, uncertainOperations: uncertain, finalTip: tip, handoverTip: null }
  }
  if (uncertain.length > 0) {
    return { status: 'needs_reconciliation', message: uncertain.length + ' non-terminal or uncertain operation(s) must be reconciled before normal progress', readOnly: false, owner: writer, uncertainOperations: uncertain, finalTip: tip, handoverTip: null }
  }
  return { status: 'ready', message: 'the final ledger and the accepted writer identity are present', readOnly: false, owner: writer, uncertainOperations: [], finalTip: tip, handoverTip: null }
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
export async function rollbackHandover(repo: RepositoryIdentity, receiptInput?: HandoverReceipt): Promise<RollbackReceipt> {
  let receipt = receiptInput
  if (receipt === undefined) {
    const record = await readHandoverRecord(repo)
    if (record === null || record.state !== 'accepted') throw new Error('invalid_request: rollback requires an accepted handover receipt or record')
    receipt = receiptFor(record, record.uncertainOperations)
  }
  if (receipt === null || typeof receipt !== 'object' || receipt.status !== 'accepted') {
    throw new Error('invalid_request: rollback requires an accepted handover receipt')
  }
  const current = await refTip(repo, METADATA_REF)
  if (current !== receipt.handoverTip) throw new Error('handover_tip_moved: the metadata ref no longer points at the accepted owner change')
  await assertWritableWorktrees(repo)
  const writer = await readLocalWriter(repo).catch(error => {
    throw new Error('corrupt_local_writer_identity: ' + messageOf(error), { cause: error })
  })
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

  const reset = await moveMetadataRef(repo, receipt.finalTip, receipt.handoverTip)
  if (!reset) throw new Error('handover_tip_moved: the metadata ref moved during rollback')
  const previousLocalOwner = receipt.previousLocalOwner ?? null
  if (previousLocalOwner === null) await rm(ownerPath(repo), { force: true })
  else await writeLocalOwner(repo, previousLocalOwner)
  await removeHandoverRecord(repo)
  return {
    status: 'rolled_back',
    message: 'only local ownership was rolled back; no external platform effect was claimed as undone',
    externalEffects: [],
    readOnly: previousLocalOwner === null,
  }
}
