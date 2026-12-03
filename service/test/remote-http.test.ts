import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { RemoteHttp, RemoteHttpError } from '../src/backends/remote/http.ts'

async function fixture(t: TestContext, handle: (request: IncomingMessage, response: ServerResponse) => void, options = {}) {
  const server = createServer(handle)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const root = 'http://127.0.0.1:' + address.port + '/api/v1/'
  return { root, http: new RemoteHttp({ apiRoot: root, credential: async () => 'fixture-secret', authorization: 'token', ...options }) }
}

test('remote_transport_preserves_auth_headers_and_bounded_json_without_returning_credentials', async t => {
  const { http } = await fixture(t, (request, response) => {
    assert.equal(request.headers.authorization, 'token fixture-secret')
    assert.equal(request.headers.accept, 'application/json')
    assert.equal(request.url, '/api/v1/repos/owner/repo/issues?page=1&limit=2')
    response.writeHead(200, { etag: '"read-validator"', link: '</api/v1/repos/owner/repo/issues?page=2&limit=2>; rel="next last"' })
    response.end(JSON.stringify([{ title: '中文 evidence' }]))
  })
  const result = await http.request('GET', 'repos/owner/repo/issues?page=1&limit=2')
  assert.deepEqual(result.body, [{ title: '中文 evidence' }])
  assert.equal(result.etag, '"read-validator"')
  assert.equal(result.next, '/api/v1/repos/owner/repo/issues?page=2&limit=2')
  assert.ok(!JSON.stringify(result).includes('fixture-secret'))
})

test('pagination_cannot_change_origin_collection_filters_or_carry_query_credentials', async t => {
  let requests = 0
  const { http, root } = await fixture(t, (_request, response) => { requests++; response.end('[]') })
  const collection = 'repos/owner/repo/issues?state=open&limit=10&page=1'
  assert.equal(http.continuation('?state=open&limit=10&page=2', root + collection), root + 'repos/owner/repo/issues?state=open&limit=10&page=2')
  for (const next of ['https://another.invalid/api/v1/repos/owner/repo/issues', '../user',
    'repos/other/repo/issues?state=open&limit=10&page=2', 'repos/owner/repo/issues?state=closed&limit=10&page=2',
    'repos/owner/repo/issues?state=open&limit=10&page=2&access_token=secret', 'repos/owner/repo%2fother/issues']) {
    assert.throws(() => http.continuation(next, collection), RemoteHttpError)
  }
  assert.equal(http.continuation(root + 'repos/owner/repo/issues?state=open&limit=10&page=2', collection), root + 'repos/owner/repo/issues?state=open&limit=10&page=2')
  assert.equal(requests, 0)
})

test('redirects_never_forward_credentials_and_mutations_are_never_automatically_retried', async t => {
  let requests = 0
  const { http } = await fixture(t, (_request, response) => {
    requests++
    response.writeHead(307, { location: 'https://another.invalid/collect' })
    response.end()
  })
  await assert.rejects(() => http.request('POST', 'repos/o/r/issues', { title: 'one effect' }), error => error instanceof RemoteHttpError && error.outcome === 'uncertain' && !error.message.includes('fixture-secret'))
  assert.equal(requests, 1)
})

test('lost_write_response_stays_uncertain_and_a_definite_permission_refusal_is_distinct', async t => {
  let effects = 0
  const { http } = await fixture(t, (request, response) => {
    if (request.url?.endsWith('/lost')) { effects++; request.socket.destroy(); return }
    response.writeHead(403); response.end(JSON.stringify({ message: 'fixture-secret' }))
  })
  await assert.rejects(() => http.request('POST', 'lost', { body: 'effect' }), error => error instanceof RemoteHttpError && error.status === null && error.outcome === 'uncertain')
  assert.equal(effects, 1)
  await assert.rejects(() => http.request('PATCH', 'denied', {}), error => error instanceof RemoteHttpError && error.outcome === 'refused' && !error.message.includes('fixture-secret'))
})

test('read_rate_limits_use_a_bounded_retry_budget_and_long_resets_are_returned_to_the_caller', async t => {
  let requests = 0
  const { http } = await fixture(t, (_request, response) => {
    requests++
    response.writeHead(429, { 'retry-after': requests > 3 ? '60' : '0' }); response.end('{}')
  })
  await assert.rejects(() => http.request('GET', 'limited'), error => error instanceof RemoteHttpError && error.status === 429)
  assert.equal(requests, 3)
  await assert.rejects(() => http.request('GET', 'limited'), error => error instanceof RemoteHttpError && error.retryAfterMs === 60_000)
  assert.equal(requests, 4)
  await assert.rejects(() => http.request('POST', 'limited', {}), error => error instanceof RemoteHttpError && error.outcome === 'uncertain')
  assert.equal(requests, 5)
})

test('invalid_or_oversized_success_responses_cannot_confirm_a_remote_write', async t => {
  const { http } = await fixture(t, (request, response) => response.end(request.url?.endsWith('/invalid') ? 'not json' : JSON.stringify('x'.repeat(100))), { maxBytes: 32 })
  for (const route of ['invalid', 'oversized']) {
    await assert.rejects(() => http.request('GET', route), error => error instanceof RemoteHttpError && error.outcome === 'unavailable')
    await assert.rejects(() => http.request('POST', route, {}), error => error instanceof RemoteHttpError && error.outcome === 'uncertain')
  }
})
