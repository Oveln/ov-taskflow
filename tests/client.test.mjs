import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, rmSync } from 'node:fs'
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

/** The registry (`validateInvocation`) and gateway (`requireStrictInputs`) rules a mountable descriptor must satisfy. */
function assertMountableDescriptor(descriptor) {
  assert.equal(typeof descriptor.id, 'string')
  assert.ok(descriptor.id.length > 0, 'invocation id must be nonempty')
  assert.match(descriptor.service, /^[A-Za-z0-9_$.-]+$/)
  assert.doesNotMatch(descriptor.service, /#/)
  assert.match(descriptor.namespace, /^[A-Za-z0-9_$.-]+$/)
  assert.match(descriptor.method, /^[A-Za-z0-9_$.-]+$/)
  assert.equal(descriptor.invocation.kind, 'direct')
  assert.equal(descriptor.mode, undefined, 'the query endpoint is unary')
  const wires = new Set()
  for (const parameter of descriptor.parameters) {
    assert.match(parameter.name, /^[A-Za-z0-9_$.-]+$/)
    assert.match(parameter.wire, /^[A-Za-z0-9_$.-]+$/)
    assert.ok(!wires.has(parameter.wire), 'wire fields are unique')
    wires.add(parameter.wire)
    assert.equal(parameter.source, 'json')
    assert.ok(parameter.codec.mode === 'strict'
      && typeof parameter.codec.typeSymbol === 'string' && parameter.codec.typeSymbol.length > 0
      && typeof parameter.codec.create === 'function',
    'gateway requireStrictInputs demands strict codecs with a create() factory')
    assert.doesNotThrow(() => parameter.codec.create(), 'the codec factory must materialize')
    const schema = parameter.codec.create()
    assert.equal(typeof schema.parse, 'function', 'the materialized codec exposes parse()')
    assert.throws(() => schema.parse('not an object'), TypeError, 'the request codec refuses non-objects')
    assert.equal(schema.parse({ workspaceId: 'w' }).workspaceId, 'w', 'parse returns the request value')
  }
  assert.ok(descriptor.result.mode === 'strict'
    && typeof descriptor.result.typeSymbol === 'string' && descriptor.result.typeSymbol.length > 0
    && typeof descriptor.result.create === 'function')
  assert.equal(descriptor.result.create().parse({ ok: true }).ok, true, 'the result codec passes values through')
}

test('client module declares the services the pages read and mounts the taskflow Remote namespace', async t => {
  const runtime = createReactRuntime()
  const client = loadClient(runtime.react)
  for (const service of ['remote', 'remote.session', 'remote.taskflow', 'locale', 'configForms', 'workspaces']) {
    assert.ok(client.inject.includes(service), `settings pages declare ${service}`)
  }
  assert.ok(!client.inject.includes('fileActions'), 'fileActions only saves browser blobs; openPath never existed on it')

  const mounted = []
  const effects = []
  const entries = []
  const ctx = {
    locale: { register: () => () => {}, bind: () => () => '' },
    remote: { $mount: async contribution => { mounted.push(contribution); return () => {} } },
    effect: fn => { effects.push(fn); return fn },
    slots: {
      inject(name, register) { entries.push({ name, register }); register() },
      register: options => { entries.push({ registered: options }); return () => {} },
    },
    get: () => undefined,
  }
  client.apply(ctx)
  await flush()
  assert.equal(mounted.length, 1, 'apply mounts the hand-written contribution once')
  assert.equal(mounted[0].package, 'ov-taskflow')
  assert.equal(mounted[0].descriptors.length, 2, 'query AND prepare ride one mounted contribution')
  for (const descriptor of mounted[0].descriptors) {
    assertMountableDescriptor(descriptor)
    assert.equal(descriptor.namespace, 'taskflow')
    assert.equal(descriptor.service, 'taskflow')
  }
  const queryDescriptor = mounted[0].descriptors.find(d => d.method === 'query')
  const prepareDescriptor = mounted[0].descriptors.find(d => d.method === 'prepare')
  assert.ok(queryDescriptor && prepareDescriptor, 'both descriptors exist')
  assert.match(queryDescriptor.id, /taskflow\/query$/)
  assert.match(prepareDescriptor.id, /taskflow\/prepare$/)
  assert.equal(effects.length, 2, 'the mount disposer and the locale dictionaries ride the plugin lifetime')

  const registered = entries.filter(entry => entry.registered).map(entry => entry.registered)
  const main = registered.find(options => options.name === 'main')
  assert.ok(main, 'the board is a MAIN panel entry, not only a settings page')
  assert.equal(main.key, 'taskflow', 'the main panel key is the sidebar navigation id')
  const panellist = registered.find(options => options.name === 'sidebar.panellist')
  assert.ok(panellist, 'a sidebar.panellist row gives the main panel its navigation entry')
  assert.equal(panellist.id, 'taskflow')
  assert.equal(typeof panellist.label, 'function', 'the sidebar resolves the row label from registration metadata')
  const settingsSections = registered.filter(options => options.name === 'settings.section').map(options => options.id)
  assert.deepEqual(settingsSections, ['taskflow-roles'], 'Settings keeps the roles page; the board lives in the main panel')
  assert.ok(registered.every(options => typeof options.label !== 'function' || options.name === 'sidebar.panellist' || options.name === 'settings.section'))
})

test('a failed remount degrades to the surviving registration instead of breaking the pages', async t => {
  const runtime = createReactRuntime()
  const client = loadClient(runtime.react)
  const sections = []
  const rejecting = {
    locale: { register: () => () => {}, bind: () => () => '' },
    remote: { $mount: async () => { throw new Error('typert: remote package "ov-taskflow" is already registered') } },
    effect: () => {},
    slots: { inject(name) { sections.push(name) }, register: () => {} },
    get: name => name === 'remote' ? { taskflow: { query() {} } } : undefined,
  }
  client.apply(rejecting)
  await flush()
  assert.ok(sections.includes('main') && sections.includes('sidebar.panellist'), 'main panel and sidebar entry survive a rejected remount')
  assert.deepEqual(sections.filter(name => name === 'settings.section'), ['settings.section'], 'only the roles page registers under settings')

  const losing = loadClient(runtime.react)
  const losingSections = []
  losing.apply({
    locale: { register: () => () => {}, bind: () => () => '' },
    remote: { $mount: async () => { throw new Error('gateway unreachable') } },
    effect: () => {},
    slots: { inject(name) { losingSections.push(name) }, register: () => {} },
    get: () => undefined,
  })
  await flush()
  assert.ok(losingSections.length >= 2, 'an unreachable mount still leaves the pages registered')
})

test('main panel renders real taskflow query data: timeline bodies are visible and locale switches respond', async t => {
  // Real ledger through the real bounded query: one task, one published revision, one feedback event.
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '面板任务', acceptance: ['可见'], ownerSessionId: 'lead-1' })
  f.git('checkout', '-b', 'task/panel')
  const head = f.commit('panel\n')
  flow.publish(1, { branch: 'task/panel', base: f.base, head, reviewers: [{ id: 'a', name: '审核 A' }] })
  flow.feedback(1, { text: '请修复边界条件', source: { sessionId: 'lead-1', messageId: 'm1' } })
  const registry = { get: id => id === 'w1' ? { id: 'w1', path: f.root, title: '项目一' } : undefined }

  const runtime = createReactRuntime()
  const dictionaries = {}
  const localeState = { active: 'zh' }
  const registered = []
  let activeDictionary = null
  const ctx = {
    locale: {
      register: (ns, dicts) => { dictionaries[ns] = dicts; return () => {} },
      bind: ns => key => {
        const dict = dictionaries[ns]
        if (!dict) return key
        const pick = locale => dict[locale] || {}
        return pick(localeState.active)[key] ?? pick('en')[key] ?? key
      },
      subscribe: () => () => {},
    },
    workspaces: { list: { getSnapshot: () => ({ items: [{ workspaceId: 'w1', title: '项目一', path: f.root }] }), subscribe: () => () => {} } },
    remote: {
      $mount: async () => () => {},
      taskflow: { query: async request => ({ ok: true, value: queryWorkspace(registry, request) }) },
      session: { openWorkspacePath: async () => ({ ok: true, value: { opened: true } }) },
    },
    slots: {
      inject(name, registerFactory) { registered.push({ name, registerFactory }); registerFactory() },
      register: (options, component) => { registered.push({ registered: options, component }); return () => {} },
    },
    effect: fn => fn(),
    get: name => name === 'remote'
      ? { taskflow: ctx.remote.taskflow, session: ctx.remote.session }
      : name === 'workspaces' ? ctx.workspaces
      : name === 'locale' ? ctx.locale
      : name === 'configForms' ? undefined
      : undefined,
  }
  const client = loadClient(runtime.react)
  client.apply(ctx)
  await flush()

  // Dictionaries: zh and en registered with complete, non-trivial key sets.
  assert.ok(dictionaries.taskflow, 'the plugin registers its taskflow locale namespace')
  assert.ok(dictionaries.taskflow.zh && dictionaries.taskflow.en, 'both zh and en dictionaries exist')
  const zhKeys = Object.keys(dictionaries.taskflow.zh)
  const enKeys = Object.keys(dictionaries.taskflow.en)
  assert.ok(zhKeys.length >= 30, 'the dictionary covers the shipped copy, not a token pair')
  assert.deepEqual(enKeys.sort(), zhKeys.sort(), 'en covers exactly the zh keys')
  for (const key of zhKeys) {
    assert.equal(typeof dictionaries.taskflow.zh[key], 'string')
    assert.equal(dictionaries.taskflow.en[key].length > 0, true, `en entry for ${key} is nonempty`)
  }

  const main = registered.filter(entry => entry.registered).find(entry => entry.registered.name === 'main')
  const board = main.component
  const locale = { t: key => { const dict = dictionaries.taskflow; return dict[localeState.active]?.[key] ?? dict.en[key] ?? key } }

  let tree = await runtime.render(board, { ...locale })
  await flush()
  tree = await runtime.render(board, { ...locale })
  await flush()
  tree = await runtime.render(board, { ...locale })
  const text = treeText(tree)
  assert.ok(text.includes('面板任务'), 'the board renders the REAL task list title from the bounded query')
  assert.ok(text.includes('刷新'), 'zh labels come from the bound dictionary')
  assert.ok(text.includes('项目一'), 'the workspace picker lists the registered workspace')

  // Open the task detail, then the 活动 (timeline) tab: the feedback BODY must be visible.
  const row = findElement(tree, node => node.type === 'button' && treeText(node.children).includes('面板任务') ? node : undefined)
  assert.ok(row, 'the task renders as a clickable row')
  row.props.onClick()
  await flush()
  tree = await runtime.render(board, { ...locale })
  await flush()
  tree = await runtime.render(board, { ...locale })
  assert.ok(treeText(tree).includes('面板任务'), 'the detail view opened for the task')
  const timelineTab = findElement(tree, node => node.type === 'button' && treeText(node.children) === '活动' ? node : undefined)
  assert.ok(timelineTab, 'the 活动 tab is present in the detail header')
  timelineTab.props.onClick()
  tree = await runtime.render(board, { ...locale })
  const timelineText = treeText(tree)
  assert.ok(timelineText.includes('请修复边界条件'), 'the timeline renders the feedback BODY from the ledger (event.body), not an unmapped field')
  assert.ok(timelineText.includes('feedback'), 'the timeline shows the event kind')

  // Switch the active locale and re-render: labels follow without any remount.
  localeState.active = 'en'
  tree = await runtime.render(board, { ...locale })
  let enText = treeText(tree)
  assert.ok(enText.includes('Back to list') && enText.includes('Activity'), 'en labels replace zh after the switch (detail view)')
  assert.equal(enText.includes('返回列表') || enText.includes('活动'), false, 'no zh label remains after the switch')
  assert.ok(enText.includes('面板任务'), 'ledger data (task titles) is content, not chrome, and stays')
  // Back to the list view: every chrome label renders in the active locale.
  const back = findElement(tree, node => node.type === 'button' && treeText(node.children) === 'Back to list' ? node : undefined)
  assert.ok(back, 'the back button carries the active-locale label')
  back.props.onClick()
  tree = await runtime.render(board, { ...locale })
  enText = treeText(tree)
  assert.ok(enText.includes('Refresh') && enText.includes('Issues'), 'the list view renders fully in the switched locale')
  assert.equal(enText.includes('刷新'), false, 'no zh label remains on the switched list view')
})

test('client prepares initial and newly observed workspace ids, and query waits for prepare', async t => {
  const runtime = createReactRuntime()
  const client = loadClient(runtime.react)
  const prepareLog = [], queryLog = []
  let releaseSecond
  const secondGate = new Promise(resolve => { releaseSecond = resolve })
  const subscribers = []
  const items = [{ workspaceId: 'w1', title: '一' }, { workspaceId: 'w2', title: '二' }]
  const list = {
    getSnapshot: () => ({ items: [...items] }),
    subscribe: fn => { subscribers.push(fn); return () => { subscribers.splice(subscribers.indexOf(fn), 1) } },
  }
  const registered = []
  const ctx = {
    locale: { register: () => () => {}, bind: () => key => key },
    workspaces: { list },
    remote: {
      $mount: async () => () => {},
      taskflow: {
        async prepare(request) {
          prepareLog.push(request.workspaceId)
          if (request.workspaceId === 'w2') await secondGate
          return { ok: true, value: { ok: true, ensured: [], leadPreset: null, alreadyReady: true } }
        },
        async query(request) {
          queryLog.push(request.workspaceId)
          return { ok: true, value: { ok: true, repo: 'r', count: 0, tasks: [], workspace: { id: request.workspaceId } } }
        },
      },
      session: {},
    },
    slots: {
      inject(name, registerFactory) { registerFactory() },
      register: (options, component) => { registered.push({ registered: options, component }); return () => {} },
    },
    effect: fn => fn(),
    get: name => name === 'remote' ? { taskflow: ctx.remote.taskflow, session: ctx.remote.session }
      : name === 'workspaces' ? ctx.workspaces
      : name === 'locale' ? ctx.locale
      : undefined,
  }
  client.apply(ctx)
  await flush()

  const main = registered.find(entry => entry.registered.name === 'main')
  assert.ok(main, 'the board is mounted')
  const board = main.component
  await runtime.render(board, { t: key => key })
  await flush()
  // A second pass runs the workspace effect with the synced selection (the stub never auto-rerenders).
  await runtime.render(board, { t: key => key })
  await flush()
  assert.deepEqual([...prepareLog].sort(), ['w1', 'w2'], 'every snapshot workspace id is prepared once')
  assert.deepEqual(queryLog, ['w1'], 'the selected workspace queries only after its own prepare settled (w2 stays gated)')

  releaseSecond()
  await flush()
  assert.deepEqual([...prepareLog].sort(), ['w1', 'w2'], 'the gate release adds no duplicate prepares')

  // A workspace observed later through the list subscription prepares exactly once.
  items.push({ workspaceId: 'w3', title: '三' })
  for (const notify of [...subscribers]) notify()
  await flush()
  assert.deepEqual([...prepareLog].sort(), ['w1', 'w2', 'w3'], 'the newly observed id prepares once')
  for (const notify of [...subscribers]) notify()
  await flush()
  assert.deepEqual([...prepareLog].sort(), ['w1', 'w2', 'w3'], 're-syncing deduplicates prepares within the page lifecycle')

  // The list subscription rides the component effect lifetime and disposes with it.
  const disposable = runtime.effects.find(entry => typeof entry.cleanup === 'function' && entry.cleanup.length === 0)
  assert.ok(disposable, 'the workspace effect registered a cleanup')
  disposable.cleanup()
  assert.equal(subscribers.length, 0, 'the list subscription is disposed with the effect')
})

test('a failed prepare surfaces a non-blocking hint and retries on the next list change', async t => {
  const runtime = createReactRuntime()
  const client = loadClient(runtime.react)
  const prepareLog = [], queryLog = [], orderLog = []
  let recovered = false
  let gateEnabled = false
  const gateWaiters = []
  const openGate = () => { gateEnabled = false; for (const release of gateWaiters.splice(0)) release() }
  const subscribers = []
  const items = [{ workspaceId: 'w1', title: '一' }]
  const list = {
    getSnapshot: () => ({ items: [...items] }),
    subscribe: fn => { subscribers.push(fn); return () => { subscribers.splice(subscribers.indexOf(fn), 1) } },
  }
  const registered = []
  const ctx = {
    locale: { register: () => () => {}, bind: () => key => key },
    workspaces: { list },
    remote: {
      $mount: async () => () => {},
      taskflow: {
        async prepare(request) {
          prepareLog.push(request.workspaceId)
          orderLog.push('prepare:' + request.workspaceId)
          if (request.workspaceId === 'w1' && !recovered) {
            return { ok: false, error: { message: 'ledger broken' } }
          }
          if (gateEnabled) await new Promise(resolve => gateWaiters.push(resolve))
          return { ok: true, value: { ok: true, ensured: [], leadPreset: null, alreadyReady: true } }
        },
        async query(request) {
          queryLog.push(request.workspaceId)
          orderLog.push('query:' + request.workspaceId)
          return { ok: true, value: { ok: true, repo: 'r', count: 0, tasks: [], workspace: { id: request.workspaceId } } }
        },
      },
      session: {},
    },
    slots: {
      inject(name, registerFactory) { registerFactory() },
      register: (options, component) => { registered.push({ registered: options, component }); return () => {} },
    },
    effect: fn => fn(),
    get: name => name === 'remote' ? { taskflow: ctx.remote.taskflow, session: ctx.remote.session }
      : name === 'workspaces' ? ctx.workspaces
      : name === 'locale' ? ctx.locale
      : undefined,
  }
  client.apply(ctx)
  await flush()
  const board = registered.find(entry => entry.registered.name === 'main').component
  await runtime.render(board, { t: key => key })
  await flush()
  await runtime.render(board, { t: key => key })
  await flush()
  assert.deepEqual(queryLog, ['w1'], 'a failed prepare never blocks the read-only query')
  const text = treeText(await runtime.render(board, { t: key => key }))
  assert.ok(text.includes('prepareUnavailable'), 'the actionable preparation hint is visible (key stubbed t)')
  for (const notify of [...subscribers]) notify()
  await flush()
  assert.ok(prepareLog.filter(id => id === 'w1').length >= 2, 'the failed id is retried on the next list change')
  // After recovery the hint no longer renders on a fresh pass.
  recovered = true
  for (const notify of [...subscribers]) notify()
  await flush()
  assert.ok(!treeText(await runtime.render(board, { t: key => key })).includes('prepareUnavailable'), 'a recovered workspace clears the hint')

  // Finding 2: the REFRESH path — prepare must precede query, a failed prepare retries on the
  // next refresh, and no query runs until prepare settles.
  const listView = await runtime.render(board, { t: key => key })
  const refreshButton = findElement(listView, node => node.type === 'button' && treeText(node.children) === 'refresh' ? node : undefined)
  assert.ok(refreshButton, 'the board exposes a refresh control')
  recovered = false
  orderLog.length = 0
  refreshButton.props.onClick()
  await flush()
  assert.deepEqual(orderLog, ['prepare:w1', 'query:w1'], 'refresh prepares first; the failed prepare still never blocks the read-only query')
  assert.ok(prepareLog.filter(id => id === 'w1').length >= 3, 'a failed prepare is retried by the next refresh')

  recovered = true
  gateEnabled = true
  orderLog.length = 0
  refreshButton.props.onClick()
  await flush()
  assert.deepEqual(orderLog, ['prepare:w1'], 'no query runs until the settled prepare resolves')
  openGate()
  await flush()
  assert.deepEqual(orderLog, ['prepare:w1', 'query:w1'], 'the query follows the settled prepare on refresh')
})
