import type { Query, QueryResult, ResultProjection } from '../../src/contracts/commands.ts'
import type { BoardClient } from './api.ts'

type RecordValue = Record<string, unknown>
function record(value: unknown): RecordValue { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {} }
function array(value: unknown): unknown[] { return Array.isArray(value) ? value : [] }
function text(value: unknown): string { return value === null || value === undefined ? '—' : typeof value === 'object' ? JSON.stringify(value) : String(value) }
function element<K extends keyof HTMLElementTagNameMap>(tag: K, value?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (value !== undefined) node.textContent = value
  return node
}
function button(label: string, action: () => void): HTMLButtonElement {
  const node = element('button', label)
  node.type = 'button'; node.addEventListener('click', action)
  return node
}
function facts(values: RecordValue): HTMLDListElement {
  const list = element('dl')
  for (const [key, value] of Object.entries(values)) list.append(element('dt', key), element('dd', text(value)))
  return list
}
function dataOf(result: QueryResult): RecordValue {
  if (!result.ok) throw new Error(result.error.message)
  return record(result.data)
}
const tabs = [
  ['overview', '概览'], ['designs', '设计'], ['decisions', '决定'], ['deliveries', '版本'], ['diff', 'Diff'],
  ['reviews', '审核'], ['findings', '问题'], ['checks', '检查'], ['acceptance', '验收'], ['artifacts', '产物'], ['events', '时间线'],
] as const
type Tab = typeof tabs[number][0]

export function renderBoard(root: HTMLElement, client: BoardClient): { dispose(): void } {
  const state = new URLSearchParams(location.search)
  let selected = /^[1-9][0-9]*$/.test(state.get('task') ?? '') ? Number(state.get('task')) : null
  let tab: Tab = tabs.find(([key]) => key === state.get('tab'))?.[0] ?? 'overview'
  let revision = state.get('revision')
  let disposed = false, listPending = false, listVersion = 0, detailVersion = 0
  let listCursor: string | null = null, detailCursor: string | null = null
  let taskResults: QueryResult[] = []
  let selectedStatus: QueryResult | null = null
  const title = element('h1', 'Taskflow'), connection = element('span', '正在连接…')
  connection.setAttribute('role', 'status')
  const header = element('header')
  header.append(title, connection, button('刷新', () => { void loadTasks(false); if (selected) void loadDetail(false) }))
  const filters = element('div'); filters.className = 'filters'
  const search = element('input'); search.type = 'search'; search.value = state.get('q') ?? ''; search.placeholder = '搜索已加载任务'
  const phase = element('input'); phase.value = state.get('phase') ?? ''; phase.placeholder = '例如 review'
  const blocker = element('input'); blocker.value = state.get('blocker') ?? ''; blocker.placeholder = '阻塞原因'
  for (const [label, input] of [['搜索', search], ['阶段', phase], ['阻塞', blocker]] as const) {
    const field = element('label', label); field.append(input); filters.append(field)
    input.addEventListener('input', () => { saveState(); drawTasks() })
  }
  const layout = element('div'); layout.className = 'layout'
  const list = element('section'); list.className = 'panel'; list.setAttribute('aria-label', '任务列表')
  const cards = element('div'), listError = element('div'), listMore = button('更多任务', () => { void loadTasks(true) })
  list.append(element('h2', '任务'), cards, listError, listMore)
  const detail = element('section'); detail.className = 'panel'; detail.setAttribute('aria-label', '任务详情')
  detail.append(element('p', '选择任务查看详情'))
  layout.append(list, detail); root.replaceChildren(header, filters, layout)

  function saveState(): void {
    const params = new URLSearchParams()
    for (const [key, value] of [['q', search.value], ['phase', phase.value], ['blocker', blocker.value], ['task', selected ? String(selected) : ''], ['tab', tab], ['revision', revision]]) if (value) params.set(key!, value!)
    history.replaceState(null, '', location.pathname + (params.size ? '?' + params : ''))
  }
  function showError(target: HTMLElement, error: unknown, retry: () => void): void {
    const message = element('p', error instanceof Error ? error.message : '连接中断')
    message.setAttribute('role', 'alert')
    target.replaceChildren(message, button('重试', retry))
  }
  function drawTasks(): void {
    cards.replaceChildren()
    for (const result of taskResults) {
      if (!result.ok) continue
      const task = record(result.data), projection = result.projection
      if (!text(task.title).toLowerCase().includes(search.value.toLowerCase()) || phase.value && !text(projection.workflowPhase).includes(phase.value) || blocker.value && !JSON.stringify(projection.blockers).includes(blocker.value)) continue
      const taskId = Number(task.taskId)
      const card = button('#' + taskId + ' ' + text(task.title), () => { if (selected !== taskId) revision = null; selected = taskId; saveState(); drawTasks(); void loadDetail(false) })
      card.className = 'task' + (selected === taskId ? ' selected' : '')
      card.append(element('small', '原生 ' + text(projection.nativeState) + ' · 阶段 ' + text(projection.workflowPhase) + ' · 等待 ' + projection.waitingFor))
      if (projection.nativeState === 'closed' && task.compliance !== 'met') card.append(element('small', '已关闭，门禁未满足'))
      cards.append(card)
    }
    if (!cards.childNodes.length) cards.append(element('p', '当前已加载任务中没有匹配项'))
    listMore.hidden = listCursor === null
  }
  async function loadTasks(append: boolean): Promise<void> {
    if (listPending || disposed) return
    listPending = true; listMore.disabled = true
    const version = ++listVersion
    try {
      const result = await client.query({ kind: 'tasks', cursor: append ? listCursor : null, limit: 25 })
      const data = dataOf(result)
      if (disposed || version !== listVersion) return
      taskResults = append ? taskResults.concat(array(data.items) as QueryResult[]) : array(data.items) as QueryResult[]
      listCursor = typeof data.cursor === 'string' ? data.cursor : null
      connection.textContent = '已连接 · 本机查询 ' + new Date().toLocaleTimeString()
      listError.replaceChildren(); drawTasks()
    } catch (error) {
      if (!disposed) { connection.textContent = '连接中断'; showError(listError, error, () => { void loadTasks(append) }) }
    } finally { listPending = false; listMore.disabled = false }
  }
  function drawSummary(status: QueryResult): HTMLElement {
    const task = dataOf(status), projection: ResultProjection = status.projection!
    const box = element('div')
    box.append(element('h2', '#' + text(task.taskId) + ' ' + text(task.title)))
    box.append(facts({ 原生状态: projection.nativeState, 工作流: projection.workflowPhase, 合规: task.compliance, 等待: projection.waitingFor, '当前 head': record(task.stamp).head, 来源: projection.freshness.source, 事实更新时间: projection.freshness.fetchedAt, 数据陈旧: projection.freshness.stale ? '是' : '否' }))
    for (const issue of projection.blockers) { const message = element('p', issue.code + ' · ' + text(issue.detail)); message.className = 'warning'; box.append(message) }
    if (projection.nativeState === 'closed' && task.compliance !== 'met') { const warning = element('p', '已关闭，门禁未满足'); warning.className = 'warning'; box.append(warning) }
    box.append(facts({ 下一步: projection.nextActions.map(action => action.label ?? action.kind).join('、') || '无', 待用户决定: projection.needsDecision.length }))
    return box
  }
  async function loadDetail(append: boolean): Promise<void> {
    if (!selected || disposed) return
    const taskId = selected, currentTab = tab, version = ++detailVersion
    let body: HTMLElement
    if (!append) {
      detailCursor = null
      detail.replaceChildren(element('p', '正在读取任务…'))
    }
    try {
      const status = await client.query({ kind: 'status', taskId, cursor: null, limit: 1 })
      const task = dataOf(status)
      if (disposed || version !== detailVersion) return
      selectedStatus = status
      if (!append) {
        const nav = element('nav'); nav.setAttribute('aria-label', '详情视图')
        for (const [key, label] of tabs) {
          const control = button(label, () => { tab = key; saveState(); void loadDetail(false) })
          control.setAttribute('aria-selected', String(key === currentTab)); nav.append(control)
        }
        body = element('div'); body.dataset.content = 'detail'
        detail.replaceChildren(drawSummary(status), nav, body)
      } else body = detail.querySelector<HTMLElement>('[data-content="detail"]')!
      if (currentTab === 'overview') { body.replaceChildren(element('h3', '需求'), element('pre', text(task.body))); return }
      const query: Query = currentTab === 'diff'
        ? { kind: 'diff', taskId, revisionId: revision ?? (typeof record(task.stamp).revisionId === 'string' ? record(task.stamp).revisionId as string : null), cursor: append ? detailCursor : null, limit: 10 }
        : currentTab === 'events' || currentTab === 'artifacts'
          ? { kind: currentTab, taskId, cursor: append ? detailCursor : null, limit: 20 }
          : { kind: 'evidence', taskId, section: currentTab, cursor: append ? detailCursor : null, limit: 20 }
      const data = dataOf(await client.query(query))
      if (disposed || version !== detailVersion) return
      body.querySelector('.pager')?.remove()
      if (!append && currentTab === 'diff') body.append(facts({ 查看版本: revision ?? record(task.stamp).revisionId, base: data.base, head: data.head }))
      const items = array(currentTab === 'diff' ? data.files : data.items)
      if (!append && !items.length) body.append(element('p', '暂无材料'))
      for (const item of items) {
        const row = record(item), article = element('article')
        if (currentTab === 'diff') {
          article.append(element('h3', text(row.path)), element('pre', row.binary ? '二进制文件' : row.truncated ? '内容超过读取上限，已截断' : text(row.patch)))
        } else {
          article.append(element('h3', text(row.id ?? row.eventId ?? row.artifactId)))
          if ('current' in row) article.append(element('p', row.current ? '当前版本' : '历史材料'))
          article.append(element('pre', JSON.stringify(row.evidence ?? row, null, 2)))
          const evidence = record(row.evidence)
          if (currentTab === 'deliveries' && typeof evidence.revisionId === 'string') article.append(button('查看此版本 diff', () => { revision = evidence.revisionId as string; tab = 'diff'; saveState(); void loadDetail(false) }))
          const address = evidence.url ?? evidence.addressOrCommand
          if (typeof address === 'string') {
            try {
              const url = new URL(address)
              if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
                const link = element('a', '打开材料链接'); link.href = url.href; link.rel = 'noopener noreferrer'; link.target = '_blank'; article.append(link)
              }
            } catch { /* A reproducible command is displayed as text above. */ }
          }
        }
        body.append(article)
      }
      detailCursor = typeof data.cursor === 'string' ? data.cursor : null
      if (detailCursor) { const pager = element('div'); pager.className = 'pager'; pager.append(button('更多材料', () => { void loadDetail(true) })); body.append(pager) }
    } catch (error) {
      if (!disposed && version === detailVersion) {
        const errorBox = element('div')
        showError(errorBox, error, () => { void loadDetail(false) })
        if (selectedStatus?.ok && selectedStatus.projection.taskId === taskId) detail.replaceChildren(drawSummary(selectedStatus), errorBox)
        else detail.replaceChildren(errorBox)
      }
    }
  }
  void loadTasks(false)
  if (selected) void loadDetail(false)
  const timer = setInterval(() => { void loadTasks(false) }, 30_000)
  return { dispose() { disposed = true; listVersion++; detailVersion++; clearInterval(timer); client.dispose?.() } }
}
