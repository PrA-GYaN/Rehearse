/**
 * Explains why a request changed, from the first step where both versions went apart.
 * It only claims what the recorded steps show. Anything else is `unknown`.
 */
import type { Exchange } from '@rehearse/protocol'
import type { Comparison, Difference, SameValue } from './compare.ts'
import type { ExactLine } from './lines.ts'
import { equalValues, lineUp, type Pair, stepsOf } from './steps.ts'

export type CauseKind =
  /** The same query found other rows, so something changed the data before. */
  | 'different-data'
  /** The query itself was changed, or asks for something else. */
  | 'different-query'
  /** One version did something that the other did not. */
  | 'missing-or-extra'
  /** The same data went in and something else came out, so the change is in the code in between. */
  | 'different-result'
  | 'unknown'

export interface Place {
  request: number
  /** The query, call or job. */
  what: string
  /** `file:line` in each version. Null when that version didn't do this. */
  base: string | null
  candidate: string | null
}
export interface Cause {
  kind: CauseKind
  /** Causes with the same key are one finding. */
  key: string
  /** Where both versions first went apart. Null when only the response did. */
  at: Place | null
  /** The last step that was the same in both versions. */
  after: Place | null
  /** One plain sentence. */
  text: string
  /** Where the code first behaved differently. Missing when it was not looked for, null when it was not found. */
  line?: ExactLine | null
}
export const unknownCause = (text: string, key = text): Cause => ({ kind: 'unknown', key: `unknown ${key}`, at: null, after: null, text })

type Verdict = { kind: Exclude<CauseKind, 'unknown'>; certain: boolean } | null

/** `certain` is false for a step that is different, but may have had no effect. */
function judge({ base, candidate }: Pair, same: SameValue): Verdict {
  if (!base || !candidate) return { kind: 'missing-or-extra', certain: (base ?? candidate)?.writes === true }
  const [input, output] = [equalValues(base.input, candidate.input, same), equalValues(base.output, candidate.output, same)]
  if (base.print !== candidate.print) return output ? (base.writes ? { kind: 'different-query', certain: false } : null) : { kind: 'different-query', certain: true }
  if (!input) return { kind: base.writes ? 'different-result' : 'different-query', certain: true }
  return output ? null : { kind: 'different-data', certain: true }
}

interface Timeline {
  request: number
  pairs: Pair[]
  verdicts: Verdict[]
  jobs: { name: string; missing: boolean; base: string | null; candidate: string | null } | null
  failed: boolean
}
const placeOf = (request: number, { base, candidate }: Pair): Place =>
  ({ request, what: (candidate ?? base)?.text ?? '', base: base?.location ?? null, candidate: candidate?.location ?? null })
const line = (p: Place) => p.candidate ?? p.base ?? 'an unknown line'

/** A job that one version started more often than the other. */
function changedJob(base: Exchange, candidate: Exchange): Timeline['jobs'] {
  const names = new Set([...base.jobs, ...candidate.jobs].map(j => j.name))
  for (const name of names) {
    const [a, b] = [base.jobs.filter(j => j.name === name), candidate.jobs.filter(j => j.name === name)]
    if (a.length !== b.length) return { name, missing: b.length < a.length, base: a.at(-1)?.location ?? null, candidate: b.at(-1)?.location ?? null }
  }
  return null
}

/** Numbers and long texts that could point at a row. */
function valuesIn(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) valuesIn(v, out)
  else if (typeof value === 'object' && value !== null) for (const v of Object.values(value)) valuesIn(v, out)
  else if (typeof value === 'number' || typeof value === 'string') out.add(String(value))
  return out
}
const valuesOf = ({ base, candidate }: Pair) => valuesIn([base?.input, base?.output, candidate?.input, candidate?.output])

export class Causes {
  readonly #timelines = new Map<number, Timeline>()
  readonly #known = new Map<number, Cause>()
  readonly #migrated: boolean

  constructor(requests: Iterable<{ request: number; base: Exchange; candidate: Exchange }>, same: SameValue, migrated: boolean) {
    this.#migrated = migrated
    for (const { request, base, candidate } of requests) {
      const pairs = lineUp(stepsOf(base), stepsOf(candidate))
      this.#timelines.set(request, {
        request, pairs, verdicts: pairs.map(p => judge(p, same)), jobs: changedJob(base, candidate),
        failed: candidate.response.status >= 500 && base.response.status < 500,
      })
    }
  }

  /**
   * Steps that wrote something else to one of these tables, before a request. Writes that were only worded
   * differently count when there are no others, because they may have had no effect.
   */
  #writes(tables: string[], before: number) {
    const all = [...this.#timelines.values()].filter(t => t.request < before).flatMap(t =>
      t.pairs.flatMap((pair, i) => {
        const step = pair.base ?? pair.candidate
        return t.verdicts[i] && step?.writes && [...(pair.base?.tables ?? []), ...(pair.candidate?.tables ?? [])].some(x => tables.includes(x)) ? [{ request: t.request, pair, certain: t.verdicts[i].certain }] : []
      }))
    const certain = all.filter(w => w.certain)
    return certain.length ? certain : all
  }

  /** Data that was different before any request wrote to it. */
  #untouched(tables: string[], at: Place): Cause {
    const names = tables.join(', ')
    if (this.#migrated) return { kind: 'different-data', key: 'migration', at, after: null, text: `The data in ${names} was already different before any request changed it, so a migration is the likely cause.` }
    return { kind: 'different-data', key: `different-data ${names}`, at, after: null, text: `The same query at ${line(at)} found other rows in ${names}. No earlier request wrote anything else there, so what changed them is not known.` }
  }

  /** The lined-up steps of a request, and which of them is the first that explains the difference, or -1. */
  stepsOf(request: number): { pairs: Pair[]; different: boolean[]; first: number } | null {
    const t = this.#timelines.get(request)
    return t ? { pairs: t.pairs, different: t.verdicts.map(Boolean), first: this.#first(t) } : null
  }
  #first({ verdicts }: Timeline) {
    const certain = verdicts.findIndex(v => v?.certain)
    return certain === -1 ? verdicts.findIndex(v => v?.kind === 'missing-or-extra') : certain
  }

  /** Why the steps of this request, or its response, are different. */
  of(request: number): Cause {
    const known = this.#known.get(request)
    if (known) return known
    const cause = this.#find(request)
    this.#known.set(request, cause)
    return cause
  }

  #find(request: number): Cause {
    const t = this.#timelines.get(request)
    if (!t) return unknownCause('The new version gave no answer to compare.')
    const certain = t.verdicts.findIndex(v => v?.certain)
    if (t.jobs && (certain === -1 || t.pairs[certain]?.base?.job || t.pairs[certain]?.candidate?.job)) {
      const { name, missing, base, candidate } = t.jobs
      const at: Place = { request, what: `job ${name}`, base, candidate }
      return { kind: 'missing-or-extra', key: `job ${name} ${missing}`, at, after: null, text: `The job ${name}, queued at ${line(at)}, ran ${missing ? 'less' : 'more'} often in the new version.` }
    }
    const index = this.#first(t)
    const verdict = t.verdicts[index]
    const lastBefore = t.pairs.slice(0, index === -1 ? undefined : index).findLast((p, i) => !t.verdicts[i] && (index !== -1 || !(p.base?.job ?? p.candidate?.job)))
    const after = lastBefore ? placeOf(request, lastBefore) : null
    if (!verdict) return this.#sameData(request, t, after)

    const pair = t.pairs[index] as Pair
    const at = placeOf(request, pair)
    // After an error the rest is missing too. That is the result, not the cause.
    if (t.failed && !pair.candidate && t.pairs.slice(index).every(p => !p.candidate)) {
      return { kind: 'different-result', key: `failed ${after?.candidate}`, at: null, after, text: `The new version failed ${after ? `after ${line(after)}` : 'before its first query'}. Both versions had the same data until then.` }
    }
    switch (verdict.kind) {
      case 'different-data': {
        const tables = [...new Set([...(pair.base?.tables ?? []), ...(pair.candidate?.tables ?? [])])]
        const writes = this.#writes(tables, request)
        if (!writes.length) return this.#untouched(tables, at)
        const mine = valuesOf(pair)
        const related = writes.findLast(w => [...valuesOf(w.pair)].some(v => v.length > 3 && mine.has(v))) ?? writes[0]
        return this.of((related as { request: number }).request)
      }
      case 'different-query': {
        const changed = pair.base?.print !== pair.candidate?.print
        return { kind: verdict.kind, key: `query ${at.base} ${at.candidate}`, at, after, text: changed ? `The query at ${line(at)} was changed, and gives another result.` : `The query at ${line(at)} asks for something else.` }
      }
      case 'missing-or-extra': {
        const what = (pair.base ?? pair.candidate)?.type === 'call' ? 'call' : 'query'
        return { kind: verdict.kind, key: `step ${at.base} ${at.candidate}`, at, after, text: pair.candidate ? `The new version makes an extra ${what} at ${line(at)}.` : `The new version no longer makes the ${what} that was at ${line(at)}.` }
      }
      case 'different-result':
        return { kind: verdict.kind, key: `result ${at.base} ${at.candidate}`, at, after, text: `Both versions had the same data, but ${pair.base?.type === 'call' ? 'sent' : 'saved'} other values at ${line(at)}. The change is in the code before it${after ? `, after ${line(after)}` : ''}.` }
    }
  }

  #sameData(request: number, t: Timeline, after: Place | null): Cause {
    if (t.verdicts.some(Boolean)) {
      const pair = t.pairs[t.verdicts.findIndex(Boolean)] as Pair
      const at = placeOf(request, pair)
      return { ...unknownCause(`The write at ${line(at)} was changed, but its effect was not recorded.`, `write ${at.base} ${at.candidate}`), at }
    }
    return {
      kind: 'different-result', key: `response ${after?.base} ${after?.candidate}`, at: null, after,
      text: `Both versions had the same data, but answered differently. The change is in the code ${after ? `after ${line(after)}` : 'that handles this request, which makes no queries'}.`,
    }
  }

  /** Why a row in the final database is different. */
  ofRow(path: string): Cause {
    const match = /^(\S+) #(.*?)(?:\.[\w-]+)?$/.exec(path)
    const table = (match?.[1] ?? path.split(' ')[0] ?? path).split('.').at(-1) as string
    const writes = this.#writes([table], Number.POSITIVE_INFINITY)
    const ids = (match?.[2] ?? '').split(',').filter(Boolean)
    const mine = writes.find(w => { const values = valuesOf(w.pair); return ids.length > 0 && ids.every(id => values.has(id)) })
      ?? writes.find(w => { const values = valuesOf(w.pair); return ids.some(id => values.has(id)) }) ?? writes[0]
    if (mine) return this.of(mine.request)
    if (this.#migrated) return { kind: 'different-data', key: 'migration', at: null, after: null, text: `No request wrote anything else to ${table}, so a migration is the likely cause.` }
    return unknownCause(`No request wrote anything else to ${table}, so the cause is not known.`, table)
  }
}

export interface Change { route: string; field: string; kind: Difference['kind']; count: number }
export interface Finding {
  cause: Cause
  /** Requests whose result changed, without knock-on failures. */
  requests: number[]
  /** Requests that failed only because an earlier one did. */
  knockOn: number[]
  /** The request with the fewest differences. Null when only the final database changed. */
  example: number | null
  changes: Change[]
}

/** A request that used something which an earlier, failed request should have created. */
export interface KnockOn { request: number; of: number }

export interface FindingInput {
  results: ({ request: number; route: string } & Comparison)[]
  database: Difference[]
  background: Difference[]
  causes: Causes
  knockOns: Map<number, number>
  fieldOf: (path: string) => string
}

export function group({ results, database, background, causes, knockOns, fieldOf }: FindingInput): Finding[] {
  const findings = new Map<string, Finding & { size: number }>()
  const add = (cause: Cause, route: string, differences: Difference[], request: number | null, knockOn = false) => {
    const f = findings.get(cause.key) ?? { cause, requests: [], knockOn: [], example: null, changes: [], size: Number.POSITIVE_INFINITY }
    findings.set(cause.key, f)
    if (request !== null) {
      ;(knockOn ? f.knockOn : f.requests).push(request)
      if (knockOn) return
      if (differences.length < f.size) { f.example = request; f.size = differences.length }
    }
    for (const d of differences) {
      const field = fieldOf(d.path)
      const known = f.changes.find(c => c.route === route && c.field === field && c.kind === d.kind)
      if (known) known.count++
      else f.changes.push({ route, field, kind: d.kind, count: 1 })
    }
  }
  for (const r of results) {
    if (!r.differences.length) continue
    const origin = knockOns.get(r.request)
    add(causes.of(origin ?? r.request), r.route, r.differences, r.request, origin !== undefined)
  }
  // Rows are identified by table, so `orders #5.total` and `orders #6` belong to `database`.
  for (const d of database) add(causes.ofRow(d.path), 'database', [d], null)
  if (background.length) add(unknownCause('These calls were made outside any request, so no request explains them.'), 'outside any request', background, null)
  const total = (f: Finding) => f.requests.length + f.knockOn.length
  return [...findings.values()].sort((a, b) => total(b) - total(a)).map(({ size: _, ...f }) => f)
}
