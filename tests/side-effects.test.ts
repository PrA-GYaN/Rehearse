import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sendShopperTraffic } from '../bench/traffic/shoppers.ts'
import { loadRecording } from '../packages/engine/src/index.ts'
import { createShop } from './fixture.ts'
import { startOutside } from './outside.ts'

let shop: Awaited<ReturnType<typeof createShop>>
let outside: Awaited<ReturnType<typeof startOutside>>
let recorded = { calls: 0, connections: 0 }
const edit = (file: string, from: string, to: string) => (dir: string) => {
  const full = path.join(dir, file)
  const text = readFileSync(full, 'utf8')
  if (!text.includes(from)) throw new Error(`text not found in ${file}`)
  writeFileSync(full, text.replace(from, to))
}
const compare = (candidate: string, ...more: string[]) => shop.run('--recording', 'buyers', '--base', 'main', '--candidate', candidate, ...more)

const CHARGE = 'const chargeId = await charge(reference, total_cents)'
beforeAll(async () => {
  outside = await startOutside()
  shop = await createShop(outside.env)
  shop.branch('double-charge', edit('src/app.ts', CHARGE, `${CHARGE}\n      await charge(reference, total_cents).catch(() => null)`))
  shop.branch('wrong-amount', edit('src/services.ts', 'amount_cents: amountCents', 'amount_cents: amountCents + 1'))
  shop.branch('payment-not-saved', edit('src/app.ts', 'if (chargeId) await client', 'if (!chargeId) await client'))
  shop.branch('no-receipt', edit('src/app.ts', 'if (account && boss)', 'if (!account && boss)'))
  shop.branch('new-column', dir => writeFileSync(path.join(dir, 'migrations/002-stock.sql'), 'alter table products add column stock int not null default 7;'))
  // Goes around everything Rehearse redirects, to every address where this computer might answer.
  shop.branch('phones-home', edit('src/services.ts', 'export async function charge(', `import net from 'node:net'
for (const host of ['127.0.0.1', '172.17.0.1', 'host.docker.internal', '1.1.1.1']) net.connect(${outside.port}, host).on('error', e => console.error(host, e.message))
export async function charge(`))
  const { code, output } = await shop.record('buyers', url => sendShopperTraffic(url, { visitors: 6, atOnce: 3 }))
  expect(output).toContain('Saved')
  expect(code).toBe(0)
  recorded = { calls: outside.calls.length, connections: outside.connections }
})
afterAll(async () => {
  await shop?.destroy()
  outside?.close()
})

describe.concurrent('side effects', () => {
  it('records each call and job with the request that caused it', () => {
    const { exchanges } = loadRecording(path.join(shop.dir, '.rehearse/recordings/buyers'))
    const checkouts = exchanges.filter(e => e.request.url.endsWith('/checkout'))
    const paths = (e: (typeof exchanges)[number]) => e.outgoing.map(c => new URL(c.url).pathname)
    expect(checkouts.length).toBeGreaterThan(4)
    for (const c of checkouts) {
      const loggedIn = Boolean(c.request.headers.cookie)
      expect(paths(c)).toEqual(loggedIn ? ['/charges', '/messages'] : ['/charges'])
      expect(c.jobs.map(j => [j.name, j.failed])).toEqual(loggedIn ? [['receipt', false]] : [])
      expect(c.outgoing[0]?.location).toMatch(/^src\/services\.ts:\d+$/)
    }
    expect(exchanges.flatMap(e => e.outgoing)).toHaveLength(recorded.calls)
  })
  it('finds nothing when the code has not changed', async () => {
    const { code, output } = await compare('main')
    expect(output).toMatch(/(\d+) of \1 requests replayed\. \1 matched, 0 changed\./)
    expect(output).toMatch(/(\d+) of \1 requests gave the recorded answer/)
    expect(output).not.toContain('differences')
    expect(code).toBe(0)
  })
  it('catches a duplicate charge', async () => {
    const { code, output } = await compare('double-charge')
    expect(output).toMatch(/call POST http:\/\/127\.0\.0\.1:\d+\/charges: new, /)
    expect(code).toBe(1)
  })
  it('catches a charge with the wrong amount', async () => {
    const { code, output } = await compare('wrong-amount')
    expect(output).toMatch(/call POST \S+\/charges\.body\.amount_cents: (\d+) -> \d+/)
    expect(code).toBe(1)
  })
  it('catches a missing database write that no response shows', async () => {
    const { code, output } = await compare('payment-not-saved')
    expect(output).toContain(' 0 changed.')
    expect(output).toMatch(/^Final database: \d+ differences\n {2}payments #1: missing, was /m)
    expect(code).toBe(1)
  })
  it('catches an email that is no longer sent', async () => {
    const { code, output } = await compare('no-receipt')
    expect(output).toMatch(/call POST \S+\/messages: missing, was /)
    expect(output).toContain('job receipt done: 1 -> 0')
    expect(code).toBe(1)
  })
  it('runs migrations, and lists a new column as a schema change only', async () => {
    const { code, output } = await compare('new-column', '--migrate', 'node src/migrate.ts')
    expect(output).toMatch(/Schema changes, not counted as differences:\n {2}column products\.stock added/)
    expect(output).toContain(' 0 changed.')
    expect(output).not.toContain('Final database')
    expect(code).toBe(0)
  })
  it('gives code that bypasses the redirect no way out', async () => {
    const { code, output } = await compare('phones-home')
    expect(output).toContain(' 0 changed.')
    expect(code).toBe(0)
  })
})

it('never contacted the real services during a replay', () => {
  expect(recorded.calls).toBeGreaterThan(0)
  expect({ calls: outside.calls.length, connections: outside.connections }).toEqual(recorded)
})
