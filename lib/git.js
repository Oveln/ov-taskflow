import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

export const MAX_FILE_BYTES = 1024 * 1024
export function git(repo, args, options = {}) {
  try {
    return execFileSync('git', ['-C', resolve(repo), ...args], {
      encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'], ...options,
    })
  } catch (error) {
    const wrapped = new Error(`Git ${args[0]}: ${String(error.stderr || error.message).trim()}`)
    wrapped.code = error.code; wrapped.status = error.status
    throw wrapped
  }
}
export function repository(repo) {
  return {
    root: git(repo, ['rev-parse', '--show-toplevel']).trim(),
    common: git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim(),
  }
}
export function commitSha(repo, ref) {
  if (typeof ref !== 'string' || !ref || ref.startsWith('-') || /[\0\r\n]/.test(ref)) throw new Error('无效提交 head/ref')
  return git(repo, ['rev-parse', '--verify', `${ref}^{commit}`]).trim()
}
export function safePath(path) {
  if (typeof path !== 'string' || !path || path.startsWith('/') || path.includes('\\') || /[\0\r\n:]/.test(path) || path.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('不安全的项目路径 path')
  return path
}
export function changedFiles(repo, base, head) {
  const raw = git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--name-status', '-z', base, head, '--'])
  const cells = raw.split('\0'), files = []
  for (let i = 0; i < cells.length && cells[i];) {
    const status = cells[i++], path = cells[i++]
    if (/^[RC]/.test(status)) files.push({ status: status[0], previousPath: path, path: cells[i++] })
    else files.push({ status: status[0], path })
  }
  return files
}
function blobInfo(repo, sha, path) {
  const raw = git(repo, ['ls-tree', '-z', '-l', sha, '--', `:(literal)${path}`])
  if (!raw) return { size: 0 }
  const match = raw.match(/^(\d+) (\w+) ([\da-f]+)\s+(\d+|-)\t/)
  if (!match) throw new Error('无法解析 Git 文件信息')
  if (match[2] !== 'blob') return { size: 0, special: true }
  return { id: match[3], size: Number(match[4]) }
}
export function fileDiff(repo, base, head, path) {
  safePath(path)
  const file = changedFiles(repo, base, head).find(f => f.path === path)
  if (!file) throw new Error('文件不属于这一版变更')
  const before = blobInfo(repo, base, file.previousPath || path), after = blobInfo(repo, head, path)
  const common = { ...file, base, head }
  if (before.special || after.special) return { ...common, kind: 'special', patch: '', reason: '子模块或非普通文件' }
  if (before.size > MAX_FILE_BYTES || after.size > MAX_FILE_BYTES) return { ...common, kind: 'oversized', patch: '', reason: '文件超过 1 MiB 预览上限' }
  const readBlob = info => info.id ? execFileSync('git', ['-C', repo, 'cat-file', 'blob', info.id], { timeout: 30000, maxBuffer: MAX_FILE_BYTES + 1 }) : Buffer.alloc(0)
  const a = readBlob(before), b = readBlob(after)
  if (a.includes(0) || b.includes(0)) return { ...common, kind: 'binary', patch: '', reason: '二进制文件' }
  const patch = git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=3', base, head, '--', `:(literal)${path}`, ...(file.previousPath ? [`:(literal)${file.previousPath}`] : [])])
  return { ...common, kind: 'text', patch }
}
