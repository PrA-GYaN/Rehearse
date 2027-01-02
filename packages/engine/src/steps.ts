/** Lines up what both versions did for one request: their queries and outgoing calls, in order. */
import type { Body, Exchange, OutgoingEvent, QueryEvent } from '@rehearse/protocol'
import { compareValues, type SameValue } from './compare.ts'
import { urlPattern } from './ids.ts'

export interface Step {
  type: 'query' | 'call'
  /** Equal for steps that do the same thing with other values. */
  print: string
  /** The query, or the method and address of the call. */
  text: string
  writes: boolean
  tables: string[]
  input: unknown
  output: unknown
  /** What the other service answered. Only for calls. */
  answer?: { status: number | null; body: unknown; error: string | null }
  location: string | null
  /** The background job that did this, if any. */
  job: string | null
  /** How many queries and calls the request made before this one. */
  position: number
}
export interface Pair { base: Step | null; candidate: Step | null }

/** Starting and ending a transaction explains nothing, and the job queue's own queries are bookkeeping. */
const SKIPPED = /^\s*(begin|start transaction|commit|rollback|savepoint|release|set)\b|\bpgboss\./i
const WRITES = /^\s*(insert|update|delete|merge|truncate)\b|^\s*with\b[\s\S]*\b(insert\s+into|update\s+[\w."]+\s+set|delete\s+from)\b/i
const lastPart = (name: string) => name.replaceAll('"', '').split('.').at(-1) as string

export const tablesIn = (sql: string) =>
  [...new Set([...sql.matchAll(/\b(?:from|join|into|update)\s+((?:"?\w+"?\.)?"?\w+"?)/gi)].map(m => lastPart(m[1] as string)).filter(t => !/^(select|set|lateral|only)$/i.test(t)))]

/** Layout and capitals mean nothing in SQL, except inside quotes. */
const printOf = (sql: string) => sql.trim().replace(/\s*;$/, '').split(/('(?:[^']|'')*'|"[^"]*")/)
  .map((part, i) => (i % 2 ? part : part.replace(/\s+/g, ' ').replace(/\s*([(),=])\s*/g, '$1').toLowerCase())).join('')

const queryStep = (q: QueryEvent): Step => ({
  type: 'query', print: printOf(q.sql), text: q.sql.trim().replace(/\s+/g, ' '), writes: WRITES.test(q.sql), tables: tablesIn(q.sql),
  input: q.params, output: { rows: q.rows, count: q.rowCount, error: q.error }, location: q.location, job: q.job ?? null, position: q.position,
})
const parsed = ({ data }: Body, headers: OutgoingEvent['headers'] = {}): unknown => {
  if (String(headers['content-type'] ?? '').includes('x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(data))
  try { return JSON.parse(data) } catch { return data }
}
const callStep = (c: OutgoingEvent): Step => ({
  type: 'call', print: `${c.method} ${urlPattern(c.url)}`, text: `${c.method} ${c.url}`, writes: true, tables: [],
  // The answer comes from the recording, so it says nothing about the app.
  input: { url: c.url.split(/[/?&=]/), body: parsed(c.body, c.headers) }, output: null, answer: { status: c.status, body: c.responseBody ? parsed(c.responseBody, c.responseHeaders) : null, error: c.error }, location: c.location, job: c.job ?? null, position: c.position,
})

export const stepsOf = ({ queries, outgoing }: Exchange): Step[] =>
  [...queries.filter(q => !SKIPPED.test(q.sql)).map(q => ({ at: q.position, step: queryStep(q) })), ...outgoing.map(c => ({ at: c.position, step: callStep(c) }))]
    .sort((a, b) => a.at - b.at).map(s => s.step)

/** Two different queries that take each other's place: both write to, or both read from, the same table. */
const similar = (a: Step, b: Step) => a.type === b.type && a.type === 'query' && a.writes === b.writes && a.tables.some(t => b.tables.includes(t))

const MAX_CELLS = 1_000_000

export function lineUp(base: Step[], candidate: Step[]): Pair[] {
  const [n, m] = [base.length, candidate.length]
  const pairs: Pair[] = []
  let start = 0
  while (start < n && start < m && base[start]?.print === candidate[start]?.print) {
    pairs.push({ base: base[start] as Step, candidate: candidate[start] as Step })
    start++
  }
  // The longest common sequence of the rest. Without room for it, the rest is compared as one gap.
  const [rows, columns] = [n - start, m - start]
  const equal: [number, number][] = []
  if (rows * columns <= MAX_CELLS) {
    const best = Array.from({ length: rows + 1 }, () => new Uint32Array(columns + 1))
    const at = (i: number, j: number) => best[i]?.[j] ?? 0
    const same = (i: number, j: number) => base[start + i]?.print === candidate[start + j]?.print
    for (let i = rows - 1; i >= 0; i--) for (let j = columns - 1; j >= 0; j--) (best[i] as Uint32Array)[j] = same(i, j) ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1))
    for (let i = 0, j = 0; i < rows && j < columns; ) {
      if (same(i, j)) equal.push([start + i++, start + j++])
      else if (at(i + 1, j) >= at(i, j + 1)) i++
      else j++
    }
  }
  let [i, j] = [start, start]
  for (const [x, y] of [...equal, [n, m] as [number, number]]) {
    // Inside a gap, similar queries are the same step written differently.
    const others = candidate.slice(j, y)
    for (const a of base.slice(i, x)) {
      const found = others.findIndex(b => similar(a, b))
      for (const b of others.splice(0, Math.max(found, 0))) pairs.push({ base: null, candidate: b })
      pairs.push({ base: a, candidate: found === -1 ? null : (others.shift() as Step) })
    }
    for (const b of others) pairs.push({ base: null, candidate: b })
    if (x < n && y < m) pairs.push({ base: base[x] as Step, candidate: candidate[y] as Step })
    ;[i, j] = [x + 1, y + 1]
  }
  return pairs
}

export const equalValues = (a: unknown, b: unknown, same: SameValue) => !compareValues(a, b, '$', { differences: [], ignored: [] }, same).differences.length
