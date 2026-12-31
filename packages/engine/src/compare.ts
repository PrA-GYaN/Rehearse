import { type Body, decodeBody, type JobEvent, type OutgoingEvent, type ResponseEvent } from '@rehearse/protocol'
import { type IdMap, parseCookies, urlPattern } from './ids.ts'

export interface Difference {
  path: string
  kind: 'changed' | 'missing' | 'added'
  base?: unknown
  candidate?: unknown
}
export interface Ignored { path: string; reason: string }
export interface Comparison { differences: Difference[]; ignored: Ignored[] }
/** Decides whether two different values mean the same thing. Returns the reason, which the report shows. */
export type SameValue = (base: unknown, candidate: unknown, field: string) => string | null

const HEADERS = ['content-type', 'location'] // others are transport details, or repeat what the body shows
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)?$/
/** Both sides replay a request at the same moment, so real timestamps land close together. */
export const TIMESTAMP_TOLERANCE_MS = 5000

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function compareValues(base: unknown, candidate: unknown, path = '$', out: Comparison = { differences: [], ignored: [] }, same?: SameValue) {
  if (Object.is(base, candidate)) return out
  if (Array.isArray(base) && Array.isArray(candidate)) {
    for (let i = 0; i < Math.max(base.length, candidate.length); i++) {
      compareKey(i < base.length, base[i], i < candidate.length, candidate[i], `${path}[${i}]`, out, same)
    }
  } else if (isObject(base) && isObject(candidate)) {
    for (const key of new Set([...Object.keys(base), ...Object.keys(candidate)])) {
      const name = /^[\w-]+$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`
      compareKey(Object.hasOwn(base, key), base[key], Object.hasOwn(candidate, key), candidate[key], path + name, out, same)
    }
  } else if (typeof base === 'string' && typeof candidate === 'string' && TIMESTAMP.test(base) && TIMESTAMP.test(candidate)
    && Math.abs(Date.parse(base) - Date.parse(candidate)) <= TIMESTAMP_TOLERANCE_MS) {
    out.ignored.push({ path, reason: `timestamps within ${TIMESTAMP_TOLERANCE_MS / 1000} s` })
  } else {
    const reason = same?.(base, candidate, /([\w-]+)(?:\[\d+\])*$/.exec(path)?.[1] ?? '')
    if (reason) out.ignored.push({ path, reason })
    else out.differences.push({ path, kind: 'changed', base, candidate })
  }
  return out
}

function compareKey(inBase: boolean, base: unknown, inCandidate: boolean, candidate: unknown, path: string, out: Comparison, same?: SameValue) {
  if (inBase && inCandidate) compareValues(base, candidate, path, out, same)
  else if (inBase) out.differences.push({ path, kind: 'missing', base })
  else out.differences.push({ path, kind: 'added', candidate })
}

function parseBody(headers: ResponseEvent['headers'], body: Body): unknown {
  const type = String(headers['content-type'] ?? '')
  if (type.includes('x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(decodeBody(body).toString('utf8')))
  if (!type.includes('json')) return body.data
  try {
    return JSON.parse(decodeBody(body).toString('utf8'))
  } catch {
    return body.data
  }
}

/** Cookies by name, with their settings, so that losing `HttpOnly` shows up as a difference. */
const cookies = (response: ResponseEvent) =>
  Object.fromEntries(parseCookies(response.headers).map(({ name, value, attributes }) => {
    const expires = Date.parse(String(attributes.expires))
    return [name, { value, ...attributes, ...(Number.isNaN(expires) ? {} : { expires: new Date(expires).toISOString() }) }]
  }))

/** Both versions replaced the same recorded token with a new random one. */
export const newTokens = (base: IdMap, candidate: IdMap): SameValue => (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return null
  const recorded = base.replacedToken(a)
  if (recorded !== undefined) return recorded === candidate.replacedToken(b) ? 'random values, new in both versions' : null
  const text = base.recordedText(a)
  return text !== a && text === candidate.recordedText(b) ? 'random values, new in both versions' : null
}

/** Puts the items of lists without a fixed order in the order that the other side has. */
function alignLists(base: unknown, candidate: unknown, path: string, unordered: (path: string) => string | null, out: Comparison, same?: SameValue): unknown {
  if (isObject(base) && isObject(candidate)) {
    return Object.fromEntries(Object.entries(candidate).map(([k, v]) => [k, alignLists(base[k], v, `${path}.${k}`, unordered, out, same)]))
  }
  if (!Array.isArray(base) || !Array.isArray(candidate)) return candidate
  let items: unknown[] = candidate
  const reason = unordered(path)
  if (reason) {
    const rest = [...candidate]
    const taken = base.map(a => {
      const at = rest.findIndex(b => !compareValues(a, b, path, { differences: [], ignored: [] }, same).differences.length)
      return at === -1 ? null : { item: rest.splice(at, 1)[0] }
    })
    items = [...taken.map(t => (t ? t.item : rest.shift())).slice(0, candidate.length), ...rest]
    if (items.some((item, i) => item !== candidate[i])) out.ignored.push({ path, reason })
  }
  return items.map((item, i) => alignLists(base[i], item, `${path}[${i}]`, unordered, out, same))
}

export function compareResponses(base: ResponseEvent, candidate: ResponseEvent, same?: SameValue, unordered?: (path: string) => string | null): Comparison {
  const out: Comparison = { differences: [], ignored: [] }
  compareValues(base.status, candidate.status, 'status', out)
  for (const h of HEADERS) compareValues(base.headers[h], candidate.headers[h], `header.${h}`, out, same)
  compareValues(cookies(base), cookies(candidate), 'cookie', out, same)
  const [a, b] = [parseBody(base.headers, base.body), parseBody(candidate.headers, candidate.body)]
  return compareValues(a, unordered ? alignLists(a, b, '$', unordered, out, same) : b, '$', out, same)
}

const callLabel = (call: OutgoingEvent) => `call ${call.method} ${call.url.split('?')[0]}`
const callContent = ({ url, headers, body }: OutgoingEvent) => ({
  url: url.split(/[/?&=]/), 'content-type': headers['content-type'], 'idempotency-key': headers['idempotency-key'], body: parseBody(headers, body),
})

/** Compares the calls one request made to outside services. Each call is paired with one to the same address. */
export function compareCalls(base: OutgoingEvent[], candidate: OutgoingEvent[], same?: SameValue, out: Comparison = { differences: [], ignored: [] }): Comparison {
  const rest = [...candidate]
  const compare = (a: OutgoingEvent, b: OutgoingEvent) => compareValues(callContent(a), callContent(b), callLabel(a), { differences: [], ignored: [] }, same)
  // Calls made at the same time can finish in any order, so equal ones are paired first.
  const pairs = base.map(a => {
    const open = rest.filter(b => b.method === a.method && urlPattern(b.url) === urlPattern(a.url))
    const match = open.find(b => !compare(a, b).differences.length)
    if (match) rest.splice(rest.indexOf(match), 1)
    return { a, match }
  })
  for (const { a, match } of pairs) {
    const b = match ?? rest.find(c => c.method === a.method && urlPattern(c.url) === urlPattern(a.url))
    if (!b) { out.differences.push({ path: callLabel(a), kind: 'missing', base: parseBody(a.headers, a.body) }); continue }
    if (!match) rest.splice(rest.indexOf(b), 1)
    const { differences, ignored } = compare(a, b)
    out.differences.push(...differences)
    out.ignored.push(...ignored)
  }
  for (const b of rest) out.differences.push({ path: callLabel(b), kind: 'added', candidate: parseBody(b.headers, b.body) })
  return out
}

/** Compares how often each background job ran, failed or did not finish. */
export function compareJobs(base: JobEvent[], candidate: JobEvent[], unfinished: { base: string[]; candidate: string[] }, out: Comparison) {
  const count = (jobs: JobEvent[], waiting: string[]) => {
    const counts: Record<string, number> = {}
    const add = (key: string) => { counts[key] = (counts[key] ?? 0) + 1 }
    for (const j of jobs) add(`${j.name} ${j.failed ? 'failed' : 'done'}`)
    for (const name of waiting) add(`${name} not finished`)
    return counts
  }
  const [a, b] = [count(base, unfinished.base), count(candidate, unfinished.candidate)]
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (a[key] !== b[key]) out.differences.push({ path: `job ${key}`, kind: 'changed', base: a[key] ?? 0, candidate: b[key] ?? 0 })
  }
  return out
}
