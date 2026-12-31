import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readEvents } from '@rehearse/protocol'
import { afterEach, expect, it } from 'vitest'

const FAKE_PG = `
class Client { query(sql, cb) { setImmediate(cb, null, { rows: [], rowCount: 0 }) } }
class Pool {
  connect(cb) { cb(null, new Client(), () => {}) }
  query(sql, cb) { this.connect((error, client) => client.query(sql, cb)) }
}
module.exports = { Client, Pool }`

const APP = `const http = require('node:http')
const pg = require('pg')
const pool = new pg.Pool(), client = new pg.Client()
const server = http.createServer((req, res) => {
  pool.query('first', () => {
    client.query('second', () => {
      pool.query('third', () => res.end('ok'))
    })
  })
}).listen(0, '127.0.0.1', async () => {
  await (await fetch('http://127.0.0.1:' + server.address().port)).text()
  setTimeout(() => process.exit(0), 50)
})`

let dir = ''
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('gives each query its own line, also inside the callback of another query', () => {
  dir = mkdtempSync(path.join(tmpdir(), 'rehearse-agent-'))
  mkdirSync(path.join(dir, 'node_modules/pg'), { recursive: true })
  writeFileSync(path.join(dir, 'node_modules/pg/index.js'), FAKE_PG)
  writeFileSync(path.join(dir, 'package.json'), '{}')
  writeFileSync(path.join(dir, 'app.js'), APP)
  const events = path.join(dir, 'events.ndjson')
  const agent = pathToFileURL(path.join(import.meta.dirname, 'index.ts')).href
  execFileSync(process.execPath, ['--import', agent, 'app.js'], {
    cwd: dir, timeout: 10_000, env: { ...process.env, NODE_OPTIONS: '', REHEARSE_EVENTS: events, REHEARSE_MODE: 'record' },
  })
  const queries = readEvents(events).filter(e => e.type === 'query')
  expect(queries.map(q => [q.sql, q.location])).toEqual([['first', 'app.js:5'], ['second', 'app.js:6'], ['third', 'app.js:7']])
})
