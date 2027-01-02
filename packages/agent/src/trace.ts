/** Notes the values of wrapped code during a replay, to find the first line where two versions differ. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { types } from 'node:util'
import type { TraceEvent, TracePlan } from '@rehearse/protocol'

/** For each request, and for loading the files. A longer one is cut off, and says so. */
const MAX_VALUES = 20_000
const [MAX_DEPTH, MAX_ITEMS, MAX_TEXT, MAX_SIZE] = [4, 50, 500, 2000]

/** A copy that is safe to take: it never runs the app's code. `exact` is false when something was left out. */
export function copyOf(value: unknown): { value: unknown; exact: boolean } {
  let exact = true
  let size = 0
  const other = (what: string) => { exact = false; return `(${what})` }
  const copy = (v: unknown, depth: number): unknown => {
    if (++size > MAX_SIZE) return other('more')
    if (v === undefined) return '(undefined)'
    if (v === null || typeof v === 'boolean') return v
    if (typeof v === 'number') return Number.isFinite(v) ? v : `(${v})`
    if (typeof v === 'bigint') return `${v}n`
    // The hash keeps two long texts apart that only differ near the end.
    if (typeof v === 'string') return v.length <= MAX_TEXT ? v : `${v.slice(0, MAX_TEXT)}... (${v.length} characters, ${createHash('sha256').update(v).digest('hex').slice(0, 8)})`
    if (typeof v !== 'object' || types.isProxy(v)) return other(typeof v)
    if (types.isDate(v)) { const time = Date.prototype.getTime.call(v); return Number.isNaN(time) ? '(invalid date)' : Date.prototype.toISOString.call(v) }
    const proto = Object.getPrototypeOf(v)
    const list = Array.isArray(v)
    if (!list && proto !== Object.prototype && proto !== null) return other('object')
    if (depth >= MAX_DEPTH) return other('more')
    const keys = list ? Array.from({ length: Math.min(v.length, MAX_ITEMS) }, (_, i) => String(i)) : Object.keys(v).slice(0, MAX_ITEMS)
    if ((list ? v.length : Object.keys(v).length) > MAX_ITEMS) exact = false
    const items = keys.map(k => {
      const d = Object.getOwnPropertyDescriptor(v, k)
      return [k, d && !('value' in d) ? other('getter') : copy(d?.value, depth + 1)] as const
    })
    return list ? items.map(i => i[1]) : Object.fromEntries(items)
  }
  try { return { value: copy(value, 0), exact } } catch { return { value: '(unknown)', exact: false } }
}

interface Now { request: number | null; step: number }

/** Must start before the app's own code is loaded. */
export function startTrace(file: string, now: () => Now | null): () => TraceEvent {
  const plan = JSON.parse(readFileSync(file, 'utf8')) as TracePlan
  const appDir = process.cwd() + path.sep
  const wanted = new Set(plan.requests)
  const counts = new Map<number | null, number>()
  const event: TraceEvent = { type: 'trace', values: [], cut: [] }
  let loading = true
  Object.defineProperty(globalThis, '__rehearse', {
    value: (site: number, value: unknown) => {
      const at = now()
      const request = at?.request ?? null
      if (at) loading = false
      if (request === null ? !loading : !wanted.has(request)) return value
      const count = (counts.get(request) ?? 0) + 1
      counts.set(request, count)
      if (count <= MAX_VALUES) event.values.push({ request, step: at?.step ?? 0, site, ...copyOf(value) })
      else if (count === MAX_VALUES + 1) event.cut.push(request)
      return value
    },
  })
  registerHooks({
    load(url, context, next) {
      const loaded = next(url, context)
      if (!url.startsWith('file:')) return loaded
      const full = fileURLToPath(url)
      const known = full.startsWith(appDir) ? plan.files[path.relative(appDir, full)] : undefined
      // Code that something else has already changed is left alone, because its lines may have moved.
      return known && loaded.source != null && (typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source as Uint8Array).toString('utf8')) === known.text ? { ...loaded, source: known.code } : loaded
    },
  })
  return () => event
}
