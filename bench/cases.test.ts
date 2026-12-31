import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BUGS, REFACTORS } from './cases.ts'

let dir: string
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'rehearse-patches-'))
  cpSync(path.resolve(import.meta.dirname, '../apps/demo-shop'), dir, { recursive: true, filter: f => !f.includes('node_modules') })
  execFileSync('git', ['init', '-q'], { cwd: dir })
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe.each([['bugs', BUGS, 20], ['refactors', REFACTORS, 5]] as const)('%s', (folder, cases, count) => {
  it('lists every patch once', () => {
    expect(cases).toHaveLength(count)
    expect(cases.map(c => `${c.file}.patch`)).toEqual(readdirSync(path.join(import.meta.dirname, folder)).sort())
  })
  it.each(cases.map(c => c.file))('%s still applies to the demo shop', file => {
    execFileSync('git', ['apply', '--check', path.join(import.meta.dirname, folder, `${file}.patch`)], { cwd: dir, stdio: 'pipe' })
  })
})
it('sets 8 bugs aside', () => expect(BUGS.filter(b => b.heldOut)).toHaveLength(8))
it('knows the right cause of every bug', () => expect(BUGS.filter(b => !b.cause)).toEqual([]))
