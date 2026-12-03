import { createHash, randomBytes } from 'node:crypto'
import { chmod, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'

import type { Clock, IdSource, SecretSource } from '../contracts/commands.ts'
import type { ActorContext, AssignmentScope } from '../contracts/model.ts'
import { actorContextSchema, assignmentScopeSchema } from '../contracts/model.ts'
import { reject } from '../domain/review.ts'
import { assertPrivateFile, ensurePrivateDirectory } from './permissions.ts'

/**
 * A local capability is a bearer credential for exactly one assignment version. Only a hash is
 * persisted, in a 0o600 file inside a 0o700 directory; the raw secret is returned exactly once
 * from issue() so the caller can hand it only to the target role.
 */
export interface CapabilitySecret {
  capabilityId: string
  secret: string
  scope: AssignmentScope
  issuedAt: string
  expiresAt: string | null
}

export interface CapabilityStoreOptions {
  directory: string
  /** The authoritative project root whose write principals define the local trust boundary. */
  trustedRoot?: string
  clock: Clock
  ids: IdSource
  secrets: SecretSource
}

/** Live project facts a capability must still belong to (old-owner tokens die on handover). */
export interface CapabilityVerifyContext {
  projectId: string
  writerId: string
}

const recordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  capabilityId: z.string().min(1),
  secretHash: z.string().regex(/^[0-9a-f]{64}$/),
  scope: assignmentScopeSchema,
  status: z.enum(['active', 'revoked']),
  issuedAt: z.string().min(1),
  expiresAt: z.string().min(1).nullable(),
  revokedAt: z.string().min(1).nullable(),
})
type CapabilityRecord = z.infer<typeof recordSchema>

const FILE_MODE = 0o600

function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

function isCode(error: unknown, value: string): boolean {
  return error instanceof Error && 'code' in error && error.code === value
}

/** Composition helper: the shipped service injects real entropy at its process boundary. */
export function systemSecretSource(): SecretSource {
  return { nextSecret: () => randomBytes(32).toString('hex') }
}

export class CapabilityStore {
  private readonly assignmentIssues = new Map<string, Promise<CapabilitySecret | null>>()
  private readonly directory: string
  private readonly trustedRoot: string | undefined
  private readonly clock: Clock
  private readonly ids: IdSource
  private readonly secrets: SecretSource

  constructor(options: CapabilityStoreOptions) {
    this.directory = options.directory
    this.trustedRoot = options.trustedRoot
    this.clock = options.clock
    this.ids = options.ids
    this.secrets = options.secrets
  }

  private path(hash: string): string {
    return join(this.directory, hash + '.json')
  }

  private async restrict(path: string): Promise<void> {
    // Windows has no POSIX mode bits; the file is still created inside a private directory.
    if (process.platform !== 'win32') await chmod(path, FILE_MODE)
  }

  private async readRecord(hash: string): Promise<CapabilityRecord | undefined> {
    let raw: string
    try {
      raw = await readFile(this.path(hash), 'utf8')
    } catch (error) {
      if (isCode(error, 'ENOENT')) return undefined
      throw error
    }
    // A writable-by-others credential file can never authenticate, regardless of its contents.
    assertPrivateFile(this.path(hash), { trustedRoot: this.trustedRoot })
    try {
      return recordSchema.parse(JSON.parse(raw))
    } catch {
      // A corrupt credential file can never authenticate; callers see the same refusal.
      return undefined
    }
  }

  private async writeRecord(record: CapabilityRecord): Promise<void> {
    ensurePrivateDirectory(this.directory, { trustedRoot: this.trustedRoot })
    const path = this.path(record.secretHash)
    let handle
    try {
      handle = await open(path, 'wx', FILE_MODE)
    } catch (error) {
      if (isCode(error, 'EEXIST')) reject('invalid_config', 'secret source repeated a capability value; refusing to overwrite a credential')
      throw error
    }
    try {
      await handle.writeFile(JSON.stringify(record))
    } finally {
      await handle.close()
    }
    await this.restrict(path)
    assertPrivateFile(path, { trustedRoot: this.trustedRoot })
  }

  private async rewrite(record: CapabilityRecord): Promise<void> {
    ensurePrivateDirectory(this.directory, { trustedRoot: this.trustedRoot })
    assertPrivateFile(this.path(record.secretHash), { trustedRoot: this.trustedRoot })
    const path = this.path(record.secretHash)
    const temporary = path + '.' + randomBytes(16).toString('hex') + '.next'
    const handle = await open(temporary, 'wx', FILE_MODE)
    try {
      await handle.writeFile(JSON.stringify(record))
    } finally {
      await handle.close()
    }
    await this.restrict(temporary)
    try {
      for (let retry = 0; ; retry++) {
        try { await rename(temporary, path); break }
        catch (error) {
          // Windows file sharing can temporarily block replacement while another reader closes.
          if (process.platform !== 'win32' || retry >= 3 || !['EPERM', 'EBUSY', 'EACCES'].some(code => isCode(error, code))) throw error
          await wait(40 * (retry + 1))
          ensurePrivateDirectory(this.directory, { trustedRoot: this.trustedRoot })
          assertPrivateFile(path, { trustedRoot: this.trustedRoot })
          assertPrivateFile(temporary, { trustedRoot: this.trustedRoot })
        }
      }
    } finally {
      await rm(temporary, { force: true })
    }
    await this.restrict(path)
    assertPrivateFile(path, { trustedRoot: this.trustedRoot })
  }

  /** Issue one credential. The returned secret is the only raw copy; only its hash is persisted. */
  async issue(scopeInput: AssignmentScope): Promise<CapabilitySecret> {
    const scope = assignmentScopeSchema.parse(scopeInput)
    const now = this.clock.now()
    if (scope.expiresAt !== null && Date.parse(scope.expiresAt) <= Date.parse(now)) reject('invalid_request', 'capability expiry must be in the future')
    const secret = this.secrets.nextSecret()
    if (typeof secret !== 'string' || secret.length < 32) reject('invalid_config', 'secret source must produce at least 32 characters')
    const capabilityId = this.ids.next('capability')
    const record: CapabilityRecord = {
      schemaVersion: 1,
      capabilityId,
      secretHash: hashSecret(secret),
      scope,
      status: 'active',
      issuedAt: now,
      expiresAt: scope.expiresAt,
      revokedAt: null,
    }
    await this.writeRecord(record)
    return { capabilityId, secret, scope, issuedAt: now, expiresAt: scope.expiresAt }
  }

  /** The single service writer serializes credential issuance for each assignment. */
  async issueForAssignment(scopeInput: AssignmentScope): Promise<CapabilitySecret | null> {
    const scope = assignmentScopeSchema.parse(scopeInput)
    const key = hashSecret(JSON.stringify([scope.projectId, scope.writerId, scope.assignmentId]))
    const pending = this.assignmentIssues.get(key)
    if (pending) { await pending; return null }
    const issuing = (async () => {
      const existing = (await this.records()).filter(record => record.scope.assignmentId === scope.assignmentId && record.scope.projectId === scope.projectId && record.scope.writerId === scope.writerId)
      if (existing.some(record => record.status === 'revoked')) reject('continuation_unavailable', 'assignment credential was revoked; explicit reassignment is required')
      if (existing.length > 0) return null
      return this.issue(scope)
    })()
    this.assignmentIssues.set(key, issuing)
    try { return await issuing }
    finally { if (this.assignmentIssues.get(key) === issuing) this.assignmentIssues.delete(key) }
  }

  /** Verify a bearer token and derive the actor context exclusively from the persisted scope. */
  async verify(secret: string, context?: CapabilityVerifyContext): Promise<ActorContext> {
    if (typeof secret !== 'string' || secret.length < 32) reject('authorization_required', 'capability is not recognized')
    ensurePrivateDirectory(this.directory, { trustedRoot: this.trustedRoot })
    const hash = hashSecret(secret)
    const record = await this.readRecord(hash)
    if (!record || record.secretHash !== hash || record.status !== 'active') reject('authorization_required', 'capability is not recognized')
    const now = this.clock.now()
    if (record.expiresAt !== null && Date.parse(record.expiresAt) <= Date.parse(now)) reject('authorization_required', 'capability has expired')
    if (context !== undefined && (record.scope.projectId !== context.projectId || record.scope.writerId !== context.writerId)) {
      reject('authorization_required', 'capability belongs to a different project or previous writer')
    }
    return actorContextSchema.parse({
      principalId: record.scope.principalId,
      role: record.scope.role,
      assignmentId: record.scope.assignmentId,
      scopes: ['project:' + record.scope.projectId, 'task:' + record.scope.taskId],
      evidenceLevel: record.scope.evidenceLevel,
      sessionRef: record.scope.sessionRef,
    })
  }

  async hasActiveForAssignment(assignmentId: string, context?: CapabilityVerifyContext): Promise<boolean> {
    return (await this.activeRecords()).some(record => record.scope.assignmentId === assignmentId && (context === undefined || record.scope.projectId === context.projectId && record.scope.writerId === context.writerId))
  }

  /** Explicit revocation is local; a revoked token can never be re-issued by retrying prepare. */
  async revokeAssignment(assignmentId: string): Promise<number> {
    return this.revokeWhere((record) => record.scope.assignmentId === assignmentId)
  }

  /** Called when ownership moves; every token of the previous writer is invalid immediately. */
  async revokeWriter(writerId: string): Promise<number> {
    return this.revokeWhere((record) => record.scope.writerId === writerId)
  }

  private async activeRecords(): Promise<CapabilityRecord[]> {
    return (await this.records()).filter(record => record.status === 'active')
  }

  private async records(): Promise<CapabilityRecord[]> {
    ensurePrivateDirectory(this.directory, { trustedRoot: this.trustedRoot })
    let names: string[]
    try {
      names = await readdir(this.directory)
    } catch (error) {
      if (isCode(error, 'ENOENT')) return []
      throw error
    }
    const records: CapabilityRecord[] = []
    for (const name of names.filter((item) => item.endsWith('.json')).sort()) {
      const record = await this.readRecord(name.slice(0, -'.json'.length))
      if (record) records.push(record)
    }
    return records
  }

  private async revokeWhere(predicate: (record: CapabilityRecord) => boolean): Promise<number> {
    let revoked = 0
    for (const record of await this.activeRecords()) {
      if (!predicate(record)) continue
      await this.rewrite({ ...record, status: 'revoked', revokedAt: this.clock.now() })
      revoked += 1
    }
    return revoked
  }
}
