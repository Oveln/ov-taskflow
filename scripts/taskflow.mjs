#!/usr/bin/env node
/**
 * taskflow — 任务状态与后端适配器
 *
 * 状态存在 git 孤儿分支 refs/heads/taskflow-ledger 的 ledger.json 里。
 * 每次写 = 一次 commit，走 plumbing，全程不碰工作区。
 * 并发写用 update-ref 的 CAS 语义，失败者重读重试。
 *
 * 用法见 `taskflow --help`。
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const LEDGER_REF = 'refs/heads/taskflow-ledger'
const LEDGER_FILE = 'ledger.json'
const MAX_CAS_RETRIES = 5

// ---------------------------------------------------------------- git 基础

function git(args, opts = {}) {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      cwd: opts.cwd ?? process.cwd(),
      env: opts.env ?? process.env,
      input: opts.input,
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    })
  } catch (err) {
    const stderr = err.stderr?.toString?.() ?? ''
    const e = new Error(`git ${args.join(' ')} 失败: ${stderr.trim() || err.message}`)
    e.exitCode = err.status
    e.stderr = stderr
    throw e
  }
}

function repoRoot() {
  return git(['rev-parse', '--show-toplevel']).trim()
}

function gitDir() {
  return git(['rev-parse', '--absolute-git-dir']).trim()
}

// ---------------------------------------------------------------- ledger 读写

function ledgerExists() {
  try {
    git(['rev-parse', '--verify', '--quiet', LEDGER_REF])
    return true
  } catch {
    return false
  }
}

function readLedger() {
  if (!ledgerExists()) return null
  const raw = git(['cat-file', '-p', `${LEDGER_REF}:${LEDGER_FILE}`])
  return JSON.parse(raw)
}

function ledgerHead() {
  return git(['rev-parse', LEDGER_REF]).trim()
}

/**
 * 写一次 ledger。expectedOld 为 null 时创建（无父提交），否则要求当前 ref 等于它。
 * 返回新 commit sha。
 */
function writeLedger(data, message, expectedOld) {
  const content = JSON.stringify(data, null, 2) + '\n'
  const blob = git(['hash-object', '-w', '--stdin'], { input: content }).trim()

  // 临时 index 放在 .git 内，git status 看不见
  const idx = join(gitDir(), 'taskflow-index')
  const env = { ...process.env, GIT_INDEX_FILE: idx }
  git(['read-tree', '--empty'], { env })
  git(['update-index', '--add', '--cacheinfo', `100644,${blob},${LEDGER_FILE}`], { env })
  const tree = git(['write-tree'], { env }).trim()

  const commitArgs = ['commit-tree', tree, '-m', message]
  if (expectedOld) commitArgs.push('-p', expectedOld)
  const commit = git(commitArgs).trim()

  if (expectedOld) {
    git(['update-ref', LEDGER_REF, commit, expectedOld])
  } else {
    git(['update-ref', LEDGER_REF, commit])
  }
  return commit
}

/**
 * 读-改-写，带 CAS 重试。mutator 收到 ledger 副本，返回 { data, message }。
 */
function mutate(mutator) {
  for (let attempt = 1; attempt <= MAX_CAS_RETRIES; attempt++) {
    const current = readLedger()
    if (current === null) {
      throw new Error('ledger 不存在，先跑 taskflow init')
    }
    const old = ledgerHead()
    const result = mutator(structuredClone(current))
    if (result === null) return current // 无变化
    writeLedger(result.data, result.message, old)
    return result.data
  }
  throw new Error(`ledger CAS 连续失败 ${MAX_CAS_RETRIES} 次——正常单写者场景不该发生，检查是否有第二个写者`)
}

// ---------------------------------------------------------------- 状态机

const STATUSES = ['todo', 'design', 'design-review', 'implement', 'review', 'ci', 'ready', 'done', 'blocked']

const TRANSITIONS = {
  todo: ['design', 'blocked'],
  design: ['design-review', 'blocked'],
  'design-review': ['implement', 'design', 'blocked'],
  implement: ['review', 'blocked'],
  review: ['ci', 'ready', 'implement', 'blocked'],
  ci: ['ready', 'implement', 'blocked'],
  ready: ['done', 'implement', 'blocked'],
  done: [],
  blocked: ['todo', 'design', 'design-review', 'implement', 'review', 'ci', 'ready'],
}

function assertTransition(from, to, backend) {
  if (!STATUSES.includes(to)) {
    throw new Error(`未知状态 "${to}"，合法值: ${STATUSES.join(' | ')}`)
  }
  const allowed = TRANSITIONS[from] ?? []
  if (!allowed.includes(to)) {
    throw new Error(`非法状态转移 ${from} → ${to}，允许: ${allowed.join(' | ') || '（终态）'}`)
  }
  // local 模式没有 CI，review 直接进 ready
  if (to === 'ci' && backend === 'local') {
    throw new Error('backend=local 没有 CI 阶段，review 应直接转 ready')
  }
  if (to === 'ready' && from === 'review' && backend !== 'local') {
    throw new Error(`backend=${backend} 必须先过 ci 阶段才能进 ready`)
  }
}

// ---------------------------------------------------------------- 工具

function nowIso() {
  return new Date().toISOString()
}

function findTask(ledger, id) {
  const n = Number(id)
  const task = ledger.tasks.find(t => t.id === n)
  if (!task) throw new Error(`任务 ${id} 不存在`)
  return task
}

function nextTaskId(ledger) {
  return ledger.tasks.reduce((max, t) => Math.max(max, t.id), 0) + 1
}

function slugify(title) {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return ascii || 'task'
}

function out(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n')
}

function fail(msg, code = 1) {
  process.stderr.write(msg + '\n')
  process.exit(code)
}

// ---------------------------------------------------------------- 参数解析

function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true
      } else {
        flags[key] = next
        i++
      }
    } else {
      positional.push(a)
    }
  }
  return { positional, flags }
}

// ---------------------------------------------------------------- 子命令

function cmdInit(flags) {
  const backend = flags.backend ?? 'local'
  if (!['local', 'github', 'forgejo'].includes(backend)) {
    fail(`未知 backend "${backend}"，合法值: local | github | forgejo`, 2)
  }
  if (ledgerExists()) {
    fail(`ledger 已存在（${LEDGER_REF}），不重复初始化`, 1)
  }
  const root = repoRoot()
  const data = {
    version: 1,
    repo: root,
    backend,
    created: nowIso(),
    updated: nowIso(),
    tasks: [],
    journal: [],
  }
  writeLedger(data, 'taskflow: init', null)
  out({ ok: true, ref: LEDGER_REF, repo: root, backend })
}

function cmdTaskAdd(flags) {
  if (!flags.title) fail('task add 需要 --title', 2)
  const data = mutate(ledger => {
    const id = nextTaskId(ledger)
    const task = {
      id,
      title: flags.title,
      status: 'todo',
      round: 0,
      design_round: 0,
      worktree: null,
      branch: null,
      base: null,
      head: null,
      issue: null,
      pr: null,
      design: null,
      agent: null,
      review: [],
      ci: ledger.backend === 'local' ? 'n/a' : 'pending',
      instance: null,
      depends_on: flags['depends-on'] ? [Number(flags['depends-on'])] : [],
    }
    ledger.tasks.push(task)
    ledger.updated = nowIso()
    return { data: ledger, message: `taskflow: add task ${id} ${flags.title}` }
  })
  const task = data.tasks[data.tasks.length - 1]
  out({ ok: true, task })
}

function cmdTaskSet(positional, flags) {
  const id = positional[0]
  if (!id) fail('task set 需要任务 id', 2)
  const pairs = positional.slice(1)
  if (pairs.length === 0) fail('task set 需要至少一个 key=value', 2)

  const data = mutate(ledger => {
    const task = findTask(ledger, id)
    const changes = {}
    for (const pair of pairs) {
      const eq = pair.indexOf('=')
      if (eq < 0) throw new Error(`参数 "${pair}" 不是 key=value 形式`)
      const key = pair.slice(0, eq)
      const value = pair.slice(eq + 1)
      changes[key] = value
    }

    if (changes.status !== undefined) {
      assertTransition(task.status, changes.status, ledger.backend)
      // 打回时轮次自增：从 review / ci / ready 退回 implement 都算一轮修复
      if (changes.status === 'implement' && ['review', 'ci', 'ready'].includes(task.status)) {
        task.round++
      }
      if (changes.status === 'design' && task.status === 'design-review') task.design_round++
      // local 模式跳过 ci
      if (changes.status === 'ready' && ledger.backend === 'local') task.ci = 'n/a'
      task.status = changes.status
    }

    for (const [key, value] of Object.entries(changes)) {
      if (key === 'status') continue
      if (key === 'depends_on') {
        task.depends_on = value === '' ? [] : value.split(',').map(Number)
      } else if (key === 'round' || key === 'design_round' || key === 'issue' || key === 'pr') {
        task[key] = value === '' ? null : Number(value)
      } else if (key === 'review') {
        task.review = value === '' ? [] : JSON.parse(value)
      } else {
        task[key] = value === '' ? null : value
      }
    }

    ledger.updated = nowIso()
    return { data: ledger, message: `taskflow: task ${id} ${pairs.join(' ')}` }
  })
  out({ ok: true, task: findTask(data, id) })
}

function cmdTaskGet(positional) {
  const id = positional[0]
  if (!id) fail('task get 需要任务 id', 2)
  const ledger = readLedger()
  if (!ledger) fail('ledger 不存在，先跑 taskflow init')
  out(findTask(ledger, id))
}

function cmdTaskList(flags) {
  const ledger = readLedger()
  if (!ledger) fail('ledger 不存在，先跑 taskflow init')
  let tasks = ledger.tasks
  if (flags.status) tasks = tasks.filter(t => t.status === flags.status)
  out({ backend: ledger.backend, count: tasks.length, tasks })
}

function cmdClaim(positional, flags) {
  const id = positional[0]
  if (!id) fail('claim 需要任务 id', 2)
  if (!flags.agent) fail('claim 需要 --agent', 2)
  const data = mutate(ledger => {
    const task = findTask(ledger, id)
    task.agent = flags.agent
    ledger.updated = nowIso()
    return { data: ledger, message: `taskflow: claim task ${id} by ${flags.agent}` }
  })
  out({ ok: true, task: findTask(data, id) })
}

function cmdVerify(positional) {
  const id = positional[0]
  if (!id) fail('verify 需要任务 id', 2)
  const ledger = readLedger()
  if (!ledger) fail('ledger 不存在，先跑 taskflow init')
  const task = findTask(ledger, id)

  if (ledger.backend === 'local') {
    out({
      ok: true,
      skipped: true,
      reason: 'backend=local 没有 CI 阶段，测试属于项目自身责任',
      task: task.id,
    })
    return
  }

  fail(`backend=${ledger.backend} 的 CI 读取尚未实现（需要平台凭据）`, 1)
}

function cmdMerge(positional) {
  const id = positional[0]
  if (!id) fail('merge 需要任务 id', 2)
  const ledger = readLedger()
  if (!ledger) fail('ledger 不存在，先跑 taskflow init')
  const task = findTask(ledger, id)

  if (task.status !== 'ready') {
    fail(`任务 ${id} 状态是 ${task.status}，只有 ready 才能合并`, 1)
  }
  if (!task.branch) fail(`任务 ${id} 没有 branch`, 1)

  if (ledger.backend === 'local') {
    const root = ledger.repo
    try {
      git(['-C', root, 'merge', '--no-ff', '-m', `Merge ${task.branch}: ${task.title}`, task.branch])
    } catch (err) {
      fail(`合并失败: ${err.message}`, 1)
    }
    out({ ok: true, merged: task.branch, into: root })
    return
  }

  fail(`backend=${ledger.backend} 的合并尚未实现（需要平台凭据）`, 1)
}

function cmdClose(positional) {
  const id = positional[0]
  if (!id) fail('close 需要任务 id', 2)
  const data = mutate(ledger => {
    const task = findTask(ledger, id)
    if (task.status !== 'ready' && task.status !== 'done') {
      throw new Error(`任务 ${id} 状态是 ${task.status}，只有 ready 或 done 才能关闭`)
    }
    task.status = 'done'
    ledger.updated = nowIso()
    return { data: ledger, message: `taskflow: close task ${id}` }
  })
  out({ ok: true, task: findTask(data, id) })
}

function cmdReview(positional, flags) {
  const id = positional[0]
  if (!id) fail('review 需要任务 id', 2)
  if (!flags.name) fail('review 需要 --name', 2)
  if (!flags.verdict) fail('review 需要 --verdict APPROVE|REQUEST_CHANGES', 2)
  const verdict = flags.verdict
  if (!['APPROVE', 'REQUEST_CHANGES'].includes(verdict)) {
    fail(`--verdict 必须是 APPROVE 或 REQUEST_CHANGES，收到 "${verdict}"`, 2)
  }
  const findings = flags.findings === undefined ? 0 : Number(flags.findings)
  if (!Number.isInteger(findings) || findings < 0) {
    fail(`--findings 必须是非负整数，收到 "${flags.findings}"`, 2)
  }

  const data = mutate(ledger => {
    const task = findTask(ledger, id)
    const existing = task.review.findIndex(r => r.name === flags.name)
    const entry = { name: flags.name, verdict, findings }
    if (existing >= 0) task.review[existing] = entry
    else task.review.push(entry)
    ledger.updated = nowIso()
    return { data: ledger, message: `taskflow: task ${id} review ${flags.name} ${verdict}` }
  })
  out({ ok: true, task: findTask(data, id) })
}

function cmdJournal(positional, flags) {
  const text = positional.join(' ')
  if (!text) fail('journal 需要文本', 2)
  const data = mutate(ledger => {
    ledger.journal.push({
      at: nowIso(),
      task: flags.task ? Number(flags.task) : null,
      note: text,
    })
    ledger.updated = nowIso()
    return { data: ledger, message: `taskflow: journal` }
  })
  out({ ok: true, entries: data.journal.length })
}

function cmdDoctor() {
  const checks = []
  const add = (name, ok, detail) => checks.push({ name, ok, detail })

  try {
    const v = git(['--version']).trim()
    add('git', true, v)
  } catch (err) {
    add('git', false, err.message)
  }

  let root = null
  try {
    root = repoRoot()
    add('repo', true, root)
  } catch (err) {
    add('repo', false, err.message)
  }

  if (root) {
    const exists = ledgerExists()
    add('ledger-ref', exists, exists ? LEDGER_REF : `${LEDGER_REF} 不存在，跑 taskflow init`)

    if (exists) {
      try {
        const ledger = readLedger()
        add('ledger-parse', true, `${ledger.tasks.length} 个任务，backend=${ledger.backend}`)

        const bad = ledger.tasks.filter(t => !STATUSES.includes(t.status))
        add('ledger-status', bad.length === 0, bad.length ? `非法状态: ${bad.map(t => t.id).join(',')}` : 'ok')

        const wt = ledger.tasks.filter(t => t.worktree && !existsSync(t.worktree))
        add('worktrees', wt.length === 0, wt.length ? `缺失: ${wt.map(t => t.worktree).join(', ')}` : 'ok')
      } catch (err) {
        add('ledger-parse', false, err.message)
      }
    }
  }

  const ok = checks.every(c => c.ok)
  out({ ok, checks })
  process.exit(ok ? 0 : 1)
}

function cmdHelp() {
  process.stdout.write(`taskflow — 任务状态与后端适配器

  taskflow init [--backend local|github|forgejo]
  taskflow task add --title TEXT [--depends-on N]
  taskflow task set ID key=value [key=value ...]
  taskflow task get ID
  taskflow task list [--status S]
  taskflow claim ID --agent NAME
  taskflow review ID --name NAME --verdict APPROVE|REQUEST_CHANGES [--findings N]
  taskflow verify ID
  taskflow merge ID
  taskflow close ID
  taskflow journal TEXT [--task ID]
  taskflow doctor

状态: ${STATUSES.join(' | ')}

状态转移:
  todo          → design | blocked
  design        → design-review | blocked
  design-review → implement | design | blocked
  implement     → review | blocked
  review        → ci | ready | implement | blocked
  ci            → ready | implement | blocked
  ready         → done | implement | blocked
  done          → （终态）
  blocked       → 任意

backend=local 时没有 ci 阶段，review 直接转 ready。
`)
}

// ---------------------------------------------------------------- 入口

const argv = process.argv.slice(2)
const { positional, flags } = parseArgs(argv)
const [cmd, sub] = positional

try {
  if (!cmd || cmd === 'help' || flags.help) {
    cmdHelp()
    process.exit(0)
  }

  switch (cmd) {
    case 'init':
      cmdInit(flags)
      break
    case 'task':
      if (sub === 'add') cmdTaskAdd(flags)
      else if (sub === 'set') cmdTaskSet(positional.slice(2), flags)
      else if (sub === 'get') cmdTaskGet(positional.slice(2))
      else if (sub === 'list') cmdTaskList(flags)
      else fail(`未知 task 子命令 "${sub}"，合法值: add | set | get | list`, 2)
      break
    case 'claim':
      cmdClaim(positional.slice(1), flags)
      break
    case 'review':
      cmdReview(positional.slice(1), flags)
      break
    case 'verify':
      cmdVerify(positional.slice(1))
      break
    case 'merge':
      cmdMerge(positional.slice(1))
      break
    case 'close':
      cmdClose(positional.slice(1))
      break
    case 'journal':
      cmdJournal(positional.slice(1), flags)
      break
    case 'doctor':
      cmdDoctor()
      break
    default:
      fail(`未知命令 "${cmd}"，跑 taskflow --help`, 2)
  }
} catch (err) {
  fail(err.message, err.exitCode === 2 ? 2 : 1)
}
