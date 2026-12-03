import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import { fixture } from './helpers.mjs'
import { Taskflow } from '../lib/taskflow.js'
import { queryWorkspace } from '../lib/query.js'

const clientSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'client.js'), 'utf8')
const flush = () => new Promise(resolve => setImmediate(resolve))

/**
 * Minimal React surface for rendering the REAL client components in Node:
 * createElement builds a plain tree; useState/useEffect keep per-runtime slots
 * so re-renders carry state like a mounted component would (effects run after
 * each render pass, dep-aware).
 */
function createReactRuntime() {
  const slots = []
  const effects = []
  let stateCursor = 0
  let effectCursor = 0
  let pending = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false && child !== '') }),
    useState: initial => {
      const i = stateCursor++
      slots[i] ??= initial
      return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value }]
    },
    useEffect: (fn, deps) => {
      const i = effectCursor++
      const previous = effects[i]
      const same = previous && Array.isArray(previous.deps) && Array.isArray(deps)
        && previous.deps.length === deps.length && deps.every((dep, j) => dep === previous.deps[j])
      if (same) return
      effects[i] = { deps }
      pending.push(() => { effects[i].cleanup = fn() })
    },
  }
  return {
    react,
    effects,
    async render(component, props) {
      stateCursor = 0
      effectCursor = 0
      let tree = component(props)
      // Invoke nested function components (wrapper elements) like a renderer would.
      const realize = node => {
        if (Array.isArray(node)) return node.map(realize)
        if (node && typeof node === 'object' && typeof node.type === 'function') {
          return realize(node.type({ ...(node.props || {}) }))
        }
        return node
      }
      tree = realize(tree)
      const queued = pending.splice(0)
      for (const run of queued) run()
      return tree
    },
  }
}

/** Collect every string reachable in a rendered tree. */
function treeText(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(treeText).join('')
  if (typeof node === 'object') return treeText(node.children)
  return ''
}

/** Walk a rendered tree; visit(element) returning a value stops the search. */
function findElement(node, visit) {
  if (!node || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, visit)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  const hit = visit(node)
  if (hit !== undefined) return hit
  return findElement(node.children, visit)
}

/** Run the client factory body with a stub module table (no browser needed). */
function loadClient(react) {
  let registration = null
  const window = { __ModuleLoader__: { load(reg) { registration = reg } } }
  const require = specifier => {
    assert.equal(specifier, 'react')
    return react
  }
  const run = new Function('window', 'require', clientSource)
  run(window, require)
  assert.ok(registration, 'client.js must register through window.__ModuleLoader__.load')
  return registration.factory(require)
}

/**
 * The page RPC carrier the board reads through: `/api/<namespace>/<method>`
 * with `{ args: { request } }`, answering the gateway's `{ ok, value }` envelope.
 * Mirrors `connection.rpc.call` exactly (dsh-client-connection).
 */
function rpcConnection(registry, log = { prepares: [], queries: [] }) {
  return {
    rpc: {
      async call(channel, endpoint, payload) {
        assert.equal(channel, '/api', 'Taskflow endpoints ride the shared /api carrier')
        const request = payload?.args?.request ?? {}
        if (endpoint === 'taskflow/query') {
          log.queries.push(request.workspaceId)
          return { ok: true, value: queryWorkspace(registry, request) }
        }
        if (endpoint === 'taskflow/prepare') {
          log.prepares.push(request.workspaceId)
          return { ok: true, value: { ok: true, ensured: [], leadPreset: null, alreadyReady: true } }
        }
        throw new Error('unexpected endpoint ' + endpoint)
      },
    },
  }
}

/** A ctx.get() table for the client services the board reads. */
function ctxWith(overrides) {
  const dictionaries = {}
  const ctx = {
    locale: {
      register: (ns, dicts) => { dictionaries[ns] = dicts; return () => {} },
      // Key-stub fallback: dictionary copy when registered, else the key itself.
      bind: ns => key => dictionaries[ns]?.zh?.[key] ?? dictionaries[ns]?.en?.[key] ?? key,
    },
    inject: function (deps, callback) { return callback({ remote: this.remote }) },
    remote: {},
    workspaces: { list: { getSnapshot: () => ({ items: [] }), subscribe: () => () => {} } },
    slots: { inject(name, factory) { factory() }, register: () => () => {} },
    effect: fn => { fn() },
    ...overrides,
  }
  ctx.get = name => {
    if (overrides.get) return overrides.get(name)
    if (name === 'remote') return ctx.remote
    if (name === 'workspaces') return ctx.workspaces
    if (name === 'connection') return ctx.connection
    if (name === 'locale') return ctx.locale
    return undefined
  }
  ctx.dictionaries = dictionaries
  return ctx
}

/** Render the board enough passes for effects + their promises to settle. */
async function settle(runtime, component, props = {}, passes = 3) {
  let tree = null
  for (let index = 0; index < passes; index++) {
    tree = await runtime.render(component, props)
    await flush()
  }
  return tree
}

test('client half declares its services, registers the board and never mounts its own Remote namespace', async () => {
  const runtime = createReactRuntime()
  const client = loadClient(runtime.react)
  for (const service of ['slots', 'remote', 'remote.session', 'locale', 'configForms', 'workspaces', 'connection']) {
    assert.ok(client.inject.includes(service), `the client half declares ${service}`)
  }
  // The board reads taskflow/* over the shared /api carrier. A hand-mounted
  // namespace (`ctx.remote.$mount`) used to gate every read behind the client
  // gateway's serialized mount queue: a pending or rejected mount left the board
  // on its loading skeleton forever. It must never come back.
  assert.equal(client.inject.includes('remote.taskflow'), false, 'the plugin must not inject a namespace')
  assert.ok(!clientSource.includes('await ctx.remote.$mount('), 'the client must not mount a Remote contribution')
  assert.ok(!clientSource.includes('TASKFLOW_REMOTE_CONTRIBUTION'), 'the hand-written contribution is gone')

  const entries = []
  const ctx = ctxWith({
    // $mount is a trap: touching it from apply is the regression under guard.
    remote: { $mount() { throw new Error('ctx.remote.$mount must not be used') } },
    connection: rpcConnection({ get: () => undefined }),
    slots: { inject(name, register) { entries.push({ name, register }); register() }, register: options => { entries.push({ registered: options }); return () => {} } },
  })
  client.apply(ctx)
  await flush()

  const dictionaries = ctx.dictionaries?.taskflow
  assert.ok(dictionaries, 'the plugin registers its taskflow locale namespace')
  const zhKeys = Object.keys(dictionaries.zh).sort()
  const enKeys = Object.keys(dictionaries.en).sort()
  assert.deepEqual(enKeys, zhKeys, 'en covers exactly the zh keys')
  for (const key of zhKeys) {
    assert.equal(typeof dictionaries.zh[key], 'string')
    assert.ok(dictionaries.en[key].length > 0, `en entry for ${key} is nonempty`)
  }

  const registered = entries.filter(entry => entry.registered).map(entry => entry.registered)
  const main = registered.find(options => options.name === 'main')
  assert.ok(main, 'the board registers a main panel entry')
  assert.equal(main.key, 'taskflow')
  assert.ok(registered.find(options => options.name === 'sidebar.panellist'), 'a sidebar.panellist row gives the main panel its navigation entry')
  const view = registered.find(options => options.name === 'conversation.view')
  assert.ok(view, 'the board also rides the conversation view tab row')
  assert.equal(view.id, 'taskflow')
  assert.equal(typeof view.label, 'function')
  assert.equal(view.locale, 'taskflow')
  assert.deepEqual(registered.filter(options => options.name === 'settings.section').map(options => options.id), ['taskflow-roles'])
})

test('board renders the real ledger through the page RPC carrier: timeline bodies visible, locale switches respond', async t => {
  // Real ledger through the real bounded query: one task, one published revision, one feedback event.
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '面板任务', acceptance: ['可见'], ownerSessionId: 'lead-1' })
  f.git('checkout', '-b', 'task/panel')
  const head = f.commit('panel\n')
  flow.publish(1, { branch: 'task/panel', base: f.base, head, reviewers: [{ id: 'a', name: '审核 A' }] })
  flow.feedback(1, { text: '请修复边界条件', source: { sessionId: 'lead-1', messageId: 'm1' } })
  const registry = { get: id => id === 'w1' ? { id: 'w1', path: f.root, title: '项目一' } : undefined }

  const runtime = createReactRuntime()
  const localeState = { active: 'zh' }
  const registered = []
  const log = { prepares: [], queries: [] }
  const dictionaries = {}
  const ctx = ctxWith({
    locale: {
      register: (ns, dicts) => { dictionaries[ns] = dicts; return () => {} },
      bind: ns => key => dictionaries[ns]?.[localeState.active]?.[key] ?? dictionaries[ns]?.en?.[key] ?? key,
      subscribe: () => () => {},
    },
    workspaces: { list: { getSnapshot: () => ({ items: [{ workspaceId: 'w1', title: '项目一', path: f.root }] }), subscribe: () => () => {} } },
    connection: rpcConnection(registry, log),
    slots: {
      inject(name, registerFactory) { registered.push({ name, registerFactory }); registerFactory() },
      register: (options, component) => { registered.push({ registered: options, component }); return () => {} },
    },
  })
  const client = loadClient(runtime.react)
  client.apply(ctx)
  await flush()

  const main = registered.filter(entry => entry.registered).find(entry => entry.registered.name === 'main')
  const board = main.component
  const locale = { t: key => dictionaries.taskflow[localeState.active]?.[key] ?? dictionaries.taskflow.en[key] ?? key }

  let tree = await settle(runtime, board, { ...locale })
  const text = treeText(tree)
  assert.ok(text.includes('面板任务'), 'the board renders the REAL task list title from the bounded query')
  assert.ok(text.includes('刷新'), 'zh labels come from the bound dictionary')
  assert.ok(text.includes('项目一'), 'the session view names its workspace')
  assert.deepEqual(log.queries, ['w1'], 'one bounded query fired over /api')
  assert.deepEqual(log.prepares, ['w1'], 'the selected workspace is prepared once in the background')

  // Open the task detail, then the 活动 (timeline) tab: the feedback BODY must be visible.
  const row = findElement(tree, node => node.type === 'button' && treeText(node.children).includes('面板任务') ? node : undefined)
  assert.ok(row, 'the task renders as a clickable row')
  row.props.onClick()
  await flush()
  tree = await settle(runtime, board, { ...locale })
  assert.ok(treeText(tree).includes('面板任务'), 'the detail view opened for the task')
  const timelineTab = findElement(tree, node => node.type === 'button' && treeText(node.children) === '活动' ? node : undefined)
  assert.ok(timelineTab, 'the 活动 tab is present in the detail header')
  timelineTab.props.onClick()
  tree = await settle(runtime, board, { ...locale }, 1)
  const timelineText = treeText(tree)
  assert.ok(timelineText.includes('请修复边界条件'), 'the timeline renders the feedback BODY from the ledger (event.body)')
  assert.ok(timelineText.includes('feedback'), 'the timeline shows the event kind')

  // Switch the active locale and re-render: labels follow without any remount.
  localeState.active = 'en'
  tree = await settle(runtime, board, { ...locale }, 1)
  let enText = treeText(tree)
  assert.ok(enText.includes('Back to list') && enText.includes('Activity'), 'en labels replace zh after the switch')
  assert.equal(enText.includes('返回列表') || enText.includes('活动'), false, 'no zh label remains after the switch')
  assert.ok(enText.includes('面板任务'), 'ledger data stays')
  const back = findElement(tree, node => node.type === 'button' && treeText(node.children) === 'Back to list' ? node : undefined)
  assert.ok(back)
  back.props.onClick()
  tree = await settle(runtime, board, { ...locale }, 1)
  enText = treeText(tree)
  assert.ok(enText.includes('Refresh') && enText.includes('Issues'), 'the list view renders fully in the switched locale')
  assert.equal(enText.includes('刷新'), false)
})

test('board renders localized status badges, per-status counters, relative time and filters the list', async t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '甲任务', acceptance: ['一'], ownerSessionId: 'lead-1' })
  flow.create({ title: '乙任务', acceptance: [], ownerSessionId: 'lead-1' })

  const runtime = createReactRuntime()
  const dictionaries = {}
  const registered = []
  const registry = { get: id => id === 'w1' ? { id: 'w1', path: f.root, title: '项目一' } : undefined }
  const ctx = ctxWith({
    locale: { register: (ns, dicts) => { dictionaries[ns] = dicts; return () => {} }, bind: ns => key => dictionaries[ns]?.zh?.[key] ?? key },
    workspaces: { list: { getSnapshot: () => ({ items: [{ workspaceId: 'w1', title: '项目一', path: f.root }] }), subscribe: () => () => {} } },
    connection: rpcConnection(registry),
    slots: {
      inject(name, factory) { factory() },
      register: (options, component) => { registered.push({ options, component }); return () => {} },
    },
  })
  const client = loadClient(runtime.react)
  client.apply(ctx)
  await flush()

  const board = registered.find(entry => entry.options.name === 'main').component
  const tree = await settle(runtime, board, {})

  const text = treeText(tree)
  assert.ok(text.includes('实施中'), 'rows carry a localized status badge')
  assert.ok(text.includes('刚刚'), 'rows carry a relative update time')
  assert.ok(text.includes('全部'), 'the counter row offers an all-statuses chip')
  assert.ok((text.match(/实施中/g) || []).length >= 3, 'the status label appears in the counter chip AND in every row')
  assert.ok(text.includes('甲任务') && text.includes('乙任务'), 'both tasks render')

  const search = findElement(tree, node => node.type === 'input' && node.props.type === 'search' ? node : undefined)
  assert.ok(search, 'the toolbar keeps a search box')
  search.props.onChange({ target: { value: '不存在' } })
  const filtered = await settle(runtime, board, {}, 1)
  assert.ok(treeText(filtered).includes('没有符合条件的任务'), 'an unmatched search shows the empty state')
  assert.equal(treeText(filtered).includes('甲任务'), false, 'unmatched rows are not rendered')
})

test('settings section renders its form instead of crashing into a blank seat', async () => {
  const runtime = createReactRuntime()
  const client = loadClient(runtime.react)
  const registered = []
  const ctx = ctxWith({
    locale: { register: () => () => {}, bind: () => key => key },
    remote: { session: { modelCatalog: async () => ({ ok: true, value: { groups: [] } }) } },
    configForms: {
      get: ns => ns === 'taskflow-roles'
        ? { getSnapshot: () => ({ status: 'ready', writable: true, value: {} }), subscribe: () => () => {}, set: async () => true }
        : undefined,
    },
    slots: {
      inject(name, factory) { factory() },
      register: (options, component) => { registered.push({ options, component }); return () => {} },
    },
  })
  ctx.get = name => name === 'remote' ? ctx.remote : name === 'configForms' ? ctx.configForms : name === 'locale' ? ctx.locale : undefined
  client.apply(ctx)
  await flush()

  const section = registered.find(entry => entry.options.name === 'settings.section')
  assert.ok(section, 'the settings section is registered')
  const tree = await settle(runtime, section.component, {}, 2)
  const text = treeText(tree)
  // Regression: `tabStyle` once lived inside the board component while the settings
  // page also called it, so the whole section threw and the Host rendered an EMPTY
  // settings seat with no visible error.
  assert.ok(text.length > 0, 'the settings section renders content instead of a blank seat')
  assert.ok(text.includes('main=ok'), 'the diagnostics line reports the main panel registration')
  assert.ok(text.includes('sidebar.panellist=ok'), 'the diagnostics line reports the sidebar registration')
  assert.ok(text.includes('settings.section=ok'), 'the diagnostics line reports its own registration')
})

test('a conversation-view mount defaults the board to the Session own workspace', async t => {
  const runtime = createReactRuntime()
  const client = loadClient(runtime.react)
  const registered = []
  const log = { prepares: [], queries: [] }
  const ctx = ctxWith({
    locale: { register: () => () => {}, bind: () => key => key },
    workspaces: {
      list: {
        getSnapshot: () => ({
          items: [
            { workspaceId: 'other', title: '另一个项目', path: '/other', sessionIds: ['s-other'] },
            { workspaceId: 'mine', title: '本项目', path: '/mine', sessionIds: ['s-mine'] },
          ],
        }),
        subscribe: () => () => {},
      },
    },
    connection: rpcConnection({ get: () => undefined }, log),
    slots: {
      inject(name, factory) { factory() },
      register: (options, component) => { registered.push({ options, component }); return () => {} },
    },
  })
  client.apply(ctx)
  await flush()

  const view = registered.find(entry => entry.options.name === 'conversation.view')
  assert.ok(view, 'the conversation view tab is registered')
  const tree = await settle(runtime, view.component, { sessionId: 's-mine', t: key => key })

  // WorkspaceView.sessionIds links the mounted Session to its Workspace, so the
  // board must not fall back to the registry's first entry.
  assert.deepEqual(log.queries, ['mine'], 'the board queries the Session own workspace')
  const text = treeText(tree)
  assert.ok(text.includes('本项目'), 'the session view renders its project name')
  assert.equal(text.includes('另一个项目'), false, 'a session view offers no project picker')
})

test('board accepts the Host payload envelope, not only a bare task array', async () => {
  const runtime = createReactRuntime()
  const client = loadClient(runtime.react)
  const registered = []
  const ctx = ctxWith({
    workspaces: { list: { getSnapshot: () => ({ items: [{ workspaceId: 'w1', title: '本项目', path: '/mine', sessionIds: ['s-1'] }] }), subscribe: () => () => {} } },
    connection: {
      rpc: {
        // queryWorkspace() answers with its own payload; the carrier wraps it in
        // { ok, value }. The board must read the payload out of the envelope.
        async call(channel, endpoint) {
          if (endpoint === 'taskflow/prepare') return { ok: true, value: { ok: true, ensured: [] } }
          return {
            ok: true,
            value: {
              ok: true,
              repo: 'r',
              count: 1,
              tasks: [{ id: 3, title: '裸负载任务', status: 'implement', updated: new Date().toISOString(), owner: 'session-1', revisions: 0 }],
              workspace: { id: 'w1', title: '本项目' },
            },
          }
        },
      },
    },
    slots: {
      inject(name, factory) { factory() },
      register: (options, component) => { registered.push({ options, component }); return () => {} },
    },
  })
  client.apply(ctx)
  await flush()

  const view = registered.find(entry => entry.options.name === 'conversation.view')
  const tree = await settle(runtime, view.component, { sessionId: 's-1', t: key => key })

  const text = treeText(tree)
  assert.ok(text.includes('裸负载任务'), 'a carrier payload task renders as a row')
  assert.ok(text.includes('statusImplement') || text.includes('实施中'), 'the payload status reaches the badge')
  assert.equal(text.includes('诊断'), false, 'a non-empty board shows no diagnostics footnote')
})

test('the board reads tasks without waiting for prepare, and prepares only the selected project', async t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '不等准备的服务器', acceptance: [], ownerSessionId: 'lead-1' })
  const registry = { get: id => id === 'w1' ? { id: 'w1', path: f.root, title: '项目一' } : undefined }

  const runtime = createReactRuntime()
  const registered = []
  const prepareLog = [], queryLog = []
  let releasePrepare
  const gate = new Promise(resolve => { releasePrepare = resolve })
  const ctx = ctxWith({
    locale: { register: () => () => {}, bind: () => key => key },
    workspaces: {
      list: {
        getSnapshot: () => ({ items: [{ workspaceId: 'w1', title: '项目一', path: f.root, sessionIds: ['s1'] }, { workspaceId: 'w2', title: '项目二', path: '/w2' }] }),
        subscribe: () => () => {},
      },
    },
    connection: {
      rpc: {
        async call(channel, endpoint, payload) {
          const request = payload.args.request
          if (endpoint === 'taskflow/prepare') {
            prepareLog.push(request.workspaceId)
            if (request.workspaceId === 'w1') await gate
            return { ok: true, value: { ok: true, ensured: [], leadPreset: null, alreadyReady: true } }
          }
          queryLog.push(request.workspaceId)
          return { ok: true, value: queryWorkspace(registry, request) }
        },
      },
    },
    slots: {
      inject(name, factory) { factory() },
      register: (options, component) => { registered.push({ options, component }); return () => {} },
    },
  })
  const client = loadClient(runtime.react)
  client.apply(ctx)
  await flush()

  const view = registered.find(entry => entry.options.name === 'conversation.view')
  const tree = await settle(runtime, view.component, { sessionId: 's1', t: key => key })

  // The prepare for the selected project is still gated, yet the read-only list is ready:
  // a slow preset restore must never gate the board.
  assert.ok(treeText(tree).includes('不等准备的服务器'), 'the query resolved while prepare is still pending')
  assert.deepEqual(queryLog, ['w1'])
  assert.deepEqual(prepareLog, ['w1'], 'only the SELECTED workspace prepares; the other project is untouched')
  releasePrepare()
  await flush()
  assert.ok(treeText(await settle(runtime, view.component, { sessionId: 's1', t: key => key }, 1)).includes('不等准备的服务器'))

  // Refresh is the explicit self-heal path: it re-prepares the selected project.
  const refreshButton = findElement(tree, node => node.type === 'button' && treeText(node.children) === 'refresh' ? node : undefined)
  assert.ok(refreshButton, 'the board exposes a refresh control')
  refreshButton.props.onClick()
  await flush()
  assert.deepEqual(prepareLog, ['w1', 'w1'], 'refresh prepares the selected project again')
})

test('a failed prepare is a non-blocking hint that refresh retries', async t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '准备失败也能看', acceptance: [], ownerSessionId: 'lead-1' })
  const registry = { get: id => id === 'w1' ? { id: 'w1', path: f.root, title: '项目一' } : undefined }

  const runtime = createReactRuntime()
  const registered = []
  const prepareLog = []
  let broken = true
  const ctx = ctxWith({
    locale: { register: () => () => {}, bind: () => key => key },
    workspaces: { list: { getSnapshot: () => ({ items: [{ workspaceId: 'w1', title: '项目一', path: f.root, sessionIds: ['s1'] }] }), subscribe: () => () => {} } },
    connection: {
      rpc: {
        async call(channel, endpoint, payload) {
          const request = payload.args.request
          if (endpoint === 'taskflow/prepare') {
            prepareLog.push(request.workspaceId)
            if (broken) return { ok: false, error: { code: 'gateway/internal', message: 'ledger broken', details: {} } }
            return { ok: true, value: { ok: true, ensured: [], leadPreset: null, alreadyReady: true } }
          }
          return { ok: true, value: queryWorkspace(registry, request) }
        },
      },
    },
    slots: {
      inject(name, factory) { factory() },
      register: (options, component) => { registered.push({ options, component }); return () => {} },
    },
  })
  const client = loadClient(runtime.react)
  client.apply(ctx)
  await flush()

  const view = registered.find(entry => entry.options.name === 'conversation.view')
  const tree = await settle(runtime, view.component, { sessionId: 's1', t: key => key })
  const text = treeText(tree)
  assert.ok(text.includes('准备失败也能看'), 'a failed prepare never blocks the read-only list')
  assert.ok(text.includes('prepareUnavailable'), 'the actionable preparation hint is visible (key stubbed t)')
  assert.ok(text.includes('ledger broken'), 'the hint carries the Host failure reason')

  broken = false
  const refreshButton = findElement(tree, node => node.type === 'button' && treeText(node.children) === 'refresh' ? node : undefined)
  assert.ok(refreshButton)
  refreshButton.props.onClick()
  await flush()
  assert.deepEqual(prepareLog, ['w1', 'w1'], 'a failed prepare is retried by the next refresh')
  const healed = await settle(runtime, view.component, { sessionId: 's1', t: key => key }, 1)
  assert.equal(treeText(healed).includes('prepareUnavailable'), false, 'a recovered prepare clears the hint')
})

test('a failing RPC carrier surfaces an error instead of leaving the loading skeleton', async t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '载体失败', acceptance: [], ownerSessionId: 'lead-1' })

  const runtime = createReactRuntime()
  const registered = []
  const ctx = ctxWith({
    locale: { register: () => () => {}, bind: () => key => key },
    workspaces: { list: { getSnapshot: () => ({ items: [{ workspaceId: 'w1', title: '项目一', path: f.root, sessionIds: ['s1'] }] }), subscribe: () => () => {} } },
    connection: {
      rpc: {
        async call(channel, endpoint) {
          if (endpoint === 'taskflow/prepare') return { ok: true, value: { ok: true, ensured: [] } }
          throw new Error('carrier down')
        },
      },
    },
    slots: {
      inject(name, factory) { factory() },
      register: (options, component) => { registered.push({ options, component }); return () => {} },
    },
  })
  const client = loadClient(runtime.react)
  client.apply(ctx)
  await flush()

  const view = registered.find(entry => entry.options.name === 'conversation.view')
  const tree = await settle(runtime, view.component, { sessionId: 's1', t: key => key })
  const text = treeText(tree)
  assert.ok(text.includes('carrier down'), 'the carrier failure is visible on the board')
  assert.ok(findElement(tree, node => node.props?.className === 'tf-error' ? node : undefined), 'the error surface renders')
  assert.equal(findElement(tree, node => node.props?.className === 'tf-skeleton' ? node : undefined), undefined, 'no loading skeleton remains')
})

test('a pending ctx.remote.$mount cannot hold the board on its loading state (reported regression)', async t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '看板必须有数据', acceptance: [], ownerSessionId: 'lead-1' })
  const registry = { get: id => id === 'w1' ? { id: 'w1', path: f.root, title: '项目一' } : undefined }

  const runtime = createReactRuntime()
  const registered = []
  const ctx = ctxWith({
    locale: { register: () => () => {}, bind: () => key => key },
    workspaces: { list: { getSnapshot: () => ({ items: [{ workspaceId: 'w1', title: '项目一', path: f.root, sessionIds: ['s1'] }] }), subscribe: () => () => {} } },
    // Reproduces the reported symptom's root: the old client path only queried after
    // its own namespace mount resolved, and a mount that never resolves left the board
    // loading forever. The board must ignore $mount entirely.
    remote: { $mount: () => new Promise(() => {}) },
    connection: rpcConnection(registry),
    slots: {
      inject(name, factory) { factory() },
      register: (options, component) => { registered.push({ options, component }); return () => {} },
    },
  })
  const client = loadClient(runtime.react)
  client.apply(ctx)
  await flush()

  const view = registered.find(entry => entry.options.name === 'conversation.view')
  const tree = await settle(runtime, view.component, { sessionId: 's1', t: key => key })
  assert.ok(treeText(tree).includes('看板必须有数据'), 'the board renders data without any $mount')
  assert.equal(findElement(tree, node => node.props?.className === 'tf-skeleton' ? node : undefined), undefined, 'the loading skeleton is gone')
})
