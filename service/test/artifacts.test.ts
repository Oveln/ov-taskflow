import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readArtifactPresence } from '../src/infrastructure/artifacts.ts'

test('artifact_queries_report_missing_and_readable_files_without_claiming_hash_verification', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'taskflow-artifact-query-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const content = 'evidence', hash = createHash('sha256').update(content).digest('hex')
  const artifact = { artifactId: 'artifact', taskKey: 'task', mediaType: 'text/plain', storageRef: 'sha256/' + hash, hash, bytes: content.length, createdAt: '2026-12-02T00:00:00Z' }
  assert.equal((await readArtifactPresence(root, artifact)).available, false)
  const path = join(root, 'ov-taskflow', 'artifacts')
  await mkdir(path, { recursive: true })
  await writeFile(join(path, hash), content)
  assert.deepEqual(await readArtifactPresence(root, artifact), { available: true, integrityVerified: false, reason: null })
  await writeFile(join(path, hash), 'changed!')
  assert.deepEqual(await readArtifactPresence(root, artifact), { available: true, integrityVerified: false, reason: null })
  await writeFile(join(path, hash), 'changed and longer')
  assert.equal((await readArtifactPresence(root, artifact)).available, false)
  assert.equal((await readArtifactPresence(root, { ...artifact, storageRef: '../outside' })).available, false)
})
