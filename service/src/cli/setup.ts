import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SKILLS = ['taskflow', 'taskflow-coordinator', 'taskflow-design', 'taskflow-implement', 'taskflow-review']

async function missing(path: string): Promise<boolean> {
  try { await lstat(path); return false }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true; throw error }
}

async function packageRoot(): Promise<string> {
  let directory = dirname(fileURLToPath(import.meta.url))
  while (true) {
    const manifest = join(directory, 'package.json')
    if (!await missing(manifest) && JSON.parse(await readFile(manifest, 'utf8')).name === 'ov-taskflow-service') return directory
    const parent = dirname(directory)
    if (parent === directory) throw new Error('installation_error: cannot locate Taskflow package')
    directory = parent
  }
}

// Never follow an existing destination link, including a link in a parent directory.
async function checkDestination(path: string): Promise<void> {
  if (await missing(path)) return checkDestination(dirname(path))
  if ((await lstat(path)).isSymbolicLink()) throw new Error('installation_conflict: symbolic link at ' + path)
  const parent = dirname(path)
  if (parent !== path) await checkDestination(parent)
}

/** Install only packaged skills. Preflight the entire set before creating any files. */
export async function installSkills(source: string, destination: string): Promise<{ installedFiles: number; unchangedFiles: number }> {
  const pending: Array<{ path: string; body: Buffer }> = []
  let unchangedFiles = 0
  await checkDestination(destination)
  if (!await missing(destination) && !(await lstat(destination)).isDirectory()) throw new Error('installation_conflict: expected directory at ' + destination)
  async function visit(from: string, to: string): Promise<void> {
    await checkDestination(to)
    if (!await missing(to) && !(await lstat(to)).isDirectory()) throw new Error('installation_conflict: expected directory at ' + to)
    for (const entry of await readdir(from, { withFileTypes: true })) {
      const input = join(from, entry.name), output = join(to, entry.name)
      if (entry.isDirectory()) { await visit(input, output); continue }
      if (!entry.isFile()) throw new Error('installation_error: unsupported packaged entry ' + input)
      const body = await readFile(input)
      await checkDestination(output)
      if (await missing(output)) pending.push({ path: output, body })
      else {
        if (!(await lstat(output)).isFile() || !(await readFile(output)).equals(body)) {
          throw new Error('installation_conflict: existing file differs; preserve or move this skill directory before retrying: ' + output)
        }
        unchangedFiles += 1
      }
    }
  }
  for (const name of SKILLS) await visit(join(source, name), join(destination, name))
  for (const file of pending) {
    await mkdir(dirname(file.path), { recursive: true })
    await writeFile(file.path, file.body, { flag: 'wx' })
  }
  return { installedFiles: pending.length, unchangedFiles }
}

export async function setup(repoPath: string, skillsDirectory?: string) {
  const root = await packageRoot()
  const repo = resolve(repoPath)
  const skillsDir = resolve(skillsDirectory ?? join(repo, '.agents', 'skills'))
  const files = await installSkills(join(root, 'skills'), skillsDir)
  return {
    ok: true, repo, skillsDir, skills: SKILLS, ...files,
    entrySkill: 'taskflow',
    // Absolute executable paths also work when the host has a different PATH or cwd.
    mcpConfig: { mcpServers: { taskflow: { command: process.execPath, args: [join(root, 'dist', 'src', 'cli', 'main.js'), 'mcp', '--repo', repo] } } },
    next: [
      { command: 'ov-taskflow', args: ['init', '--repo', repo] },
      { command: 'ov-taskflow', args: ['serve', '--repo', repo] },
    ],
    connectionNote: 'Add mcpConfig using your host configuration format, then use the taskflow skill. The MCP bridge requires the service to be running.',
  }
}
