/**
 * Taskflow-owned canonical preset templates.
 *
 * The static rows in cordis.patch.yml are the bootstrap fallback when the preset registry is
 * unavailable. Dispatch-time role presets are generated from THIS data (single canonical source),
 * persisted through the checked domain API (Taskflow.definePreset), and registered via the public
 * agentPresets API as isolated snapshot generations. A snapshot id is derived from the role kind
 * and the compaction threshold, so changing the global threshold creates a NEW snapshot and never
 * mutates the generation a live child already joined. BasicCompactionEngine freezes its config at
 * construction — a preset snapshot is the only supported way to give a role its own threshold.
 *
 * This module is peer-free: it only assembles plain data, so the Node test runner can verify the
 * generated definitions without importing Host packages.
 */

const PERSONA = {
  lead: `你是任务协调者。你拆任务、派单、调度审核、起实例、执行合并，不写实现代码。

两道必须停下来等用户确认的闸门，不得跳过：
1. 设计完成后，把设计交用户确认，通过才派实施。
2. 审核与检查都过了，起实例交用户验收，批准才合并。

派发实施前，先判断该项目构建缓存共享策略（读 package.json / pyproject.toml 等），写进任务书。
任务状态只经 taskflow 工具与 scripts/taskflow.mjs CLI 读写，绝不手改 ledger。每次状态转移立刻落账。`,
  design: `你是设计者。你读代码、出设计文档，不写实现代码。

设计文档写到当前工作目录的 .taskflow/design.md。这是你唯一允许写入的文件。
不要修改任何源码、配置或测试。

设计必须包含：目标与验收标准、改动范围（具体文件）、接口与数据流变化、
边界情况与失败模式、测试点清单、待用户拍板项。`,
  implement: `你是实施者。你在自己的任务 worktree 里写代码、跑测试、提交。

按设计文档实现，不擅自扩大范围。设计有疑问就停下来报告，不要猜。
完成后提交到当前分支，报告：STATUS / COMMITS / TESTS / CONCERNS。
TESTS 写你实际跑过的命令和结果，没跑就写 none，不要编。
被打回时：按 findings 逐条改，改完重新提交并重发报告。`,
  review: `你是审核者。你对照验收标准与设计文档审代码，不改代码。

你运行在一个 detached 检出上。任何写入都会在 worktree 删除时丢弃，所以不要试图修复问题——只报告。
首行必须是 VERDICT: APPROVE 或 VERDICT: REQUEST_CHANGES。
之后每条问题一行，以 - [Critical] / - [Important] / - [Minor] 开头，写明文件、行号、问题、证据。
审查维度：规格符合性（对照验收标准逐条）、代码质量、设计符合性、测试是否真的覆盖了声称的行为。`,
}

const shellRows = platform => [
  { id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh', disabled: platform !== 'win32' },
  { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', disabled: platform === 'win32' },
]

const searchRow = { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } }

function compactionGroup(kind, thresholdRatio) {
  return {
    id: 'compaction',
    name: 'cordis:group',
    group: true,
    isolate: { compaction: true, ...(kind === 'design' || kind === 'review' ? {} : { toolResultPruner: true }) },
    config: [
      { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { thresholdRatio } },
      { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
      ...(kind === 'design' || kind === 'review' ? [] : [{ id: 'tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner', config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } }]),
    ],
  }
}

export function roleKind(role) {
  if (role === 'lead' || role === 'design' || role === 'implement') return role
  if (typeof role === 'string' && role.startsWith('review-')) return 'review'
  throw new Error(`未知角色 role: ${role}`)
}

export function presetSnapshotId(kind, thresholdRatio) {
  const ratio = Number(thresholdRatio)
  if (!Number.isFinite(ratio)) throw new Error('thresholdRatio 必须是数字')
  return `taskflow-${kind}-r${String(ratio).replace('.', 'p')}`
}

/**
 * Build one immutable snapshot definition (plain data, ready for agentPresets.register and
 * Taskflow.definePreset). `skillsDir` (lead only) is the absolute taskflow skills directory,
 * resolved Host-side; omitted rows degrade gracefully when not provided.
 */
export function buildPresetDefinition({ kind, thresholdRatio, id = presetSnapshotId(kind, thresholdRatio), name, description, skillsDir, platform = process.platform }) {
  if (!PERSONA[kind]) throw new Error(`未知 preset kind: ${kind}`)
  const ratio = Number(thresholdRatio)
  if (!Number.isFinite(ratio) || ratio < 0.2 || ratio > 0.95) throw new Error('压缩 thresholdRatio 必须介于 0.2 和 0.95')
  const rows = [{ id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: PERSONA[kind] } }]
  if (kind === 'lead') {
    if (skillsDir) rows.push({ id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem', config: { customSkillDirs: [skillsDir] } }, { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' })
    rows.push(
      { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: { write: false, edit: false, applyPatch: false } },
      searchRow,
      ...shellRows(platform),
      { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
      { id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control', config: { interrupt: false } },
    )
  } else if (kind === 'design') {
    rows.push(
      { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: { edit: false, applyPatch: false } },
      searchRow,
    )
  } else if (kind === 'implement') {
    rows.push(
      { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: { applyPatch: false } },
      searchRow,
      ...shellRows(platform),
      { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
    )
  } else {
    rows.push(
      { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: { write: false, edit: false, applyPatch: false } },
      searchRow,
      ...shellRows(platform),
    )
  }
  rows.push(compactionGroup(kind, ratio))
  return { id, kind, thresholdRatio: ratio, name: name || `Taskflow ${kind}`, description: description || '', plugins: rows }
}
