import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sendShopperTraffic } from '../bench/traffic/shoppers.ts'
import { createShop } from './fixture.ts'

let shop: Awaited<ReturnType<typeof createShop>>
let sent = 0
let expires = 0
const edit = (file: string, from: string, to: string) => (dir: string) => {
  const full = path.join(dir, file)
  const text = readFileSync(full, 'utf8')
  if (!text.includes(from)) throw new Error(`text not found in ${file}`)
  writeFileSync(full, text.replace(from, to))
}
const compare = (base: string, candidate: string, recording = 'few') => shop.run('--recording', recording, '--base', base, '--candidate', candidate)

/** Someone who logged in before the recording started. The session runs out soon after it ends. */
const TOKEN = 'made-up-session-token-0001'
async function addOldSession(url: string) {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  const { rows } = await client.query(
    `with a as (insert into accounts(email, name, password_hash) values ('old@example.com', 'Old', 'x') returning id)
     insert into sessions(token_hash, account_id, expires_at) select $1, id, now() + interval '60 seconds' from a returning expires_at`,
    [createHash('sha256').update(TOKEN).digest('hex')])
  await client.end()
  return Number(rows[0].expires_at)
}

beforeAll(async () => {
  shop = await createShop()
  shop.branch('extra-random', edit('src/accounts.ts', `const token = randomBytes(32)`, `randomBytes(8)\n    const token = randomBytes(32)`))
  shop.branch('leak', edit('src/orders.ts', `where o.account_id = $1 order by`, `where $1::uuid is not null order by`))
  shop.branch('script-cookie', edit('src/accounts.ts', 'httpOnly: true, ', ''))
  shop.branch('no-logins', edit('src/accounts.ts', 's.expires_at > now()', 's.expires_at < now()'))
  expires = await addOldSession(shop.databaseUrl)
  const { code, output } = await shop.record('shoppers', async url => {
    const me = await fetch(`${url}/me`, { headers: { cookie: `sid=${TOKEN}` } })
    if (me.status !== 200) throw new Error(`the old session returned ${me.status}`)
    sent = 1 + await sendShopperTraffic(url, { visitors: 32, atOnce: 5 })
  })
  expect(output).toContain(`Saved ${sent} requests`)
  expect(code).toBe(0)
  expect(sent).toBeGreaterThanOrEqual(500)
  // A shorter recording is enough to find one bug.
  expect((await shop.record('few', url => sendShopperTraffic(url, { visitors: 6, atOnce: 3, first: 101 }))).code).toBe(0)
  await new Promise(r => setTimeout(r, Math.max(0, expires - Date.now()) + 1000))
})
afterAll(() => shop?.destroy())

describe.concurrent('logins and multi-step visits', () => {
  it('finds nothing when the code has not changed, even after a session has expired', async () => {
    const { code, output } = await compare('main', 'main', 'shoppers')
    expect(output).toContain(`${sent} of ${sent} requests replayed. ${sent} matched, 0 changed.`)
    expect(output).toContain(`${sent} of ${sent} requests gave the recorded answer`)
    expect(output).toMatch(/Replaced \d+ recorded IDs and tokens/)
    expect(code).toBe(0)
  })
  it('finds nothing when a new version only uses more random values', async () => {
    const { code, output } = await compare('main', 'extra-random')
    expect(output).toContain('0 changed.')
    expect(code).toBe(0)
  })
  it('catches a customer seeing the orders of others', async () => {
    const { code, output } = await compare('main', 'leak')
    expect(output).toMatch(/^#\d+ GET \/orders$/m)
    expect(code).toBe(1)
  })
  it('catches a login cookie that scripts can read', async () => {
    const { code, output } = await compare('main', 'script-cookie')
    expect(output).toContain('cookie.sid.httponly: missing, was true')
    expect(code).toBe(1)
  })
  it('does not pass when both versions reject every login in the same way', async () => {
    const { code, output } = await compare('no-logins', 'no-logins')
    expect(output).toMatch(/^WARNING: these results may be unreliable/)
    expect(output).toContain('0 changed.')
    expect(code).toBe(2)
  })
})
