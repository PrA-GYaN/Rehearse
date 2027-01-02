/**
 * Finds the line behind a cause. The changed files are replayed once more while noting their values, and the first
 * value that differs shows the line. Without good evidence it names no line, because a wrong one costs more time than none.
 */
import path from 'node:path'
import type { TraceEvent, TracePlan } from '@rehearse/protocol'
import type { Causes, Finding } from './cause.ts'
import type { SameValue } from './compare.ts'
import { TIMESTAMP_TOLERANCE_MS } from './compare.ts'
import { changedSources, diff, type Hunk, read } from './coverage.ts'
import { instrument, type Site } from './instrument.ts'
import { equalValues } from './steps.ts'

export interface ExactLine {
  file: string
  /** Null when this line only is in, or only ran in, the other version. */
  base: number | null
  candidate: number | null
  /** What the value is for. Null when it is about the line itself. */
  name: string | null
  /** Null when the versions did not run the same lines, so there is nothing to compare. */
  values: { base: unknown; candidate: unknown } | null
  /** The names used on that line, which say whether its values are secret. */
  uses: string[]
}

type Version = 'base' | 'candidate'
interface ChangedFile { hunks: Hunk[]; /** In both versions, so its lines can be matched. */ both: boolean }
type Value = TraceEvent['values'][number]
interface Entry { base: Value | null; candidate: Value | null; baseSite: Site | null; site: Site | null; equal: boolean }

const inHunk = ([from, count]: [number, number], line: number) => line >= from && line < from + count
const hunkAt = (file: ChangedFile | undefined, version: Version, line: number) => file?.hunks.findIndex(h => inHunk(h[version], line)) ?? -1

/** Names a line in a way that is the same in both versions: by its new number, or by the change it is part of. */
function lineKey({ hunks }: ChangedFile, version: Version, line: number): string {
  const at = hunks.findIndex(h => inHunk(h[version], line))
  if (at !== -1) return `change ${at}`
  if (version === 'candidate') return String(line)
  // A change without old lines comes after the line it names.
  return String(line + hunks.filter(h => h.base[0] + Math.max(h.base[1], 1) - 1 < line).reduce((n, h) => n + h.candidate[1] - h.base[1], 0))
}

function keysOf(sites: Site[], files: Map<string, ChangedFile>, version: Version): string[] {
  const seen = new Map<string, number>()
  return sites.map(s => {
    const line = lineKey(files.get(s.file) as ChangedFile, version, s.line)
    const key = `${s.file} ${line} ${s.kind} ${s.name}`
    if (line.startsWith('change')) return key // the same name can be set in more or fewer places now
    const n = seen.get(key) ?? 0
    seen.set(key, n + 1)
    return `${key} ${n}`
  })
}

const isTime = (n: unknown): n is number => typeof n === 'number' && n > 1e11 && n < 1e13
const close: SameValue = (a, b) => (isTime(a) && isTime(b) && Math.abs(a - b) <= TIMESTAMP_TOLERANCE_MS ? 'times' : null)
const isSimple = (v: unknown) => typeof v !== 'object' || v === null

export class Lines {
  readonly #files = new Map<string, ChangedFile>()
  readonly #sites: Record<Version, Site[]> = { base: [], candidate: [] }
  readonly #keys: Record<Version, string[]> = { base: [], candidate: [] }
  readonly #code: Record<Version, TracePlan['files']> = { base: {}, candidate: {} }

  static async open(base: string, candidate: string): Promise<Lines> {
    const lines = new Lines()
    for (const file of changedSources(base, candidate)) {
      const texts = { base: read(base, file), candidate: read(candidate, file) }
      const at = (v: Version, cwd: string) => (texts[v] === null ? '/dev/null' : path.join(cwd, file))
      lines.#files.set(file, { hunks: await diff(at('base', base), at('candidate', candidate)), both: texts.base !== null && texts.candidate !== null })
      for (const version of ['base', 'candidate'] as const) {
        const text = texts[version]
        if (text === null) continue
        try {
          const { code, sites } = instrument(file, text, lines.#sites[version].length)
          lines.#code[version][file] = { text, code }
          lines.#sites[version].push(...sites)
        } catch {} // not readable as JavaScript or TypeScript, so its values are not noted
      }
    }
    for (const version of ['base', 'candidate'] as const) lines.#keys[version] = keysOf(lines.#sites[version], lines.#files, version)
    return lines
  }

  get canTrace() { return this.#sites.base.length + this.#sites.candidate.length > 0 }
  plan = (version: Version, requests: number[]): TracePlan => ({ requests, files: this.#code[version] })

  /** The step that one version did not do is itself on a changed line. This needs no values. */
  ownLine({ cause }: Finding): ExactLine | null {
    if (cause.kind !== 'missing-or-extra' || !cause.at) return null
    const here = (version: Version) => {
      const match = /^(.*):(\d+)$/.exec(cause.at?.[version] ?? '')
      const [file, line] = [match?.[1] ?? '', Number(match?.[2])]
      return match && hunkAt(this.#files.get(file), version, line) !== -1 ? { file, line } : null
    }
    // An added step can have old lines too, when the same thing was already done elsewhere.
    const added = here('candidate')
    if (added) return { file: added.file, base: null, candidate: added.line, name: null, values: null, uses: [] }
    const removed = here('base')
    return removed && { file: removed.file, base: removed.line, candidate: null, name: null, values: null, uses: [] }
  }

  /** Values that the same place had in both versions, the first time, the second time and so on. In order of time. */
  #lineUp(base: Value[], candidate: Value[], same: SameValue): Entry[] {
    const group = (values: Value[], version: Version) => Map.groupBy(values, v => this.#keys[version][v.site] as string)
    const [mine, waiting] = [group(base, 'base'), group(candidate, 'candidate')]
    const partner = new Map<Value, Value>()
    for (const [key, list] of mine) {
      const others = waiting.get(key) ?? []
      // A rewritten loop sets a name more or less often. Then only the last value of both means the same.
      if (/^\S.* change \d+ /.test(key) && list.length !== others.length) { if (others.length) partner.set(list.at(-1) as Value, others.at(-1) as Value) }
      else list.forEach((v, i) => { const other = others[i]; if (other) partner.set(v, other) })
    }
    const used = new Map<Value, Entry>()
    const entries: Entry[] = base.map(v => {
      const other = partner.get(v) ?? null
      const entry: Entry = { base: v, candidate: other, baseSite: this.#sites.base[v.site] ?? null, site: other && (this.#sites.candidate[other.site] ?? null), equal: other !== null && equalValues(v.value, other.value, same) }
      if (other) used.set(other, entry)
      return entry
    })
    // What only the new version did goes after the last thing that both did.
    let after = -1
    const extra: { after: number; entry: Entry }[] = []
    const places = new Map(entries.map((e, i) => [e, i]))
    for (const v of candidate) {
      const entry = used.get(v)
      if (entry) after = Math.max(after, places.get(entry) as number)
      else extra.push({ after, entry: { base: null, candidate: v, baseSite: null, site: this.#sites.candidate[v.site] ?? null, equal: false } })
    }
    const all: Entry[] = extra.filter(x => x.after === -1).map(x => x.entry)
    const byPlace = Map.groupBy(extra, x => x.after)
    entries.forEach((e, i) => { all.push(e, ...(byPlace.get(i)?.map(x => x.entry) ?? [])) })
    return all
  }

  /** The first changed line of a value that covers several, else its first line. */
  #shownLine(version: Version, s: Site): { line: number; changed: boolean } {
    const file = this.#files.get(s.file)
    for (let line = s.line; line <= s.endLine; line++) if (hunkAt(file, version, line) !== -1) return { line, changed: true }
    return { line: s.line, changed: false }
  }

  #exact(e: Entry): ExactLine {
    const [a, b] = [e.baseSite as Site, e.site as Site]
    return {
      file: b.file, base: this.#shownLine('base', a).line, candidate: this.#shownLine('candidate', b).line, name: b.name,
      values: { base: e.base?.value, candidate: e.candidate?.value }, uses: [...new Set([...a.uses, ...b.uses])],
    }
  }
  #isChanged = (e: Entry) => this.#shownLine('base', e.baseSite as Site).changed || this.#shownLine('candidate', e.site as Site).changed

  /**
   * `again` is a second replay of base. Places where that gives other values are left out.
   * `until` is the position of the first step that differs, because what happens after it is a result.
   */
  find(request: number, traces: { base: TraceEvent; again: TraceEvent; candidate: TraceEvent }, same: SameValue, until: Record<Version, number>): ExactLine | null {
    const sameValue: SameValue = (a, b, field) => close(a, b, field) ?? same(a, b, field)
    const of = (t: TraceEvent, r: number | null, limit = Number.POSITIVE_INFINITY) => t.values.filter(v => v.request === r && v.step <= limit)
    /** Places in the old version, not names: an ID that is always new says nothing about the text next to it. */
    const noisy = new Set<number>()
    for (const r of [request, null]) {
      const [x, y] = [of(traces.base, r), of(traces.again, r)]
      const waiting = Map.groupBy(y, v => v.site)
      for (const v of x) { const other = waiting.get(v.site)?.shift(); if (!other || !equalValues(v.value, other.value, close)) noisy.add(v.site) }
      for (const [site, rest] of waiting) if (rest.length) noisy.add(site)
    }
    const noisyKeys = new Set([...noisy].map(site => this.#keys.base[site]))
    const compare = (r: number | null, a?: number, b?: number) => this.#lineUp(of(traces.base, r, a), of(traces.candidate, r, b), sameValue)
      .filter(e => (e.base ? !noisy.has(e.base.site) : !noisyKeys.has(this.#keys.candidate[(e.candidate as Value).site])))
    const entries = compare(request, until.base, until.candidate)
    const isCut = [request, null].some(r => Object.values(traces).some(t => t.cut.includes(r)))

    const differs = (e: Entry) => e.base !== null && e.candidate !== null && !e.equal
    const covers = (outer: Site | null, inner: Site | null, whole: boolean) => !outer || !inner || (outer.file === inner.file && outer !== inner
      && (whole ? outer.from : outer.start) <= inner.start && inner.end <= (whole ? outer.to : outer.end))
    /** `list.push(x)` and `save(x)` can give the same answer for any `x`. */
    const saysSomething = ({ base, site }: Entry) => site?.kind !== 'step' && base?.value !== '(undefined)' && (site?.kind === 'test' || (base?.value !== null && typeof base?.value !== 'boolean'))
    /** What was calculated from it came out the same, so it had no effect. A rewritten calculation does this. */
    const hadNoEffect = (i: number) => {
      const e = entries[i] as Entry
      let result: Entry | undefined
      for (let j = i + 1; j < entries.length && !result; j++) {
        const l = entries[j] as Entry
        if (l.base && l.candidate && saysSomething(l) && covers(l.baseSite, e.baseSite, true) && covers(l.site, e.site, true)) result = l
      }
      return result?.equal === true && result.base?.exact === true && result.candidate?.exact === true
    }
    let at = entries.findIndex((e, i) => differs(e) && !hadNoEffect(i))
    const first = entries[at]
    /** Lines that were added or removed and ran. They only mean something when they all belong to one change. */
    const onlyOne = (until: number): ExactLine | null => {
      if (isCut) return null
      const ran = entries.slice(0, until).flatMap(e => {
        const version = !e.candidate ? 'base' as const : !e.base ? 'candidate' as const : null
        const site = e.baseSite ?? e.site
        if (!version || !site) return []
        const file = this.#files.get(site.file)
        const hunk = hunkAt(file, version, site.line)
        return hunk === -1 || !file?.both ? [] : [{ version, site, change: `${site.file} ${hunk}` }]
      })
      if (new Set(ran.map(r => r.change)).size !== 1) return null
      const { version, site } = (ran.find(r => r.version === 'candidate') ?? ran[0]) as (typeof ran)[number]
      return { file: site.file, base: version === 'base' ? site.line : null, candidate: version === 'candidate' ? site.line : null, name: null, values: null, uses: [] }
    }
    if (!first) return onlyOne(entries.length)

    if (!this.#isChanged(first)) {
      // The line is the same in both versions, so look at what it uses: a constant, or a change that ran just before.
      const uses = new Set(first.site?.uses)
      const constant = compare(null).find(e => differs(e) && e.site?.top && uses.has(e.site.name) && this.#isChanged(e))
      return constant ? this.#exact(constant) : (onlyOne(at) ?? this.#exact(first))
    }
    // The result of the whole line says more than a part of it.
    for (let i = at + 1; i < entries.length; i++) {
      const [inner, outer] = [entries[at] as Entry, entries[i] as Entry]
      if (!differs(outer) || !covers(outer.baseSite, inner.baseSite, false) || !covers(outer.site, inner.site, false)) continue
      const [x, y] = [this.#exact(inner), this.#exact(outer)]
      if (x.base !== y.base || x.candidate !== y.candidate || !isSimple(outer.base?.value) || !isSimple(outer.candidate?.value)) break
      at = i
    }
    return this.#exact(entries[at] as Entry)
  }

  /** The position of the first different step in each version. Without one, everything counts. */
  static until(causes: Causes, request: number, { cause }: Finding): Record<Version, number> {
    const steps = causes.stepsOf(request)
    const pair = cause.at && steps && steps.first !== -1 ? steps.pairs[steps.first] : undefined
    return { base: pair?.base?.position ?? Number.POSITIVE_INFINITY, candidate: pair?.candidate?.position ?? Number.POSITIVE_INFINITY }
  }
}
