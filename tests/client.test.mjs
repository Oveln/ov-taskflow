import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const clientSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'client.js'), 'utf8')

/** Run the client factory body with a stub module table (no browser needed). */
function loadClient() {
  let registration = null
  const window = { __ModuleLoader__: { load(reg) { registration = reg } } }
  const react = { createElement: () => { throw new Error('render not expected in contract tests') } }
  const require = specifier => { assert.equal(specifier, 'react'); return react }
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

const flush = () => new Promise(resolve => setImmediate(resolve))

test('client module declares the services the pages read and mounts the taskflow Remote namespace', async t => {
  const client = loadClient()
  assert.ok(client.inject.includes('remote'), 'settings pages read the remote face')
  assert.ok(client.inject.includes('remote.session'), 'artifact links open through the Session Remote')
  assert.ok(client.inject.includes('remote.taskflow'), 'reading remote.taskflow requires the nested declaration')
  assert.ok(client.inject.includes('configForms') && client.inject.includes('workspaces'), 'settings forms and the project picker are declared services')
  assert.ok(!client.inject.includes('fileActions'), 'fileActions only saves browser blobs; openPath never existed on it')

  const mounted = []
  const effects = []
  const sections = []
  const registered2 = []
  const ctx = {
    remote: { $mount: async contribution => { mounted.push(contribution); return () => {} } },
    effect: fn => { effects.push(fn); return fn },
    slots: {
      inject(name, register) { sections.push({ name, register }) },
      register: definition => { registered2.push(definition.id); return () => {} },
    },
    get: () => undefined,
  }
  client.apply(ctx)
  await flush()
  assert.equal(mounted.length, 1, 'apply mounts the hand-written contribution once')
  assert.equal(mounted[0].package, 'ov-taskflow')
  assert.equal(mounted[0].descriptors.length, 1)
  const descriptor = mounted[0].descriptors[0]
  assert.equal(descriptor.namespace, 'taskflow')
  assert.equal(descriptor.method, 'query')
  assert.equal(descriptor.service, 'taskflow')
  assertMountableDescriptor(descriptor)
  assert.equal(effects.length, 1, 'the mount disposer is registered on the plugin lifetime')
  const registered = effects[0]()
  assert.equal(typeof registered, 'function', 'ctx.effect receives the mount disposer')

  for (const section of sections) section.register()
  assert.deepEqual(registered2, ['taskflow-board', 'taskflow-roles'], 'both settings sections register through the slot seat')
})

test('a failed remount degrades to the surviving registration instead of breaking the pages', async t => {
  const client = loadClient()
  const sections = []
  const rejecting = {
    remote: { $mount: async () => { throw new Error('typert: remote package "ov-taskflow" is already registered') } },
    effect: () => {},
    slots: { inject(name) { sections.push(name) }, register: () => {} },
    get: name => name === 'remote' ? { taskflow: { query() {} } } : undefined,
  }
  client.apply(rejecting)
  await flush()
  assert.deepEqual(sections, ['settings.section', 'settings.section'], 'slot registration survives a rejected remount')

  const losing = loadClient()
  const losingSections = []
  losing.apply({
    remote: { $mount: async () => { throw new Error('gateway unreachable') } },
    effect: () => {},
    slots: { inject(name) { losingSections.push(name) }, register: () => {} },
    get: () => undefined,
  })
  await flush()
  assert.deepEqual(losingSections, ['settings.section', 'settings.section'], 'an unreachable mount still leaves the pages registered')
})
