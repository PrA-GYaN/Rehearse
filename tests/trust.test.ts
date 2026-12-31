import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sendShopperTraffic } from '../bench/traffic/shoppers.ts'
import { loadRecording, Secrets } from '../packages/engine/src/index.ts'
import { createShop } from './fixture.ts'

let shop: Awaited<ReturnType<typeof createShop>>
const edit = (file: string, from: string, to: string) => (dir: string) => {
  const full = path.join(dir, file)
  const text = readFileSync(full, 'utf8')
  if (!text.includes(from)) throw new Error(`text not found in ${file}`)
  writeFileSync(full, text.replace(from, to))
}
const compare = (base: string, candidate: string, recording = 'few') => shop.run('--recording', recording, '--base', base, '--candidate', candidate)
const recording = () => path.join(shop.dir, '.rehearse/recordings/few')

const PRODUCT = `    if (!rows[0]) return void res.status(404).json({ error: 'product not found' })\n    res.json(rows[0])`
const product = (json: string) => edit('src/app.ts', PRODUCT, PRODUCT.replace('res.json(rows[0])', `res.json(${json})`))
beforeAll(async () => {
  shop = await createShop()
  // The time since the app started is different in every replay.
  const noisy = product('{ ...rows[0], uptime: performance.now() }')
  shop.branch('noisy', noisy)
  shop.branch('noisy-text', product('{ ...rows[0], uptime: String(performance.now()) }'))
  shop.branch('noisy-price', product('{ ...rows[0], price_cents: performance.now() }'))
  shop.branch('loud', product('{ ...rows[0], name: rows[0].name.toUpperCase() }'))
  shop.branch('shows-token', edit('src/accounts.ts', 'res.json({ id: account.id,', 'res.json({ token, note: "use " + token, id: account.id,'))
  shop.branch('prints-password', edit('src/accounts.ts', 'const token = randomBytes(32)', 'console.error("login with " + password)\n    process.exit(3)\n    const token = randomBytes(32)'))
  const { code } = await shop.record('few', url => sendShopperTraffic(url, { visitors: 5, atOnce: 3 }))
  expect(code).toBe(0)
  // The noisy version needs a recording of its own, or it would not match what was recorded.
  const file = path.join(shop.dir, 'src/app.ts')
  const original = readFileSync(file, 'utf8')
  noisy(shop.dir)
  expect((await shop.record('noisy', url => sendShopperTraffic(url, { visitors: 5, atOnce: 3, first: 101 }))).code).toBe(0)
  writeFileSync(file, original)
})
afterAll(() => shop?.destroy())

describe.concurrent('noise', () => {
  it('ignores a field that changes by itself, and says so', async () => {
    const { code, output } = await compare('noisy', 'noisy', 'noisy')
    expect(output).toContain(' 0 changed.')
    expect(output).toMatch(/(\d+) of \1 requests gave the recorded answer/)
    expect(output).toMatch(/^- GET \/products\/\* \$\.uptime: also changes when the old version is replayed twice \(\d+x\)$/m)
    expect(code).toBe(0)
  })
  it('still sees that a noisy field got another type', async () => {
    const { code, output } = await compare('noisy', 'noisy-text', 'noisy')
    expect(output).toMatch(/\$\.uptime: [\d.]+ -> "/)
    expect(code).toBe(1)
  })
  it('never ignores a price, and warns that the change may not be to blame', async () => {
    const { code, output } = await compare('noisy-price', 'noisy-price')
    expect(output).toMatch(/\$\.price_cents: /)
    expect(output).toMatch(/may not be the cause:\n- GET \/products\/\* \$\.price_cents$/m)
    expect(code).toBe(1)
  })
})

describe.concurrent('secrets', () => {
  it('writes nothing readable to the recording', () => {
    const files = readdirSync(recording())
    expect(files.sort()).toEqual(['events.ndjson', 'meta.json', 'snapshot.dump'])
    for (const f of files) {
      const text = readFileSync(path.join(recording(), f), 'latin1')
      for (const s of ['made-up-password', 'shopper1', 'PGDMP', 'Notebook']) expect(text).not.toContain(s)
      expect(statSync(path.join(recording(), f)).size).toBeGreaterThan(0)
    }
    expect(readFileSync(path.join(shop.dir, '.rehearse/.gitignore'), 'utf8')).toBe('*\n')
  })
  it('hides a token that the new version shows', async () => {
    const { code, output } = await compare('main', 'shows-token')
    expect(output).toContain('$.token: new, "(hidden)"')
    expect(output).toContain('$.note: new, "use (hidden)"')
    const secrets = new Secrets()
    for (const e of loadRecording(recording()).exchanges) secrets.learnExchange(e)
    expect(secrets.text(output)).toBe(output)
    expect(code).toBe(1)
  })
  it('hides a password that a crashing version prints', async () => {
    const { code, output } = await compare('main', 'prints-password')
    expect(output).toContain('login with (hidden)')
    expect(output).not.toContain('made-up-password')
    expect(code).toBe(1)
  })
  it('refuses to open a recording with another key', async () => {
    const own = process.env.REHEARSE_SECRET
    process.env.REHEARSE_SECRET = '0'.repeat(64)
    try { expect(() => loadRecording(recording())).toThrow('encrypted with another key') } finally { process.env.REHEARSE_SECRET = own }
  })
})

it('uses the rules in rehearse.config.ts', async () => {
  const file = path.join(shop.dir, 'rehearse.config.ts')
  writeFileSync(file, `export default { ignore: [{ route: 'GET /products/*', field: '$.name', reason: 'names are now in capitals' }] }\n`)
  const { code, output } = await compare('main', 'loud')
  expect(output).toMatch(/^- GET \/products\/\* \$\.name: your rule: names are now in capitals \(\d+x\)$/m)
  expect(code).toBe(0)
  writeFileSync(file, `export default { ignore: [{ field: '$.name' }] }\n`)
  const bad = await compare('main', 'loud')
  expect(bad.output).toContain('the rule for $.name in ignore needs a reason')
  expect(bad.code).toBe(2)
})
