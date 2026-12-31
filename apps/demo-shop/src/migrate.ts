/** Applies the files in `migrations` that this database doesn't have yet. */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import pg from 'pg'

const dir = path.join(import.meta.dirname, '../migrations')
const db = new pg.Client({ connectionString: process.env.DATABASE_URL })
await db.connect()
await db.query('create table if not exists migrations (name text primary key)')
const done = new Set((await db.query('select name from migrations')).rows.map(r => r.name))
for (const name of readdirSync(dir).sort()) {
  if (done.has(name)) continue
  await db.query('begin')
  await db.query(readFileSync(path.join(dir, name), 'utf8'))
  await db.query('insert into migrations values ($1)', [name])
  await db.query('commit')
  console.log(`applied ${name}`)
}
await db.end()
