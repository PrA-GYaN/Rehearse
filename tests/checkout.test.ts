import { execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { expectedRoundingChanges, sendSmokeTraffic } from '../bench/traffic/smoke.ts'
import { loadRecording } from '../packages/engine/src/index.ts'
import { createShop } from './fixture.ts'
import { startGitHub } from './github.ts'

let shop: Awaited<ReturnType<typeof createShop>>
const edit = (file: string, from: string, to: string) => (dir: string) => {
  const full = path.join(dir, file)
  const text = readFileSync(full, 'utf8')
  if (!text.includes(from)) throw new Error(`text not found in ${file}`)
  writeFileSync(full, text.replace(from, to))
}
const compare = (candidate: string) => shop.run('--recording', 'checkout', '--base', 'main', '--candidate', candidate)
const recording = () => path.join(shop.dir, '.rehearse/recordings/checkout')

beforeAll(async () => {
  shop = await createShop()
  shop.branch('rounding', () => shop.applyPatch('bench/bugs/01-rounding.patch'))
  shop.branch('refactor', edit('src/app.ts', `'select id, name, price_cents from products order by id'`, `'select p.id, p.name, p.price_cents from products p order by p.id asc'`))
  shop.branch('crash', edit('src/app.ts', `const code: string | undefined = req.body?.discountCode`, `const code: string | undefined = req.body?.discountCode\n    process.exit(3)`))
  shop.branch('broken', dir => appendFileSync(path.join(dir, 'src/server.ts'), '\nthrow new Error("cannot start")\n'))
  const { code, output } = await shop.record('checkout', sendSmokeTraffic)
  expect(output).toContain('Saved 50 requests')
  expect(code).toBe(0)
})
afterAll(() => shop?.destroy())

describe('recording', () => {
  it('links every query to its request and to a line of the app', () => {
    const { exchanges } = loadRecording(recording())
    expect(exchanges).toHaveLength(50)
    expect(exchanges.map(e => e.queries.length)).toEqual(Array(10).fill([1, 1, 2, 2, 6]).flat())
    expect(exchanges.flatMap(e => e.queries).every(q => /^src\/app\.ts:\d+$/.test(q.location ?? ''))).toBe(true)
    expect(exchanges[4]?.queries.map(q => q.sql.trim().split(' ')[0])).toEqual(['begin', 'select', 'insert', 'insert', 'delete', 'commit'])
  })
})

describe.concurrent('rehearsal', () => {
  it('finds nothing when the code has not changed', async () => {
    const { code, output } = await compare('main')
    expect(output).toContain('50 of 50 requests replayed. 50 matched, 0 changed.')
    expect(code).toBe(0)
  })
  it('finds nothing in a harmless refactor of a query', async () => {
    const { code, output } = await compare('refactor')
    expect(output).toContain('50 matched, 0 changed.')
    expect(code).toBe(0)
  })
  it('catches the checkout rounding bug, in exactly the right requests', async () => {
    const { code, output } = await compare('rounding')
    expect(expectedRoundingChanges.length).toBeGreaterThan(0)
    expect([...output.matchAll(/^#(\d+) POST \/carts\/\d+\/checkout$/gm)].map(m => Number(m[1]))).toEqual(expectedRoundingChanges)
    // only total_cents, in the response and in the saved order, and the value of the line that caused it
    expect(output.match(/^First different line: src\/pricing\.ts:7\n {2}total: \d+ -> \d+$/gm)).toHaveLength(1)
    expect(output.match(/^ {2}\S/gm)).toHaveLength(expectedRoundingChanges.length * 2 + 1)
    expect(output.match(/^ {2}orders #\d+\.total_cents: /gm)).toHaveLength(expectedRoundingChanges.length)
    expect(output).toMatch(/\$\.total_cents: \d+ -> \d+/)
    expect(code).toBe(1)
  })
  it('puts the causes on the pull request, and replaces them after the next push', async () => {
    const github = await startGitHub()
    try {
      const comment = (candidate: string) => shop.runWith(github.env, '--recording', 'checkout', '--base', 'main', '--candidate', candidate, '--comment')
      const first = await comment('rounding')
      expect(first.output).toContain('The comment on pull request 7 was added.')
      expect(first.code).toBe(1)
      const [posted] = github.comments
      expect(posted?.body).toContain(`### Rehearse: ${expectedRoundingChanges.length} of 50 requests changed`)
      expect(posted?.body).toMatch(/saved other values at src\/app\.ts:\d+/)
      expect(posted?.body).toContain('`$.total_cents`: changed')
      expect(posted?.body).toContain('First different line: `src/pricing.ts:7`')
      const values = [...first.output.matchAll(/total_cents: (\d+) -> (\d+)/g)].flatMap(m => [m[1], m[2]])
      expect(values.length).toBeGreaterThan(0)
      for (const v of values) expect(posted?.body).not.toContain(v)
      expect((await comment('main')).code).toBe(0)
      expect(github.comments).toHaveLength(1)
      expect(github.comments[0]?.body).toContain('### Rehearse: no differences in 50 requests')
    } finally { github.close() }
  })
  it('reports a crash in the new version as a difference', async () => {
    const { code, output } = await compare('crash')
    expect(output).toContain('stopped at request #5: the app crashed')
    expect(code).toBe(1)
  })
  it('never passes when the rehearsal itself fails', async () => {
    const broken = await compare('broken')
    expect(broken.output).toContain('cannot start')
    expect(broken.code).toBe(2)
    expect((await compare('no-such-branch')).code).toBe(2)
  })
  it('refuses an incomplete recording', async () => {
    const copy = path.join(shop.dir, '.rehearse/recordings/cut')
    cpSync(recording(), copy, { recursive: true })
    const file = path.join(copy, 'events.ndjson')
    const lines = readFileSync(file, 'utf8').split('\n')
    writeFileSync(file, lines.toSpliced(20, 1).join('\n'))
    const { code, output } = await shop.run('--recording', 'cut', '--base', 'main', '--candidate', 'main')
    expect(output).toContain('the recording is damaged or was changed')
    expect(code).toBe(2)
  })
})

it('leaves no worktrees or temporary code behind', () => {
  expect(execFileSync('git', ['worktree', 'list'], { cwd: shop.dir, encoding: 'utf8' }).trim().split('\n')).toHaveLength(1)
  expect(readdirSync(shop.temp).filter(f => f.startsWith('rehearse-'))).toEqual([])
})
