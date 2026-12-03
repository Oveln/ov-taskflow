#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const npm = [
  join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  resolve(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ...[2, 3, 4, 5].map(level => resolve(dirname(process.execPath), ...Array(level).fill('..'), 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')),
  ...Object.entries(process.env).filter(([name, value]) => name === 'npm_execpath' && value?.endsWith('npm-cli.js')).map(([, value]) => value),
].find(path => path && existsSync(path))
if (!npm) throw new Error('npm CLI is required for the isolated production install check')

const temporary = await realpath(await mkdtemp(join(tmpdir(), 'taskflow-package-')))
const environment = { ...process.env, GIT_AUTHOR_NAME: 'Taskflow Package Test', GIT_AUTHOR_EMAIL: 'package@example.invalid', GIT_COMMITTER_NAME: 'Taskflow Package Test', GIT_COMMITTER_EMAIL: 'package@example.invalid', GIT_TERMINAL_PROMPT: '0' }
delete environment.OV_TASKFLOW_CAPABILITY
function run(executable, argv, cwd) {
  const result = spawnSync(executable, argv, { cwd, env: environment, encoding: 'utf8', windowsHide: true, timeout: 180_000, maxBuffer: 4 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('package check command failed\n' + result.stdout + '\n' + result.stderr)
  return result.stdout.trim()
}
async function runClient(argv, cwd) {
  const result = await promisify(execFile)(process.execPath, argv, { cwd, env: environment, encoding: 'utf8', windowsHide: true, timeout: 180_000, maxBuffer: 4 * 1024 * 1024 })
  return result.stdout.trim()
}
async function packageReference(packageRoot, directory, target) {
  const resolved = await realpath(resolve(directory, target))
  const rel = relative(packageRoot, resolved)
  assert.ok(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')), 'reference escapes installed package')
}

let service
try {
  run(process.execPath, [join(root, 'scripts', 'build.mjs')], root)
  const packed = JSON.parse(run(process.execPath, [npm, 'pack', '--json', '--ignore-scripts', '--pack-destination', temporary], root))[0]
  assert.ok(packed.files.some(file => file.path === 'dist/web/main.js'))
  assert.equal(packed.files.some(file => /^(src|test|node_modules)\//.test(file.path)), false)
  const consumer = join(temporary, 'consumer')
  await mkdir(consumer)
  await writeFile(join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  run(process.execPath, [npm, 'install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org', join(temporary, packed.filename)], consumer)
  const installed = join(consumer, 'node_modules', 'ov-taskflow-service')
  const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'))
  assert.equal(existsSync(join(installed, 'src')), false)
  assert.equal(existsSync(join(consumer, 'node_modules', 'typescript')), false)
  assert.equal(existsSync(join(consumer, 'node_modules', '@playwright', 'test')), false)
  const skills = join(installed, 'skills')
  for (const role of ['coordinator', 'design', 'implement', 'review']) {
    const directory = join(skills, 'taskflow-' + role)
    const body = await readFile(join(directory, 'SKILL.md'), 'utf8')
    assert.match(body, new RegExp('name: taskflow-' + role + '\\n'))
    for (const [, target] of body.matchAll(/\]\(([^)]+)\)/g)) await packageReference(installed, directory, target)
    const references = join(directory, 'references')
    const catalog = JSON.parse(await readFile(join(references, 'tools.json'), 'utf8'))
    for (const tool of catalog.tools) await packageReference(installed, references, tool.inputRef)
    await packageReference(installed, references, catalog.outputSchemaRef)
  }
  const bin = resolve(installed, manifest.bin['ov-taskflow'])
  assert.match(run(process.execPath, [bin, 'doctor'], consumer), /supported/)
  const setup = JSON.parse(run(process.execPath, [bin, 'setup', '--repo', consumer], consumer))
  assert.equal(setup.entrySkill, 'taskflow')
  assert.equal(setup.skills.length, 5)
  const entry = join(setup.skillsDir, 'taskflow')
  const entryBody = await readFile(join(entry, 'SKILL.md'), 'utf8')
  for (const [, target] of entryBody.matchAll(/\]\(([^)]+)\)/g)) await packageReference(setup.skillsDir, entry, target)
  assert.equal(JSON.parse(run(process.execPath, [bin, 'setup', '--repo', consumer], consumer)).installedFiles, 0)
  assert.equal(setup.mcpConfig.mcpServers.taskflow.args[0], bin)
  const repo = join(temporary, 'fixture-repo')
  await mkdir(repo)
  run('git', ['init', '--initial-branch=main'], repo)
  await writeFile(join(repo, 'README.md'), 'Temporary package smoke fixture\n')
  run('git', ['add', 'README.md'], repo)
  run('git', ['commit', '-m', 'initialize package fixture'], repo)
  run(process.execPath, [bin, 'init', '--backend', 'local', '--repo', repo], consumer)
  const { locateRepository } = await import(pathToFileURL(join(installed, 'dist', 'src', 'infrastructure', 'git', 'repository.js')).href)
  const { startService } = await import(pathToFileURL(join(installed, 'dist', 'src', 'server', 'lifecycle.js')).href)
  service = await startService({ repository: await locateRepository(repo) })
  const sdkProbe = join(consumer, 'sdk-probe.mjs')
  await writeFile(sdkProbe, "import { connectTaskflow } from 'ov-taskflow-service/client'\nconst client = await connectTaskflow(process.argv[2])\nconsole.log((await client.identity()).role)\n")
  assert.equal(await runClient([sdkProbe, repo], consumer), 'coordinator')
  const http = new Client({ name: 'packed-http-smoke', version: '1.0.0' })
  const stdio = new Client({ name: 'packed-stdio-smoke', version: '1.0.0' })
  try {
    await http.connect(new StreamableHTTPClientTransport(new URL(service.origin + '/mcp'), { authProvider: { token: async () => service.controlToken } }))
    await stdio.connect(new StdioClientTransport({ command: process.execPath, args: [bin, 'mcp', '--repo', repo], env: Object.fromEntries(Object.entries(environment).filter(([, value]) => value !== undefined)), cwd: consumer, stderr: 'inherit' }))
    assert.deepEqual((await http.listTools()).tools, (await stdio.listTools()).tools)
    const created = await http.callTool({ name: 'taskflow_task_create', arguments: { requestId: 'packed-create', expectedVersion: null, command: { title: 'Packaged task', body: '', target: null, acceptance: null, policy: null } } })
    assert.equal(created.isError, false)
    const tasks = await stdio.callTool({ name: 'taskflow_tasks', arguments: { cursor: null, limit: 1 } })
    assert.equal(tasks.structuredContent.result.data.items.length, 1)
    const url = await runClient([bin, 'web', '--repo', repo], consumer)
    const ticket = new URLSearchParams(new URL(url).hash.slice(1)).get('ticket')
    assert.ok(ticket)
    assert.equal(url.includes(service.controlToken), false)
    const session = await fetch(service.origin + '/browser-session', { method: 'POST', headers: { Origin: service.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }) })
    assert.equal(session.status, 200)
    const cookie = session.headers.get('set-cookie').split(';')[0]
    const query = '/api?query=' + encodeURIComponent(JSON.stringify({ kind: 'tasks', cursor: null, limit: 1 }))
    assert.equal((await fetch(service.origin + query, { headers: { Cookie: cookie } })).status, 200)
    assert.equal((await fetch(service.origin + '/commands', { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' })).status, 403)
    for (const path of ['/', '/assets/main.js', '/assets/styles.css']) assert.equal((await fetch(service.origin + path)).status, 200)
    assert.equal(JSON.parse(await runClient([bin, 'status', '--task', '1', '--repo', repo], consumer)).ok, true)
  } finally { await stdio.close(); await http.close() }
  await service.stop(); service = undefined
  const dependencies = await readdir(join(consumer, 'node_modules'))
  console.log(JSON.stringify({ ok: true, node: process.version, package: manifest.name, version: manifest.version, files: packed.files.length, productionInstall: true, sourceTreePresent: false, skills: 5, setup: true, http: true, stdio: true, web: true, browserWriteDenied: true, installedTopLevelDependencies: dependencies.filter(name => name !== '.bin' && name !== '.package-lock.json').sort() }))
} finally {
  if (service) await service.stop()
  await rm(temporary, { recursive: true, force: true })
}
