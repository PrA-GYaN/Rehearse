import { decodeBody, type ResponseEvent } from '@rehearse/protocol'

export interface Difference {
  path: string
  kind: 'changed' | 'missing' | 'added'
  base?: unknown
  candidate?: unknown
}
export interface Ignored { path: string; reason: string }
export interface Comparison { differences: Difference[]; ignored: Ignored[] }

const HEADERS = ['content-type', 'location'] // others are transport details, or repeat what the body shows
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/
/** Both sides replay a request at the same moment, so real timestamps land close together. */
export const TIMESTAMP_TOLERANCE_MS = 5000

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function compareValues(base: unknown, candidate: unknown, path = '$', out: Comparison = { differences: [], ignored: [] }) {
  if (Object.is(base, candidate)) return out
  if (Array.isArray(base) && Array.isArray(candidate)) {
    for (let i = 0; i < Math.max(base.length, candidate.length); i++) {
      compareKey(i < base.length, base[i], i < candidate.length, candidate[i], `${path}[${i}]`, out)
    }
  } else if (isObject(base) && isObject(candidate)) {
    for (const key of new Set([...Object.keys(base), ...Object.keys(candidate)])) {
      const name = /^[\w-]+$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`
      compareKey(Object.hasOwn(base, key), base[key], Object.hasOwn(candidate, key), candidate[key], path + name, out)
    }
  } else if (typeof base === 'string' && typeof candidate === 'string' && TIMESTAMP.test(base) && TIMESTAMP.test(candidate)
    && Math.abs(Date.parse(base) - Date.parse(candidate)) <= TIMESTAMP_TOLERANCE_MS) {
    out.ignored.push({ path, reason: `timestamps within ${TIMESTAMP_TOLERANCE_MS / 1000} s` })
  } else {
    out.differences.push({ path, kind: 'changed', base, candidate })
  }
  return out
}

function compareKey(inBase: boolean, base: unknown, inCandidate: boolean, candidate: unknown, path: string, out: Comparison) {
  if (inBase && inCandidate) compareValues(base, candidate, path, out)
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

export function compareResponses(base: ResponseEvent, candidate: ResponseEvent): Comparison {
  const out: Comparison = { differences: [], ignored: [] }
  compareValues(base.status, candidate.status, 'status', out)
  for (const h of HEADERS) compareValues(base.headers[h], candidate.headers[h], `header.${h}`, out)
  return compareValues(parseBody(base), parseBody(candidate), '$', out)
}
