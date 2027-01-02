import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sendShopperTraffic } from '../bench/traffic/shoppers.ts'
import { Results } from '../packages/results/src/index.ts'
import { createShop } from './fixture.ts'

let shop: Awaited<ReturnType<typeof createShop>>
const edit = (file: string, from: string, to: string) => (dir: string) => {
  const full = path.join(dir, file)
  const text = readFileSync(full, 'utf8')
  if (!text.includes(from)) throw new Error(`text not found in ${file}`)
  writeFileSync(full, text.replace(from, to))
}
/** Runs a rehearsal, then reads what was saved. */
async function rehearse(candidate: string) {
  const { code, output } = await shop.run('--recording', 'few', '--base', 'main', '--candidate', candidate)
  const results = new Results(path.join(shop.dir, '.rehearse/results.db'), { readOnly: true })
  try {
    const saved = results.rehearsal(Number(/Saved as rehearsal (\d+)/.exec(output)?.[1] ?? results.rehearsals({ limit: 50, offset: 0 }).items.find(r => r.candidate === candidate)?.id))
    if (!saved) throw new Error(output)
    const findings = results.findings(saved.id, { limit: 50, offset: 0 }).items
    const requests = results.requests(saved.id, { changed: true, limit: 500, offset: 0 }).items
    return { code, output, saved, findings, requests, example: results.request(saved.id, findings[0]?.example ?? 1) }
  } finally { results.close() }
}

beforeAll(async () => {
  shop = await createShop()
  shop.branch('rounding', () => shop.applyPatch('bench/bugs/01-rounding.patch'))
  // The order is made and then undone, so nobody can open it later.
  shop.branch('fails', edit('src/app.ts', `      await client.query('commit')`, `      if (code === 'SAVE15') throw new Error('no such code')\n      await client.query('commit')`))
  shop.branch('login', edit('src/accounts.ts', 'derive(password, salt, 32), Buffer', 'derive(password.toUpperCase(), salt, 32), Buffer'))
  shop.branch('broken', dir => writeFileSync(path.join(dir, 'src/server.ts'), 'throw new Error("cannot start")\n'))
  expect((await shop.record('few', url => sendShopperTraffic(url, { visitors: 8, atOnce: 3 }))).code).toBe(0)
})
afterAll(() => shop?.destroy())

describe.concurrent('causes', () => {
  it('traces every changed total back to the checkout, as one finding', async () => {
    const { code, output, findings, requests, example } = await rehearse('rounding')
    expect(findings).toHaveLength(1)
    expect(findings[0]?.cause).toMatchObject({ kind: 'different-result', at: { what: expect.stringContaining('insert into orders') }, after: { what: expect.stringContaining('from cart_items') } })
    expect(findings[0]?.cause.line).toMatchObject({ file: 'src/pricing.ts', base: 7, candidate: 7, values: { base: expect.any(Number), candidate: expect.any(Number) } })
    expect(output).toMatch(/^First different line: src\/pricing\.ts:7\n {2}total: \d+ -> \d+$/m)
    expect(findings[0]?.changes.map(c => c.route)).toEqual(expect.arrayContaining(['POST /carts/*/checkout', 'GET /orders/*', 'database']))
    expect(requests.every(r => r.findingId === findings[0]?.id)).toBe(true)
    expect(output).toMatch(/^Finding 1: same data, different result \(\d+ requests\)$/m)
    expect(example?.details?.steps.filter(s => s.first)).toHaveLength(1)
    expect(JSON.stringify(example)).not.toContain('made-up-password')
    expect(code).toBe(1)
  })
  it('lists requests that fail because of an earlier failure under that one', async () => {
    const { findings, requests } = await rehearse('fails')
    const failed = findings.find(f => f.changes.some(c => c.route === 'POST /carts/*/checkout' && c.field === 'status'))
    expect(failed?.knockOnCount).toBeGreaterThan(0)
    expect(requests.filter(r => r.knockOn && r.findingId === failed?.id).some(r => r.route === 'GET /orders/*')).toBe(true)
  })
  it('hides the values of a line that uses a password', async () => {
    const { code, findings } = await rehearse('login')
    expect(findings[0]?.cause.line).toMatchObject({ file: 'src/accounts.ts', values: { base: '(hidden)', candidate: '(hidden)' } })
    expect(JSON.stringify(findings)).not.toContain('made-up-password')
    expect(code).toBe(1)
  })
  it('saves a failed rehearsal with its reason', async () => {
    const { code, saved, findings } = await rehearse('broken')
    expect(saved).toMatchObject({ status: 'failed', error: expect.stringContaining('cannot start') })
    expect(findings).toEqual([])
    expect(code).toBe(2)
  })
  it('has no findings when nothing changed', async () => {
    const { code, saved, findings } = await rehearse('main')
    expect(saved).toMatchObject({ status: 'done', changed: 0, reliable: true })
    expect(findings).toEqual([])
    expect(code).toBe(0)
  })
})
