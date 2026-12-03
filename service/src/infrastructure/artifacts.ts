import { createHash } from 'node:crypto'
import { reject } from '../domain/review.ts'
import { lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { Artifact } from '../contracts/model.ts'

export interface ArtifactPresence {
  available: boolean
  integrityVerified: false
  reason: string | null
}

/** Query only local readability and metadata. Acceptance separately verifies the complete hash. */
export async function readArtifactPresence(commonDir: string, artifact: Artifact): Promise<ArtifactPresence> {
  const missing = (reason: string): ArtifactPresence => ({ available: false, integrityVerified: false, reason })
  if (artifact.storageRef !== 'sha256/' + artifact.hash) return missing('unsupported local storage reference')
  const root = join(commonDir, 'ov-taskflow', 'artifacts'), path = join(root, artifact.hash)
  try {
    if (await realpath(root) !== root || await realpath(path) !== path || !(await lstat(path)).isFile()) return missing('artifact path is redirected or is not a regular file')
    const file = await open(path, 'r')
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size !== artifact.bytes) return missing('artifact byte count differs')
      return { available: true, integrityVerified: false, reason: null }
    } finally { await file.close() }
  } catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'EACCES', 'EPERM'].includes(String(error.code))) return missing('artifact is missing or unreadable in the local store')
    throw error
  }
}

export async function verifyArtifact(commonDir: string, artifact: Artifact): Promise<void> {
  const root = join(commonDir, 'ov-taskflow', 'artifacts')
  const path = join(root, artifact.hash)
  if (artifact.storageRef !== 'sha256/' + artifact.hash) reject('invalid_request', 'acceptance artifacts must use their sha256 storage reference')
  try {
    if (await realpath(root) !== root || await realpath(path) !== path || !(await lstat(path)).isFile()) {
      reject('invalid_request', 'acceptance artifact path is redirected or is not a regular file')
    }
    const file = await open(path, 'r')
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size !== artifact.bytes) reject('invalid_request', 'acceptance artifact byte count differs')
      const content = createHash('sha256')
      let bytes = 0
      for await (const chunk of file.createReadStream({ autoClose: false })) {
        bytes += chunk.length
        if (bytes > artifact.bytes) reject('invalid_request', 'acceptance artifact grew during verification')
        content.update(chunk)
      }
      if (bytes !== artifact.bytes || content.digest('hex') !== artifact.hash) reject('invalid_request', 'acceptance artifact digest differs')
    } finally {
      await file.close()
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') reject('not_found', 'acceptance artifact is missing from the local repository store')
    throw error
  }
}
