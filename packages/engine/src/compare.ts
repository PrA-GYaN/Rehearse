import { decodeBody, type ResponseEvent } from '@rehearse/protocol'
import { type IdMap, parseCookies } from './ids.ts'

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
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/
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

function parseBody(response: ResponseEvent): unknown {
  if (!String(response.headers['content-type'] ?? '').includes('json')) return response.body.data
  try {
    return JSON.parse(decodeBody(response.body).toString('utf8'))
  } catch {
    return response.body.data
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
  return recorded !== undefined && recorded === candidate.replacedToken(b) ? 'random values, new in both versions' : null
}

export function compareResponses(base: ResponseEvent, candidate: ResponseEvent, same?: SameValue): Comparison {
  const out: Comparison = { differences: [], ignored: [] }
  compareValues(base.status, candidate.status, 'status', out)
  for (const h of HEADERS) compareValues(base.headers[h], candidate.headers[h], `header.${h}`, out, same)
  compareValues(cookies(base), cookies(candidate), 'cookie', out, same)
  return compareValues(parseBody(base), parseBody(candidate), '$', out, same)
}
