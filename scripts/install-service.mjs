#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Source-checkout entry point. Published tarballs install with npm, without this script.
const source = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'service')
const options = {}
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index], value = process.argv[index + 1]
  if (!['--repo', '--prefix', '--skills-dir'].includes(key) || !value || value.startsWith('--') || Object.hasOwn(options, key)) {
    throw new Error('Usage: node scripts/install-service.mjs [--repo <project>] [--prefix <npm-prefix>] [--skills-dir <directory>]')
  }
  options[key] = resolve(value)
}
if (![24, 26].includes(Number(process.versions.node.split('.')[0]))) throw new Error('Node 24 or 26 is required')
const npm = [
  join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  resolve(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  process.env.npm_execpath,
].find(path => path?.endsWith('npm-cli.js') && existsSync(path))
if (!npm) throw new Error('A Node installation including npm is required')
const environment = { ...process.env, PATH: dirname(process.execPath) + delimiter + process.env.PATH, CI: 'true' }
const temporary = await mkdtemp(join(tmpdir(), 'taskflow-install-'))
const root = join(temporary, 'build')
function run(argv, capture = false) {
  const result = spawnSync(process.execPath, argv, { cwd: root, env: environment, encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit', windowsHide: true })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('Installation step failed (exit ' + result.status + ')' + (capture ? '\n' + result.stderr : ''))
  return result.stdout?.trim()
}
try {
  // Build in isolation: never reinstall dependencies in the developer's working tree.
  await cp(source, root, { recursive: true, filter: path => path !== join(source, 'node_modules') && path !== join(source, 'dist') })
  run([npm, 'exec', '--yes', '--package=pnpm@11.28.5', '--', 'pnpm', 'install', '--frozen-lockfile'])
  run(['scripts/build.mjs'])
  const packed = JSON.parse(run([npm, 'pack', '--json', '--ignore-scripts', '--pack-destination', temporary], true))[0]
  const prefix = options['--prefix'] ? ['--prefix', options['--prefix']] : []
  run([npm, 'install', '--global', ...prefix, '--ignore-scripts', '--no-audit', '--no-fund', join(temporary, packed.filename)])
  const modules = run([npm, 'root', '--global', ...prefix], true)
  const cli = join(modules, 'ov-taskflow-service', 'dist', 'src', 'cli', 'main.js')
  run([cli, 'setup', '--repo', options['--repo'] ?? process.cwd(), ...(options['--skills-dir'] ? ['--skills-dir', options['--skills-dir']] : [])])
  console.log('CLI installed. If ov-taskflow is not on PATH, add the npm global executable directory to PATH, or invoke the CLI entry using Node:')
  console.log('Node executable: ' + process.execPath)
  console.log('CLI entry: ' + cli)
} finally {
  // Only the exact private temporary directory returned by mkdtemp is removed.
  await rm(temporary, { recursive: true, force: true })
}
