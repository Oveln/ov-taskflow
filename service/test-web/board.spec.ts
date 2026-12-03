import { test, expect } from '@playwright/test'
import type { Page } from '@playwright/test'

const title = '<img src=x onerror="window.injected=true">'
async function openBoard(page: Page, search = '') {
  const response = await page.request.post('/browser-ticket', { headers: { Authorization: 'Bearer web-fixture-secret' } })
  expect(response.ok()).toBe(true)
  const { ticket } = await response.json()
  await page.goto('/' + search + '#ticket=' + ticket)
  await expect(page.getByRole('button', { name: '#1 ' + title, exact: false })).toBeVisible()
}

test('list_detail_filters_survive_refresh', async ({ page }) => {
  await openBoard(page)
  await page.getByLabel('搜索', { exact: true }).fill('img')
  await page.getByLabel('阶段', { exact: true }).fill('review')
  await page.getByRole('button', { name: '#1 ' + title, exact: false }).click()
  await page.getByRole('button', { name: '设计', exact: true }).click()
  await expect(page.getByText('历史材料', { exact: true })).toBeVisible()
  await page.reload()
  await expect(page.getByLabel('搜索', { exact: true })).toHaveValue('img')
  await expect(page.getByLabel('阶段', { exact: true })).toHaveValue('review')
  await expect(page.getByRole('button', { name: '设计', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByText('历史材料', { exact: true })).toBeVisible()
})

test('native_closed_with_unmet_gates_is_visible', async ({ page }) => {
  await openBoard(page, '?task=1')
  await expect(page.getByRole('region', { name: '任务详情' }).getByText('已关闭，门禁未满足', { exact: true })).toBeVisible()
  await expect(page.getByText('quality 审核未完成', { exact: false })).toBeVisible()
})

test('malicious_html_is_text', async ({ page }) => {
  await openBoard(page, '?task=1&tab=designs')
  await expect(page.getByRole('heading', { name: '#1 ' + title })).toBeVisible()
  expect(await page.evaluate(() => (window as unknown as { injected?: boolean }).injected)).toBeUndefined()
  await expect(page.locator('img')).toHaveCount(0)
  await expect(page.locator('a')).toHaveCount(0)
})

test('historical_revision_diff_keeps_exact_revision_across_refresh', async ({ page }) => {
  const revisions: string[] = []
  page.on('request', request => { if (request.url().includes('/api?')) { const query = JSON.parse(new URL(request.url()).searchParams.get('query')!); if (query.kind === 'diff') revisions.push(query.revisionId) } })
  await openBoard(page, '?task=1&tab=deliveries')
  await page.getByRole('button', { name: '查看此版本 diff' }).click()
  await expect(page.getByRole('heading', { name: 'first.ts' })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('heading', { name: 'first.ts' })).toBeVisible()
  expect(revisions).toEqual(['revision-old', 'revision-old'])
})

test('long_diff_is_paged', async ({ page }) => {
  const cursors: unknown[] = []
  page.on('request', request => { if (request.url().includes('/api?')) { const query = JSON.parse(new URL(request.url()).searchParams.get('query')!); if (query.kind === 'diff') cursors.push(query.cursor) } })
  await openBoard(page, '?task=1&tab=diff')
  await expect(page.getByRole('heading', { name: 'first.ts' })).toBeVisible()
  await page.getByRole('button', { name: '更多材料' }).click()
  await expect(page.getByRole('heading', { name: 'second.ts' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'first.ts' })).toBeVisible()
  expect(cursors).toEqual([null, '10'])
})

test('disconnect_shows_retry_without_stuck_loading', async ({ page }) => {
  await page.route('**/api?*', route => route.abort())
  await openBoardWithoutWaiting(page)
  await expect(page.getByRole('alert')).toBeVisible()
  await page.unroute('**/api?*')
  await page.getByRole('button', { name: '重试' }).click()
  await expect(page.getByRole('button', { name: '#1 ' + title, exact: false })).toBeVisible()
})

async function openBoardWithoutWaiting(page: Page) {
  const response = await page.request.post('/browser-ticket', { headers: { Authorization: 'Bearer web-fixture-secret' } })
  const { ticket } = await response.json()
  await page.goto('/#ticket=' + ticket)
}

test('browser_never_calls_mutation_endpoint_and_fragment_is_removed', async ({ page }, testInfo) => {
  const writes: string[] = [], badFragments: string[] = []
  page.on('request', request => { if (request.method() !== 'GET' && !request.url().endsWith('/browser-session')) writes.push(request.url()) })
  await page.route('**/api?*', async route => { if (new URL(page.url()).hash) badFragments.push(page.url()); await route.continue() })
  await openBoard(page, '?task=1')
  await page.getByRole('button', { name: '检查', exact: true }).click()
  await expect(page.getByText('历史材料', { exact: true })).toBeVisible()
  expect(writes).toEqual([])
  expect(badFragments).toEqual([])
  expect(new URL(page.url()).hash).toBe('')
  await page.screenshot({ path: testInfo.outputPath('board-desktop.png'), fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('board-mobile.png'), fullPage: true })
})
