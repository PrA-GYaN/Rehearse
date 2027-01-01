/** Runs the real commands, on recordings made here. They need no Docker. */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type AgentEvent, FORMAT_VERSION, keyCheck, recordingFiles, recordingKey, sealLine } from '@rehearse/protocol'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startGitHub } from '../../../tests/github.ts'
import { formatSize } from './recordings.ts'

const SECRET = 'ab'.repeat(32)
const dir = mkdtempSync(path.join(tmpdir(), 'rehearse-recordings-'))
const recording = (name: string) => path.join(dir, '.rehearse/recordings', name)
const body = { encoding: 'utf8' as const, data: '' }

function save(name: string, startedAt: string, requests: number) {
  const files = recordingFiles(recording(name))
  mkdirSync(recording(name), { recursive: true })
  const salt = '12'.repeat(16)
  const key = recordingKey(Buffer.from(SECRET, 'hex'), salt)
  const events: AgentEvent[] = Array.from({ length: requests }, (_, i) => [
    { type: 'request' as const, request: i + 1, at: 0, method: 'GET', url: '/', headers: {} },
    { type: 'response' as const, request: i + 1, status: 200, headers: {}, requestBody: body, body, durationMs: 1, finished: true },
  ]).flat()
  events.push({ type: 'end', events: events.length })
  writeFileSync(files.events, `${sealLine(key, events.map(e => JSON.stringify(e)).join('\n'), 0)}\n`)
  writeFileSync(files.snapshot, Buffer.alloc(2_000_000))
  writeFileSync(files.meta, JSON.stringify({ version: FORMAT_VERSION, name, startedAt, command: ['node'], appDir: '', commit: null, salt, keyCheck: keyCheck(key) }))
}

function rehearse(args: string[], { input = '', env = {} }: { input?: string; env?: Record<string, string> } = {}) {
  return new Promise<{ code: number | null; output: string }>(resolve => {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, 'main.ts'), ...args], { cwd: dir, env: { ...process.env, TZ: 'UTC', REHEARSE_SECRET: SECRET, ...env } })
    let output = ''
    for (const s of [child.stdout, child.stderr]) s.on('data', d => { output += d })
    child.once('close', code => resolve({ code, output }))
    child.stdin.end(input)
  })
}

beforeAll(() => {
  save('older', '2026-12-30T10:00:00.000Z', 1)
  save('newer', '2026-12-31T09:05:00.000Z', 12)
  mkdirSync(recording('broken'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('rehearse list', () => {
  it('shows name, date, requests and size, newest first, and what is wrong with the rest', async () => {
    const { code, output } = await rehearse(['list'])
    expect(code).toBe(0)
    expect(output).toMatch(/^NAME +DATE +REQUESTS +SIZE\nnewer +2026-12-31 09:05 +12 +2\.0 MB\nolder +2026-12-30 10:00 +1 +2\.0 MB\nbroken +- +- +0 B\n/)
    expect(output).toContain("broken can't be used: its details are missing")
  })
  it('still lists recordings that belong to another key', async () => {
    const { code, output } = await rehearse(['list'], { env: { REHEARSE_SECRET: 'cd'.repeat(32) } })
    expect(code).toBe(0)
    expect(output).toContain("newer can't be used: this recording was encrypted with another key")
  })
})

describe('rehearse delete', () => {
  it('shows what will be removed, and keeps it unless the answer is yes', async () => {
    const [silent, ...answered] = await Promise.all(['', 'n\n', '\n', 'yess\n'].map(input => rehearse(['delete', 'newer'], { input })))
    for (const { code, output } of answered) {
      expect(output).toContain('Recording newer, from 2026-12-31 09:05, with 12 requests')
      for (const file of ['events.ndjson', 'meta.json', 'snapshot.dump (2.0 MB)']) expect(output).toContain(file)
      expect(output).toContain('Nothing was deleted.')
      expect(code).toBe(0)
    }
    expect(silent?.output).toContain('nobody answered')
    expect(silent?.code).toBe(2)
    expect(existsSync(recording('newer'))).toBe(true)
  })
  it('deletes only the named recording', async () => {
    for (const [name, args, input] of [['gone', [], 'y\n'], ['also-gone', ['--yes'], '']] as const) {
      save(name, '2026-12-29T10:00:00.000Z', 1)
      const { code, output } = await rehearse(['delete', name, ...args], { input })
      expect(output).toContain(`Deleted ${name}.`)
      expect(code).toBe(0)
      expect(existsSync(recording(name))).toBe(false)
    }
    expect(existsSync(recording('older'))).toBe(true)
  })
  it('refuses anything that is not a recording', async () => {
    const outside = path.join(dir, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, recording('link'))
    const wrong = [[], ['older', 'newer'], ['nothing-here'], ['..'], ['../../outside'], ['link']]
    for (const some of [wrong.slice(0, 3), wrong.slice(3)]) { // not all at once, for small computers
      for (const { code } of await Promise.all(some.map(args => rehearse(['delete', '--yes', ...args])))) expect(code).toBe(2)
    }
    expect(existsSync(outside) && existsSync(recording('older')) && existsSync(recording('newer'))).toBe(true)
  })
})

it('replaces an old result on the pull request when the rehearsal fails', async () => {
  const github = await startGitHub({ comments: [{ id: 1, body: '<!-- rehearse: missing -->\n### Rehearse: no differences', user: { login: 'github-actions[bot]', type: 'Bot' } }] })
  try {
    const { code, output } = await rehearse(['run', '--recording', 'missing', '--base', 'a', '--candidate', 'b', '--comment'], { env: github.env })
    expect(output).toContain('The comment on pull request 7 was updated.')
    expect(output).toContain('Rehearsal failed: recording not found: missing')
    expect(code).toBe(2)
    expect(github.comments.map(c => c.body)).toEqual([expect.stringContaining('### Rehearse: the rehearsal failed')])
  } finally { github.close() }
})

it('writes sizes in short form', () => {
  expect([0, 999, 1000, 9_960, 999_499, 999_600, 2_500_000_000].map(formatSize)).toEqual(['0 B', '999 B', '1.0 kB', '10 kB', '999 kB', '1.0 MB', '2.5 GB'])
})
