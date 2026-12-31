import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import type { Express, Request } from 'express'
import type pg from 'pg'

export interface Account { id: string; email: string; name: string; phone: string | null }

const DAY_MS = 24 * 60 * 60 * 1000
const derive = promisify<string, string, number, Buffer>(scrypt)
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex')
  return `${salt}:${(await derive(password, salt, 32)).toString('hex')}`
}

async function checkPassword(password: string, stored: string) {
  const [salt = '', hash = ''] = stored.split(':')
  return timingSafeEqual(await derive(password, salt, 32), Buffer.from(hash, 'hex'))
}

const sessionToken = (req: Request) => /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie ?? '')?.[1]

export async function currentAccount(db: pg.Pool, req: Request): Promise<Account | null> {
  const token = sessionToken(req)
  if (!token) return null
  const { rows } = await db.query(
    `select a.id, a.email, a.name, a.phone from sessions s join accounts a on a.id = s.account_id
     where s.token_hash = $1 and s.expires_at > now()`, [sha256(token)])
  return rows[0] ?? null
}

export function addAccountRoutes(app: Express, db: pg.Pool) {
  app.post('/accounts', async (req, res) => {
    const { email, name, password } = req.body ?? {}
    if (![email, name, password].every(v => typeof v === 'string' && v)) return void res.status(400).json({ error: 'email, name and password are required' })
    const { rows } = await db.query(
      `insert into accounts(email, name, password_hash) values ($1, $2, $3)
       on conflict (email) do nothing returning id, email, name, created_at`, [email, name, await hashPassword(password)])
    if (!rows[0]) return void res.status(409).json({ error: 'email already used' })
    res.status(201).json(rows[0])
  })

  app.post('/login', async (req, res) => {
    const { email, password } = req.body ?? {}
    const { rows } = await db.query('select id, email, name, password_hash from accounts where email = $1', [email])
    const account = rows[0]
    if (!account || !(await checkPassword(String(password), account.password_hash))) return void res.status(401).json({ error: 'wrong email or password' })
    const token = randomBytes(32).toString('base64url')
    await db.query('insert into sessions(token_hash, account_id) values ($1, $2)', [sha256(token), account.id])
    res.cookie('sid', token, { httpOnly: true, sameSite: 'lax', expires: new Date(Date.now() + DAY_MS) })
    res.json({ id: account.id, email: account.email, name: account.name })
  })

  app.post('/logout', async (req, res) => {
    const token = sessionToken(req)
    if (token) await db.query('delete from sessions where token_hash = $1', [sha256(token)])
    res.clearCookie('sid').status(204).end()
  })

  app.get('/me', async (req, res) => {
    const account = await currentAccount(db, req)
    if (!account) return void res.status(401).json({ error: 'not logged in' })
    res.json(account)
  })

  /** Only changes what is sent. A phone number of null removes it. */
  app.patch('/me', async (req, res) => {
    const account = await currentAccount(db, req)
    if (!account) return void res.status(401).json({ error: 'not logged in' })
    const { name, phone } = req.body ?? {}
    const { rows } = await db.query(
      `update accounts set name = coalesce($2, name), phone = case when $3 then $4 else phone end
       where id = $1 returning id, email, name, phone`, [account.id, name ?? null, phone !== undefined, phone ?? null])
    res.json(rows[0])
  })
}
