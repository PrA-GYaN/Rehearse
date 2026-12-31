import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { formatTag, REQUEST_HEADER } from '@rehearse/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const KEY = '0123456789abcdef0123456789abcdef'
const AT = Date.parse('2026-01-02T03:04:05.000Z')
/** Prints what the app sees for each request header it is called with. */
const APP = `
import http from 'node:http'
import { getRandomValues, randomBytes, randomInt, randomUUID } from 'node:crypto'
const values = () => ({ math: Math.random(), uuid: randomUUID(), web: crypto.randomUUID(), bytes: randomBytes(40).toString('hex'),
  int: randomInt(5, 10), array: [...crypto.getRandomValues(new Uint16Array(3)), ...getRandomValues(new Uint8Array(20))] })
const server = http.createServer(async (req, res) => {
  if (req.url === '/extra') Math.random()
  const now = [Date.now(), +new Date(), Date.parse(Date())]
  await new Promise(r => setTimeout(r, 20))
  const d = new Date(0)
  res.end(JSON.stringify({ now, later: Date.now(), dates: [d instanceof Date, d.constructor === Date, d.toISOString()], header: req.headers['${REQUEST_HEADER}'] ?? null, ...values() }))
}).listen(0, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port, now: Date.now() })))`

let dir = ''
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'rehearse-agent-')); writeFileSync(path.join(dir, 'app.mjs'), APP) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

async function run(calls: [url: string, tag?: string][], env: Record<string, string> = {}) {
  const agent = pathToFileURL(path.join(import.meta.dirname, 'index.ts')).href
  const child = spawn(process.execPath, ['--import', agent, 'app.mjs'], {
    cwd: dir, timeout: 10_000,
    env: { PATH: process.env.PATH, REHEARSE_EVENTS: path.join(dir, 'e'), REHEARSE_MODE: 'replay', REHEARSE_KEY: KEY, REHEARSE_CLOCK: String(AT - 60_000), ...env },
  })
  try {
    const start = await new Promise<any>((resolve, reject) => {
      let errors = ''
      child.stderr.on('data', d => { errors += d })
      child.stdout.once('data', d => resolve(JSON.parse(String(d))))
      child.once('close', () => reject(new Error(errors)))
    })
    const out = [start]
    for (const [url, header] of calls) {
      out.push(await (await fetch(`http://127.0.0.1:${start.port}${url}`, { headers: header ? { [REQUEST_HEADER]: header } : {} })).json())
    }
    return out
  } finally {
    child.kill('SIGKILL')
  }
}
const tag = (request: number, at = AT) => formatTag({ request, at }, KEY)

describe('replay mode', () => {
  it('starts each request at its recorded time, and lets the clock run', async () => {
    const [start, first, second] = await run([['/', tag(1)], ['/', tag(2, AT + 3_600_000)]])
    expect(start.now - (AT - 60_000)).toBeLessThan(5000)
    for (const now of first.now) expect(Math.abs(now - AT)).toBeLessThan(1500)
    expect(first.later - first.now[0]).toBeGreaterThanOrEqual(19)
    expect(second.now[0] - (AT + 3_600_000)).toBeLessThan(1000)
    expect(first.dates).toEqual([true, true, '1970-01-01T00:00:00.000Z'])
  })
  it('gives the same random values for the same request, and others for the next', async () => {
    const pick = ({ math, uuid, web, bytes, int, array }: any) => ({ math, uuid, web, bytes, int, array })
    const [, a, b] = await run([['/', tag(1)], ['/', tag(2)]])
    const [, again, extra] = await run([['/', tag(1)], ['/extra', tag(2)]])
    expect(pick(again)).toEqual(pick(a))
    expect(new Set([a.uuid, a.web, b.uuid, b.web]).size).toBe(4)
    expect(a.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(a.bytes).toHaveLength(80)
    expect(a.int).toBeGreaterThanOrEqual(5)
    expect(a.int).toBeLessThan(10)
    // one extra Math.random() doesn't move the tokens
    expect(extra.math).not.toBe(b.math)
    expect([extra.uuid, extra.bytes]).toEqual([b.uuid, b.bytes])
  })
  it('hides its header from the app, and ignores a request with the wrong key', async () => {
    const [, ok, wrong] = await run([['/', tag(1)], ['/', formatTag({ request: 1, at: 0 }, 'f'.repeat(32))]])
    expect([ok.header, wrong.header]).toEqual([null, null])
    expect(wrong.uuid).not.toBe(ok.uuid)
    expect(wrong.now[0]).toBeGreaterThan(AT - 1000)
  })
  it('refuses to start in production, or without a key', async () => {
    await expect(run([], { NODE_ENV: 'production' })).rejects.toThrow(/not allowed when NODE_ENV=production/)
    await expect(run([], { REHEARSE_KEY: '' })).rejects.toThrow(/can only be started by/)
  })
})

it('leaves time and randomness alone while recording', async () => {
  const [start, a] = await run([['/', tag(1)]], { REHEARSE_MODE: 'record' })
  const [, b] = await run([['/', tag(1)]], { REHEARSE_MODE: 'record' })
  expect(Math.abs(start.now - Date.now())).toBeLessThan(60_000)
  expect(a.uuid).not.toBe(b.uuid)
  expect(a.bytes).not.toBe(b.bytes)
})
