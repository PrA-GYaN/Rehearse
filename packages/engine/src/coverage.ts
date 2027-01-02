/** Finds changed lines that no replayed request reached. About those, "nothing changed" means nothing. */
import { execFile } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { CoverageEvent } from '@rehearse/protocol'

export interface NotRun { file: string; from: number; to: number; /** How many of these lines changed and have code on them. */ lines: number; /** Lines that were removed are numbered as in the old version. */ version: 'base' | 'candidate'; /** The function they are in. */ name: string | null }
export interface Coverage {
  /** Changed lines with code on them, in files that could be checked. */
  changed: number
  notRun: NotRun[]
  /** Changed files that the app never loaded. */
  notLoaded: string[]
  /** Changed files that were compiled or bundled first, so their lines can't be matched. */
  notChecked: string[]
}

const SOURCE = /\.[cm]?[jt]sx?$/
const NOT_THE_APP = /\.d\.[cm]?ts$|\.(test|spec|config)\.[cm]?[jt]sx?$|(^|\/)(tests?|__tests__)\//
function sources(root: string, dir = ''): string[] {
  return readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(e => {
    const file = path.join(dir, e.name)
    if (e.isDirectory()) return e.name === 'node_modules' || e.name.startsWith('.') ? [] : sources(root, file)
    return e.isFile() && SOURCE.test(file) && !NOT_THE_APP.test(file) ? [file] : []
  })
}

export interface Hunk { base: [from: number, count: number]; candidate: [from: number, count: number] }
/** Changes in layout only are left out. */
export const diff = (a: string, b: string) => new Promise<Hunk[]>((resolve, reject) => {
  execFile('git', ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--text', '-w', '-U0', '--', a, b], { maxBuffer: 1 << 28 }, (error, out) => {
    if (error && error.code !== 1) return reject(error) // 1 means that they differ
    resolve([...out.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map(m => ({ base: [Number(m[1]), Number(m[2] ?? 1)], candidate: [Number(m[3]), Number(m[4] ?? 1)] })))
  })
})

type Script = CoverageEvent['files'][number]
const scriptsOf = (coverage: CoverageEvent | null, file: string) => coverage?.files.filter(f => f.file === file) ?? []
/** Brackets and comments don't run. */
const hasCode = (line: string) => /[\w$'"`]/.test(line) && !/^\s*(\/\/|\/\*|\*)/.test(line)

/** Says for each line whether any of its code ran. Null when the running code was not this file. */
export function linesRun(text: string, { url, ranges }: Script): { ran: boolean[]; nameAt: (line: number) => string | null } | null {
  const length = Math.max(0, ...ranges.map(r => r.end))
  // Node adds the address to the end of TypeScript files. Everything before it keeps its place.
  if (length !== text.length && length !== text.length + `\n\n//# sourceURL=${url}`.length) return null
  const sorted = ranges.toSorted((a, b) => a.start - b.start || b.end - a.end)
  const chars = new Uint8Array(text.length)
  for (const r of sorted) chars.fill(Number(r.ran), r.start, r.end) // inner ranges come later, and count
  const ran: boolean[] = []
  const starts: number[] = []
  let at = 0
  for (const line of text.split('\n')) {
    starts.push(at)
    ran.push([...line.matchAll(/[\w$'"`]/g)].some(m => chars[at + m.index] === 1))
    at += line.length + 1
  }
  const nameAt = (line: number) => {
    const from = (starts[line - 1] as number) + (text.split('\n')[line - 1] as string).search(/\S|$/)
    return sorted.findLast(r => r.name && r.start <= from && from < r.end)?.name ?? null
  }
  return { ran, nameAt }
}

export const read = (cwd: string, file: string) => { try { return readFileSync(path.join(cwd, file), 'utf8') } catch { return null } }
/** Measuring makes a replay slower, so it is only done when there is something to measure. */
export const changedSources = (base: string, candidate: string): string[] =>
  [...new Set([...sources(base), ...sources(candidate)])].filter(f => read(base, f) !== read(candidate, f)).sort()

export async function findCoverage(base: { cwd: string; coverage: CoverageEvent | null }, candidate: { cwd: string; coverage: CoverageEvent | null }): Promise<Coverage | null> {
  const files = changedSources(base.cwd, candidate.cwd)
  if (files.length && (!base.coverage || !candidate.coverage)) return null
  const result: Coverage = { changed: 0, notRun: [], notLoaded: [], notChecked: [] }
  for (const file of files) {
    const [old, now] = [read(base.cwd, file), read(candidate.cwd, file)]
    const hunks = await diff(old === null ? '/dev/null' : path.join(base.cwd, file), now === null ? '/dev/null' : path.join(candidate.cwd, file))
    const sides = { base: { text: old, scripts: scriptsOf(base.coverage, file) }, candidate: { text: now, scripts: scriptsOf(candidate.coverage, file) } }
    let [loaded, checked] = [true, true]
    for (const hunk of hunks) {
      // A replaced line is judged by its new version. Removed lines only exist in the old one.
      const version = hunk.candidate[1] ? 'candidate' : 'base'
      const { text, scripts } = sides[version]
      if (text === null) continue
      const lines = text.split('\n')
      const [from, count] = hunk[version]
      const withCode = Array.from({ length: count }, (_, i) => from + i).filter(n => hasCode(lines[n - 1] ?? ''))
      if (!withCode.length) continue
      const runs = scripts.map(s => linesRun(text, s))
      if (!runs.length) { loaded = false; continue }
      if (runs.includes(null)) { checked = false; continue }
      result.changed += withCode.length
      let last: NotRun | null = null
      for (const n of withCode) {
        if (runs.some(r => r?.ran[n - 1])) { last = null; continue }
        const name = runs[0]?.nameAt(n) ?? null
        if (last && last.name === name) { last.to = n; last.lines++ }
        else {
          last = { file, from: n, to: n, lines: 1, version, name }
          result.notRun.push(last)
        }
      }
    }
    if (!checked) result.notChecked.push(file)
    else if (!loaded) result.notLoaded.push(file)
  }
  return result
}
