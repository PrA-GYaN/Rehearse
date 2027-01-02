/** Opens the report in a real browser. Needs `pnpm build` first. */
import { type ChildProcess, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { AxeBuilder } from '@axe-core/playwright'
import { type Browser, chromium, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Results } from '../packages/results/src/index.ts'

const TOTAL = 10_000
type Saved = Parameters<Results['finish']>[1]
const insert = 'insert into orders(id, total) values ($1, $2)'
const at = { request: 7, what: insert, base: 'src/checkout.ts:40', candidate: 'src/checkout.ts:42' }
const side = (total: string) => ({ status: 201, headers: {}, durationMs: 3, body: { id: 'o-7', items: Array.from({ length: 30 }, (_, n) => ({ n })), note: '<img src=x onerror="window.hacked=1">', total } })
const query = (text: string, input: unknown[], output: unknown[], location: string) => ({ type: 'query' as const, text, input, output, count: output.length, error: null, location, job: null })
const lines = 'select * from cart_items where cart_id = $1'

/** A checkout that rounds differently, among thousands of requests. */
const rounding: Saved = {
  total: TOTAL, fidelity: { matched: TOTAL, total: TOTAL, mismatches: [] }, background: [], unfinished: 0, candidateStopped: null, linesFailed: null, unstable: [],
  coverage: { changed: 9, notRun: [{ file: 'src/checkout.ts', from: 50, to: 52, lines: 2, version: 'candidate', name: 'refund' }], notLoaded: ['src/export.ts'], notChecked: [] },
  extraQueries: [{ route: 'GET /orders/*', query: lines, location: 'src/orders.ts:9', times: 41, timesBefore: 1, total: 43, totalBefore: 2, example: 7, requests: 3 }],
  database: { differences: [{ path: 'orders #o-7.total', kind: 'changed', base: '10.01', candidate: '10.02' }], ignored: [{ path: 'orders #o-7.at', reason: 'time' }], schemaChanges: [] },
  results: Array.from({ length: TOTAL }, (_, i) => {
    const checkout = i % 2 === 0
    return {
      request: i + 1, method: checkout ? 'POST' : 'GET', url: checkout ? `/carts/${i + 1}/checkout` : `/orders/${i + 1}`, route: checkout ? 'POST /carts/*/checkout' : 'GET /orders/*',
      swapped: 0, ignored: [], differences: checkout ? [{ path: '$.total', kind: 'changed' as const, base: '10.01', candidate: '10.02' }] : [],
    }
  }),
  findings: [{
    cause: { kind: 'different-result', key: 'rounding', at, after: null, text: 'Both versions read the same rows, but saved other values at src/checkout.ts:42.', line: { file: 'src/pricing.ts', base: 7, candidate: 8, name: 'total', values: { base: '10.01', candidate: '10.02' }, uses: [] } },
    requests: Array.from({ length: TOTAL / 2 }, (_, i) => i * 2 + 1), knockOn: [], example: 7, changes: [{ route: 'POST /carts/*/checkout', field: '$.total', kind: 'changed', count: TOTAL / 2 }],
  }],
  details: new Map([[7, {
    requestBody: { code: 'SAVE15' }, base: side('10.01'), candidate: side('10.02'),
    steps: [
      { base: query(lines, ['c-7'], [{ price: '3.33' }], 'src/checkout.ts:20'), candidate: query(lines, ['c-7'], [{ price: '3.33' }], 'src/checkout.ts:20'), different: false, first: false },
      { base: query(insert, ['o-7', '10.01'], [], 'src/checkout.ts:40'), candidate: query(insert, ['o-7', '10.02'], [], 'src/checkout.ts:42'), different: true, first: true },
    ],
  }]]),
}
const same: Saved = { ...rounding, coverage: null, extraQueries: [], total: 2, fidelity: { matched: 2, total: 2, mismatches: [] }, findings: [], details: new Map(), database: { differences: [], ignored: [], schemaChanges: [] }, results: rounding.results.slice(0, 2).map(r => ({ ...r, differences: [] })) }

const dir = mkdtempSync(path.join(tmpdir(), 'rehearse-report-'))
let server: ChildProcess
let browser: Browser
let url: string

/** `rehearse open`, as a user would start it. */
async function open(cwd: string, ...args: string[]) {
  const child = spawn(process.execPath, [path.resolve(import.meta.dirname, '../packages/cli/src/main.ts'), 'open', '--no-browser', ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  const exit = new Promise<number | null>(r => child.once('close', r))
  const ready = new Promise<string | null>(resolve => {
    for (const s of [child.stdout, child.stderr]) s.on('data', d => { output += d; const m = /The report is at (http:\S+)\n/.exec(output); if (m) resolve(m[1] as string) })
    void exit.then(() => resolve(null))
  })
  return { child, exit, address: await ready, output: () => output }
}

async function withPage(work: (page: Page) => Promise<void>, options: Parameters<Browser['newContext']>[0] = {}) {
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, ...options })
  const page = await context.newPage()
  page.setDefaultTimeout(20_000)
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push(m.text()) })
  try {
    await work(page)
    expect(errors).toEqual([])
  } finally { await context.close() }
}
const heading = (page: Page, name: string | RegExp) => page.getByRole('heading', { level: 1, name }).waitFor()

beforeAll(async () => {
  mkdirSync(path.join(dir, '.git')) // the results belong to the repository
  const results = new Results(path.join(dir, '.rehearse/results.db'))
  const start = (candidate: string) => results.start({ recording: 'checkout', base: 'main', candidate })
  results.finish(start('rounding'), rounding)
  results.finish(start('same'), same)
  results.fail(start('broken'), 'the app did not start listening')
  start('unfinished')
  results.finish(start('unreliable'), { ...same, fidelity: { matched: 1, total: 2, mismatches: [] } })
  results.close()
  const opened = await open(dir)
  if (!opened.address) throw new Error(opened.output())
  server = opened.child
  url = opened.address.replace(/\/$/, '')
  browser = await chromium.launch()
})
afterAll(async () => { await browser?.close(); server?.kill(); rmSync(dir, { recursive: true, force: true }) })

describe.concurrent('report', () => {
  it('leads from the list to the cause of the checkout bug', () => withPage(async page => {
    await page.goto(url)
    await page.getByRole('link', { name: 'rounding against main' }).click()
    await heading(page, '5,000 of 10,000 requests changed')
    await page.getByRole('link', { name: 'Same data, different result' }).click()
    await heading(page, 'Same data, different result')
    expect(await page.locator('.where').innerText()).toMatch(/First line that is different\s+src\/pricing\.ts:8, line 7 in the old version[\s\S]*"10\.01" became "10\.02"[\s\S]*src\/checkout\.ts:42/)
    await page.getByRole('link', { name: 'See the simplest example, request 7' }).click()
    await heading(page, /POST \/carts\/7\/checkout/)
    const first = page.locator('.step.is-first')
    expect(await first.count()).toBe(1)
    expect(await first.innerText()).toMatch(/First difference[\s\S]*insert into orders[\s\S]*src\/checkout.ts:40[\s\S]*10\.01[\s\S]*src\/checkout.ts:42[\s\S]*10\.02/)
    const changed = page.locator('.json tr.changed')
    expect(await changed.innerText()).toMatch(/total: "10\.01"\s+total: "10\.02"/)
    await page.getByRole('button', { name: /Show \d+ lines without differences/ }).click()
    await page.getByText('n: 12', { exact: true }).first().waitFor()
    // Recorded content is shown as text and never runs.
    await page.getByText('onerror=').first().waitFor()
    expect(await page.evaluate(() => (window as any).hacked)).toBeUndefined()
  }))

  it('warns about changed lines that never ran, and about repeated queries', () => withPage(async page => {
    await page.goto(`${url}/rehearsals/1`)
    await page.getByRole('heading', { name: '2 of 9 changed lines never ran' }).waitFor()
    await page.getByText('src/checkout.ts:50-52').waitFor()
    await page.getByText('src/export.ts').waitFor()
    await page.getByRole('heading', { name: 'GET /orders/* now makes up to 43 queries instead of 2' }).waitFor()
    await page.getByRole('link', { name: 'request 7', exact: true }).click()
    await heading(page, /carts\/7/)
    await page.goto(`${url}/rehearsals/2`)
    await page.getByText('Which of the changed lines ran could not be measured.').waitFor()
  }))

  it('searches and filters', () => withPage(async page => {
    await page.goto(`${url}/rehearsals/1/requests`)
    await page.getByText('5,000 requests').waitFor()
    await page.getByLabel('Show').selectOption('all')
    await page.getByText('10,000 requests').waitFor()
    await page.getByLabel('Search').fill('/orders/77')
    await page.getByText('55 requests').waitFor()
    await page.goto(`${url}/rehearsals/1?kind=unknown`)
    await page.getByText('No finding matches.').waitFor()
    await page.getByRole('button', { name: 'Clear the filters' }).click()
    await page.getByRole('link', { name: 'Same data, different result' }).waitFor()
  }))

  it('explains empty, failed, unfinished, unreliable and missing results', () => withPage(async page => {
    const states: [string, string, string][] = [
      ['/rehearsals/2', 'Nothing changed', 'Both versions behaved the same for every request.'],
      ['/rehearsals/3', 'The rehearsal failed', 'the app did not start listening'],
      ['/rehearsals/4', 'Not finished yet', 'still running, or was interrupted'],
      ['/rehearsals/5', 'These results can’t be trusted', 'Only 50% of requests'],
      ['/rehearsals/99', 'Not found', 'no such page'],
      ['/rehearsals/2/findings/1', 'Not found', 'There is no page at this address'],
      ['/nothing', 'Not found', 'There is no page at this address'],
    ]
    for (const [at, title, text] of states) {
      await page.goto(url + at)
      await heading(page, title)
      await page.getByText(text).first().waitFor()
    }
    let release = () => {}
    const waiting = new Promise<void>(r => { release = r })
    await page.route('**/api/rehearsals/1/ignored', async route => { await waiting; await route.abort() })
    await page.goto(`${url}/rehearsals/1/ignored`)
    await page.getByText('Loading the ignored fields…').waitFor()
    release()
    await heading(page, 'This could not be loaded')
    await page.unroute('**/api/rehearsals/1/ignored')
    await page.getByRole('button', { name: 'Try again' }).click()
    await page.getByRole('cell', { name: 'orders.at' }).waitFor()
  }))

  it('can be used with only the keyboard', () => withPage(async page => {
    await page.goto(`${url}/rehearsals/1`)
    await heading(page, /requests changed/)
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Skip to content')
    const link = page.getByRole('link', { name: 'Same data, different result' })
    for (let i = 0; i < 15 && !(await link.evaluate(e => e === document.activeElement)); i++) await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await heading(page, 'Same data, different result')
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('main')
  }))

  it.each(['light', 'dark'] as const)('has enough contrast, labels and room on a phone (%s)', colorScheme => withPage(async page => {
    for (const at of ['/', '/rehearsals/1', '/rehearsals/1/findings/1', '/rehearsals/1/requests', '/rehearsals/1/requests/7', '/rehearsals/1/database', '/rehearsals/1/ignored', '/rehearsals/3']) {
      await page.goto(url + at, { waitUntil: 'networkidle' })
      const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
      expect(violations.map(v => `${at} ${v.id}: ${v.nodes[0]?.html}`)).toEqual([])
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), at).toBeLessThanOrEqual(0)
    }
  }, { colorScheme, viewport: { width: 390, height: 800 } }))

  it('rehearse open explains what is wrong, and stops with Ctrl+C', async () => {
    for (const [args, text] of [[['99'], 'rehearsal 99 was not found'], [['x'], 'open takes the number of one rehearsal'], [['--port', '-1'], '--port']] as const) {
      const { address, output, exit } = await open(dir, ...args)
      expect([address, await exit]).toEqual([null, 2])
      expect(output()).toContain(text)
    }
    const { child, address, exit } = await open(dir, '3')
    expect(address).toMatch(/\/rehearsals\/3$/)
    child.kill('SIGINT')
    expect(await exit).toBe(0)
  })
})

// On its own, so that other tests don't slow it down.
describe('long lists', () => {
  it('scrolls through thousands of requests smoothly', () => withPage(async page => {
    await page.goto(`${url}/rehearsals/1/requests?show=all`)
    await page.locator('a[href$="/requests/2"]').waitFor()
    const slowFrame = () => page.evaluate(async () => {
      const gaps: number[] = []
      let last = performance.now()
      for (let y = 0; y < 60_000; y += 500) {
        window.scrollTo(0, y)
        await new Promise(requestAnimationFrame)
        const now = performance.now()
        gaps.push(now - last)
        last = now
      }
      return gaps.sort((a, b) => a - b)[Math.floor(gaps.length * 0.95)] as number
    })
    // Other programs can only make it slower, so the best of three is closest to the page itself.
    expect(Math.min(await slowFrame(), await slowFrame(), await slowFrame())).toBeLessThan(50)
    expect(await page.locator('.long li').count()).toBeLessThan(100)
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
    await page.locator('a[href$="/requests/10000"]').waitFor()
  }))
})
