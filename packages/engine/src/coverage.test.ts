import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type CoverageEvent, readEvents } from '@rehearse/protocol'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { agentUrl } from './app.ts'
import { findCoverage } from './coverage.ts'

let dir: string
beforeAll(() => { dir = mkdtempSync(path.join(tmpdir(), 'rehearse-coverage-')) })
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** Runs a small server with the real agent, then reads which code ran. */
function version(name: string, files: Record<string, string>): { cwd: string; coverage: CoverageEvent | null } {
  const cwd = path.join(dir, name)
  for (const [file, text] of Object.entries({ 'package.json': '{"type":"module"}', ...files })) {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true })
    writeFileSync(path.join(cwd, file), text)
  }
  const events = path.join(dir, `${name}.ndjson`)
  execFileSync(process.execPath, ['--import', agentUrl, 'src/main.ts'], { cwd, env: { ...process.env, NODE_ENV: 'test', REHEARSE_EVENTS: events, REHEARSE_MODE: 'replay', REHEARSE_COVERAGE: '1', REHEARSE_KEY: 'a'.repeat(32) } })
  return { cwd, coverage: readEvents(events).find(e => e.type === 'coverage') ?? null }
}
const main = `import http from 'node:http'
import { price } from './price.ts'
const server = http.createServer(() => {}).listen(0, '127.0.0.1', () => { price(1); server.close() })
`
const price = (body: string, more = '') => `interface Item { name: string } // é 😀
export function price(n: number): number {
${body}
}
${more}`

it('names changed lines that never ran, also inside a function that did', async () => {
  const base = version('a', { 'src/main.ts': main, 'src/price.ts': price('  return n'), 'src/old.ts': 'export const a = 1\n' })
  const candidate = version('b', {
    'src/main.ts': main, 'src/old.ts': 'export const a = 2\n', 'src/old.test.ts': 'never counted',
    'src/price.ts': price('  // a comment\n  if (n > 100) {\n    const item: Item = { name: "x" }\n\n    return item.name.length\n  }\n  return n * 2', 'export function unused() {\n  return 1\n}\n'),
  })
  expect(await findCoverage(base, candidate)).toEqual({
    changed: 6, notLoaded: ['src/old.ts'], notChecked: [],
    notRun: [
      { file: 'src/price.ts', from: 5, to: 7, lines: 2, version: 'candidate', name: 'price' },
      { file: 'src/price.ts', from: 12, to: 12, lines: 1, version: 'candidate', name: 'unused' },
    ],
  })
})
it('judges removed lines by the old version, and ignores layout', async () => {
  const base = version('c', { 'src/main.ts': main, 'src/price.ts': price('  if (n > 100) {\n    return 5\n  }\n  return n') })
  const candidate = version('d', { 'src/main.ts': main, 'src/price.ts': price('      return n') })
  expect(await findCoverage(base, candidate)).toEqual({
    changed: 2, notLoaded: [], notChecked: [], notRun: [{ file: 'src/price.ts', from: 4, to: 4, lines: 1, version: 'base', name: 'price' }],
  })
  expect(await findCoverage({ ...base, coverage: null }, { ...base, coverage: null })).toEqual({ changed: 0, notRun: [], notLoaded: [], notChecked: [] })
})
it('says so when the running code is not the file, or nothing was measured', async () => {
  const base = version('e', { 'src/main.ts': main, 'src/price.ts': price('  return n') })
  const candidate = version('f', { 'src/main.ts': main, 'src/price.ts': price('  return n + 1') })
  const ranges = candidate.coverage?.files.find(f => f.file === 'src/price.ts')?.ranges[0]
  if (ranges) ranges.end += 10
  expect(await findCoverage(base, candidate)).toEqual({ changed: 0, notRun: [], notLoaded: [], notChecked: ['src/price.ts'] })
  expect(await findCoverage(base, { ...candidate, coverage: null })).toBeNull()
})
