import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [archivePath, outputPath] = process.argv.slice(2)
if (!archivePath || !outputPath) throw new Error('usage: node scripts/verify-installed-handover.mjs <package.tgz> <receipt.json>')
const archive = resolve(archivePath), output = resolve(outputPath)
const root = mkdtempSync(join(tmpdir(), 'taskflow-evidence-transfer-'))
const source = join(root, 'source'), receiver = join(root, 'receiver')
const directory = dirname(process.execPath)
const npm = [join(directory, 'node_modules/npm/bin/npm-cli.js'), resolve(directory, '../lib/node_modules/npm/bin/npm-cli.js')]
  .find(candidate => existsSync(candidate))
if (!npm) throw new Error('npm CLI is required to install the candidate tarball')
const env = {
  ...process.env, GIT_AUTHOR_NAME: 'Taskflow', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Taskflow', GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GIT_TERMINAL_PROMPT: '0',
}
function run(command, args, expected) {
  const result = spawnSync(command, args, { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 120_000 })
  if (result.error) throw result.error
  if (expected) {
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, expected)
  } else {
    assert.equal(result.status, 0, result.stderr)
  }
  return result.stdout.trim()
}
function git(cwd, ...args) { return run('git', ['-C', cwd, ...args]) }
function probe(cwd, ...args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 120_000 })
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() }
}
run(process.execPath, [npm, 'install', '--prefix', root, '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts', archive])
const pkg = join(root, 'node_modules', 'ov-taskflow-service', 'dist', 'src')
const bin = join(pkg, 'cli', 'main.js')
const [{ GitProjectStore }, { locateRepository }] = await Promise.all([
  import(pathToFileURL(join(pkg, 'infrastructure/git/store.js'))),
  import(pathToFileURL(join(pkg, 'infrastructure/git/repository.js'))),
])
const cli = (repo, ...args) => run(process.execPath, [bin, ...args, '--repo', repo])
run('git', ['init', '--initial-branch=main', source])
writeFileSync(join(source, 'README.md'), 'Synthetic fixture\n')
git(source, 'add', 'README.md')
git(source, '-c', 'commit.gpgSign=false', 'commit', '-m', 'fixture')
const base = git(source, 'rev-parse', 'HEAD')
const initOutput = cli(source, 'init', '--backend', 'local')
const taskOutput = cli(source, 'task', 'create', '--title', 'Portable evidence')
if (process.platform === 'win32') console.error('handover-diagnostic init', initOutput)
if (process.platform === 'win32') console.error('handover-diagnostic task', taskOutput)
run('git', ['clone', '--no-local', source, receiver])

git(source, 'switch', '-c', 'delivery')
writeFileSync(join(source, 'delivery.txt'), 'Only present in the source delivery\n')
git(source, 'add', 'delivery.txt')
git(source, '-c', 'commit.gpgSign=false', 'commit', '-m', 'delivery')
const head = git(source, 'rev-parse', 'HEAD')
const content = 'Verified acceptance from the original working tree\n'
const sha256 = createHash('sha256').update(content).digest('hex')
const sourceId = await locateRepository(source)
const sourceArtifactDir = join(sourceId.commonDir, 'ov-taskflow', 'artifacts')
mkdirSync(sourceArtifactDir, { recursive: true })
writeFileSync(join(sourceArtifactDir, sha256), content)
if (process.platform === 'win32') console.error('handover-diagnostic refs', JSON.stringify({
  source, sourceId,
  refs: probe(source, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'),
  verify: probe(source, 'rev-parse', '--verify', '--quiet', 'refs/heads/ov-taskflow'),
  top: probe(source, 'rev-parse', '--show-toplevel'),
  common: probe(source, 'rev-parse', '--git-common-dir'),
  loose: existsSync(join(source, '.git', 'refs', 'heads', 'ov-taskflow')),
  packed: existsSync(join(source, '.git', 'packed-refs')),
}))
const store = await GitProjectStore.open(sourceId)
const current = await store.read()
await store.transact(current.tip, draft => {
  const task = draft.localTasks['1']
  const workflow = draft.workflows[task.taskKey]
  const stamp = { ...workflow.stamp, head, revisionId: 'fixture-delivery' }
  workflow.deliveries['fixture-delivery'] = {
    revisionId: 'fixture-delivery', taskKey: task.taskKey, branch: 'delivery', head, baseOid: base,
    targetRef: task.target.targetRef, requirementVersions: { requirementsVersion: stamp.requirementsVersion, feedbackVersion: stamp.feedbackVersion, designHash: stamp.designHash },
    fixes: [], submittedAt: new Date().toISOString(), stamp,
  }
  workflow.artifacts['fixture-evidence'] = {
    artifactId: 'fixture-evidence', taskKey: task.taskKey, storageRef: 'sha256/' + sha256,
    hash: sha256, bytes: Buffer.byteLength(content), mediaType: 'text/plain', createdAt: new Date().toISOString(),
  }
})
git(source, 'switch', 'main')
const manifest = join(root, 'handover.json')
cli(source, 'transfer', '--export', '--out', manifest)
git(receiver, 'fetch', source, 'refs/heads/ov-taskflow:refs/heads/ov-taskflow')
run('git', ['-C', receiver, 'cat-file', '-e', head + '^{commit}'], /not a valid object/i)
const accept = [bin, 'transfer', '--accept', manifest, '--repo', receiver]
run(process.execPath, accept, /final_ledger_required.*protected code ref/)
const receiverId = await locateRepository(receiver)
const receiverOwner = join(receiverId.commonDir, 'ov-taskflow', 'owner.json')
assert.equal(existsSync(receiverOwner), false)
git(receiver, 'fetch', source, 'refs/ov-taskflow/*:refs/ov-taskflow/*')
assert.equal(git(receiver, 'show', head + ':delivery.txt'), 'Only present in the source delivery')
run(process.execPath, accept, /final_ledger_required.*acceptance artifact/)
assert.equal(existsSync(receiverOwner), false)
const receiverArtifactDir = join(receiverId.commonDir, 'ov-taskflow', 'artifacts')
mkdirSync(receiverArtifactDir, { recursive: true })
writeFileSync(join(receiverArtifactDir, sha256), 'x'.repeat(Buffer.byteLength(content)))
run(process.execPath, accept, /final_ledger_required.*artifact digest differs/)
assert.equal(existsSync(receiverOwner), false)
writeFileSync(join(receiverArtifactDir, sha256), content)
assert.equal(JSON.parse(run(process.execPath, accept)).status, 'accepted')
cli(receiver, 'task', 'create', '--title', 'Receiver write')
const receipt = {
  fixture: root, node: process.version, git: git(source, '--version'),
  archiveSha256: createHash('sha256').update(readFileSync(archive)).digest('hex'),
  head, genuinelyMissingCommitRefused: true, missingArtifactRefused: true,
  corruptedArtifactRefused: true, receiverWrite: true,
}
writeFileSync(output, JSON.stringify(receipt, null, 2) + '\n')
console.log(JSON.stringify(receipt))
