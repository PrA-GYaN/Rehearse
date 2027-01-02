import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BUGS, REFACTORS, WARNINGS } from './cases.ts'

let dir: string
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'rehearse-patches-'))
  cpSync(path.resolve(import.meta.dirname, '../apps/demo-shop'), dir, { recursive: true, filter: f => !f.includes('node_modules') })
  execFileSync('git', ['init', '-q'], { cwd: dir })
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe.each([['bugs', BUGS, 20], ['refactors', REFACTORS, 5], ['warnings', WARNINGS, 4]] as const)('%s', (folder, cases, count) => {
  it('lists every patch once', () => {
    expect(cases).toHaveLength(count)
    expect(cases.map(c => `${c.file}.patch`)).toEqual(readdirSync(path.join(import.meta.dirname, folder)).sort())
  })
  it.each(cases.map(c => c.file))('%s still applies to the demo shop', file => {
    execFileSync('git', ['apply', '--check', path.join(import.meta.dirname, folder, `${file}.patch`)], { cwd: dir, stdio: 'pipe' })
  })
})
it('sets 8 bugs aside', () => expect(BUGS.filter(b => b.heldOut)).toHaveLength(8))
it('names only changed lines as not run', () => {
  for (const { file, warns } of WARNINGS) {
    if (warns?.kind !== 'not-run') continue
    const added: number[] = []
    let line = 0
    for (const l of readFileSync(path.join(import.meta.dirname, 'warnings', `${file}.patch`), 'utf8').split('\n')) {
      const start = /^@@ -\S+ \+(\d+)/.exec(l)
      if (start) line = Number(start[1])
      else if (l.startsWith('+') && !l.startsWith('+++')) added.push(line++)
      else if (l.startsWith(' ')) line++
    }
    expect(added).toEqual(expect.arrayContaining(warns.lines))
  }
})
it('knows the right cause of every bug', () => expect(BUGS.filter(b => !b.cause)).toEqual([]))
it('expects a changed line for every bug that is in the code', () => {
  for (const { file, cause } of BUGS) {
    const text = readFileSync(path.join(import.meta.dirname, 'bugs', `${file}.patch`), 'utf8')
    if (!cause?.line) { expect(text).toContain('+++ b/migrations/'); continue }
    const changed = { base: [] as number[], candidate: [] as number[] }
    let [base, candidate] = [0, 0]
    for (const l of text.split('\n')) {
      const start = /^@@ -(\d+)\S* \+(\d+)/.exec(l)
      if (start) [base, candidate] = [Number(start[1]), Number(start[2])]
      else if (l.startsWith('-') && !l.startsWith('---')) changed.base.push(base++)
      else if (l.startsWith('+') && !l.startsWith('+++')) changed.candidate.push(candidate++)
      else if (l.startsWith(' ')) { base++; candidate++ }
    }
    expect(text).toContain(`+++ b/${cause.line.file}`)
    for (const side of ['base', 'candidate'] as const) if (cause.line[side] !== null) expect(changed[side], file).toContain(cause.line[side])
  }
})
